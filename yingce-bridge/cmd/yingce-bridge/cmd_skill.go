package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"strings"

	"yingce/bridge/internal/skillinstall"
)

func runSkill(ctx context.Context, args []string, opts outputOpts) error {
	if len(args) == 0 {
		return badArgs("用法: yc skill <install|status> [--target claude|codex|cursor|openclaw|antigravity|all]")
	}
	switch args[0] {
	case "install", "install-self":
		fs := flag.NewFlagSet("skill install", flag.ContinueOnError)
		target := fs.String("target", "all", "目标 Agent: claude | codex | cursor | openclaw | antigravity | all")
		server := fs.String("server", "", "可选，指定工作台地址")
		if err := fs.Parse(args[1:]); err != nil {
			return badArgs("%v", err)
		}
		store, _ := openStore()
		results, err := skillinstall.InstallSkillPack(ctx, store, "", *target, *server)
		if err != nil {
			return err
		}
		if opts.JSON {
			return printJSON(map[string]any{"installed": results})
		}
		if opts.Quiet {
			for _, r := range results {
				fmt.Println(r.SkillDir)
			}
			return nil
		}
		for _, r := range results {
			fmt.Printf("已安装 Skill (%s v%s, %d 个文件, 来源=%s): %s\n", r.Target, r.Version, r.FilesCount, r.Source, r.SkillDir)
		}
		return nil
	case "status":
		statuses, err := skillinstall.DetectAgents("")
		if err != nil {
			return err
		}
		if opts.JSON {
			return printJSON(map[string]any{"agents": statuses, "cli": skillinstall.CheckCLIPath()})
		}
		tw := newTabWriter()
		fmt.Fprintln(tw, "AGENT\t本机检测到\tSKILL 状态\tMCP 状态\tSKILL 目录")
		for _, s := range statuses {
			skillText := "未安装"
			if s.SkillInstalled {
				skillText = "v" + s.SkillVersion
			}
			mcpText := "-"
			if s.MCPSupported {
				if s.MCPConfigured {
					mcpText = "已配置"
				} else {
					mcpText = "未配置"
				}
			}
			fmt.Fprintf(tw, "%s\t%v\t%s\t%s\t%s\n", s.Name, s.Detected, skillText, mcpText, s.SkillDir)
		}
		_ = tw.Flush()
		return nil
	default:
		return badArgs("未知 skill 子命令: %s（可选：install | status）", args[0])
	}
}

func runMCPConfig(args []string, opts outputOpts) error {
	fs := flag.NewFlagSet("mcp-config", flag.ContinueOnError)
	installTarget := fs.String("install", "", "直接写入目标 Agent 的 MCP 配置：claude | codex | cursor | antigravity")
	if err := fs.Parse(args); err != nil {
		return badArgs("%v", err)
	}
	exe, err := os.Executable()
	if err != nil {
		exe = "yingce-bridge"
	}
	if strings.TrimSpace(*installTarget) != "" {
		cfgPath, err := skillinstall.InstallMCPConfig("", *installTarget, exe)
		if err != nil {
			return err
		}
		if opts.JSON {
			return printJSON(map[string]any{"ok": true, "target": *installTarget, "configPath": cfgPath})
		}
		if !opts.Quiet {
			fmt.Printf("已为 %s 写入 MCP 配置: %s\n", *installTarget, cfgPath)
		}
		return nil
	}
	codex := fmt.Sprintf("codex mcp add %s -- %q mcp", skillinstall.MCPServerName, exe)
	claude := fmt.Sprintf("claude mcp add --scope user --transport stdio %s -- %q mcp", skillinstall.MCPServerName, exe)
	if opts.JSON {
		return printJSON(map[string]any{
			"executable": exe,
			"codex":      codex,
			"claude":     claude,
		})
	}
	fmt.Println("配置本机 MCP 请运行 yc mcp-config --install <claude|codex|cursor|antigravity>。更新已有配置时会保留原名称。")
	fmt.Printf("首次手动注册可按客户端选择一条命令，已配置时请勿重复添加。\nCodex CLI\n  %s\nClaude Code\n  %s\n", codex, claude)
	return nil
}
