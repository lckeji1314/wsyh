package main

import (
	"cmp"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"

	"yingce/bridge/internal/cloudapi"
)

func runModel(ctx context.Context, args []string, opts outputOpts) error {
	if len(args) == 0 {
		return badArgs("用法: yingce-bridge model <list|schema>")
	}
	switch args[0] {
	case "list", "ls":
		return runModelList(ctx, args[1:], opts)
	case "schema", "get":
		return runModelSchema(ctx, args[1:], opts)
	default:
		return badArgs("未知 model 子命令: %s（可选：list | schema）", args[0])
	}
}

func runModelList(ctx context.Context, args []string, opts outputOpts) error {
	fs := flag.NewFlagSet("model list", flag.ContinueOnError)
	capability := fs.String("capability", "", "按能力过滤：text | image | video")
	search := fs.String("search", "", "按模型 ID 或名称搜索")
	if err := parseFlags(fs, args, 0); err != nil {
		return err
	}
	_, client, err := newCloudClient()
	if err != nil {
		return err
	}
	q := url.Values{}
	if c := strings.TrimSpace(*capability); c != "" {
		q.Set("capability", c)
	}
	if s := strings.TrimSpace(*search); s != "" {
		q.Set("search", s)
	}
	path := "/models"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	raw, err := client.DoRaw(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if opts.JSON {
		return printRawJSON(raw)
	}
	var res struct {
		Models []struct {
			ModelRef string `json:"modelRef"`
			Choice   struct {
				LogicalModelID string `json:"logicalModelId"`
				ChannelID      string `json:"channelId"`
				ModelKey       string `json:"modelKey"`
			} `json:"choice"`
			Capability string `json:"capability"`
			Label      string `json:"label"`
			PriceLabel string `json:"priceLabel"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return err
	}
	if opts.Quiet {
		for _, m := range res.Models {
			fmt.Println(cmp.Or(m.ModelRef, m.Choice.LogicalModelID, m.Choice.ModelKey))
		}
		return nil
	}
	if len(res.Models) == 0 {
		fmt.Println("未找到可用模型。")
		return nil
	}
	tw := newTabWriter()
	fmt.Fprintln(tw, "MODEL REF\t能力\t名称\t渠道 ID\t价格")
	for _, m := range res.Models {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n",
			cmp.Or(m.ModelRef, m.Choice.LogicalModelID, m.Choice.ModelKey),
			m.Capability, truncateDisplay(m.Label, 30), m.Choice.ChannelID, m.PriceLabel,
		)
	}
	_ = tw.Flush()
	return nil
}

func runModelSchema(ctx context.Context, args []string, opts outputOpts) error {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return badArgs("用法: yingce-bridge model schema <modelRef>（从 yc model list 获取）")
	}
	_, client, err := newCloudClient()
	if err != nil {
		return err
	}
	raw, err := client.DoRaw(ctx, http.MethodGet, "/models/"+url.PathEscape(strings.TrimSpace(args[0]))+"/schema", nil)
	if err != nil {
		return err
	}
	return printRawJSON(raw)
}

func runTask(ctx context.Context, args []string, opts outputOpts) error {
	if len(args) > 0 && args[0] == "get" {
		args = args[1:]
	}
	fs := flag.NewFlagSet("task get", flag.ContinueOnError)
	var query cloudapi.TaskQuery
	fs.BoolVar(&query.Wait, "wait", false, "持续轮询直到任务进入终态")
	fs.StringVar(&query.Interval, "interval", "", "轮询间隔（默认 3s）")
	fs.StringVar(&query.Timeout, "timeout", "", "等待超时上限（默认 10m）")
	if err := parseFlags(fs, args, 1); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return badArgs("用法: yingce-bridge task get <taskId> [--wait [--interval 3s] [--timeout 10m]]")
	}
	query.TaskID = fs.Arg(0)
	_, client, err := newCloudClient()
	if err != nil {
		return err
	}
	task, err := client.GetTask(ctx, query, func(t cloudapi.TaskResult) {
		if !opts.JSON && !opts.Quiet {
			fmt.Fprintf(os.Stderr, "[task %s] status=%s stage=%s progress=%d%%\n", t.ID, t.Status, t.Stage, t.Progress)
		}
	})
	if err != nil {
		return err
	}
	if opts.JSON {
		return printRawJSON(task.Raw)
	}
	if opts.Quiet {
		fmt.Println(task.Status)
		return nil
	}
	fmt.Printf("任务 %s | 类型=%s | 状态=%s | 阶段=%s | 进度=%d%% | 结果=%s\n",
		task.ID, task.Type, task.Status, task.Stage, task.Progress, task.ResultStatus)
	if task.Error != "" {
		fmt.Printf("错误 %s\n", task.Error)
	}
	if task.Text != "" {
		fmt.Println(task.Text)
	}
	if task.TextTruncated {
		fmt.Println("文本已截断，请到网站查看完整内容。")
	}
	for _, r := range task.Resources {
		fmt.Printf("资源 %s | %s | %s\n", r.ResourceID, r.MediaType, r.MimeType)
	}
	if task.ResourcesTruncated {
		fmt.Println("资源列表已截断，请到网站查看全部结果。")
	}
	return nil
}
