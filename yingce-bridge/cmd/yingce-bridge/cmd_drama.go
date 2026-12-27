package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"yingce/bridge/internal/cloudapi"
)

func runDrama(ctx context.Context, args []string, opts outputOpts) error {
	if len(args) == 0 {
		return badArgs("用法: yingce-bridge drama <list|get|use|episodes|episode|casts|quote|create|start|pause|retry>")
	}
	switch args[0] {
	case "get", "use", "episodes", "casts":
		if len(args) > 2 || len(args) == 2 && (strings.TrimSpace(args[1]) == "" || strings.HasPrefix(args[1], "-")) {
			return badArgs("请提供有效的短剧项目 ID")
		}
	}
	switch args[0] {
	case "list", "ls":
		return runDramaList(ctx, args[1:], opts)
	case "get":
		return runDramaGet(ctx, args[1:], opts)
	case "use":
		return runDramaUse(args[1:], opts)
	case "episodes":
		return runDramaEpisodes(ctx, args[1:], opts)
	case "episode":
		return runDramaEpisode(ctx, args[1:], opts)
	case "casts":
		return runDramaCasts(ctx, args[1:], opts)
	case "create", "quote":
		return runDramaImport(ctx, args[0], args[1:], opts)
	case "start", "pause", "retry":
		return runDramaAction(ctx, args[0], args[1:], opts)
	default:
		return badArgs("未知 drama 子命令: %s", args[0])
	}
}

func runDramaList(ctx context.Context, args []string, opts outputOpts) error {
	fs := flag.NewFlagSet("drama list", flag.ContinueOnError)
	status := fs.String("status", "", "状态过滤")
	page := fs.Int("page", 1, "页码")
	limit := fs.Int("limit", 20, "数量上限")
	if err := parseFlags(fs, args, 0); err != nil {
		return err
	}
	_, client, err := newCloudClient()
	if err != nil {
		return err
	}
	q := url.Values{}
	if s := strings.TrimSpace(*status); s != "" {
		q.Set("status", s)
	}
	if *page > 0 {
		q.Set("page", strconv.Itoa(*page))
	}
	if *limit > 0 {
		q.Set("limit", strconv.Itoa(*limit))
	}
	path := "/dramas"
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
		Items []struct {
			Project      map[string]any `json:"project"`
			Status       string         `json:"status"`
			EpisodeCount int            `json:"episodeCount"`
			UpdatedAt    string         `json:"updatedAt"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return err
	}
	rows := res.Items
	if opts.Quiet {
		for _, r := range rows {
			fmt.Println(strFromMap(r.Project, "id"))
		}
		return nil
	}
	if len(rows) == 0 {
		fmt.Println("暂无短剧项目。")
		return nil
	}
	tw := newTabWriter()
	fmt.Fprintln(tw, "DRAMA ID\t项目名称\t状态\t集数\t更新时间")
	for _, r := range rows {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s\n",
			strFromMap(r.Project, "id"),
			truncateDisplay(strFromMap(r.Project, "name"), 30),
			r.Status, r.EpisodeCount, r.UpdatedAt,
		)
	}
	_ = tw.Flush()
	return nil
}

func runDramaUse(args []string, opts outputOpts) error {
	if len(args) < 1 || strings.TrimSpace(args[0]) == "" {
		return badArgs("用法: yingce-bridge drama use <dramaId>")
	}
	store, err := openStore()
	if err != nil {
		return err
	}
	id := strings.TrimSpace(args[0])
	wc := cloudapi.LoadContext(store.Dir())
	wc.DefaultDramaID = id
	if err := cloudapi.SaveContext(store.Dir(), wc); err != nil {
		return err
	}
	if opts.JSON {
		return printJSON(map[string]any{"defaultDramaId": id})
	}
	if opts.Quiet {
		fmt.Println(id)
		return nil
	}
	fmt.Printf("默认短剧项目已切换为: %s\n", id)
	return nil
}

func runDramaGet(ctx context.Context, args []string, opts outputOpts) error {
	store, client, err := newCloudClient()
	if err != nil {
		return err
	}
	explicit := ""
	if len(args) > 0 {
		explicit = args[0]
	}
	dramaID := cloudapi.ResolveDramaID(store.Dir(), explicit)
	if dramaID == "" {
		return badArgs("未指定短剧项目 ID（可传参或先运行 `yc drama use <dramaId>`）")
	}
	raw, err := client.DoRaw(ctx, http.MethodGet, "/dramas/"+url.PathEscape(dramaID), nil)
	if err != nil {
		return err
	}
	if opts.JSON {
		return printRawJSON(raw)
	}
	var summary struct {
		Project    map[string]any   `json:"project"`
		Production map[string]any   `json:"production"`
		Episodes   []map[string]any `json:"episodes"`
	}
	if err := json.Unmarshal(raw, &summary); err != nil {
		return err
	}
	if opts.Quiet {
		fmt.Println(strFromMap(summary.Project, "id"))
		return nil
	}
	fmt.Printf("短剧: %s (%s)\n状态: %s | 集数: %d\n",
		strFromMap(summary.Project, "name"),
		strFromMap(summary.Project, "id"),
		strFromMap(summary.Production, "status"),
		len(summary.Episodes),
	)
	if len(summary.Episodes) > 0 {
		tw := newTabWriter()
		fmt.Fprintln(tw, "集号\tEPISODE ID\t标题\t状态")
		for _, ep := range summary.Episodes {
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n",
				strFromMap(ep, "number"),
				strFromMap(ep, "id"),
				truncateDisplay(strFromMap(ep, "title"), 30),
				strFromMap(ep, "stage"),
			)
		}
		_ = tw.Flush()
	}
	return nil
}

func runDramaEpisodes(ctx context.Context, args []string, opts outputOpts) error {
	store, client, err := newCloudClient()
	if err != nil {
		return err
	}
	explicit := ""
	if len(args) > 0 {
		explicit = args[0]
	}
	dramaID := cloudapi.ResolveDramaID(store.Dir(), explicit)
	if dramaID == "" {
		return badArgs("未指定短剧项目 ID")
	}
	raw, err := client.DoRaw(ctx, http.MethodGet, "/dramas/"+url.PathEscape(dramaID), nil)
	if err != nil {
		return err
	}
	var summary struct {
		Episodes []map[string]any `json:"episodes"`
	}
	if err := json.Unmarshal(raw, &summary); err != nil {
		return err
	}
	if opts.JSON {
		return printJSON(map[string]any{"dramaId": dramaID, "episodes": summary.Episodes})
	}
	if opts.Quiet {
		for _, ep := range summary.Episodes {
			fmt.Println(strFromMap(ep, "id"))
		}
		return nil
	}
	tw := newTabWriter()
	fmt.Fprintln(tw, "集号\tEPISODE ID\t标题\t状态")
	for _, ep := range summary.Episodes {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n",
			strFromMap(ep, "number"),
			strFromMap(ep, "id"),
			truncateDisplay(strFromMap(ep, "title"), 32),
			strFromMap(ep, "stage"),
		)
	}
	_ = tw.Flush()
	return nil
}

func runDramaEpisode(ctx context.Context, args []string, opts outputOpts) error {
	rest := args
	if len(rest) > 0 && rest[0] == "get" {
		rest = rest[1:]
	}
	store, client, err := newCloudClient()
	if err != nil {
		return err
	}
	var dramaID, epRef string
	switch len(rest) {
	case 1:
		dramaID = cloudapi.ResolveDramaID(store.Dir(), "")
		epRef = strings.TrimSpace(rest[0])
	case 2:
		dramaID = strings.TrimSpace(rest[0])
		epRef = strings.TrimSpace(rest[1])
	default:
		return badArgs("用法: yingce-bridge drama episode get [dramaId] <episodeId|episodeNumber>")
	}
	if dramaID == "" || epRef == "" {
		return badArgs("未指定短剧 ID 或分集 ID/集号")
	}
	path := fmt.Sprintf("/dramas/%s/episodes/%s", url.PathEscape(dramaID), url.PathEscape(epRef))
	raw, err := client.DoRaw(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if opts.JSON {
		return printRawJSON(raw)
	}
	var detail struct {
		Episode map[string]any   `json:"episode"`
		Shots   []map[string]any `json:"shots"`
	}
	if err := json.Unmarshal(raw, &detail); err != nil {
		return err
	}
	if opts.Quiet {
		fmt.Println(strFromMap(detail.Episode, "id"))
		return nil
	}
	fmt.Printf("第 %s 集: %s (%s) | 状态=%s | 镜头数=%d\n",
		strFromMap(detail.Episode, "number"),
		strFromMap(detail.Episode, "title"),
		strFromMap(detail.Episode, "id"),
		strFromMap(detail.Episode, "stage"),
		len(detail.Shots),
	)
	if len(detail.Shots) > 0 {
		tw := newTabWriter()
		fmt.Fprintln(tw, "镜头位置\tSHOT ID\t剧情段\t画面摘要")
		for _, sh := range detail.Shots {
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n",
				strFromMap(sh, "position"),
				strFromMap(sh, "id"),
				strFromMap(sh, "segmentIndex"),
				truncateDisplay(strFromMap(sh, "imagePrompt"), 44),
			)
		}
		_ = tw.Flush()
	}
	return nil
}

func runDramaCasts(ctx context.Context, args []string, opts outputOpts) error {
	store, client, err := newCloudClient()
	if err != nil {
		return err
	}
	explicit := ""
	if len(args) > 0 {
		explicit = args[0]
	}
	dramaID := cloudapi.ResolveDramaID(store.Dir(), explicit)
	if dramaID == "" {
		return badArgs("未指定短剧项目 ID")
	}
	raw, err := client.DoRaw(ctx, http.MethodGet, "/dramas/"+url.PathEscape(dramaID)+"/casts", nil)
	if err != nil {
		return err
	}
	if opts.JSON {
		return printRawJSON(raw)
	}
	var res struct {
		Casts []map[string]any `json:"casts"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return err
	}
	if opts.Quiet {
		for _, c := range res.Casts {
			fmt.Println(strFromMap(c, "id"))
		}
		return nil
	}
	if len(res.Casts) == 0 {
		fmt.Println("暂无定妆角色或场景。")
		return nil
	}
	tw := newTabWriter()
	fmt.Fprintln(tw, "ID\t类型\t名称\t状态\t定妆图资源")
	for _, c := range res.Casts {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n",
			strFromMap(c, "id"),
			strFromMap(c, "kind"),
			truncateDisplay(strFromMap(c, "name"), 24),
			strFromMap(c, "imageStatus"),
			strFromMap(c, "imageResourceId"),
		)
	}
	_ = tw.Flush()
	return nil
}

func runDramaImport(ctx context.Context, command string, args []string, opts outputOpts) error {
	fs := flag.NewFlagSet("drama "+command, flag.ContinueOnError)
	var req cloudapi.DramaCreate
	fs.StringVar(&req.Name, "name", "", "短剧项目名称")
	file := fs.String("file", "", "正文文件路径（传 - 从 stdin 读取）")
	text := fs.String("text", "", "直接传入小说、剧本或分镜正文")
	fs.StringVar(&req.InputFormat, "format", "novel", "格式：novel | script | storyboard")
	fs.StringVar(&req.StylePrompt, "style", "", "画面风格提示词")
	var use bool
	if command == "create" {
		fs.BoolVar(&req.AutoStart, "start", false, "申请本人在网站确认后创建并开工")
		fs.Func("max-credits", "申请开工时用户指定的积分上限", req.MaxCredits.Set)
		fs.StringVar(&req.IdempotencyKey, "idempotency-key", "", "本次创建的唯一键，重发时复用")
		fs.BoolVar(&use, "use", false, "将新建的草稿设为默认短剧项目")
	}
	if err := parseFlags(fs, args, 1); err != nil {
		return err
	}
	if use && req.AutoStart {
		return badArgs("--start 须等待网站批准，获批后可用 yc drama use <dramaId> 设置默认项目")
	}
	quoteProject := command == "quote" && fs.NFlag() == 0
	if fs.NArg() != 0 && !quoteProject {
		return badArgs("只有为已有短剧估价时才传入项目 ID，不能同时提供新项目参数")
	}
	if !quoteProject {
		hasText, hasFile := strings.TrimSpace(*text) != "", strings.TrimSpace(*file) != ""
		if strings.TrimSpace(req.Name) == "" || hasText == hasFile {
			return badArgs("请指定 --name 和一种正文来源（--text 或 --file）")
		}
		var err error
		req.SourceText, err = readContentSource(*text, *file)
		if err != nil {
			return err
		}
	}
	store, client, err := newCloudClient()
	if err != nil {
		return err
	}
	if command == "quote" {
		quote := cloudapi.DramaQuote{
			Name: req.Name, SourceText: req.SourceText, InputFormat: req.InputFormat, StylePrompt: req.StylePrompt,
		}
		if quoteProject {
			quote = cloudapi.DramaQuote{ProjectID: cloudapi.ResolveDramaID(store.Dir(), fs.Arg(0))}
			if quote.ProjectID == "" {
				return badArgs("请指定已有短剧 ID，或提供新项目的名称和正文")
			}
		}
		raw, err := client.QuoteDrama(ctx, quote)
		if err != nil {
			return err
		}
		return printRawJSON(raw)
	}
	op, err := client.CreateDrama(ctx, req)
	if err != nil {
		return err
	}
	quietValue := op.ID
	if !req.AutoStart && op.Status == "completed" {
		var result struct {
			ProjectID string `json:"projectId"`
		}
		if err := json.Unmarshal(op.Result, &result); err != nil || result.ProjectID == "" {
			return fmt.Errorf("操作单 %s 已完成，但响应缺少短剧项目 ID", op.ID)
		}
		quietValue = result.ProjectID
		if use {
			wc := cloudapi.LoadContext(store.Dir())
			wc.DefaultDramaID = result.ProjectID
			if err := cloudapi.SaveContext(store.Dir(), wc); err != nil {
				return fmt.Errorf("短剧 %s 已创建，保存默认项目失败: %w", result.ProjectID, err)
			}
		}
	}
	return printOperation(client, op, opts, quietValue)
}

func runDramaAction(ctx context.Context, action string, args []string, opts outputOpts) error {
	fs := flag.NewFlagSet("drama "+action, flag.ContinueOnError)
	req := cloudapi.DramaAction{Action: action}
	fs.StringVar(&req.IdempotencyKey, "idempotency-key", "", "本次操作的唯一键，重发时复用")
	if action == "retry" {
		fs.Func("scope", "重试范围：all（默认） | images | videos", req.Scope.Set)
	}
	if action != "pause" {
		fs.Func("max-credits", "用户指定的积分上限", req.MaxCredits.Set)
	}
	if err := parseFlags(fs, args, 1); err != nil {
		return err
	}
	store, client, err := newCloudClient()
	if err != nil {
		return err
	}
	req.DramaID = cloudapi.ResolveDramaID(store.Dir(), fs.Arg(0))
	op, err := client.RequestDramaAction(ctx, req)
	if err != nil {
		return err
	}
	quietValue := op.ID
	if action == "pause" && op.Status == "completed" {
		quietValue = req.DramaID
	}
	return printOperation(client, op, opts, quietValue)
}

func runOperation(ctx context.Context, args []string, opts outputOpts) error {
	if len(args) != 2 || args[0] != "get" || strings.HasPrefix(args[1], "-") {
		return badArgs("用法: yc operation get <operationId>")
	}
	_, client, err := newCloudClient()
	if err != nil {
		return err
	}
	op, err := client.GetOperation(ctx, args[1])
	if err != nil {
		return err
	}
	return printOperation(client, op, opts, op.Status)
}

func printOperation(client *cloudapi.Client, op *cloudapi.Operation, opts outputOpts, quietValue string) error {
	if opts.JSON {
		return printRawJSON(op.Raw)
	}
	if opts.Quiet {
		fmt.Println(quietValue)
		return nil
	}
	fmt.Printf("操作单 %s | %s | 状态=%s\n", op.ID, op.ToolName, op.Status)
	if op.Summary.Title != "" || op.Summary.Summary != "" {
		fmt.Println(strings.TrimSpace(op.Summary.Title + " " + op.Summary.Summary))
	}
	if op.Error != "" {
		fmt.Println("错误", op.Error)
	}
	if op.Status == "pending" {
		if op.ExpiresAt != "" {
			fmt.Println("确认截止时间", op.ExpiresAt)
		}
		if len(op.Summary.Details) > 0 && string(op.Summary.Details) != "null" {
			if err := printRawJSON(op.Summary.Details); err != nil {
				return err
			}
		}
		binding, err := client.Binding()
		if err != nil {
			return err
		}
		if !strings.HasPrefix(op.ApprovalURL, "/mcp?") {
			return fmt.Errorf("操作单 %s 正等待本人确认，请在网站的 MCP 操作审批页核对", op.ID)
		}
		fmt.Printf("尚未执行，请本人前往网站确认 %s%s\n", strings.TrimRight(binding.ServerOrigin, "/"), op.ApprovalURL)
		fmt.Printf("查询状态请运行 yc operation get %s\n", op.ID)
		return nil
	}
	if len(op.Result) > 0 && string(op.Result) != "null" && string(op.Result) != "{}" {
		return printRawJSON(op.Result)
	}
	return nil
}
