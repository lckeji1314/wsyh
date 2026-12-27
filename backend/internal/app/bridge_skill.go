package app

import (
	"fmt"
	"strings"
)

const BridgeSkillVersion = "2.1.0"

// BridgeSkillFile 描述模块化技能包中的单个文件（SKILL.md 或 references/*.md）。
type BridgeSkillFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

// BridgeSkillBundlePayload 是服务端下发给 CLI / 桌面客户端的多文件技能包。
type BridgeSkillBundlePayload struct {
	Name         string            `json:"name"`
	Version      string            `json:"version"`
	ServerOrigin string            `json:"serverOrigin"`
	Files        []BridgeSkillFile `json:"files"`
}

// BridgeSkillMarkdown 渲染面向本地 Agent 的主入口 SKILL.md（精炼路由 + 铁律 + 速查）。
func BridgeSkillMarkdown(serverOrigin string) string {
	origin := normalizeBridgeSkillOrigin(serverOrigin)
	return fmt.Sprintf(`---
name: yingce-bridge
version: %s
description: 通过 yingce-bridge CLI（短别名 yc）与 MCP 操作在线影策工作台（账号余额、画布创建与内容读写、节点编排、短剧项目、资源库、模型 Schema 探查）及本机受控桥接。
---

# yingce-bridge 创作与桥接技能（v%s）

本技能用于让本地 Agent（Claude Code、Codex CLI、Cursor、Windsurf、OpenClaw、Antigravity 等）以结构化、可审计的方式操作影策在线工作台（%s），并与本机 ComfyUI / 剪映 / FFmpeg / 本地素材协同。

## 1. 操作前检查

1. 写入前用 `+"`yingce-bridge account whoami --json`"+` 核对账号和权限，用 `+"`yingce-bridge account balance --json`"+` 核对余额。未绑定时提示运行 `+"`yingce-bridge login --server %s`"+`，不要索要密码、Cookie 或设备凭证。
2. 涉及模型选择和参数时，按列表中对应渠道的 modelRef 查详情。本地 MCP 把该值传入 modelId。命令行先后调用 `+"`model list --json`"+` 与 `+"`model schema <modelRef> --json`"+`。
3. 改画布前读取最新 `+"`revision`"+`。提交时带上 `+"`--rev`"+` 或 `+"`expectedRevision`"+`。冲突时重新读取并合并，删除节点前确认范围。
4. 用 `+"`--content-file`"+` 或 `+"`--content -`"+` 输入画布长文本，用 `+"`drama create --file`"+` 导入剧本。读写本机文件使用 CLI。
5. 短剧每次写入都须指定独立的 8 至 128 字节幂等键（`+"`--idempotency-key`"+` 或 `+"`idempotencyKey`"+`）。断线重发保持同一键和参数。默认保存草稿和暂停直接执行。申请开工或重试前先估价，取得用户指定的本次积分上限（`+"`--max-credits`"+` 或 `+"`maxCredits`"+`）。
6. 短剧操作单 `+"`status=pending`"+` 表示尚未执行。向用户展示操作单 id、费用、范围和绑定站点的 approvalUrl，等待本人在网站批准。网站批准后自动执行，查询原单即可。生成任务超时或本地任务出现 `+"`outcome_unknown`"+`、`+"`reconciling`"+` 时先核对实际结果，不要重复提交。

## 2. 高频命令速查（若已装短别名，可用 `+"`yc`"+` 替代 `+"`yingce-bridge`"+`）

### 账号、余额与上下文
`+"```bash"+`
yingce-bridge account whoami --json
yingce-bridge account balance --json
yingce-bridge context show --json
yingce-bridge canvas use <canvasId>
yingce-bridge drama use <projectId>
`+"```"+`

### 画布创建、读取内容与添加节点
`+"```bash"+`
yingce-bridge canvas list [--search 关键词] --json
yingce-bridge canvas create --title "第1集分镜画布" --use --json
yingce-bridge canvas get [canvasId] --summary --json
yingce-bridge canvas get [canvasId] --full --out ./canvas.json
yingce-bridge canvas node get [canvasId] <nodeId> --json
yingce-bridge canvas node add [canvasId] --type text --title "镜01" --content-file ./shot1.txt --auto-layout --rev <revision> --json
yingce-bridge canvas node add [canvasId] --type image --title "主角定妆" --upload ./hero.png --connect-from <prevNodeId> --rev <revision> --json
yingce-bridge canvas batch [canvasId] --file ./ops.json --rev <revision> --json
`+"```"+`

### 短剧项目、资源库与模型探查
`+"```bash"+`
yingce-bridge drama list [--status running] --json
yingce-bridge drama get [projectId] --json
yingce-bridge drama episode get [projectId] 1 --json
yingce-bridge drama casts [projectId] --json
yingce-bridge drama quote [projectId] --json
yingce-bridge drama quote --name "新短剧" --file ./ch1.txt --format novel --json
yingce-bridge drama create --name "新短剧" --file ./ch1.txt --idempotency-key <key> --json
yingce-bridge drama start [projectId] --idempotency-key <key> --max-credits <credits> --json
yingce-bridge drama retry [projectId] --scope videos --idempotency-key <key> --max-credits <credits> --json
yingce-bridge operation get <operationId> --json

yingce-bridge resource list [--kind image|video|audio] --json
yingce-bridge resource get <resourceId> --json
yingce-bridge resource download <resourceId> --out .
yingce-bridge resource upload ./local.png --json

yingce-bridge model list --capability video --json
yingce-bridge model schema <modelRef> --json
yingce-bridge task get <taskId> --wait --json
`+"```"+`

## 3. 本地 stdio MCP 接入
- 用 `+"`yingce-bridge mcp-config --install codex`"+` 或 `+"`yingce-bridge mcp-config --install claude`"+` 注册本机服务。CLI 和本地 MCP 共用设备绑定，网站远程 MCP 的工具与权限单独配置。
- `+"`yingce_quote_drama`"+` 接受已有项目的 projectId 或新项目的 name 和 sourceText。`+"`yingce_create_drama`"+` 默认创建草稿，autoStart=true 时须提供 maxCredits 并等待审批。`+"`yingce_drama_action`"+` 接受 dramaId 和 action，只有 retry 可传 scope。
- `+"`yingce_get_operation`"+` 的 operationId 取自操作回执的 id。`+"`yingce_get_task`"+` 接受任务的 taskId，可传 wait=true、interval 和 timeout。读取结果前检查 status 与 resultStatus。

## 4. 按需查阅专题手册（Progressive Disclosure）

执行复杂任务前，只读取与当前任务对应的参考文档以节省上下文：
- `+"`references/cli-reference.md`"+` — 常用命令、JSON 输出字段与退出码
- `+"`references/canvas-playbook.md`"+` — 无限画布创建、全量/单节点读取、批量建镜与自动排布 SOP
- `+"`references/drama-playbook.md`"+` — 短剧项目巡检、角色定妆核对、分集分镜读取与失败恢复 SOP
- `+"`references/hybrid-local-workflow.md`"+` — 本地 ComfyUI / 即梦 / LibTV / FFmpeg 与影策画布/短剧混合协同流程
- `+"`references/guardrails-and-troubleshooting.md`"+` — 费用防呆、409 冲突处理、Token 续期与故障排查
`, BridgeSkillVersion, BridgeSkillVersion, origin, origin)
}

// BridgeSkillBundle 返回完整的模块化多文件技能包（SKILL.md + references/*.md）。
func BridgeSkillBundle(serverOrigin string) BridgeSkillBundlePayload {
	origin := normalizeBridgeSkillOrigin(serverOrigin)
	return BridgeSkillBundlePayload{
		Name:         "yingce-bridge",
		Version:      BridgeSkillVersion,
		ServerOrigin: origin,
		Files: []BridgeSkillFile{
			{Path: "SKILL.md", Content: BridgeSkillMarkdown(origin)},
			{Path: "references/cli-reference.md", Content: bridgeSkillCLIReference(origin)},
			{Path: "references/canvas-playbook.md", Content: bridgeSkillCanvasPlaybook()},
			{Path: "references/drama-playbook.md", Content: bridgeSkillDramaPlaybook()},
			{Path: "references/hybrid-local-workflow.md", Content: bridgeSkillHybridWorkflow()},
			{Path: "references/guardrails-and-troubleshooting.md", Content: bridgeSkillGuardrails(origin)},
		},
	}
}

func normalizeBridgeSkillOrigin(serverOrigin string) string {
	origin := strings.TrimRight(strings.TrimSpace(serverOrigin), "/")
	if origin == "" {
		return "https://your-yingce-domain"
	}
	return origin
}

func bridgeSkillCLIReference(origin string) string {
	return fmt.Sprintf(`# yingce-bridge CLI 命令参考

站点：%s

## 全局选项与退出码
- `+"`--json`"+`：输出结构化 JSON（供程序或 Agent 解析）
- `+"`-q / --quiet`"+`：仅输出核心 ID（适合 shell 变量捕获，例如 `+"`CID=$(yc canvas create --title \"新画布\" -q)`"+`）
- 退出码 0 表示命令成功返回，仍须检查操作或任务的 status。1 表示常规错误，2 表示参数错误，3 表示未绑定、凭证失效或权限不足，4 表示冲突，5 表示积分不足。

## 命令一览

| 域 | 命令 | 说明 |
| --- | --- | --- |
| 账号 | `+"`account whoami`"+` | 当前登录账号信息、设备信息、余额摘要、功能开关 |
| 账号 | `+"`account balance`"+` | 可用积分、冻结积分、计费开关状态 |
| 上下文 | `+"`context show`"+` | 显示默认画布 ID 与默认短剧项目 ID |
| 画布 | `+"`canvas list [--search kw] [--page 1] [--limit 20]`"+` | 列出在线画布 |
| 画布 | `+"`canvas create --title <标题> [--desc <说明>] [--use]`"+` | 新建在线画布，返回 id 和 revision |
| 画布 | `+"`canvas use <canvasId>`"+` | 绑定当前默认画布 |
| 画布 | `+"`canvas get [canvasId] [--summary \\| --full] [--out file]`"+` | 读取画布摘要或全量内容 |
| 画布 | `+"`canvas node get [canvasId] <nodeId>`"+` | 精准读取单个节点完整正文与资源 |
| 画布 | `+"`canvas node add [canvasId] --type <t> --title <标题> [...]`"+` | 新增节点（支持 `+"`--content-file`"+`、`+"`--upload`"+`、`+"`--resource`"+`、`+"`--after`"+`、`+"`--connect-from`"+`） |
| 画布 | `+"`canvas node update / delete`"+`、`+"`canvas connect`"+`、`+"`canvas batch --file ops.json`"+` | 更新、删除、连线或原子批量修改 |
| 短剧 | `+"`drama list / get / episodes / episode get / casts`"+` | 查询短剧项目、分集剧本分镜与角色场景定妆 |
| 短剧 | `+"`drama quote [projectId]`"+` 或 `+"`drama quote --name <名> --file <正文>`"+` | 试算已有作品或新项目的整剧费用 |
| 短剧 | `+"`drama create --name <名> --file <正文> --idempotency-key <键> [--use]`"+` | 保存草稿。新项目估价和创建均可指定 --format、--style，或改用 --text 传入正文 |
| 短剧 | `+"`drama create --name <名> --file <正文> --idempotency-key <键> --start --max-credits N`"+` | 申请创建并开工，不能同时传 --use |
| 短剧 | `+"`drama pause [projectId] --idempotency-key <键>`"+` | 直接暂停后续制作，已提交的任务仍可能结算 |
| 短剧 | `+"`drama start [projectId] --idempotency-key <键> --max-credits N`"+` | 申请开工或恢复制作 |
| 短剧 | `+"`drama retry [projectId] --idempotency-key <键> --max-credits N [--scope all]`"+` | 申请重试已暂停或已完成项目的失败作业，可选 all、images、videos |
| 审批 | `+"`operation get <operationId>`"+` | 查询本设备提交的操作单和执行结果 |
| 资源 | `+"`resource list / get / download / upload`"+` | 列表取 resources[].id，上传取 id，下载可指定 --out |
| 素材 | `+"`asset list [--limit 20]`"+` | 列出账号素材库摘要 |
| 模型 | `+"`model list [--capability text\\|image\\|video] [--search kw]`"+` | 动态检索当前账号可用模型 |
| 模型 | `+"`model schema <modelRef>`"+` | 查询模型实时支持画幅、时长、分辨率、参考图上限 |
| 任务 | `+"`task get <taskId> [--wait [--interval 3s] [--timeout 10m]]`"+` | 查询任务或等待任务结束。轮询间隔至少 1 秒，超时须为正时长 |
| 技能 | `+"`skill install --target <claude\\|codex\\|cursor\\|openclaw\\|antigravity\\|all>`"+` | 从云端拉取并安装完整多文件技能包 |
`, origin)
}

func bridgeSkillCanvasPlaybook() string {
	return `# 画布编排 Playbook（Canvas-as-Code）

## 1. 新建画布并批量落分镜
1. 创建并设为默认上下文：
   ` + "```bash" + `
   yingce-bridge canvas create --title "第1集分镜板" --use --json
   ` + "```" + `
2. 准备 ` + "`ops.json`" + `（批量创建文本节点、媒体节点与连线，1~25 项一次原子提交）：
   ` + "```json" + `
   {
     "ops": [
       { "type": "add_node", "nodeId": "n_script", "nodeType": "text", "title": "本集大纲", "content": "雨夜", "position": { "x": 120, "y": 120 } },
       { "type": "add_node", "nodeId": "n_shot1", "nodeType": "image", "title": "镜01起幅", "afterNodeId": "n_script" },
       { "type": "update_node", "nodeId": "n_script", "patch": { "title": "第一幕", "position": { "y": 180 } } },
       { "type": "connect_nodes", "fromNodeId": "n_script", "toNodeId": "n_shot1" }
     ]
   }
   ` + "```" + `
3. 使用创建画布时返回的 revision 提交。新增节点可传 resourceId 挂载同类已就绪的资源，或用 connectFrom 创建连线。更新用 patch 提交 title、content 或 position，删除用 delete_node 和 nodeId。
   ` + "```bash" + `
   yingce-bridge canvas batch --file ops.json --rev <revision> --json
   ` + "```" + `

## 2. 安全读取已有画布（省 Token 策略）
- 第一步先 ` + "`yingce-bridge canvas get <id> --summary --json`" + ` 查看节点目录与 ` + "`revision`" + `。
- 摘要最多 120 个节点、200 条连线，节点正文最多 240 字。核对 truncatedNodes、truncatedConnections 和各节点的 contentTruncated。媒体节点的 content 是提示词，resourceId 指向资源。
- 只需查看某几个长剧本节点时，用 ` + "`yingce-bridge canvas node get <id> <nodeId> --json`" + ` 精准读取，避免把整画布几十个节点塞爆上下文。
- 需要完整备份或做全量图分析时，用 ` + "`--full --out ./canvas-dump.json`" + ` 落盘后按需检索。

## 3. 处理 409 版本冲突
若网页端同时编辑导致 ` + "`409`" + `：
1. 重新运行 ` + "`yingce-bridge canvas get <id> --summary --json`" + ` 获取新 ` + "`revision`" + `；
2. 核对目标节点是否已被用户修改；
3. 带着新的 ` + "`--rev <revision>`" + ` 提交合并后的增量操作。
`
}

func bridgeSkillDramaPlaybook() string {
	return `# 短剧项目与审批

## 1. 查看已有作品

` + "```bash" + `
yingce-bridge drama list --json
yingce-bridge drama get <projectId> --json
yingce-bridge drama episode get <projectId> 1 --json
yingce-bridge drama casts <projectId> --json
` + "```" + `

列表中用 items[].project.id 选择项目。总览查看 production.status、production.stage、episodes 和 inbox。分集成片见 episode.finalResourceId，剧情段视频见 segments[].videoResourceId。定妆图和声音样本取 casts[].imageResourceId 与 casts[].voiceSampleResourceId。仅对可用资源运行 ` + "`yingce-bridge resource download <resourceId> --out .`" + `。

## 2. 估价与核对预算

` + "```bash" + `
yingce-bridge account balance --json
yingce-bridge drama quote --name "退婚之夜" --file ./chapter1.txt --format novel --json
yingce-bridge drama quote <projectId> --json
` + "```" + `

新项目用名称和正文，格式可选 novel、script、storyboard。已有项目只传项目 ID 或使用默认项目。估价不建单、不开工、不扣费。estimate.minMicrocredits 和 estimate.maxMicrocredits 为整剧估算，100 万微积分等于 1 积分。结合 estimate.priced、estimate.note 和 estimateScope 说明未能估价的部分。重试按实际执行结算，不能把整剧估算当作本次费用。

## 3. 提交一次操作

以下示例独立使用。每次操作使用独立的 8 至 128 字节幂等键，断线重发保持同一键和参数。开工和重试时将 N 替换为用户指定的本次新增积分上限，须为正数，最多六位小数，仍受作品预算限制。暂停和创建草稿不传积分上限。

` + "```bash" + `
yingce-bridge drama create --name "退婚之夜" --file ./chapter1.txt --idempotency-key <key> --use --json
yingce-bridge drama create --name "雨夜" --file ./script.md --format script --idempotency-key <key> --start --max-credits N --json
yingce-bridge drama start <projectId> --idempotency-key <key> --max-credits N --json
yingce-bridge drama pause <projectId> --idempotency-key <key> --json
yingce-bridge drama retry <projectId> --scope videos --idempotency-key <key> --max-credits N --json
` + "```" + `

默认创建草稿。--use 仅适用于草稿，--start 在网站批准后才创建并开工。暂停只停止后续制作，已提交任务仍可能结算。重试只针对已暂停或已完成项目中当前失败的作业，--scope 默认 all，images 只重试参考图，videos 只重试剧情段视频。

## 4. 跟踪审批与制作进度

- 回执 id 为操作单号。pending 时向本人展示 summary 和绑定站点的 approvalUrl。网站批准后自动执行，用 ` + "`yingce-bridge operation get <operationId> --json`" + ` 查询原单，勿重复提交。
- completed 表示操作已执行。创建、开工和暂停可读取 result.projectId、result.production.status 和 result.production.stage。重试结果的 jobs、casts 和 segments 是重新排队的数量。
- 用 ` + "`yingce-bridge drama get <projectId> --json`" + ` 跟踪进度。若内容、报价或失败范围有变化，先核对原单，再按新范围重新申请。
`
}

func bridgeSkillHybridWorkflow() string {
	return `# 混合算力协同 Playbook（本机工具 ↔ 影策云端）

当用户同时使用本地 ComfyUI、FFmpeg、剪映、即梦 CLI 或 LibTV CLI 时，可通过 ` + "`yingce-bridge`" + ` 把本地产物无缝汇聚回影策画布与资源库：

1. **本地生成 → 云端上画布一条龙**：
   ` + "```bash" + `
   # 直接把本地 ComfyUI / 即梦生成的高清图上传并挂入当前画布，同时连接到上一镜
   yingce-bridge canvas node add --type image --title "镜03 · 特写定妆" --upload ./out/shot03.png --connect-from n_shot2 --rev <revision> --json
   ` + "```" + `
2. **云端素材 → 本地精修 → 回传云端**：
   ` + "```bash" + `
   yingce-bridge resource download <resId> --out ./work/raw.mp4
   # 本机执行 FFmpeg 调色/降噪/配乐后回传：
   yingce-bridge resource upload ./work/graded.mp4 --kind video --json
   ` + "```" + `
3. **跨 Agent 协同**：
   - 将影策短剧的角色定妆图下载到本地供其他视觉工具做一致参考；
   - 再将成片/精选帧通过 ` + "`resource upload`" + ` 与 ` + "`canvas node add`" + ` 沉淀回影策团队工作区。
`
}

func bridgeSkillGuardrails(origin string) string {
	return fmt.Sprintf(`# 安全边界与故障排查手册

## 1. 认证与自动续期
- `+"`yingce-bridge`"+` 使用本机 Ed25519 私钥 + 系统密钥库保存设备凭证，短期 Access Token 过期时会自动调用 `+"`/api/bridge/device-tokens/refresh`"+` 静默续期。
- 若返回退出码 `+"`3`"+`（设备在网页端被撤销或刷新令牌失效），请提示用户重新执行：
  `+"```bash"+`
  yingce-bridge login --server %s
  `+"```"+`

## 2. 生成任务和产物
- `+"`task get <taskId> --wait --json`"+` 等待 status 变为 succeeded、failed 或 cancelled。检查 error 和 resultStatus。超时仅中止本次等待，使用原 taskId 继续查询。
- resultStatus 为 ready 时可读结果，partial 表示部分可用或截断，unavailable 表示没有可读结果。pending、failed 和 cancelled 分别表示未结束、失败、取消。
- text 最多 32000 字。resources[] 最多 20 项，每项含 resourceId、mediaType 和 mimeType。textTruncated 或 resourcesTruncated 为 true 时到网站查看完整结果。下载用 `+"`resource download <resourceId> --out .`"+`。

## 3. 常见问题
- **大段正文转义出错**：严禁在 bash 双引号内直接粘贴含引号/美元符号/换行符的长剧本，画布用 `+"`--content-file`"+` 或 `+"`--content -`"+`，短剧用 `+"`--file`"+`。
- **多 Agent 并行防上下文串台**：并发任务中不要依赖全局 `+"`canvas use`"+`，请显式传 `+"`canvasId`"+` 或通过子进程环境变量 `+"`YINGCE_CANVAS_ID`"+` 隔离。
- **本地执行任务未知态**：本地桥接任务出现 `+"`outcome_unknown`"+` / `+"`reconciling`"+` 时，先检查目标文件/软件实际产出，禁止自动重跑造成重复副作用。
`, origin)
}
