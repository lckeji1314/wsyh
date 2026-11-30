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
| 创作首页布局 | 居中标题轴、44px 标题与输入框上方的胶囊模式切换（视频/图片/文本，不含 Agent）；暖灰影棚基底、顶部主光与全幅剧照底景（浅色港片街景暖调、深色黑色电影提亮，各自使用自己的照片，左右两侧都有画面）；创作区加宽到 1040px，带渐变边界和顶部高光的实体表面与四角取景线；工具条参数与内容操作统一使用浅底按钮（文本思考强度保留滑块），空输入时主按钮为中性禁用态；模型触发器显示模型名并保留图标，菜单保留分类到具体模型的两级结构；技能胶囊中性描边、只显示技能名，放不下的收进“更多技能”；首屏不使用模式色和点阵；不恢复已移除的最近画布区和素材来源说明 | `web/src/pages/create/index.tsx`、`creation-workspace-empty.tsx`、`creation-workspace.tsx`、`creation-product.css`、`web/src/styles/globals.css` |
| 创作模板 | 首页技能行下方展示两行可左右滑动的横版模板卡，左侧封面、右侧标题和一句话描述，悬停才显示进入箭头，左右边缘渐隐、滚动条隐藏，模板区与灵感大厅同宽并展示全部已配置首页模板（上限 48）；模板区不设独立标题行，不显示“全部模板”入口，保存模板为输入区工具条上的书签图标；与灵感大厅之间的分区线只占 1040px 内容宽度并两端渐隐。公开模板和“我的模板”仍以封面卡片为主，`/templates` 使用紧凑的模板库头部、搜索、公开/我的切换和类型筛选，公开模板为四列封面网格。“图片生成”“影视创作”工作台可把当前场景、提示词、模型、画幅和生成参数保存为模板，通过 `?tool=…&template=…` 恢复默认值但不自动生成；画布顶栏“从模板新建”打开画布模板选择器。侧栏“创作模板”未登录也显示并带 New 标记，收起侧栏显示“模板”短名。打开方式覆盖工作台工具、创作页默认提示词/模式/画幅、画布公开分享复制和电商 Agent 默认指令；画布模板复用公开分享复制链路，使用模板会复制成新画布并进入，不改动当前画布，不把工作台工具表扩展成画布/电商万能表。用户可以把自己的创作提示词、工作台、画布或电商配置保存为私有模板，公开投稿需管理员审核；公开列表只展示已通过且公开的模板 | `web/src/components/creation-templates/`、`web/src/pages/templates/`、`web/src/pages/admin/creation-templates/`、`web/src/pages/workbench/`、`web/src/components/canvas/canvas-share-modal.tsx`、`canvas-template-picker.tsx`、`web/src/pages/canvas/canvas-project-top-bar.tsx`、`backend/internal/templates/`、`backend/internal/model/models_creation_template.go`、`backend/internal/database/migration_custom.go` |
| 顶部与主侧栏 | 当前入口分组、顺序和名称保持；侧栏底色、224px宽、36px行高、8px圆角与14px/400正文保持。普通项采用导航专用前景色（浅74%、暗86%），选中项使用正文色；20px图标容器、18px/1.8图标与8px图文间距。New右对齐、快捷键显隐占位；悬停4%、按下6%、160ms反馈，选中底板180ms移动并遵循减少动态效果，取消逐项错峰。保留左侧竖线，选中描边深3%/浅5%且无内高光；分组间距16px、组内4px、标题字距0.02em并与图标盒对齐，浅色分组文字64%前景色。根AntD与页面共享字体token；语言与账户浮层使用单层外壳边影。电商、公司/团队、顶部空间入口、品牌切换及顶栏布局保持原行为；独立充值按钮和“我的空间积分”继续移除 | `web/src/components/layout/workspace-sidebar-nav.tsx`、`workspace-top-bar.tsx`、`app-top-nav.tsx`、`web/src/styles/workspace-product.css`、`web/src/styles/globals.css` |
| 侧栏创作/画布历史 | 搜索、置顶、单击铅笔改名、导出、删除和状态挂载；保留游客/团队入口条件及紧凑列表，不恢复官方抽屉、日期分组、摘要和逐条时间标签 | `web/src/components/layout/workspace-sidebar-history.tsx`、`workspace-sidebar-history.css`、`workspace-sidebar-extension.tsx`、`web/src/hooks/use-creation-sidebar-history.ts`、`use-sidebar-canvas-actions.ts` |
| 历史同步展示 | 跨设备同步仍执行；常规同步提示隐藏，异常/冲突仍可处理；按账号隔离，并串行读取最新快照 | `web/src/services/creation-conversation-history.ts`、`creation-history-sync.ts`、`web/src/pages/create/index.tsx` |
| 账户和签到 | 头像菜单保留原身份、角色和账户设置入口；昵称14px/600。存储采用无强描边的信息行，HardDrive为16px普通线性图标，已用值强调、总量辅助，保留管理入口与加载/重试/容量状态。操作、日志和主题统一36px行高、16px图标、12px间距与13px文字；触控主行44px。主题整行可切换，退出登录置于末尾，默认中性、悬停或键盘焦点为错误色并保留loading。键盘打开进入首链接，Escape回到头像；日志门户不被账户层截获。独立积分和容量块继续移除；签到保留“每日积分”文案与最多六位小数 | `web/src/components/layout/workspace-account-card.tsx`、`workspace-account-card.css`、`workspace-account-menu.tsx`、`workspace-sidebar-checkin.tsx`、`web/src/lib/sidebar-checkin.ts` |
| 助手形象和面板 | Lumi 头像；面板默认宽度 530px；桌面各页面沿用形象高度设置，窄屏另限高；保留当前折叠按钮，不恢复官方非画布桌面 120px 高度限制 | `web/src/assets/lumi-avatar.webp`、`web/src/components/canvas/canvas-agent-welcome.tsx`、`canvas-cloud-agent-panel-parts.tsx`、`canvas-cloud-agent.css`、`agent-launcher-position.ts`、`web/src/lib/canvas/agent-panel-layout.ts` |
| 主题切换动画 | 明转暗从按钮展开，暗转明沿用从左下向右上的圆形动画；未保存主题选择时默认深色，已保存选择优先 | `web/src/components/ui/animated-theme-toggler.tsx`、`web/src/stores/use-theme-store.ts`、`web/index.html` |
| 工作台画廊和工具示例 | 本地统一画廊外壳、工具示例及媒体预览；官方进行中/失败批次数已经接入此布局 | `web/src/components/ui/product/artwork-gallery-shell.tsx`、`artwork-gallery-shell.css`、`web/src/pages/workbench/workbench-gallery.tsx`、`workbench-composer.tsx`、`workbench.css` |
| 短剧技能原文导入 | 选择技能文件和原文片段作为设定约束，保留来源、摘要、选择限制及必要安装流程 | `web/src/pages/projects/asset-scheme.tsx`、`web/src/components/skills/skill-source-picker.tsx`、`skill-source-picker.css`、`web/src/services/api/skill-sources.ts` |

### 灵感

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 大厅布局和偏好 | 4 列 16:10 大图与 22px 章节标题，作品区最大 1360px；平铺分类、搜索和新建在同一行（手机端搜索与新建同排），收藏筛选按钮已移除；收藏仍通过卡片和详情爱心操作，收藏成功时提示「点赞成功」；卡片只显示封面，标题、描述、分类与类型只在详情展示；视频封面悬停即在封面框内播放，打开详情后在弹窗内播放；卡片分享复制带 inspiration 参数的灵感链接；不保留数量、公开/私有角标、图片/视频/文本筛选、我的/公开范围、导入导出和已隐藏入口；卡片辅助操作悬停或键盘聚焦显示、触屏常显，单页收起分页；收藏与内置目录改写按账号隔离 | `web/src/pages/inspirations/index.tsx`、`inspirations.css`、`web/src/stores/use-inspiration-store.ts`、`web/src/lib/inspirations/` |
| 大厅总开关 | 管理员可停止外部目录加载，自建灵感不因关闭大厅被删除 | `backend/internal/inspirations/feed.go`、`web/src/services/inspiration-catalog.ts`、`web/src/pages/admin/components/inspiration-feed-row.tsx` |
| 服务端自建灵感 | 全部自建灵感公开可读，游客可列表/详情；写操作仍认证并检查作者。服务端持久化、跨设备读取；作品地址、封面和参考素材支持上传、资产库资源或公开外链；视频可从作品选帧或单独设置封面；提示词可选；可选项目画布会生成永久只读公开分享，访客先预览画布，再复制同款到自己的画布；`client_id` 仅用于同作者重试去重；无效会话和账号错配不能降级游客 | `backend/internal/inspirations/user_entries.go`、`backend/internal/handler/user_inspiration.go`、`backend/internal/handler/canvas_share.go`、`backend/internal/canvas/canvas_share.go`、`backend/internal/repository/user_inspiration.go`、`backend/internal/model/models_inspiration.go`、`backend/internal/app/user_inspiration_bridge.go`、`backend/internal/database/migration_custom.go`、`web/src/services/api/inspirations.ts`、`web/src/services/api/canvas-share.ts`、`web/src/pages/inspirations/use-user-inspirations.ts`、`inspiration-editor-modal.tsx`、`inspiration-detail-modal.tsx` |

游客读取全部自建公开灵感与内置目录是两个独立入口，都须回归。写操作继续要求相应身份和归属。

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
| 公开助手动画缓存 | 仅 `/api/public/appearance/avatar/` 在后端已有缓存头时不再追加默认重新验证策略，覆盖公开 MP4 和 `avatar.json`；其余路径及缺少后端缓存头的响应继续使用原有规则 | `nginx.conf` |
| 用户 IP 来源 | 登录与访问日志、兑换核销、按 IP 限流和 Turnstile 只读取 `X-Visitor-IP`，缺失保持空值，不回退其他标头或连接地址；入口提供可信标头，应用 Nginx 仅透传并用于访问日志 | `backend/internal/handler/`、`backend/internal/logging/http.go`、`nginx.conf` |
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

### 2026-11-26：创作首页技能胶囊只显示名称

- 推荐技能胶囊移除分类小标签，名称可用宽度从 8em 放宽到胶囊上限 168px。分类继续显示在胶囊预览卡中，并保留在胶囊读屏名称里；胶囊色调、选中勾、预览与键盘行为不变。代码入口为 `web/src/pages/create/creation-workspace-empty.tsx` 和 `creation-product.css`，`.creation-skill-tag` 规则一并删除。
- 用户确认后，将工作区中未提交的另一轮首页改动恢复为已提交版本：输入区宽度回到 960px，模式页签恢复 `--user-surface-muted` 轨道、`--user-ink-muted` 文字、按钮字重 token 及图标尺寸规则。技能条与输入框对齐、工具条分组和灵感卡片调整不在本次范围。
- 验证状态：见本次交付说明；未进行真实浏览器视觉验收。

### 2026-11-26：创作首页与灵感区影棚级视觉改版

- 首屏改为居中标题轴：标题居中并由 24px 提升到 44px（窄屏 32px），上方加一小截主色短线；去掉右上角取景图标与散点底纹。页面新增暖灰影棚基底与顶部主光，输入面板改成带渐变边界、顶部高光和层次阴影的实体表面，外围保留四角取景线；文件夹页签替换为输入框上方居中、带材质的胶囊分段控件。椭圆形柔光未保留，避免浅色下出现灰椭圆、深色下几乎不可见；剧照底景继续保留并重做：明暗各自使用自己的照片（浅色港片街景暖调、深色黑色电影提亮），全幅铺满、左右两侧都有清晰画面，不再是低透明度模糊或只占一侧。
- 工具条参数控件改为文字加下拉箭头，模型、画幅、时长与内容操作（参考内容、语音、优化、流式、清空）统一使用浅底按钮，文本思考强度保留滑块；流式与思考强度在同一行排列。模型触发器显示模型名并保留模型图标，下拉菜单保留“分类 → 具体模型”的两级结构，完整渠道信息保留在悬停提示和行内说明中；空输入时“开始创作”使用中性禁用态，可点击时使用皮肤主操作色；“清空”仅在提示词非空时出现。技能胶囊统一中性描边，放不下的收进现有“更多技能”入口；首屏不再使用模式色。
- 按用户要求移除创作模式切换中的 Agent 入口，仅保留视频、图片、文本；Lumi 助手不受影响。创作区由 960px 加宽到 1040px，模型选中区恢复图标；已删除 `creation-agent-entry.tsx`、其六种语言文案和两套皮肤里对应的 `.creation-mode-spark` 规则。
- 灵感区按用户要求改为更接近 LibTV / 即梦的策展画廊：作品区最大 1360px、章节标题 22px，作品卡为 4 列 16:10 大图（窄屏依次收为 3/2/1 列）；去掉数量文字，平铺分类、搜索、收藏和新建在同一行。卡片分享改为复制带 inspiration 参数的灵感链接；收藏保留。移除封面公开/私有角标、图片/视频/文本筛选、我的/公开范围、导入导出和已隐藏入口。卡片辅助操作悬停或键盘聚焦显示（触屏常显），类型角标半透明，标题与描述固定单行、标签最多两枚，单页收起分页。
- 侧栏与顶栏：侧栏加右侧细边界、顶部微光和选中项主色竖线；顶栏改为半透明表面、细边界和更克制的面包屑；菜单命名调整为创作台、创作资源、技能库、素材库、画布，历史分组改为创作记录与画布项目。
- 替换说明：本记录替代上文“文件夹页签、左对齐标题、模式配色、点阵”等首屏布局约定；灵感区的收藏、隐藏、每日排序与来源筛选行为不变。代码入口为 `web/src/pages/create/index.tsx`、`creation-workspace.tsx`、`creation-workspace-empty.tsx`、`creation-product.css`、`web/src/components/model-picker.tsx`、`web/src/pages/inspirations/index.tsx`、`inspirations.css`；两套皮肤只核对覆盖规则，未改皮肤文件。
- 验证状态：已在真实首页登录验证浅色、深色、1280/1440/1920 和 720 窄屏、两套皮肤、悬停/键盘态与“更多技能”弹层；复核阶段又检查了 1px 聚焦边界、无柔光的输入表面、文本模式工具条按钮与流式/思考同行、模型触发器与下拉菜单只显示模型名，并重新截取对应截图；第二版再次验证了 44px 标题、柔焦剧照底景、材质表面和章节分隔的浅色/深色首屏；最终一轮恢复了模型菜单的两级结构和选中图标、加宽到 1040px、移除 Agent 入口，并再次通过 lint、58 项专项测试和构建。减少动态效果只确认媒体查询生效与辅助操作保持可见，测试数据唯一封面不可用，图片放大未在真实图片上验证；未做真实触屏设备验证。

### 2026-11-26：默认主题改为深色

- 新会话或未保存过主题选择时默认进入深色；已保存的浅色/深色选择继续优先。主题 store 的非法值回退和首屏启动脚本同步改为深色，避免先闪白再切深色。
- 默认深色下加强了输入面板顶部高光、边界和胶囊选中块的对比；浅色主题仍可切换。代码入口为 `web/src/stores/use-theme-store.ts`、`web/index.html`、`web/src/pages/create/creation-product.css`。
- 同时删除已退场的创作页 Agent 专属组件 `creation-agent-entry.tsx`、六种语言文案及两套皮肤里对应的 `.creation-mode-spark` 规则。
- 验证状态：相关 10 个测试文件 73 项通过，`bun run lint` 和 `bun run build` 通过；已用全新浏览器配置确认默认直接进入深色首屏并截取 1440 截图；未做真实触屏设备验证。

### 2026-11-27：亮色主题层级优化

- 亮色下把创作区底色改为更明确的暖灰影棚基底（中性灰 + 主色微光），白色输入面板通过更清楚的渐变边界、顶部高光和近/远两层阴影浮起来；模式切换轨道改为浅灰底、白色选块和更清楚的描边。
- 侧栏亮色改为轻暖灰表面并加深普通导航文字，选中项用更明显的浅底、边界和主色竖线；顶栏保持近白半透明并加细边界，与内容区形成清楚的前后层次。暗色主题不受影响。
- 代码入口为 `web/src/pages/create/creation-product.css`、`web/src/styles/workspace-product.css`。验证状态：已截取亮色前后对比；`bun run build` 与 `bun run lint` 通过，现有 73 项相关测试通过；未提交。

### 2026-11-27：灵感公开作品、视频预览与同款画布

- 灵感卡片只保留封面和悬停操作；标题、描述、分类、标签和图片/视频/类型角标只在详情显示。视频作品在卡片悬停时于封面框内静音循环播放，打开详情后在弹窗内直接播放；图片保持原始比例。
- 新建/编辑灵感改为“作品”语义：作品地址、封面和参考素材都支持上传、从资产库选择或填写公开链接；视频封面可从作品视频截取一帧，也可单独上传或填写链接。提示词改为可选，删除标签、中文正文和画面比例；新建弹窗标题使用站点名称。分类保留，新增可选项目画布。
- 全部自建灵感统一公开，删除“谁可以看到”、私有/公开入口和隐藏偏好；写操作仍要求作者身份。选择画布后自动生成永久只读公开分享，详情显示“同款画布”；使用时先打开画布预览，再通过分享页的“复制到我的画布”复制公开快照并进入可编辑画布。没有画布的灵感仍把提示词带入创作台。
- 创作输入框聚焦时不再叠加主色描边；标题区明亮/暗黑剧照底景的光亮与透明度再次下调一档。
- 定制迁移 123 增加作品地址/封面资源/作品资源/画布列并删除旧可见性、标签、中文正文和比例列，迁移 124 删除上新条目标签列；数据库文档同步更新。
- 代码入口：`web/src/pages/inspirations/`、`web/src/services/api/inspirations.ts`、`web/src/services/api/canvas-share.ts`、`web/src/pages/canvas/shared.tsx`、`backend/internal/inspirations/user_entries.go`、`backend/internal/app/user_inspiration_bridge.go`、`backend/internal/canvas/canvas_share.go`、`backend/internal/handler/canvas_share.go`、`backend/internal/database/migration_custom.go`、`docs/content/docs/backend/backend-database.mdx`。
- 验证状态：见本次交付说明；本地前端构建、lint、灵感专项测试与后端定向测试通过，真实后端完整画布包测试受本机 CGO 限制，未做真实上传/视频截帧/复制画布的浏览器联调。

### 2026-11-27：灵感收藏筛选退场

- 按用户要求删除灵感大厅工具栏的收藏筛选按钮及其 `favoritesOnly` 过滤和空态；收藏仍保留在卡片与详情爱心，收藏成功时提示「点赞成功」，取消收藏不提示。分类、搜索与新建入口不变。
- 代码入口为 `web/src/pages/inspirations/index.tsx`、`inspirations.css`。
- 验证状态：`bun run build`、`bun run lint` 与灵感专项 10 项测试通过；在 375px 浏览器中确认工具栏不再显示收藏筛选，点击卡片爱心后出现「点赞成功」提示。未提交。

### 2026-11-27：灵感工具栏手机端同排

- 手机端灵感工具栏把搜索框与「新建灵感」放回同一行：分类独占一行，搜索容器可伸缩，按钮保持右侧固定宽度。
- 代码入口为 `web/src/pages/inspirations/inspirations.css`。
- 验证状态：`bun run build`、`bun run lint` 通过；在 320px、375px、460px 与 1280px 浏览器中确认同排且无横向溢出。未提交。

### 2026-11-27：统一创作模板层

- 新增官方创作模板：首页输入框下固定展示最多 6 张卡片，卡片只保留封面和标题；`/templates` 提供全部模板、搜索和类型筛选，游客可浏览。卡片点击后按打开方式进入工作台工具、创作页默认值、画布公开分享复制或电商 Agent 默认指令。
- 没有把 `workbench_tools` 扩展成万能表：画布和电商通过模板层适配，工作台模板只引用现有工具 ID；画布模板保存公开分享 Token，复用 `CopySharedCanvas` 的清洗与复制链路。表结构预留作者、可见性和状态字段，当前只开放官方公开模板。
- 后台“创作与扩展”下新增“创作模板”，支持封面资源上传或公开地址、标题、首页位置、排序、启停和四类打开方式；空目录首次初始化时提供 8 个内置模板，其中 6 个进入首页，管理员删除后不会在重启时自动加回。
- 代码入口：`backend/internal/templates/`、`backend/internal/model/models_creation_template.go`、`backend/internal/repository/creation_templates.go`、`backend/internal/app/creation_template_bridge.go`、`backend/internal/handler/creation_template.go`、`backend/internal/database/migration_custom.go`、`web/src/components/creation-templates/`、`web/src/pages/templates/`、`web/src/pages/admin/creation-templates/`。
- 验证状态：后端 `go build ./...`、前端 `bun run typecheck`、`bun run lint`、`bun run build` 通过；使用受控模板 API 在真实 Vite 页面验证首页 6 卡、模板中心、搜索筛选、创作页模板提示词应用和后台列表/编辑弹窗，移动端 390px 与桌面 1280px 布局正常。本机缺少 CGO C 编译器，未启动真实后端；画布复制和电商预填未做真实后端联调。

### 2026-11-27：用户模板与公开投稿审核

- 创作页、画布分享弹窗和电商 Agent 新增“保存为模板”。创作页保存当前模式、提示词、画幅和时长；画布保存时校验项目归属并创建长期公开分享，公开画布内容之后的修改会直接反映到模板且不会重新审核，模板使用时继续复用公开快照复制，不携带作者私有资源；电商保存当前平台、品类、张数和指令。个人模板支持私有和公开，公开投稿进入待审核，审核通过后才出现在公开列表和模板中心；编辑已公开模板会重新进入审核。
- `/templates` 增加“我的模板”，展示私有、审核中、未通过和已公开状态，可继续使用、编辑或删除；审核备注在模板行内显示。后台创作模板列表增加来源、状态和“待审核”筛选，支持通过、拒绝、下架和删除；官方模板仍使用发布/下线开关。个人模板数量上限为 50，不进入首页，不能使用工作台打开方式。
- 定制迁移 125 建立模板表，126 补齐审核备注、审核人和审核时间列。代码入口：`backend/internal/templates/service.go`、`backend/internal/repository/creation_templates.go`、`backend/internal/app/creation_template_bridge.go`、`backend/internal/handler/creation_template.go`、`web/src/services/api/creation-templates.ts`、`web/src/components/creation-templates/save-creation-template-modal.tsx`、`web/src/pages/templates/index.tsx`、`web/src/pages/create/index.tsx`、`web/src/pages/ecommerce/index.tsx`、`web/src/components/canvas/canvas-share-modal.tsx`、`web/src/pages/admin/creation-templates/creation-templates-page.tsx`。
- 验证状态：后端 `go build ./...` 与迁移计划版本测试通过；前端 `bun run build`、`bun run typecheck`、`bun run lint` 通过；已做代码级权限、接口和调用链核对。本机缺少 CGO C 编译器，未运行依赖 SQLite 的后端业务测试，未启动真实后端，也未完成真实浏览器下的画布保存模板、公开投稿审核和跨账号访问验收。

### 2026-11-27：创作首页视觉与输入性能

- 保留“下一幕，你想讲一个怎样的故事？”开场标题和副标题，只移除标题上方短横线，创作输入框上移；移除“创作模板”和“灵感”分区标题，技能推荐移到输入框下方，模板让位到技能之后。
- 首页模板改为两行、可左右滑动的横版小卡，左侧封面、右侧标题和描述；模板新增 `description` 字段，后台与个人模板保存弹窗都可填写，内置模板在启动时只补齐空描述。
- 侧边栏“创作资源”增加“模板”入口；技能行与输入框同宽，“更多技能”靠右对齐，技能胶囊文字提高对比度。
- 暗色主题“开始创作”按钮改用主题主按钮的前景 token，修复浅底白字不可读。
- 创作页将模板栏和灵感大厅从输入框高频更新中隔离，减少输入时的重复渲染；侧边栏滚动测量合并到动画帧，降低菜单切换时的布局读取。
- 代码入口：`web/src/pages/create/index.tsx`、`web/src/pages/create/creation-product.css`、`web/src/pages/create/creation-workspace-empty.tsx`、`web/src/pages/inspirations/index.tsx`、`web/src/components/creation-templates/`、`web/src/components/layout/workspace-sidebar-nav.tsx`、`web/src/lib/workspace-page-title.ts`、`backend/internal/templates/`、`backend/internal/model/models_creation_template.go`、`backend/internal/database/migration_custom.go`。
- 验证状态：前端 `bun run typecheck`、`bun run lint`、`bun run build` 通过；后端 `go build ./...` 与迁移计划版本测试通过。按用户要求本轮只做编译检查，未再截图或做真实页面回归；未提交。

### 2026-11-27：创作模板体验完善

- 创作首页标题区重新留白，标题不再顶住顶栏；技能操作收回到胶囊右侧，模板栏与灵感大厅同宽（1360px 上限），首页模板改为两行横版卡片，可左右滑动浏览全部模板，边缘渐隐、滚动条隐藏，描述箭头只在悬停/键盘聚焦时出现，亮色和暗色悬停阴影改为低对比柔和投影。
- `/templates` 重做为模板库页面：大标题、模板库标签、搜索框、公开模板/我的模板切换与类型筛选，公开模板四列封面网格，空态和“我的模板”行同步调整，行内元信息区分工作台来源为“图片生成/影视创作”。
- 图片生成、影视创作工作台标题区新增“保存模板”，保存当前工具、预设、提示词、模型、画幅、时长和图片/视频参数；“我的模板”打开工作台模板时通过 `?template=` 恢复默认值，不自动发起生成。个人模板此前被禁止的工作台打开方式已开放，后端校验工具存在且类型与领域一致。
- 画布顶栏新增“从模板新建”，弹窗选择画布模板后用现有公开分享复制接口生成新画布并进入，不修改当前画布；团队空间暂不显示该入口。
- 侧边栏与页面标题的“模板”统一改为“创作模板”，六份语言包同步。
- 代码入口：`web/src/pages/create/creation-product.css`、`web/src/components/creation-templates/`、`web/src/pages/templates/`、`web/src/pages/workbench/image-workbench-page.tsx`、`workbench.css`、`web/src/components/canvas/canvas-template-picker.tsx`、`web/src/pages/canvas/canvas-project-top-bar.tsx`、`web/src/pages/canvas/project.tsx`、`backend/internal/templates/service.go`、`backend/internal/handler/openapi.yaml`。
- 验证状态：前端 `bun run typecheck`、`bun run lint`、`bun run build` 通过，后端 `go build ./...` 与本次改动文件 `gofmt -l` 通过；在真实 Vite 页面用受控接口数据截图验证浅色/深色悬停、箭头显隐、模板区可滚动和 1440/390px 布局，模板区与灵感区实测同宽（1182px）。本机缺少 CGO C 编译器，未启动当前源码后端，工作台模板保存/恢复、公开投稿审核和画布模板复制未做真实后端联调；未提交。

### 2026-11-28：创作模板布局收紧

- 创作台删除模板区右上角的「全部模板」链接和独立按钮行，保存模板改为输入区工具条上的书签图标（仅空态显示），模板卡直接紧接技能行；模板区与灵感区之间的分隔线收窄到 1040px 内容宽度并两端渐隐。
- 创作模板页标题从 60px 级缩小到 32px 内、顶部留白从 40–80px 收紧到 24px；画布「从模板新建」弹窗标题同步缩小到 25.6px，头部与网格留白一并收紧。
- 侧栏「创作模板」增加 New 标记，游客会话下同样显示；补齐六份语言包的 `nav.collapsed.templates`，修复收起侧栏时显示原始 key（`nav.colla…`）的问题，收起时显示「模板」短名。
- 代码入口：`web/src/components/creation-templates/creation-template-rail.tsx`、`creation-templates.css`、`web/src/pages/create/index.tsx`、`creation-workspace.tsx`、`web/src/pages/inspirations/inspirations.css`、`web/src/pages/templates/templates.css`、`web/src/components/canvas/canvas-template-picker.css`、`web/src/components/layout/workspace-sidebar-nav.tsx`、六份语言包。
- 验证状态：前端 `bun run typecheck`、`bun run lint`、`bun run build` 通过；真实 Vite 页面截图确认：模板区无标题行和「全部模板」入口、保存图标位于输入区、分隔线宽 1040px 且两端渐隐、收起侧栏显示「模板」、模板中心标题 31.68px 且顶部留白 24px、画布弹窗标题 25.6px、游客会话下侧栏显示「创作模板 New」。未提交。

### 2026-11-28：公开助手动画包缓存头去重

- 仅对 `/api/public/appearance/avatar/` 识别后端缓存头；后端已声明策略时容器 Nginx 不再叠加默认 `no-cache, must-revalidate`，没有声明时仍使用原默认值。公开 MP4 和动作清单沿用后端的一年缓存策略。
- 官方同步时保留该路径限定；个人助手、管理员预览、用户头像、Logo、Live2D、其他 API、HTML 和静态构建文件的规则保持原样，不修改接口或播放器。
- 代码入口为 `nginx.conf`，接口说明同步到 `docs/content/docs/backend/http-api.mdx`。
- 验证状态：按用户要求，最终限定版本只核对代码差异，未继续执行测试；先前临时验证运行时与数据已清理。尚未部署。

### 2026-11-29：用户 IP 只读取指定标头

- 登录日志、HTTP 访问日志、兑换核销、认证和公开接口限流、Turnstile 统一直接读取 `X-Visitor-IP`；缺失保持空值，不从其他转发头或连接地址补全，缺失值共享对应的 IP 限流额度。
- 应用 Nginx 的全部代理入口仅透传该标头，访问日志同样读取该值；部署入口负责提供可信标头。来源安全校验仍使用实际连接对端判断代理和协议，不将其作为用户 IP。官方同步时保留单一来源和无兜底约束。
- 代码入口为 `backend/internal/handler/` 的认证、登录日志、兑换、分享、灵感、方舟回调与访问统计入口，以及 `backend/internal/logging/http.go`、`nginx.conf`；接口合同同步到 `docs/content/docs/backend/http-api.mdx`。
- 验证状态：后端访问日志、登录日志 IPv4/IPv6/缺失标头入库、网站访问统计与来源校验专项通过；Go 格式、差异和更新记录格式检查通过，Nginx 静态核对覆盖 8 个代理入口。本机无 Nginx 可执行程序，未运行 `nginx -t`，未验证线上入口代理、PostgreSQL 或 Redis；本次只上传代码，不发版或部署。

### 2026-11-30：工作台菜单两轮精修

- 统一字体、导航图文与状态反馈，整理New和快捷键占位；选中态减轻描边并取消内高光，分组间距与标题起点统一。账户存储去掉反色图标块和强边框，统一功能、更新日志及主题行，退出登录移到末尾。
- 补齐账户键盘打开后的首焦点和Escape回焦点，日志门户保留独立键盘关闭；主题文字可点击，退出图标消除负外边距。保留既有业务查询、权限和加载语义。
- 本次只上传本聊天可独立成立的修改；个人主页按钮与团队余额排版依赖其它未提交入口改造，保留在工作区，未纳入本次提交。头像缓存、品牌折叠、顶栏精简、模板退场及其它页面和后端变更均不纳入。
- 组合工作区完成构建、lint、24项专项测试及经典明暗/桌面/320与390px窄屏运行检查；拆分提交树单独进行类型、构建和相关专项验证，具体结果随本次交付说明。未新增测试文件、未发版或部署。
