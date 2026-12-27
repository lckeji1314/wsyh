import { App, Button } from "antd";
import { strToU8, zipSync } from "fflate";
import { BookOpen, Check, Copy, Download, FileText, KeyRound, Monitor, Terminal } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";

import { AppModal } from "@/components/ui/product/app-modal";
import type { BridgeReleaseManifest } from "@/services/api/bridge";

import { buildCliCommands, CLI_EXIT_CODES, CLI_GLOBAL_FLAGS, MCP_TOOLS_LIST } from "./bridge-cli-docs-data";

export type BridgeGuideMode = "desktop" | "cli";
type CliOsTab = "unix" | "windows" | "installer";
type DesktopOsTab = "windows" | "darwin-arm64" | "darwin-amd64" | "linux";
type AgentTab = "claude" | "codex" | "cursor" | "generic";

function detectDesktopOs(): DesktopOsTab {
    if (typeof navigator === "undefined") return "darwin-arm64";
    const ua = `${navigator.userAgent} ${navigator.platform}`.toLowerCase();
    if (ua.includes("win")) return "windows";
    if (ua.includes("mac")) return "darwin-arm64";
    return "linux";
}

export function buildBridgeSkillMarkdown(origin: string) {
    return `---
name: yingce-bridge
description: 通过 yingce-bridge CLI（短别名 yc）与本地 stdio MCP 操作在线影策工作台（账号余额、画布读写编排、短剧流水线、资源上传下载、模型动态探索、任务追踪）及本地受控执行桥接。
---

# 影策工作台协作技能（yingce-bridge v2.1.0）

本技能用于让本地 Agent（Claude Code、Codex CLI、Cursor、Windsurf、Antigravity、OpenClaw 等）安全接入影策在线工作台（${origin}）。

## 操作前检查
1. 用 \`yc account whoami --json\` 确认设备和账号，用 \`yc account balance --json\` 核对余额。未绑定时请用户执行 \`yc login --server ${origin}\`，不要索要密码或 Cookie，也不要读取、打印设备凭证。
2. 先用 \`yc canvas get [canvasId] --summary --json\` 读取最新 revision。需要完整正文时用 \`yc canvas node get [canvasId] <nodeId> --json\`。批量写入使用 \`yc canvas batch --file ops.json --rev <revision>\`，遇到版本冲突先重读再合并。删除节点前先确认范围。
3. 先用 \`yc model list\` 和 \`yc model schema <modelRef>\` 核对模型参数。上传、下载本机文件请使用 CLI。
4. 短剧写入须指定独立的 8 至 128 字节幂等键（\`--idempotency-key\` 或 \`idempotencyKey\`），重发同一请求保持原参数和原键。默认创建草稿和暂停直接执行。
5. 申请开工或重试前用 \`yc drama quote\` 估算整剧费用，核对范围并取得用户指定的本次积分上限（\`--max-credits\` 或 \`maxCredits\`）。部分模型可能无法估价。回执 status=pending 时尚未执行，请账号本人在绑定站点打开 approvalUrl 审批。批准后网站自动执行，用 \`yc operation get <operationId> --json\` 查询原单。
6. 生成任务用 \`yc task get <taskId> --wait --json\` 查询。检查 status 和 resultStatus，读取 text 与 resources[].resourceId。结果不全或等待超时时先核对任务，不要重复发起生成。

## 一键接入（CLI + Skill Pack + stdio MCP）
- **安装完整多文件 Skill Pack**：\`yc skill install --target <claude|codex|cursor|openclaw|antigravity|all> --server ${origin}\`
- **一键写入 MCP 配置**：\`yc mcp-config --install <claude|codex|cursor|antigravity>\`
- **检查本机 Agent 接入状态**：\`yc skill status\`

## 本地 stdio MCP 工具（${MCP_TOOLS_LIST.length} 个）

本机工具使用设备绑定，网站的远程 MCP 工具和权限另行配置。

${MCP_TOOLS_LIST.map((tool) => `- \`${tool.name}\`（${tool.params}） ${tool.description}`).join("\n")}

## 随包附带的渐进式参考手册（references/）
- \`references/cli-reference.md\`：CLI 命令和全局参数
- \`references/canvas-playbook.md\`：画布编排、自动排版与原子批量提交范式
- \`references/drama-playbook.md\`：短剧项目查询、整剧估价、草稿、审批和重试
- \`references/hybrid-local-workflow.md\`：云地混合工作流（下载→本地精修→上传挂画布）
- \`references/guardrails-and-troubleshooting.md\`：结构化退出码 0/1/2/3/4/5 与排障指南
`;
}

export function downloadBridgeSkillZip(origin: string): boolean {
    const skillMarkdown = buildBridgeSkillMarkdown(origin);
    const commands = buildCliCommands(origin);
    const cliRef = `# yingce-bridge CLI 命令参考

站点 ${origin}

## 全局选项
${CLI_GLOBAL_FLAGS.map((flag) => `- \`${flag.name}\` ${flag.description}`).join("\n")}

## 命令与参数
${commands.map((entry) => [`### \`${entry.command}\``, entry.summary, entry.notes, ...entry.params.map((param) => `- \`${param.name}\`（${param.type}${param.required ? "，必填" : ""}） ${param.description}`)].filter(Boolean).join("\n")).join("\n\n")}
`;
    const canvasPlaybook = `# 画布编排

1. 使用 \`yc canvas create --title "第1集分镜" --use --json\` 创建默认画布，记下返回的 id 和 revision。
2. 先添加文本节点 \`yc canvas node add --type text --id n_script --content-file ./script.txt --rev <revision> --json\`，再用新返回的 revision 创建图片节点。
3. 使用 \`yc canvas node add --type image --title "镜01" --upload ./shot01.png --after n_script --connect-from n_script --rev <revision> --json\` 上传、排版并连线。
4. 批量编排用 \`yc canvas batch --file ops.json --rev <revision> --json\`，每次 1 至 25 项。新增可传 position（x、y），更新用 patch（title、content、position），连线用 fromNodeId 和 toNodeId，删除用 nodeId。
`;
    const dramaPlaybook = `# 短剧操作指南

将示例中的项目 ID、路径、幂等键和积分上限换成本次操作的实际值。各示例独立使用。申请开工或重试后，请本人在网站核对并审批。实际制作进度用 \`yc drama get <projectId> --json\` 查询。

${commands
    .filter((entry) => entry.domain === "drama")
    .map((entry) => [entry.summary, entry.notes, ...entry.examples.map((example) => `- ${example.label} \`${example.command}\``)].filter(Boolean).join("\n"))
    .join("\n\n")}
`;
    const hybridWorkflow = `# 云端与本机文件

1. 从云端下载资源 \`yc resource download <resourceId> -o ./work/raw.mp4\`。
2. 本机精修或合成后，先用 \`yc canvas get --summary --json\` 核对目标画布和版本。
3. 将成片挂入画布 \`yc canvas node add --type video --title "本地精修成片" --upload ./work/final.mp4 --connect-from <prevNodeId> --rev <revision>\`。
`;
    const troubleshooting = `# 退出码与排障

${CLI_EXIT_CODES.map((entry) => `- ${entry.code}（${entry.meaning}） ${entry.action}`).join("\n")}
`;

    const zipped = zipSync({
        "yingce-bridge/SKILL.md": strToU8(skillMarkdown),
        "yingce-bridge/.version": strToU8("2.1.0\n"),
        "yingce-bridge/references/cli-reference.md": strToU8(cliRef),
        "yingce-bridge/references/canvas-playbook.md": strToU8(canvasPlaybook),
        "yingce-bridge/references/drama-playbook.md": strToU8(dramaPlaybook),
        "yingce-bridge/references/hybrid-local-workflow.md": strToU8(hybridWorkflow),
        "yingce-bridge/references/guardrails-and-troubleshooting.md": strToU8(troubleshooting),
    });
    const buffer = new ArrayBuffer(zipped.byteLength);
    new Uint8Array(buffer).set(zipped);
    const blob = new Blob([buffer], { type: "application/zip" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "yingce-bridge-skill-v2.1.zip";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    return true;
}

function CodeCard({ title, code, copiedKey, cardKey, onCopy }: { title: string; code: string; copiedKey: string | null; cardKey: string; onCopy: (text: string, label: string, key: string) => void }) {
    const isCopied = copiedKey === cardKey;
    return (
        <div className="bridge-guide-code-card">
            <div className="bridge-guide-code-head">
                <span className="bridge-guide-code-title">
                    <span className="bridge-guide-code-dot" aria-hidden="true" />
                    <span>{title}</span>
                </span>
                <button type="button" className={`bridge-guide-copy-btn ${isCopied ? "is-copied" : ""}`} onClick={() => onCopy(code, title, cardKey)} aria-label={`复制 ${title}`}>
                    {isCopied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                    <span>{isCopied ? "已复制" : "复制"}</span>
                </button>
            </div>
            <pre className="bridge-guide-code-body">
                <code>{code}</code>
            </pre>
        </div>
    );
}

function GuideStep({ id, index, title, description, children, last = false }: { id?: string; index: number; title: string; description: ReactNode; children: ReactNode; last?: boolean }) {
    return (
        <div id={id} className={`bridge-guide-step ${last ? "is-last" : ""}`}>
            <div className="bridge-guide-step-rail" aria-hidden="true">
                <span className="bridge-guide-step-num">{index}</span>
                {!last ? <span className="bridge-guide-step-line" /> : null}
            </div>
            <div className="bridge-guide-step-body">
                <h3 className="bridge-guide-step-title">{title}</h3>
                <p className="bridge-guide-step-desc">{description}</p>
                {children}
            </div>
        </div>
    );
}

export function BridgeUsageGuide({
    origin,
    release,
    mode: controlledMode,
    defaultMode = "cli",
    onModeChange,
    embedded = false,
    stepIdPrefix = "guide-step-",
    showPreviewButton = true,
    onOpenPreview,
    onOpenPair,
}: {
    origin: string;
    release?: BridgeReleaseManifest | null;
    mode?: BridgeGuideMode;
    defaultMode?: BridgeGuideMode;
    onModeChange?: (mode: BridgeGuideMode) => void;
    embedded?: boolean;
    stepIdPrefix?: string;
    showPreviewButton?: boolean;
    onOpenPreview?: () => void;
    onOpenPair?: () => void;
}) {
    const { message } = App.useApp();
    const [innerMode, setInnerMode] = useState<BridgeGuideMode>(defaultMode);
    const mode = controlledMode ?? innerMode;
    const setMode = (next: BridgeGuideMode) => {
        if (controlledMode === undefined) setInnerMode(next);
        onModeChange?.(next);
    };

    const [cliOs, setCliOs] = useState<CliOsTab>(() => (detectDesktopOs() === "windows" ? "windows" : "unix"));
    const [desktopOs, setDesktopOs] = useState<DesktopOsTab>(detectDesktopOs);
    const [agentTab, setAgentTab] = useState<AgentTab>("claude");
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [innerPreviewOpen, setInnerPreviewOpen] = useState(false);

    const skillMarkdown = useMemo(() => buildBridgeSkillMarkdown(origin), [origin]);
    const available = release?.downloadReady && release.checksumsUrl && release.baseUrl && release.version ? release : null;
    const artifacts = available?.artifacts ?? [];
    const desktopFiles = artifacts.filter((a) => a.kind === "desktop");
    const unixFiles = artifacts.filter((a) => a.kind === "cli" && a.platform !== "windows");
    const windowsFiles = artifacts.filter((a) => a.kind === "cli" && a.platform === "windows");
    const cliFiles = cliOs === "installer" ? desktopFiles : cliOs === "windows" ? windowsFiles : unixFiles;
    const unavailableReason =
        release === undefined ? "正在核对下载清单…" : release === null ? "下载清单读取失败，请刷新页面重试。" : available ? "下载清单中暂时没有此平台的安装包。" : "暂时无法确认安装包，请联系站点管理员检查下载地址和 SHA256SUMS。已安装的设备可继续绑定。";

    const downloadLinks = (files: typeof artifacts) => {
        if (!available || !files.length) {
            return (
                <p className="bridge-guide-step-desc" role="status">
                    {unavailableReason}
                </p>
            );
        }
        return (
            <div className="flex flex-wrap items-center gap-2">
                {files.map((file) => (
                    <Button key={file.filename} type={files.length === 1 ? "primary" : "default"} icon={<Download className="size-4" />} href={file.url} target="_blank" rel="noreferrer">
                        下载 {file.label}（{file.sizeLabel || file.format}）
                    </Button>
                ))}
                <Button href={available.checksumsUrl} target="_blank" rel="noreferrer">
                    查看 SHA256SUMS
                </Button>
            </div>
        );
    };

    // 安装脚本默认使用官方源。复制命令时同时传递本网站点确认过的版本与目录。
    const installSh =
        available?.installScript && unixFiles.length
            ? `curl -fsSL --proto '=https' '${available.installScript}' | YINGCE_BRIDGE_VERSION='${available.version}' YINGCE_BRIDGE_BASE_URL='${available.baseUrl}' sh\nexport PATH="\${YINGCE_BRIDGE_INSTALL_DIR:-$HOME/.local/bin}:$PATH"`
            : "";
    const installPs =
        available?.windowsScript && windowsFiles.length
            ? `$env:YINGCE_BRIDGE_VERSION = '${available.version}'\n$env:YINGCE_BRIDGE_BASE_URL = '${available.baseUrl}'\nInvoke-RestMethod '${available.windowsScript}' | Invoke-Expression\n$bin = if ($env:YINGCE_BRIDGE_INSTALL_DIR) { $env:YINGCE_BRIDGE_INSTALL_DIR } else { "$env:LOCALAPPDATA\\YingceBridge\\bin" }\n$env:Path = "$bin;$env:Path"`
            : "";

    const openPreview = () => {
        if (onOpenPreview) onOpenPreview();
        else setInnerPreviewOpen(true);
    };

    const handleCopy = (text: string, label: string, key: string) => {
        void navigator.clipboard
            ?.writeText(text)
            .then(() => {
                setCopiedKey(key);
                message.success(`已复制${label}`);
                window.setTimeout(() => {
                    setCopiedKey((current) => (current === key ? null : current));
                }, 1800);
            })
            .catch(() => message.warning("复制失败，请手动选中复制"));
    };

    const handleDownloadSkillZip = () => {
        try {
            downloadBridgeSkillZip(origin);
            message.success("已下载 yingce-bridge-skill-v2.1.zip");
        } catch {
            message.error("打包下载失败，请先点击在线预览后复制内容");
        }
    };

    const cliInstall = cliOs === "windows" ? installPs : cliOs === "unix" ? installSh : "";
    const cliTitle = cliOs === "windows" ? "Windows PowerShell 安装" : `适用于 ${unixFiles.map((file) => file.label).join("、")}`;

    const agentMeta: Record<AgentTab, { hint: string; title: string; code: string }> = {
        claude: {
            hint: "安装到 ~/.claude/skills/yingce-bridge/，将本地 stdio MCP 注册到 ~/.claude.json，然后新建会话。",
            title: "Claude Code 多文件 Skill Pack 与 MCP 一键接入",
            code: `yc skill install --target claude --server ${origin}\nyc mcp-config --install claude\nyc skill status`,
        },
        codex: {
            hint: "安装到 ~/.agents/skills/yingce-bridge/ 并向 Codex CLI 的 ~/.codex/config.toml 注册 yingce MCP。",
            title: "Codex CLI 多文件 Skill Pack 与 MCP 一键接入",
            code: `yc skill install --target codex --server ${origin}\nyc mcp-config --install codex\nyc skill status`,
        },
        cursor: {
            hint: '选择自己的客户端。Cursor 可自动配置 MCP。Windsurf 需手动将输出的 executable 路径写入 ~/.codeium/windsurf/mcp_config.json 的 mcpServers.yingce.command，并设置 args 为 ["mcp"]。',
            title: "Cursor 安装 Skill 并配置 MCP",
            code: `yc skill install --target cursor --server ${origin}\nyc mcp-config --install cursor\nyc skill status`,
        },
        generic: {
            hint: "Antigravity 支持安装 Skill 和配置 MCP。OpenClaw 使用 Skill 和 CLI，安装程序不会为它写入 MCP 配置。若要给全部五种支持的客户端安装 Skill，可单独使用 --target all。",
            title: "Antigravity 安装 Skill 并配置 MCP",
            code: `yc skill install --target antigravity --server ${origin}\nyc mcp-config --install antigravity\nyc skill status`,
        },
    };

    const mcpJsonExample = `{
  "servers": [
    {
      "serverId": "srv_blender",
      "alias": "blender-local",
      "transport": "stdio",
      "command": "node",
      "args": ["/path/to/blender-mcp/index.js"],
      "revision": 1,
      "enabled": true
    }
  ]
}`;

    const selectedPlatform = desktopOs.startsWith("darwin-") ? "darwin" : desktopOs;
    const selectedArch = desktopOs === "darwin-arm64" ? "arm64" : "amd64";
    const matchesSystem = (file: (typeof artifacts)[number]) => file.platform === selectedPlatform && file.arch === selectedArch;
    const selectedFiles = (desktopOs === "linux" ? unixFiles : desktopFiles).filter(matchesSystem);
    const selectedInstall = desktopOs === "windows" ? installPs : unixFiles.some(matchesSystem) ? installSh : "";
    const sid = (n: number) => (stepIdPrefix ? `${stepIdPrefix}${n}` : undefined);

    return (
        <section className={`bridge-guide-card ${embedded ? "is-embedded" : ""}`} aria-label="完整使用指南">
            <header className="bridge-guide-header">
                <div className="min-w-0">
                    <div className="bridge-guide-heading">
                        <BookOpen className="size-4 shrink-0" aria-hidden="true" />
                        <h2>完整使用指南</h2>
                        {available ? <span className="bridge-chip is-mono">v{available.version}</span> : null}
                    </div>
                    <p className="bridge-guide-subtitle">同一台已绑定设备（yingce-bridge）同时支持「桌面客户端 + MCP 双向联动」和「CLI + Skill」两种接入方式，按场景任选其一或同时使用。</p>
                </div>
                {showPreviewButton ? (
                    <div className="bridge-guide-header-actions">
                        <Button icon={<FileText className="size-3.5" />} onClick={openPreview}>
                            在线预览 SKILL.md
                        </Button>
                        <Button icon={<Download className="size-3.5" />} onClick={handleDownloadSkillZip}>
                            下载 Skill 包 (.zip)
                        </Button>
                    </div>
                ) : null}
            </header>

            <div className="bridge-segmented is-wide" role="tablist" aria-label="接入方式">
                <button type="button" role="tab" aria-selected={mode === "desktop"} className={`bridge-seg-btn ${mode === "desktop" ? "is-active" : ""}`} onClick={() => setMode("desktop")}>
                    <Monitor className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>方式一：桌面客户端 + MCP</span>
                    {desktopFiles.length ? <span className="bridge-seg-badge">推荐</span> : null}
                </button>
                <button type="button" role="tab" aria-selected={mode === "cli"} className={`bridge-seg-btn ${mode === "cli" ? "is-active" : ""}`} onClick={() => setMode("cli")}>
                    <Terminal className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>方式二：CLI + Skill（脚本与终端 Agent）</span>
                </button>
            </div>

            {mode === "cli" ? (
                <div className="bridge-guide-stepper">
                    <GuideStep
                        id={sid(1)}
                        index={1}
                        title="安装 yingce-bridge CLI"
                        description={
                            <>
                                脚本安装会校验 CLI 文件。手动下载时，请先对照 <code>SHA256SUMS</code> 核对文件，再将程序放入 <code>PATH</code> 中的目录。
                            </>
                        }
                    >
                        <div className="bridge-segmented" role="tablist" aria-label="系统平台">
                            <button type="button" role="tab" aria-selected={cliOs === "unix"} className={`bridge-seg-btn is-sm ${cliOs === "unix" ? "is-active" : ""}`} onClick={() => setCliOs("unix")}>
                                macOS / Linux
                            </button>
                            <button type="button" role="tab" aria-selected={cliOs === "windows"} className={`bridge-seg-btn is-sm ${cliOs === "windows" ? "is-active" : ""}`} onClick={() => setCliOs("windows")}>
                                Windows PowerShell
                            </button>
                            <button type="button" role="tab" aria-selected={cliOs === "installer"} className={`bridge-seg-btn is-sm ${cliOs === "installer" ? "is-active" : ""}`} onClick={() => setCliOs("installer")}>
                                桌面安装包直链
                            </button>
                        </div>
                        {downloadLinks(cliFiles)}
                        {cliInstall ? <CodeCard title={cliTitle} code={`${cliInstall}\n\nyingce-bridge --version`} cardKey={`cli-install-${cliOs}`} copiedKey={copiedKey} onCopy={handleCopy} /> : null}
                    </GuideStep>

                    <GuideStep
                        id={sid(2)}
                        index={2}
                        title="登录并绑定当前影策账号"
                        description={
                            <>
                                执行后在浏览器确认服务域名与 <code>Ed25519</code> 公钥指纹（私钥存于系统密钥库；无头服务器回落 <code>0600</code> 权限文件）。
                            </>
                        }
                    >
                        <CodeCard
                            title="终端登录与环境自检"
                            code={`yingce-bridge login --server ${origin}\nyingce-bridge status\nyingce-bridge doctor\n\n# 无头 Linux / GPU 算力机请改用以下登录命令\n# yingce-bridge login --server ${origin} --no-browser`}
                            cardKey="cli-login"
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                        />
                    </GuideStep>

                    <GuideStep id={sid(3)} index={3} title="为本地 Agent 安装 Skill 与本地 stdio MCP" description={agentMeta[agentTab].hint}>
                        <div className="bridge-segmented" role="tablist" aria-label="本地 Agent 客户端">
                            <button type="button" role="tab" aria-selected={agentTab === "claude"} className={`bridge-seg-btn is-sm ${agentTab === "claude" ? "is-active" : ""}`} onClick={() => setAgentTab("claude")}>
                                Claude Code
                            </button>
                            <button type="button" role="tab" aria-selected={agentTab === "codex"} className={`bridge-seg-btn is-sm ${agentTab === "codex" ? "is-active" : ""}`} onClick={() => setAgentTab("codex")}>
                                Codex CLI
                            </button>
                            <button type="button" role="tab" aria-selected={agentTab === "cursor"} className={`bridge-seg-btn is-sm ${agentTab === "cursor" ? "is-active" : ""}`} onClick={() => setAgentTab("cursor")}>
                                Cursor / Windsurf
                            </button>
                            <button type="button" role="tab" aria-selected={agentTab === "generic"} className={`bridge-seg-btn is-sm ${agentTab === "generic" ? "is-active" : ""}`} onClick={() => setAgentTab("generic")}>
                                Antigravity / OpenClaw / 通用
                            </button>
                        </div>
                        <CodeCard title={agentMeta[agentTab].title} code={agentMeta[agentTab].code} cardKey={`cli-agent-${agentTab}`} copiedKey={copiedKey} onCopy={handleCopy} />
                        {agentTab === "cursor" ? (
                            <CodeCard title="Windsurf 安装通用 Skill 并查看可执行文件路径" code={`yc skill install --target codex --server ${origin}\nyc mcp-config --json`} cardKey="cli-agent-windsurf" copiedKey={copiedKey} onCopy={handleCopy} />
                        ) : null}
                        {agentTab === "generic" ? (
                            <CodeCard title="OpenClaw 安装 Skill 并检查状态" code={`yc skill install --target openclaw --server ${origin}\nyc skill status`} cardKey="cli-agent-openclaw" copiedKey={copiedKey} onCopy={handleCopy} />
                        ) : null}
                    </GuideStep>

                    <GuideStep
                        id={sid(4)}
                        index={4}
                        title="划定信任范围并启动后台守护进程"
                        description={
                            <>
                                在本机一次设定授权目录别名与 Shell 模式（默认 <code>off</code>）；范围内在网页 Agent 审批卡确认即放行，越界会要求本机二次提权。
                            </>
                        }
                        last
                    >
                        <CodeCard
                            title="授权工作目录、开启确认模式并启动"
                            code={`# 添加一个工作目录别名（绝对路径绝不上传云端）\nyingce-bridge grant add-root work /path/to/workspace --shell\n\n# 切换 Shell 模式：off | workspace_confirm | trusted_presets\nyingce-bridge grant shell workspace_confirm\nyingce-bridge grant show\n\n# 启动长连接守护进程（之后回到本页即可看到设备在线）\nyingce-bridge start`}
                            cardKey="cli-grant"
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                        />
                    </GuideStep>
                </div>
            ) : (
                <div className="bridge-guide-stepper">
                    <GuideStep
                        id={sid(1)}
                        index={1}
                        title="下载并安装影策 Bridge 桌面客户端"
                        description={
                            <>
                                桌面版内置 <code>yingce-bridge</code> 核心与系统托盘，关闭窗口后仍在后台运行。Linux 仅支持命令行，请按 CLI 指南完成绑定。
                            </>
                        }
                    >
                        <div className="bridge-segmented" role="tablist" aria-label="桌面系统">
                            <button type="button" role="tab" aria-selected={desktopOs === "windows"} className={`bridge-seg-btn is-sm ${desktopOs === "windows" ? "is-active" : ""}`} onClick={() => setDesktopOs("windows")}>
                                Windows (.exe)
                            </button>
                            <button type="button" role="tab" aria-selected={desktopOs === "darwin-arm64"} className={`bridge-seg-btn is-sm ${desktopOs === "darwin-arm64" ? "is-active" : ""}`} onClick={() => setDesktopOs("darwin-arm64")}>
                                macOS Apple 芯片 (.dmg)
                            </button>
                            <button type="button" role="tab" aria-selected={desktopOs === "darwin-amd64"} className={`bridge-seg-btn is-sm ${desktopOs === "darwin-amd64" ? "is-active" : ""}`} onClick={() => setDesktopOs("darwin-amd64")}>
                                macOS Intel (.dmg)
                            </button>
                            <button type="button" role="tab" aria-selected={desktopOs === "linux"} className={`bridge-seg-btn is-sm ${desktopOs === "linux" ? "is-active" : ""}`} onClick={() => setDesktopOs("linux")}>
                                Linux 无头版
                            </button>
                        </div>
                        {downloadLinks(selectedFiles)}
                        {selectedInstall ? (
                            <CodeCard
                                title={desktopOs === "windows" ? "Windows PowerShell 命令行安装" : desktopOs === "linux" ? "Linux x64 无头版安装" : "macOS 命令行安装"}
                                code={desktopOs === "linux" ? `${selectedInstall}\nyingce-bridge login --server ${origin} --no-browser\nyingce-bridge start` : selectedInstall}
                                cardKey={`desk-install-${desktopOs}`}
                                copiedKey={copiedKey}
                                onCopy={handleCopy}
                            />
                        ) : null}
                    </GuideStep>

                    <GuideStep id={sid(2)} index={2} title="双击打开客户端，粘贴站点地址并绑定" description="在客户端「总览与绑定」页粘贴下方服务域名，点击「绑定影策账号」后会自动打开浏览器确认页，核对公钥指纹即可完成绑定。">
                        <CodeCard title="当前影策站点地址" code={origin} cardKey="desk-origin" copiedKey={copiedKey} onCopy={handleCopy} />
                        <div>
                            {onOpenPair ? (
                                <Button icon={<KeyRound className="size-4" />} onClick={onOpenPair}>
                                    已有 8 位配对码？前往确认
                                </Button>
                            ) : (
                                <Link to="/bridge?pair=1">
                                    <Button icon={<KeyRound className="size-4" />}>已有 8 位配对码？前往确认</Button>
                                </Link>
                            )}
                        </div>
                    </GuideStep>

                    <GuideStep
                        id={sid(3)}
                        index={3}
                        title="在桌面端「信任范围 / 本地 MCP」配置能力"
                        description={
                            <>
                                通过原生文件夹选择器添加工作目录别名，按需开启 Shell 确认模式；如需让在线 Agent 调用本机软件，可在 <code>~/.yingce-bridge/mcp.json</code> 配置本地 stdio MCP（Windows 建议直填 <code>node.exe</code> 入口而非{" "}
                                <code>npx.cmd</code>）。
                            </>
                        }
                    >
                        <CodeCard title="本地 MCP 配置示例 (~/.yingce-bridge/mcp.json)" code={mcpJsonExample} cardKey="desk-mcp-json" copiedKey={copiedKey} onCopy={handleCopy} />
                    </GuideStep>

                    <GuideStep
                        id={sid(4)}
                        index={4}
                        title="查看云端项目并配置本地 Agent"
                        description="绑定后可在「总览」查看余额、最近的画布和短剧。在「Agent 与 CLI 接入」中可安装 yc 和 Skill。Claude Code、Codex、Cursor、Antigravity 支持自动配置 MCP。OpenClaw 使用 Skill 和 CLI，Windsurf 需手动配置 MCP。"
                        last
                    >
                        <CodeCard
                            title="常用 CLI 速查与反向接入"
                            code={`# 查看当前账号、积分余额与画布/短剧\nyc account whoami\nyc account balance\nyc canvas list\nyc drama list\n\n# 为五种支持的客户端安装 Skill，不更改 MCP 配置\nyc skill install --target all --server ${origin}\nyc skill status`}
                            cardKey="desk-bidi"
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                        />
                    </GuideStep>
                </div>
            )}

            {!onOpenPreview ? (
                <AppModal
                    open={innerPreviewOpen}
                    onCancel={() => setInnerPreviewOpen(false)}
                    width={720}
                    title="在线预览 SKILL.md"
                    footer={
                        <div className="flex justify-end gap-2">
                            <Button icon={<Copy className="size-3.5" />} onClick={() => handleCopy(skillMarkdown, "SKILL.md", "skill-md")}>
                                复制全文
                            </Button>
                            <Button type="primary" icon={<Download className="size-3.5" />} onClick={handleDownloadSkillZip}>
                                下载 Skill 包 (.zip)
                            </Button>
                        </div>
                    }
                >
                    <pre className="bridge-log-pre" style={{ maxHeight: 460 }}>
                        {skillMarkdown}
                    </pre>
                </AppModal>
            ) : null}
        </section>
    );
}
