# 本地定制清单与官方同步约定

本文是本仓库本地定制的维护入口。修改本地功能、合并官方更新、解决共享文件冲突时，先读取本文。保护对象是当前有效的业务行为与用户明确指定的布局，不是整份文件；同一文件中的官方功能、优化、Bug 修复和 UI 更新仍要合并。

## 基线与证据

- 本轮盘点起点：本地 `87a4f362`；官方 `292dc4d9`。该本地合并提交的父提交是 `ca4308a7` 和 `292dc4d9`。
- 官方最后一批 `882a1d1a → 292dc4d9` 的 223 个变化路径已核对：222 个保留路径存在，1 个旧预演模板弹窗按官方删除；新增的 81 个路径已补齐。
- 相对官方的全仓差异同时包含定制、格式、测试适配和历史遗留，不能把差异路径数量当成功能数量，不能将所有差异默认列为定制。
- 清单依据最终代码、调用方、Git 差异及历史记录交叉核实。`.changes/` 用于发布说明；旧记录不能单独证明某项功能当前仍存在。
- 运行验证与代码核对分开记录。未经运行验证的场景，不写成测试通过；发现未知差异时继续核查，不用“保持本地”代替解释。

## 当前有效的本地内容

路径均相对于仓库根目录。共享文件仅保护表中的行为，允许逐段吸收官方更新。

### 工作区、创作与助手

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 创作首页布局 | 当前开场区、模式配色、取景框/点阵、紧凑输入区、技能胶囊及灵感宽度；不恢复已移除的最近画布区和素材来源说明 | `web/src/pages/create/index.tsx`、`creation-workspace-empty.tsx`、`creation-workspace.tsx`、`creation-product.css`、`web/src/styles/globals.css` |
| 顶部与主侧栏 | 当前入口分组、顺序、名称、New 标记；侧栏普通/选中菜单均为 400 字重，普通项用 `--user-ink-muted`、选中项用 `--user-ink`，图标描边 1.8；电商 Agent、公司/团队、顶部空间入口与移动端图标位置；独立充值按钮及“我的空间积分”维持移除状态 | `web/src/components/layout/workspace-sidebar-nav.tsx`、`workspace-top-bar.tsx`、`app-top-nav.tsx`、`web/src/styles/workspace-product.css`、`web/src/styles/globals.css` |
| 侧栏创作/画布历史 | 搜索、置顶、单击铅笔改名、导出、删除和状态挂载；保留游客/团队入口条件及紧凑列表，不恢复官方抽屉、日期分组、摘要和逐条时间标签 | `web/src/components/layout/workspace-sidebar-history.tsx`、`workspace-sidebar-history.css`、`workspace-sidebar-extension.tsx`、`web/src/hooks/use-creation-sidebar-history.ts`、`use-sidebar-canvas-actions.ts` |
| 历史同步展示 | 跨设备同步仍执行；常规同步提示隐藏，异常/冲突仍可处理；按账号隔离，并串行读取最新快照 | `web/src/services/creation-conversation-history.ts`、`creation-history-sync.ts`、`web/src/pages/create/index.tsx` |
| 账户和签到 | 头像菜单仅保留原积分卡样式的紧凑存储卡：HardDrive 图标、已用/总量、管理空间入口及加载/重试/容量状态；积分块和旧灰色容量块已移除。侧栏独立容量块继续移除；签到保留“每日积分”文案，小额奖励最多六位小数 | `web/src/components/layout/workspace-account-card.tsx`、`workspace-account-card.css`、`workspace-account-menu.tsx`、`workspace-sidebar-checkin.tsx`、`web/src/lib/sidebar-checkin.ts` |
| 助手形象和面板 | Lumi 头像；面板默认宽度 530px；桌面各页面沿用形象高度设置，窄屏另限高；保留当前折叠按钮，不恢复官方非画布桌面 120px 高度限制 | `web/src/assets/lumi-avatar.webp`、`web/src/components/canvas/canvas-agent-welcome.tsx`、`canvas-cloud-agent-panel-parts.tsx`、`canvas-cloud-agent.css`、`agent-launcher-position.ts`、`web/src/lib/canvas/agent-panel-layout.ts` |
| 主题切换动画 | 明转暗从按钮展开，暗转明沿用从左下向右上的圆形动画 | `web/src/components/ui/animated-theme-toggler.tsx` |
| 工作台画廊和工具示例 | 本地统一画廊外壳、工具示例及媒体预览；官方进行中/失败批次数已经接入此布局 | `web/src/components/ui/product/artwork-gallery-shell.tsx`、`artwork-gallery-shell.css`、`web/src/pages/workbench/workbench-gallery.tsx`、`workbench-composer.tsx`、`workbench.css` |
| 短剧技能原文导入 | 选择技能文件和原文片段作为设定约束，保留来源、摘要、选择限制及必要安装流程 | `web/src/pages/projects/asset-scheme.tsx`、`web/src/components/skills/skill-source-picker.tsx`、`skill-source-picker.css`、`web/src/services/api/skill-sources.ts` |

### 灵感

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 大厅布局和偏好 | 紧凑筛选、分类、搜索、收藏、隐藏/恢复及每日排序；不恢复官方来源筛选和标题/上架排序；用户偏好按账号隔离 | `web/src/pages/inspirations/index.tsx`、`inspirations.css`、`web/src/stores/use-inspiration-store.ts`、`web/src/lib/inspirations/` |
| 大厅总开关 | 管理员可停止外部目录加载，自建灵感不因关闭大厅被删除 | `backend/internal/inspirations/feed.go`、`web/src/services/inspiration-catalog.ts`、`web/src/pages/admin/components/inspiration-feed-row.tsx` |
| 服务端自建灵感 | 公开条目允许游客列表/详情读取；私有仅作者可读，写操作仍认证并检查作者。服务端持久化、跨设备读取、幂等导入/导出；图片/视频/音频参考链接与资源引用保护；无效会话和账号错配不能降级游客 | `backend/internal/inspirations/user_entries.go`、`backend/internal/handler/user_inspiration.go`、`backend/internal/repository/user_inspiration.go`、`backend/internal/model/models_inspiration.go`、`backend/internal/app/user_inspiration_bridge.go`、`web/src/services/api/inspirations.ts`、`web/src/pages/inspirations/use-user-inspirations.ts`、`inspiration-editor-modal.tsx`、`inspiration-detail-modal.tsx` |

游客读取自建公开灵感与内置目录是两个独立入口，都须回归。私有灵感及写操作继续要求相应身份和归属。

### 模型、计费与任务

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 模型名称 | 选择器、后台排序、任务和短剧使用渠道标签/真实模型名，避免仅展示分类 | `web/src/stores/config-model-options.ts`、`web/src/lib/drama/model-choice.ts`、`backend/internal/app/channel_order.go`、`model_catalog.go`、`drama_models.go` |
| 按次分时计价 | 按北京时间、星期和时段选择售价，首条命中，任务创建锁价；模板、报价、展示和结算保持一致 | `backend/internal/model/token_price_rules.go`、`backend/internal/app/channel_model_pricing.go`、`channel_models_pricing.go`、`finance.go`、`logical_model_quote.go`、`web/src/lib/model-pricing.ts`、后台价格表单 |
| 视频提示词优化与费用 | 能力、默认值、报价、任务/账单快照、审批和各生成入口传递优化开关；基础费用之外按次收取优化费；批量改基础价不清零优化费 | `backend/internal/app/model_capability*.go`、`cloud_agent_media*.go`、`finance.go`、`provider_protocol_request.go`、`backend/internal/model/models_finance.go`、`web/src/lib/model-capabilities.ts`、`model-pricing.ts`、`web/src/components/video-settings-panel.tsx`、`web/src/stores/use-config-store.ts` |
| 图片共享画幅 | `ratioScope=shared` 跨分辨率共用管理员选项，公开能力和约束保持一致；不重新引入已替代的像素尺寸限制 | `backend/internal/protocol/image_parameters.go`、`types.go`、`backend/internal/app/image_parameters.go`、`model_capability*.go`、`web/src/lib/image-parameters.ts`、`web/src/components/image-parameter-fields.tsx` |
| 管理员补录 Token 用量 | 校验真实输入/输出/缓存用量，按订单快照结算，并在服务端检查权限 | `backend/internal/app/finance.go`、`backend/internal/repository/finance_billing.go`、`web/src/pages/admin/` 账单组件、`web/src/services/api/wallet.ts` |
| 待核对账单手动重试 | 事务锁定任务与账单；依据当前账单及最近提交证据决定是否能退款重试；证据不足或读取失败仍拒绝 | `backend/internal/app/task_lifecycle.go`、`task_billing.go`、`backend/internal/repository/finance.go`、`finance_billing.go` |
| 文本响应及错误日志 | 空正文、仅思考、输出达到上限、响应不完整/非法明确失败；保留上游状态和用量；可能计费的响应校验失败进入核对；Gemini 输出上限传递 | `backend/internal/app/provider_text.go`、`provider_text_agent_stream.go`、`provider_text_stream.go`、`text_wire.go`、`provider_http_client.go`、`agent_model_failure.go`、`analytics_enrich.go`、`task_billing.go` |

直连任务首次领取及用户授权重试在数据库事务内写入 `not_sent` 尝试记录，崩溃接管和新一轮重试使用明确证据。旧无记录任务仍受 `Attempts > 1 && ProviderRequestID == ""` 保护，`submission_unknown` 或已接受却无恢复 ID 的请求继续阻断；不能仅凭 RouteRun 数字、清空 Attempts 或删除历史记录判定安全。主要入口为 `backend/internal/repository/repository_tasks.go`、`logical_models.go`、`finance.go` 和 `backend/internal/app/model_router_attempts.go`、`provider_submission.go`、`task_worker.go`。

### 插件、存储与交付

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 本地插件 | 保留 `baicheng-seedance`、`bby-h3`、`cangyuan-midjourney-direct`、`cangyuan-seedream-layers`、`openai-images-ratio`、`video-reference-urls`；保留 MiniMax Hailuo V2 的优化参数映射 | `plugin-packages/` 相应源码和发行包；`baicheng-seedance`、`cangyuan-midjourney-direct`、`video-reference-urls` 当前只有发行包 |
| CDN 与地址缓存 | `cdnIncludeBucket`；按资源用途分发；配置变更触发当前页、跨标签及持久缓存失效；媒体刷新授权地址，按账号隔离 | `backend/internal/storage/delivery.go`、`objects.go`、`backend/internal/app/resource_access.go`、`web/src/services/api/resources.ts`、`web/src/hooks/use-resource-access-revision.ts` 及媒体调用方 |
| OSS 配置事务 | 配置、存储位置和启用状态原子提交；连接测试/发布使用版本条件拒绝迟到结果；旧资源固定创建时的存储位置 | `backend/internal/app/settings.go`、`storage_location.go`、`backend/internal/repository/repository_storage_resources.go`、平台/个人 OSS 表单 |
| S3 浏览器上传 | 仅 `provider=s3` 短期签名 PUT；固定使用后台/个人配置的 S3 API Endpoint，不使用展示/CDN 自定义域名，不自动试两套地址；复用解密和存储选择，后端核验、条件复制、原子配额与完成登记；上传占用时间显式按微秒写入，完成及旧占用校验保持严格；可恢复失败以同一上传身份走原服务器路径；其他厂商及特殊系统素材保持原上传方式 | `web/src/services/api/resources.ts`、`backend/internal/handler/resource_direct_upload.go`、`resource_upload_session.go`、`backend/internal/app/resource_direct_upload.go`、`backend/internal/repository/resource_direct_upload.go`、`backend/internal/storage/s3_upload.go` |
| 私有上传与发版 | 日常上传私有分支；显式手动发布先过质量检查，再发布镜像、Release 和更新器；`.changes` 汇总未发布中文记录 | `.github/workflows/publish-private-images.yml`、`publish-images.yml`、`quality.yml`、`scripts/collect-release-notes.mjs`、`scripts/install-host-updater.sh`、`docs/design/dynamic-update.md` |
| Host Updater | 私有镜像名前缀、稳定后清理旧备份和本项目未引用镜像；保留当前容器引用；回退允许重拉旧镜像，因而依赖网络和仓库权限 | `backend/internal/hostupdate/manager.go`、`manager_ops.go`、`sources.go` |
| 数据库双账本 | 官方和定制迁移分离；仅在身份/结构完整匹配时转换旧混号记录，保留时间和校验；退场小说迁移不在新库重放；保留灵感和优化费迁移 | `backend/internal/database/migration_custom.go`、`migrations.go`、`schema.go`、`backend/cmd/migrate-sqlite-postgres/main.go`、`scripts/remove-novel-data-postgres.sh` |
| 升级前协议绑定 | 插件启动同步前，将尚未绑定的旧模型固定到升级前真实包摘要；核验包/ID/版本/provider，事务完成凭证防重跑；价格、能力和启用状态不重置 | `backend/cmd/server/main.go`、`backend/internal/app/legacy_model_protocol_binding.go`、`backend/internal/repository/finance_channel_models.go` |

测试隔离、发布验证适配、Agent 工具描述压缩和 policy/compiler 版本、技能引用读取，以及 Agent scope/插话 `runId` 衔接属于维护差异。合并时核对调用链，不把整个模块永久锁定为不可更新。

## 已退场或已采用官方实现

- 设备媒体缓存优先显示已按用户要求退场，以官方 `292dc4d9` 为显示行为基线：撤回显示入口优先读取 IndexedDB、音视频本地源及其失败回退扩展；保留官方原有的画布图片内存预览、上传预热和导出/抽帧缓存。S3 浏览器直传与独立的 CDN 地址刷新继续保留，不根据旧记录重新引入该显示定制。
- 龙影水墨、云鹤仙观已采用官方共享 JSON、默认注册、升级补齐和前端定义；保留当前主题选择，不保护旧手工安装方式。
- 钱包已采用官方 `WalletHistory/expenses` 和行结构，旧 `WalletActivities`、折叠账单行不恢复。头像菜单的容量卡是另一项定制。
- 世界引擎、位移运镜、预演手册、音频渠道、视频连续性和短剧精修增量来自官方，不标为本地原创。
- 小说工作台、已撤回的电商工具创作、工具/预设 Skills 绑定和商品连续视频，不根据旧更新记录重新加入。
- 最近更新的六个视频插件已使用官方包；旧定制版本号与官方碰撞是待处理冲突，不是应保留的功能。已确认 `dashscope-minimax-video@2.0.1` 和 `metaso-h3@1.0.3` 的旧站登记与本次官方包摘要不同；启动同步也会拒绝，不只影响手动安装。
- 格式化、注释、未知测试差异、潜在遗漏和 Bug，不自动获得“本地定制”的保护身份。

## 官方全量同步流程

1. 记录本地起点、官方目标和 merge-base 的提交 SHA，核对官方同名标签实际指向；先检查并保护已有未提交内容。
2. 取得完整官方提交和全仓 `base → official` 增删改/重命名清单，同时比较 `official → local` 的最终树。覆盖代码、UI、资源、运行时手册、插件源码/发行包、测试/夹具、迁移、构建发布和文档。更新说明只作检索线索。
3. 用 Git 三方合并完整引入官方目标。旧官方提交已经在本地祖先中，也要核对其代码是否被后续本地改动覆盖；提交祖先关系不能证明行为完整。
4. 每个官方变化路径都要归类为“完整合入”“与有依据的本地定制合并”“用户明确排除”或“待解决”。每个保留差异须对应本文有效条目或具体用户指令；未知差异继续查证。
5. 冲突逐段处理并核对调用链，关联更新 API、类型、注册表、模型、数据库、运行时资源及测试。只有证明无须保留另一方内容时，才能整文件选择一侧。
6. 检查官方删除项及本地独有文件的路由、静态引用、动态加载和运行时依赖。实际文件删除仍列出名单，按根 AGENTS 的确认规则执行。
7. 插件逐个核对源码、包内 manifest、版本和摘要；检验旧站当前包及归档的同版本碰撞、模型/任务的协议绑定。通过明确的新发行版本解决发行身份，不删除登记/归档或关闭摘要校验。
8. 对最终实现运行与范围匹配的验证，并检查本地保护项。区分合并接错、官方既有问题、定制冲突和环境限制；有效失败断言不能为了通过而删除。
9. 交付固定 SHA、全量路径统计、例外原因、保护项结果、实际验证及未覆盖项。只有路径全部分类、没有未解释差异和未解决冲突，才能称“本次同步范围核对完成”；不承诺未知场景绝对无 Bug。
10. 更新本文的官方基线、当前有效清单及追加记录。官方已有等价实现时标明替代关系，避免永久保留两套实现。

## 追加记录规则

每项本地功能新增、修改、替换或退场，在同次交付中更新上方有效清单，并在此追加一条记录，写明日期、行为变化、代码入口、与官方合并的保留点和验证状态。旧记录保留；发生替代时在新记录说明，不用历史记录反向恢复已退场功能。发布给用户的说明仍写入 `.changes/`，二者各自承担维护和发布职责。

### 2026-11-21：建立定制台账

- 以 `87a4f362` 对照官方 `292dc4d9` 建立当前有效清单，区分定制、官方恢复及退场内容。
- 将全仓三方合并、最终树核查、插件发行身份和可验证的覆盖统计纳入官方同步流程。
- 已确认、正在实施：用户自建公开灵感游客可读；头像菜单仅保留紧凑存储卡；S3 浏览器直传及原服务器兜底；本机媒体缓存优先显示。
- S3 配置复用后台/个人现有值与凭据解密，上传域名需带签名实际读写验证。匿名 HEAD/OPTIONS 不构成上传通过证据。

### 2026-11-21：公开灵感、存储卡与媒体上传显示

- 已实现游客读取用户公开灵感，列表和详情沿用原接口，私有和写权限保留。编辑及详情文案同步为“所有人可见”。
- 头像菜单以紧凑存储卡替代积分块和旧容量块，保留加载、失败重试和满容量状态；主侧栏与创作布局不变。
- 已实现 S3 直传、后端完成核验、同会话服务器兜底、取消与配额回收。租约恢复和独立最终对象键防止迟到请求覆盖新上传，旧普通上传重试合同保留；无新增数据库表列。
- 本地媒体显示扩展至内存/IndexedDB，并覆盖图片、音视频和悬停预览；资源元数据与上游输入继续使用远端资源身份。
- 前端构建、lint、上传 13 项、灵感/账户相关 24 项及媒体相关 93 项专项通过。真实前端以受控 API 检查 12 组主题/明暗/宽窄屏、游客公开详情、存储卡成功/加载/重试/满容量；这不等于真实后端或真实 OSS 联调。
- 后端生产 app/handler 编译通过；S3 签名、对象核验/复制、会话/配额/取消/租约/清理竞争、完整直传与中转、分片复用、路由注册及游客公开/私有/写权限专项通过。受影响 SQLite 测试复用已有 modernc 驱动执行，未增加依赖；未运行真实 PostgreSQL、多实例或供应商桶联调。
- 用户随后确认自定义域名不用于上传：固定读取已配置的 S3 API Endpoint，展示/CDN 域名继续只用于原分发用途，不硬编码或自动轮换两个地址。真实供应商链路未由本机凭据实测，不把受控对象存储测试写成线上验证。已知旧站两个插件包版本冲突仍独立记录，未通过此次功能修改绕过。

### 2026-11-22：本地发布与升级阻断修复

- 用户明确授权本机完成与私有发布工作流相同的检查、三组件镜像和更新器产物，再上传 GitHub/GHCR；本次不 dispatch Actions。常规私有发版规则仍按根 AGENTS 执行。
- `dashscope-minimax-video` 发行版本改为 `2.0.2`、`metaso-h3` 改为 `1.0.4` 并重新打包，除发行版本和内嵌文档外保持官方协议内容；旧包归档和摘要校验继续保留。
- 修复前述直连重试冲突，采用同事务持久化未提交证据，保留旧任务与不确定请求的重复扣费保护；5 个任务专项通过，完整发版检查另行执行。
- 新上传接口的两个电商测试夹具同步申请阶段，原媒体和幂等断言保留；上传账号切换继续抛出身份变化 AbortError。

### 2026-11-22：撤回设备媒体缓存优先显示

- 按用户确认撤回“内存 → IndexedDB → 远端”的显示定制，对照官方 `292dc4d9` 恢复图片、音视频及悬停预览的原有取址方式；保留官方原有缓存能力，不清理用户本地草稿或待上传原件。
- 代码入口为 `web/src/hooks/use-cached-resource-url.ts`、`web/src/components/cached-resource-image.tsx`、`web/src/services/resource-blob-cache.ts`、`canvas-audio-playback.ts` 以及画布、创作和短剧媒体调用方。上传缓存预热恢复到原有图片/文件存储入口；S3 浏览器直传、同会话服务器兜底、CDN 地址刷新及现有页面布局继续保留。
- 后续合并官方更新时不再保护该显示定制；历史追加记录与已发布更新说明保留，当前行为以本次退场记录为准。
- 验证状态：9 个现有测试文件按独立进程执行，78 项媒体与上传专项通过；前端 `bun run build`（含 TypeScript 检查）和 `bun run lint` 通过。已核对退场扩展无残留、官方缓存实现及 S3/CDN 保留范围；尚未进行真实浏览器或 OSS 联调验证。

### 2026-11-22：恢复侧边栏菜单原有轻字重

- 按用户参考截图恢复普通与选中菜单的 400 字重、普通项的 `--user-ink-muted` 和图标 1.8 描边。修改位于 `web/src/styles/globals.css` 的现有侧栏规则，菜单分组、顺序、尺寸及页面布局不变。
- 当前未提交样式中的这四处变化恢复为既有本地值；后续合并官方时继续保护上述明确的视觉约定，不以官方 600 字重覆盖。
- 验证状态：侧栏规则与原提交一致，反向还原后文件摘要与修改前完全相同，确认只改上述四处；Prettier 检查通过。Bun 1.4.2 的历史组件测试曾加载超时，改用 CI 固定的 Bun 1.3.9 后 6 项侧栏测试和前端构建（含 TypeScript 检查）通过；未进行真实浏览器视觉验收。

### 2026-11-22：修复 S3 上传完成误判

- 经用户授权通过 MCP 在服务器 PostgreSQL 17 的会话临时表中调用原版仓库上传函数，确认直传及中转完成均因内存纳秒时间与数据库微秒时间不同而返回 `direct_upload_busy`；状态和对象键相同，仅用数据库时间替换测试副本后两条路径均成功。测试事务回滚，未修改业务资源或 OSS 对象。
- 上传领取改为显式保存占用时间、状态及对象键，阻止 GORM 自动更新时间覆盖微秒值；保留精确占用比较、唯一对象键、租约及清理竞争保护，不直接修改旧资源的 ready 状态。
- 用户明确限定仅修复 S3 上传；助手提示与其他兼容性行为不在本次修改范围。
- 验证状态：原版 PostgreSQL 隔离测试已确认；修复后本地直传/兜底生命周期、幂等完成、取消、过期回收、旧占用拒绝及清理竞争断言通过。按用户要求停止上传修复版，PostgreSQL 修复后分支未在服务器复跑，线上镜像未更新。
