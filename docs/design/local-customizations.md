# 本地定制清单与官方同步约定

本文是本仓库本地定制的维护入口。修改本地功能、合并官方更新、解决共享文件冲突时，先读取本文。保护对象是当前有效的业务行为与用户明确指定的布局，不是整份文件；同一文件中的官方功能、优化、Bug 修复和 UI 更新仍要合并。同步 v1.9.3 时，保留已确认的本地功能、优化和布局，逐项合入官方增量。涉及行为变化的选择以本轮记录为准。版本号或格式变化不能证明功能已被替代。首页继续使用本地 CreationFeatureShowcase、全部专用图片和手机布局。

## 基线与证据

- 官方 v1.9.3 对应 `refs/upstream-tags/v1.9.3`，提交 `87e31a97a4fde7eaab918f2ed74e9df1213cc8e9`。本地起点 `95aff2e82122fdbd11ba8e1ea3297f5d9343c89f`，共同基线 `ff1211f762c9922e5b7ea89e7da69243be1e4c11`。保留私有 `VERSION`、同名私有标签和独立发布流程。隔离工作树只纳入已提交的本地定制。
- 本轮 118 个官方提交，按重命名归类共 1,742 项，含 645 项新增、1,024 项修改、15 项迁移、58 项删除。旧样式 11 项在本地早已移除，40 份旧说明和 6 个无业务调用的旧实现或配套测试随官方退场。私有升级仍使用 `docs/design/dynamic-update.md`。短剧剪辑 13 项移入 `web/src/components/cut/`，记忆与头像 2 项移入 `web/src/components/settings/`，保留配音、批注、换版及按需加载。
- 最终树与官方逐项对照，1,183 项的内容、类型和权限模式完全相同，484 项组合合并，57 项按官方移除（含 11 项本地已不存在的样式）。其余保留本地原样 10 项、保留私有升级文档 1 项、排除已退场功能 7 项。15 个迁移源路径都已移除，没有未解决的合并冲突或类型、权限模式差异。
- 10 项原样保留的路径分为三组。`VERSION` 延续私有发版序列。`backend/go.mod`、`backend/go.sum` 已具备备份依赖，同时保留本地依赖。`backend/internal/app/logical_model_quote.go`、`auth/email_domain_test.go`、`database/schema_test.go`、`hostupdate/manager_ops_test.go`（后 3 项相对 `backend/internal/`）及 `web/src/pages/create/creation-product.css`、`web/src/services/api/appearance.ts`、`wechat.ts` 已包含对应的无用函数清理、验证码合同、备份验证、打包排除和样式清理，并保留本地补充。
- 不恢复已退场的发现广场、外部灵感同步与欢迎页。排除官方的 `app/discover_canvas.go`、`handler/discover_canvas.go`、`handler/discover_canvas_test.go`、`handler/inspiration_feed.go`、`repository/discover.go`、`repository/audit_m052_discover_test.go`（均相对 `backend/internal/`）与 `web/src/pages/admin/settings/components/welcome-setting.tsx`。素材解析的路由测试改用仍在维护的通用测试实例。

- 上轮盘点起点为本地 `cce49bfcb0c9ade4d1300203ca133e7fd1d9b8ae`，共同基线为官方 `a2ecc6a083431886a9b78b5d78dce047fd7c6cc2`。先合入 `v1.9.1` 的 `2437fbb9b7a50f877c99f992bc08621909d9b83e`，再从本地 `f877fa76095130f3da9e3336bf1ba7cbd8b30330` 合入 `v1.9.2` 的 `ff1211f762c9922e5b7ea89e7da69243be1e4c11`。官方标签分别固定为 `refs/tags/upstream-v1.9.1` 与 `refs/tags/upstream-v1.9.2`，不混用私有同名标签或后续 main。
- 第一阶段官方变化共 345 项：90 新增、254 修改、1 重命名；重命名源为 `web/src/lib/canvas/canvas-text-mention.ts`。原工作区未提交内容明确排除，独立工作树完成合并与验证。
- 第一阶段最终树核对：224 项与官方内容、类型和模式完全一致，111 项与有依据的定制、维护修复或测试格式组合合入，9 项明确保留既有界面定制；已退场的 `team-space-switcher.tsx` 继续删除。官方重命名源路径已移除，无未解释的缺失、删除或类型/模式差异。
- 官方 `v1.8.7.1` 实际提交为 `882a1d1a50523fe992831e2b0da69f44b4469835`，`v1.8.7.2` 为 `7da665512f30efeb46fa6f9703aa6472dedadcf1`。官方标签固定在 `refs/upstream-tags/`，不使用本地同名私有发布标签作为官方版本证据。
- 上一轮官方同步两次发布合计 2,989 个变化项（识别重命名：820 修改、587 新增、1,578 删除、4 重命名）；共同基线到目标为 2,813 项（726 修改、506 新增、1,577 删除、4 重命名）。同时复核此前 `882a1d1a → 292dc4d9` 的 223 项，不能仅凭祖先关系认定已保留。
- 上一轮最终树逐项核对：1,184 项与官方文件内容、类型和模式完全一致；227 项为有依据的定制组合、对应测试适配或纯格式差异；1,578 项按官方删除，4 个重命名源路径也已移除。没有缺失的官方目标路径、未解释的保留删除项或类型/模式差异，83 个三方合并冲突均已解决。两份官方新文档仅清理文件末尾多余空行；原文语义保持。
- 相对官方的全仓差异同时包含定制、格式、测试适配和历史遗留，不能把差异路径数量当成功能数量，不能将所有差异默认列为定制。
- 清单依据最终代码、调用方、Git 差异及历史记录交叉核实。`.changes/` 用于发布说明；旧记录不能单独证明某项功能当前仍存在。
- 运行验证与代码核对分开记录。未经运行验证的场景，不写成测试通过；发现未知差异时继续核查，不用“保持本地”代替解释。

## 当前有效的本地内容

世界引擎录制按镜头时间持续送帧，首次启动编码器时保留短镜头的完整画面，取消后释放采集轨道。入口为 `web/src/components/canvas/previs/previs-viewport-capture.ts`，浏览器验证见 `web/scripts/previs-p0-chrome-e2e.mjs`。

本地 UI 回归保护：电商跨市场自动提交等待目标配置及报价，当前／历史轮次保存可切换版本并验证任务归属，普通删除保留未选中版本产物；灵感在服务端完成媒体、精选、收藏筛选后分页；创作历史等待模型目录补回原选择且不覆盖手动操作；参数弹层关闭停止动画；充值目录可见时定期刷新；复制反馈以实际结果为准。世界引擎人物资源加载期间和失败后显示区分体型的简化轮廓并提供重试，保存状态在窄屏可见，时间轴高度可调整。画布打光、文件夹封面及电商示例保留原静态素材。对应入口见下列模块清单及本次追加记录。

路径均相对于仓库根目录。共享文件仅保护表中的行为，允许逐段吸收官方更新。

### 工作区、创作与助手

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 短剧导入、选章与制作路线 | 列表与新建页共用文稿和分镜文件类型。保留单栏文件导入与粘贴切换，支持全页拖放、识别预览与 Ctrl/⌘+Enter。新作品默认关闭异常自动选模和自动润色，草稿沿用已存设置。显式开启角色定妆锁后，暂停单独出片或没有附图名额也检查主角参考图失败。分镜导入的临时读取失败可重试。保留独立的文本格式修复和视频质检，质检失败的同一段最多自动重生成一次，保留原付费结果并检查预算。制作路线标记跟随生成及审阅设置，自定义组合单独说明。按章分集依照已选原始位置连续分组，分集提示、报价和自动预算一致，保留手动预算与草稿上限。窄屏可滚动到选章、参数及开工，长集名保留改名与更多操作。 | `web/src/pages/projects/index.tsx`、`create.tsx`、`drama-shared.tsx`、`drama.css`、`detail.tsx`、`studio/episode-rail.tsx`、`studio/pipeline-board.css` |
| 短剧导演台、改稿与审片 | 初次进入有分镜的片场默认使用导演台，保留流水线和网格偏好。全剧定位到镜，视频和版本归段。改写已有分镜先比较再采用，手写提示词与手选参考受保护。改写中与候选待选期间保护原分镜。精剪换版、拆分与变速时按原素材定位批注和配音。 | `web/src/pages/projects/detail.tsx`、`studio/director-board.tsx`、`studio/episode-rewrite-modal.tsx`、`studio/final-view.tsx`、`web/src/lib/drama/episode-cut.ts`、`backend/internal/app/drama_episode_rewrite.go`、`drama_actions.go`、`backend/internal/repository/repository_drama.go` |
| 短剧编排、版本、连戏、配音及预演 | 编排先预览再保存，原文与分镜分别留稿并保护历史媒体。恢复分镜后分开确认文字和生成范围。连戏核对实际段参考，双帧复核绑定作品和两镜。逐句配音按操作号找回，拆合镜后迁移本机剪辑。配音间的时间轴缩放框跟随主题配色，助手标题显示当前工序。分集搜索保留中文输入法确认保护，剧情段与任务详情复用统一复制反馈。预演草稿可保留、同步或另建。3D 联络表保留来源镜头和原有参考，首尾帧送入画布视频节点。 | `web/src/pages/projects/studio/{shot-arranger,episode-history,continuity-desk,voice-room}.tsx`、`web/src/components/canvas/previs/previs-contact-sheet.tsx`、`backend/internal/app/drama_{arrange,history,voice}.go`、`backend/internal/repository/drama_history.go` |
| 大画布总览与图片加载 | 大项目远景共用一张位图绘制普通图文，缩小时先为新增图文绘制轻量预览，保留节点命中、选区、悬停、编辑、连线和堆叠顺序。原图尺寸自动回填不单独占用撤销步骤。屏内图片优先，手势期间暂缓屏外任务，未被引用的排队请求取消。全选保留完整选区，单选保留编辑节点，拖动多选时按视口补入移近的成员 | `web/src/pages/canvas/canvas-{gesture-render-window,project-world-layers,overview-layer}.tsx`、`web/src/components/canvas/canvas-node{,-media-content}.tsx`、`web/src/lib/canvas/canvas-live-viewport.ts`、`web/src/services/canvas-image-loader.ts` |
| 世界引擎 3D 素材库 | 4,941 个内置模型分为 24 类、84 个主题，其中 60 套为可进入的组合场景。「剧情道具」含 12 个主题的 105 件独立道具，支持按中文名称和常用别称搜索。浏览只加载当前页缩略图，选中后可旋转模型、预览动作并带入场景。内置编号和米制尺寸与 Agent 共用一份目录。Web 镜像在构建时单独存放内置模型库，Nginx 从镜像直接读取 `/previs/library/`，启动时不逐个发布模型和缩略图。普通素材在当前观察中心附近添加，按大小自动聚焦一次。保留原程序化道具、已有模型上传、模型生成和个人素材库。 | `web/src/components/canvas/previs/previs-model-library.tsx`、`web/src/components/canvas/previs/previs-viewport.tsx`、`web/src/lib/canvas/previs/previs-placement.ts`、`web/src/lib/canvas/previs/previs-model-paths.ts`、`web/public/previs/library/`、`Dockerfile`、`nginx.conf`、`docker/canvas-web-entrypoint.sh`、`backend/internal/app/previs_model_library.json`、`cloud_agent_previs_models.go` |
| 世界引擎分镜与掌镜 | 回写构图按镜头成对更新当前帧图片与整段普通预演 MP4，画布连线标明对应关系，保留独立下载、白膜和深度输出。末帧接拍与复制在画布生成独立场景，镜头列表支持真实构图与起中末帧跳转。保留对话机位、构图参考、掌镜轨迹、表面吸附、静态卡片、按需监看与道具预览 | `web/src/pages/canvas/{project.tsx,use-canvas-previs.ts}`、`web/src/components/canvas/previs/`、`web/src/lib/canvas/previs/`、`web/src/lib/canvas/canvas-node-copy.ts`、`web/src/types/previs.ts` |
| 画布编辑与内容保护 | 删除和清空可恢复本地画稿，编辑器独占快捷键与粘贴，生成进度不计入编辑历史。拖放按可见层级命中，上传完成尊重用户的新选择。镜头副本独立，新镜头自动避让，粘贴保留参考顺序，候选图各复制入口一致，拖动副本可加入普通背板 | `web/src/pages/canvas/project.tsx`、`web/src/pages/canvas/use-canvas-{project-lifecycle,keyboard,generation,upload,previs,node-operations,selection-controller}.ts`、`web/src/lib/canvas/canvas-{drawing-storage,node-copy,frame}.ts` |
| 画布放置、复制与撤销 | 无指定位置的新增节点优先在可见空位放置，多文件按拖入顺序和实际尺寸排版。多选工具栏、右键、快捷键和拖动可创建副本，保留内部连线及有效参考，清除任务绑定。生成组遇到连续障碍时保留间距和就近放置规则。批量连接按选择顺序展开背板，子节点保留画布顺序并去重。保留方向键微调、普通连线就近断开、普通背板解散和快速撤销重做 | `web/src/pages/canvas/use-canvas-{history,selection-controller,node-operations,upload,keyboard,connection-controller}.ts`、`web/src/lib/canvas/canvas-{generation-layout,batch-connection,node-copy,frame,shortcuts}.ts`、`web/src/components/canvas/canvas-{connections,context-menu}.tsx`、`web/src/lib/canvas/tool-registry/` |
| 画布编辑与导航 | 节点和背板按帧预览拉伸，松手一次提交，取消恢复。越过拖动阈值后再建立吸附和落框索引，移动对齐按屏幕 5px 吸附、8px 脱离。保留同类锚点索引、预计算选区外框、跨背板移动和多选视口裁剪。12 单位网格吸附默认关闭，按账号记录手动偏好。折叠背板及未展开的批次按可见外框吸附。多页签切换、边缘平移、自动整理、批量删线和小地图共用原画布状态。个人侧栏的导出入口也可选择站内包或完整包，保留加载前后的账号校验。已保存画布的位置和缩放按账号、空间、画布单独记在本机，空草稿仍只留在内存。标题用可取消草稿，搜索支持中文输入、键盘跟随、精确 ID 和匹配总数。移至空白区域后可主动返回内容。批量叠图、折叠背板、列表及搜索优先显示缩略图。普通折叠背板按子节点汇总生成和失败状态，画布顶栏区分本地保存与云端同步结果 | `web/src/stores/canvas/use-canvas-store.ts`、`web/src/pages/canvas/`、`web/src/components/canvas/`、`web/src/lib/canvas/canvas-{node-resize-motion,project-domain,node-search,live-viewport}.ts`、`web/src/components/cached-resource-image.tsx`、`web/src/i18n/messages/areas/canvas{B,C,Page}/` |
| 默认站点品牌 | 首页优先使用服务端提供的站名和 SEO 信息。未配置或无法取得配置时，站点使用“万世映画”和内置彩色图标。后台保存的站名、明暗 Logo 和外框设置仍优先，后续刷新失败保留已生效的配置 | `web/public/logo.webp`、`web/src/stores/use-appearance-store.ts`、`web/src/components/brand/brand-logo.tsx`、`backend/internal/app/appearance.go` |
| 首页与灵感大厅抓取 | 首页和创作页共用规范地址，站点地图仅列首页。允许加载前端资源和游客初始化所需的只读地址。首页 HTML 保留 SSI 注入的后台 SEO 和匿名推荐摘要，品牌图标走 `/brand-icon` 并以 `/logo.webp` 兜底，保留原创作台、灵感懒加载与弹窗，作品不单独提交 | `nginx.conf`、`web/index.html`、`backend/internal/app/public_home.go`、`backend/internal/handler/site_metadata.go`、`web/src/hooks/use-workspace-document-title.ts` |
| 专业工序内置提示词 | 短剧设定按原文依据提取，分集承接悬念，剧本拆镜与原分镜转录分离，段视频按实际首帧与附件编写。商品分析区分策划与证据，列表拆解不补造未见内容。优化器只读选中参考和白名单生成设置，不改变实际提交参数 | `backend/internal/production/{prompts,segment_writer}.go`、`backend/internal/ecommerceagent/{prompts,prompt_builders}.go`、`web/src/lib/plugins/builtin/prompt-optimizer.ts`、`web/src/pages/canvas/list-mode-generator.ts` |
| 云端助手创作行为 | v29 单一主合同：多方案有实质区别、镜头在时长内可拍、跨镜连续、局部改稿保留原作。只用实看证据审片，参考、时序与规格各自表达。专业技能按需读，当前作品新增分集不另建项目。运行提醒不授权写入，试跑和恢复服从服务端审批与回执 | `backend/internal/prompts/agent-system-policy.md`、`agent_policy_test.go`；`docs/content/docs/backend/agent-prompt-policy.mdx` |
| 云端助手执行与交付 | 短剧写入须有当轮实际回执；插话可撤销目标，问卷只在原上下文有效续接，确认单只在原运行的可写画布生成。首条试跑成功回写后才可放行，恢复只处理原任务且尊重节点锁定与绑定，收费重做须重新审批。审批按服务端操作显示短剧、批量表、分镜绑定和外部工具明细，未知操作不推断为连线 | `backend/internal/app/cloud_agent_action_contract.go`、`cloud_agent_pi_coordinator.go`、`cloud_agent_pi_model.go`、`cloud_agent_plan.go`、`cloud_agent_media_batch.go`、`task_media_recovery.go`；`web/src/services/api/agent.ts`、`web/src/lib/canvas/{cloud-agent-events,agent-approval-presentation}.ts`、`web/src/components/canvas/canvas-cloud-agent-{panel,panel-parts,chat-ui}.tsx` |
| 工作台模板字段 | 图像和视频工作台的每个预设可声明文本、多行、单选、多选、数字、开关和素材字段；严格 `{{key}}` 占位符按字段一次替换，素材通过稳定槽位绑定真实资源。后台支持字段编辑和试填预览，前台自动表单、完整提示词预览和自由编辑；系统模型及个人渠道均由服务端校验预设版本、字段和资源，任务保存当时模板及填写快照，重试保持原输入 | `backend/internal/workbench/`、`app/workbench_bridge.go`、`model/models_workbench.go`、定制迁移 148；`web/src/pages/admin/workbench-tools/`、`pages/workbench/`、`lib/workbench-template.ts`、`services/api/workbench.ts` |
| 外部 Agent MCP | 独立 `/api/mcp` Streamable HTTP；主侧栏独立工作区入口 `/mcp`（兼容旧 `/settings?section=mcp` 自动跳转）采用“快速接入 / 已信任连接 / 本地设备 / 审批中心 / 操作记录”。远程默认按客户端安装确认，首次访问专项功能时由用户拒绝、仅允许本次或始终允许。高级设置保留申请上限与手动授权，旧令牌不自动扩权。手动新建默认仅读取画布、技能和素材。四个标签为画布与素材、专项创作、转交与设备、资料与账户，每次显示一组并标出勾选数量。点击已选总数可按组核对所有勾选项，并可直接返回对应分组。权限区沿用工作区控件高度和表单字号，分组计数复用 MCP 页签徽标。指定画布时只显示相关的七项权限。通过带指南 SHA-256 与15分钟一次性凭证的安装提示词自动接入，移除手工客户端配置展示。`wsyh_mcp_` 客户端凭据继承可编辑授权的功能、画布、有效期和IP/CIDR名单，原密钥仅哈希保存；旧 `yc_mcp_` 停用并通过原授权重新安装。权限修订和事务准入防止旧请求越权，IP遵循可信入口X-Visitor-IP约定。外部 Agent 自己规划，保留显式选模、精确试算、独立网站审批、同画布批量准备与逐项幂等提交、失效释放、任务恢复、后台回写及历史回执归档。授权方案和实际工具预览共用发现规则，操作回执显示来源、定位与结算状态。素材库检索与批量引用受账号及画布范围保护。批量修改可只读预览，正式写入校验快照。电商使用独立只读授权，指定画布不开放，分镜按令牌的「读取电商」权限统一只读最近一次成功同步的内容，原有授权同样适用。站内第三方连接可独立测试、按工具变更刷新权限，模板纯展示信息更新保留配置 | `backend/internal/app/mcp_server_*.go`、`mcp-install-guide.md`、`backend/internal/handler/mcp_server*.go`、`backend/internal/repository/mcp_server*.go`、`backend/internal/model/models_mcp_server.go`、`web/src/pages/mcp/`、`web/src/components/layout/workspace-sidebar-nav.tsx` |
| 外部创作与协作 | 侧栏只保留 MCP 接入。远程 HTTP 与已配对的本机连接分别授权，旧设备和配对链接进入「本地设备」。创作连接器提供本机 stdio 和设备执行，站内第三方连接独立。账号与余额、短剧、复刻、数字人、画布转交、设备共 11 项可选授权。限定画布不开放账号级工具，旧授权不自动扩大。审批中心的「创作与协作」页 `/mcp?tab=works` 审核费用和使用权，按来源、客户端、业务版本和幂等键关联回执。复刻分析与制作分别批准，数字人保留原档案、音色与分段制作，后台按版本写回。外部短剧另设每次批准的开销上限。文件选择和下载在网页进行，设备派发保留本机权限判断 | `backend/internal/app/mcp_work*.go`、`mcp_server_*.go`、`bridge*.go`、`drama_actions.go`、`drama_billing.go`、`backend/internal/repository/mcp_work*.go`、`web/src/pages/mcp/`、`web/src/hooks/use-creative-record.ts`、`yingce-bridge/internal/localmcp/` |
| 电商影棚创作技能 | 商品图和视频脚本由后台从启用的电商技能目录自动匹配。保留管理员安装、启停和长手册选读。旧项目中的手选配置不参与新任务，历史作品与在途任务保留原快照。 | `backend/internal/app/ecommerce_managed_skills.go`、`backend/internal/app/ecommerce_skill_budget.go`、`backend/internal/app/ecommerce_skill_context.go` |
| 电商行业字典与视觉参考 | Shopify 采用稳定版中英文单一索引，按分类 ID 维护，属性只作核对提示。本地扩展词库保留 49,686 个历史细分类的中英文名称，搜索和识别映射到稳定版上级分类，保留商品原名，明确指定的分类优先。升级仅清理核实过的撤回版原始分类、失效礼品卡方法和重复英文副本，保护人工编辑、审核与来源状态。GS1、Google Merchant、抖音资料按适用市场和图型进入商品图策划 | `backend/internal/ecommercecatalog/`、`ecommerceknowledge/`、`ecommerceagent/platform_knowledge.json`、`app/ecommerce_industry_taxonomy.go`、`app/ecommerce_knowledge*.go`、`app/ecommerce_creative_context.go`、`app/ecommerce_agent_workbench.go`、`repository/ecommerce_knowledge.go` |
| 电商长手册选读 | 后台安装和个人技能读取保留文本与压缩包资源保护。商品图策划按实际模型剩余容量读取匹配技能，优先保留商品资料与输出要求。内容过长时按任务就地选读相关章节，保留来源、选读提示和任务快照 | `backend/internal/app/ecommerce_skill_budget.go`、`ecommerce_skill_install.go`、`ecommerce_agent_workbench.go`、`task_creation.go`、`backend/internal/skills/skill_context_excerpt.go`、`web/src/pages/ecommerce/skill-selection.tsx` |
| 内置资料同步写入 | 技能正文版本、基本信息和包统计分别限定写入列，版本提交核对来源身份、原版本/内容哈希及管理员正文标记，明确的作者信息与正文同事务保存；内置展示更新实时检查管理员信息标记。首次升级和历史新正文旧封面状态都能一次启动补齐，不复活已删除技能。电商内置知识新版同时更新来源链接/提交/许可；相同版本仅修复可证实的旧提交遗漏，人工正文、审核、停用与未知同版差异保留 | `backend/internal/skills/`、`backend/internal/repository/skill_packages.go`、`builtin_skills.go`、`skills.go`、`ecommerce_knowledge.go`、`backend/internal/app/ecommerce_knowledge_bootstrap.go` |
| 首页资源按需加载 | 正常脚本和样式加载不额外 fetch，仅失败时探测与恢复；保留缺失版本恢复和手动重载入口。文案按当前语言及中文兜底加载，业务入口等语言就绪再执行；控件语言、日期库和共享语言数据独立分包，不能反向拉起应用。`RequireFeature` 直接调用轻量 `getFeatureAvailability` 而不静态引入 `user-session.ts`，避免将画布与富文本依赖拉入首屏启动包；路由层按需懒加载 `AuthScene`、`StudioOpening`、`CanvasRefreshShell`，工作区壳层延后首次触发再挂载 `WorkspaceWalletModal`（顶栏积分胶囊悬停/聚焦预取），创作首页轮播仅首张海报立即加载、其余空闲预热。经典皮肤不加载可选主题及字体，异步主题登记通知组件并重新应用当前画布配色；站点主题、个人助手偏好和语言切换刷新行为保持。首页仅保留已有的当前路由和导航意图预取 | `web/src/lib/module-preload.ts`、`web/build/resilient-preload.ts`、`web/src/main.tsx`、`web/src/router.tsx`、`web/src/components/auth/require-feature.tsx`、`web/src/components/layout/app-top-nav.tsx`、`workspace-top-bar.tsx`、`web/src/pages/create/creation-feature-showcase.tsx`、`web/src/i18n/`、`web/src/themes/`、`web/src/components/layout/app-providers.tsx`、`web/vite.config.ts` |
| 创作台与画布首次打开 | 基础资源与语言包并行下载，语言就绪后才启动应用。登录后直达电商、素材库、工作区项目等个人页面时，会话恢复和目标模块加载并行进行，仍按原权限与用户范围挂载。弱网、省流及离线时跳过推测性页面、节点面板预取和海报预热。工作区入口与同步逻辑保持常驻，历史消息、助手聊天、视频播放、世界引擎和工具弹窗按内容或操作加载，按功能拆分样式。灵感封面按视口加载；长会话一次建立镜号索引，远处的历史正文延后排版。画布按节点语义和连线复用资源输入索引。仅同轮、同账号、同会话的本地恢复读取可复用 | `web/build/startup-chunks.ts`、`web/src/lib/workspace-route-modules.ts`、`web/src/components/auth/auth-session-hydrator.tsx`、`web/src/components/ui/lazy-surface.tsx`、`web/src/pages/create/`、`web/src/pages/inspirations/`、`web/src/pages/canvas/`、`web/src/lib/canvas/canvas-resource-references.ts`、`web/src/components/canvas/canvas-node-generation.ts`、`web/src/components/canvas/canvas-cloud-agent-panel.tsx`、`web/src/lib/user-session.ts`、`web/src/lib/localforage-storage.ts`、`web/src/services/user-data-sync.ts` |
| 电商复刻与短剧审阅 | 复刻摘要使用浅底分组，短剧连续性卡片用四周细边框和选中底色，分集改写对白使用浅底块。三处均保留原有内容和操作。 | `web/src/pages/ecommerce/remake.css`、`web/src/pages/projects/studio/{continuity-desk.css,episode-rewrite-modal.tsx}` |
| 首页、灵感与加载的现行外观（优先于本表同名旧描述） | 与相邻行的外观描述冲突时一律以本行为准。顶部常驻通知取消循环扫光、漂浮贴纸动画、呼吸光环与荧光按钮，非节日 `classic`/`commerce` 桌面 44px 高、默认 14px 标题，节日 `holiday` 保持 40px 高、默认 12px 标题与原有装饰，后台预览与默认字号说明随模板分组联动，`<=639px` 隐藏装饰与徽标、`<=419px` 非节日隐藏装饰性标签优先两行标题与右上控制。浅色侧栏选中项采用浅靛蓝底、左侧 3px 短指示线、深色 600 字重与品牌图标（深色保持清晰，折叠隐藏指示线）；侧栏电商影棚显示与首页同色的琥珀色 `Hot`，短剧工坊、数字人和 MCP 接入显示蓝色 `New`，折叠时隐藏标签。个人侧栏未登录时也显示数字人和 MCP 接入，点击后需登录，签到卡改为中性表面与正文色数字；右上积分去掉胶囊外壳、背景、边框与阴影，仅留 18px 暖金星标与余额；默认 `person` 头像为四色圆底纯白昵称首字（无有效首字回退实心剪影，字号随直径自适应），顶栏 28px、账户卡圆形。浅色空态创作首页采用淡蓝灰底（`--creation-home-bg`）衬托白色输入区，默认标题仅「怎样的故事」恢复明暗主题各自的紫蓝青渐变，问号随正文，保留去掉顶部双色环境光的布局，保持 980px 启动台/技能栏与 1304px 四列对齐（展示区与灵感广场），点阵按容器宽度限宽防溢出并在输入聚焦/草稿/附件/弹层打开时与顶部公告轮播同步暂停；生成/画布页签恢复中性文字与轻渐变激活表面；精选海报取消 5.5s 自动轮播改为手动切换，右侧 6 卡局部恢复短剧工坊（`cinema` 淡蓝 + New）、自由画布（`emerald` 青绿）、电商影棚（`amber` 琥珀 + Hot）、商品视频（Hot）与其余中性色调；推荐技能每组最多 6 项全渲染左右横滑（有溢出侧轻渐隐，换组仅总数 >6 出现并回起点），胶囊取消限宽不省略，左侧固定 16px 图标槽按分类显示场记板/购物袋/调色盘/扩音器/拼图（异常标签回退），选中原位切换 `Check` 不跳动，输入底栏一体化并带图片张数单位。灵感广场桌面端页签组、媒体筛选、搜索与发布统一为 28px 高，分类按钮 24px 高，行距 8px，保留蓝靛选中态，窄屏页签隐藏图标紧凑排布、搜索与发布同排，卡片作者行紧跟标题 6px、隐藏空值/“未分类”角标并区分暂无封面与加载失败的低饱和占位，加载展示 16:9 骨架。前台统一「短剧工坊 / 电商影棚 / 素材库 / 创作历史 / 灵感广场」文案；短剧工坊、画布与素材库加载沿用各自网格与实卡比例骨架（16:10 / 4:3 / 4:3，reduced-motion 停 pulse），短剧首次加载/失败保留页头操作且不误报 0 部，素材库无缓存失败仅留一处明确失败与重试；默认悬浮助手收敛为 64px（内部球 50px）与克制静止阴影，短剧制作台仍只保留顶栏助手入口 | `web/src/components/layout/banner-announcement*`、`web/src/lib/announcements/banner-title.ts`、`web/src/pages/admin/components/banner-title-editor.tsx`、`admin-banner-announcements-panel.tsx`、`web/src/components/layout/{user-avatar,workspace-account-menu,workspace-sidebar-nav,workspace-top-bar-extension,workspace-state}.tsx`、`web/src/lib/default-user-avatars.ts`、`web/src/styles/{globals,workspace-product}.css`、`web/src/pages/create/{index,creation-workspace,creation-workspace-empty,creation-feature-showcase}.tsx`、`web/src/pages/create/{creation-product,creation-entry,creation-feature-showcase}.css`、`web/src/pages/inspirations/{index,inspiration-cover,inspiration-editor-modal}.tsx`、`web/src/pages/inspirations/inspirations.css`、`web/src/pages/ecommerce/`、`web/src/pages/{projects,canvas,assets}/index.tsx`、`web/src/components/canvas/{canvas-agent-launcher.tsx,canvas-cloud-agent.css}` |
| 常驻通知外观与时间 | 内容分类和视觉分开；二十三套外观按常规与科技、尊享与大促、全年佳节限定三组划分，包括蓝青极光、深海鎏金、暖金日落、节庆朱红、极简石墨、夜紫烟花、电影首映、银蓝冬日、奶油花笺、黑金礼遇、星云幻彩、赛博霓虹、流光香槟、翡翠流萤、炽焰狂欢、新春赤金、元宵花灯、春樱漫舞、端午苍翠、七夕星鹊、中秋月华、盛世华诞、岁末狂欢，各配双层景深矢量纹样、柔光流光掠影与呼吸光环主题图标，内置佳节表情素材组，可自定义纯色／渐变、文字和强调色；标题编辑器根据当前所选模板或自定义底色动态提供双端点对比度 ≥ 4.5:1 的「推荐文字配色」一键快捷胶囊与色板预设；后台编辑弹窗顶部固定展示实时预览，并提供「打开积分充值 / 打开存储扩容 / 立即签到领积分 / 兑换码中心」快捷动作预设，前台点击直接唤起工作台充值弹窗或执行每日签到。模板缩略图、前后台共用渲染，倒计时排最前，其后为主题图标、小标签、标题、行动入口，手机窄屏（`< 640px`）自动收敛为右上紧凑控制组＋左侧两行内标题与紧凑倒计时/行动胶囊同排布局；倒计时除单阶段距开始／距结束外，支持 `auto`（单次双阶段：开始前显示距开始、到点自动切为距结束）与定制迁移140新增的 `weekly`（按北京时间每周指定星期及时段循环，活动预热期显示距开始、进行期自动切换为距结束，支持相邻全天合并计时）。服务端时钟及最近边界控制刷新，结束型归零撤下；多条6秒切换，控件仅前后、位置和关闭，无暂停／播放按钮；悬停／焦点／隐藏页暂停，reduced-motion关闭自动切换与背景流光。保持用户及feed关闭记录，当前公告按ID保留，排序和启停完整往返。定制137映射原类型外观，新增模板复用现有字段，不发布新活动 | `web/src/components/layout/banner-announcement*`、`web/src/lib/announcements/banner-notice.ts`、`web/src/pages/admin/components/admin-banner-announcements-panel.tsx`、`banner-title-editor.tsx`、`backend/internal/app/announcement.go`、`backend/internal/repository/announcement.go`、`backend/internal/database/migration_custom.go` |
| 工作区布局与背景 | 移除前台普通工作区顶部旧青色点阵（`WorkspacePointerField` 已删除），并**禁用官方 `studioAurora`（`.creation-aurora-backdrop` 左蓝右粉四色光球、`.is-studio-aurora` 及各页面针对 Aurora 的半透明 `backdrop-filter` 毛玻璃覆盖）**；除画布编辑器 `/canvas/:id` 和运营后台 `/admin` 外，全部用户工作区路由（含 `/settings`、`/ecommerce`、`/canvas`、`/projects`、`/projects/new`、`/referral`、`/tasks`、`/plugins`、`/plugins/eagle`、`/mcp`、`/teams`、`/discover` 等）统一与创作台一致采用无圆角外框的全幅贴边平铺舞台：微冷深空黑曜石／云母瓷白侧栏底（`--user-shell-bg`）+ 主内容区无外边距、无圆角和阴影，沿用 `--user-page-bg`，明暗模式均不叠加顶部蓝绿色光晕。经典皮肤下创作台首页与数字人页共用普通页面底色，电商影棚菜单、商品资料和创作方式栏透出页面底色。保留 `--user-surface` / `1px solid var(--user-border)` 实色卡片表面；推广中心与 MCP 接入采用 `studio-collection-page` 统一版心与 `--user-*` 卡片；创作首页启动台、短剧空态引导卡及个人设置身份名片右翼保留弹性磁吸点阵 `MagnetDotField`（遵循 `prefers-reduced-motion`）。合并官方更新时严禁重新引入 `studioAurora` 左蓝右粉背景、`.studio-band` 半透明毛玻璃框或 `.app-workspace-stage` 外层悬浮圆角卡片框 | `web/src/components/layout/app-top-nav.tsx`、`web/src/styles/workspace-product.css`、`web/src/styles/globals.css`、`web/src/themes/longying-ink/shell.css`、`web/src/components/ui/product/magnet-dot-field.tsx`、`web/src/pages/create/creation-product.css`、`web/src/pages/digital-human/studio.css`、`artwork-gallery-shell.css`、`web/src/pages/workbench/workbench.css`、`web/src/pages/ecommerce/composer.css`、`output-gallery.css`、`web/src/pages/projects/drama.css`、`web/src/pages/referral/index.tsx`、`referral-page.css`、`web/src/pages/tasks/tasks-page.css`、`web/src/pages/plugins/plugins.css`、`eagle.css`、`web/src/pages/teams/teams.css` |
| 创作首页布局 | 创作台不显示素材解析快捷卡片，保留侧栏「解析与复刻」。个人创作首页保留生成/画布页签、桌面32px标题（手机窄屏流体收拢为20–26px并留出两侧呼吸边距）、980px内容宽，标题高亮词采用紫蓝青多段棱镜渐变，底部承托弹性磁吸点阵 `MagnetDotField`，精简多余副标题与技能空态引导提示，删除未使用的空态横幅与静态精选列表组件。生成区保留 `Agent 模式`（内部协议类型仍为 `text`，使用 `Bot` 图标，选择器展示“选择 Agent 模型”）、图片模式、视频模式、音频模式和 3D 模型模式；首次进入（无已有对话且未保存模式选择）默认 `Agent 模式`（`text`）与对应 Agent 模型，已有对话打开或刷新时优先按 URL `?conversation=` 或最近有消息对话恢复该对话的最后使用模式与兼容模型，空对话或已手动切换模式/模型后刷新保留用户已选模式（`useCreationPreferencesStore.preferences.mode`）及对应模型与图像/视频/音频/模型参数偏好，不被强制重置回 Agent 模式。旧专用结构化 Agent 执行流、关联项目及专用协议维持退场。无附件时左下双层拍立得叠卡（悬停展开扶正并点亮强调色）、右上文字，有附件时上方紧凑缩略图、下方文字；技能与 `@` 引用直接在输入编辑器内键入 `@` 或点选下方推荐胶囊触发，移除输入工具栏冗余的「技能」弹窗按钮与独立 `@` 按钮（`creation-skill-picker.tsx` 已删除）。生成/画布采用圆角胶囊轨道与珠光母贝微光激活块，去除四角十字取景线。输入表面18px圆角、纯净实色底面（无内部极光模糊色斑）与聚焦蓝紫光环，写作区和工具条左右统一20px、手机12px；用户提示词复制按钮采用 `Copy → Check` 弹簧旋转形变动效。首页工具条将模式/模型/参数与语音/优化/清空分组，流式和思考等级收进 Agent 参数弹层并显示当前摘要，忙碌时禁用，键盘打开和Escape回焦点；对话态与画布入口沿用原工具顺序。技能推荐继续横向滚动（手机端胶囊占满首行带右侧渐隐、「换一组/更多技能」右对齐不截断胶囊），32px微光胶囊、名称使用不透明正文色，辅助信息保持弱层级，悬停/键盘聚焦弹出媒体预览卡（直接使用 `/skills/added` 返回的 `showcaseMedia` 类型与访问地址，不再请求详情或维护专用媒体缓存，无媒体显示现有默认封面，顶部 16:10 展示封面照片或静音循环视频，下方标题、两行简介与右下 `简介 >` 详情入口，遵循 `prefers-reduced-motion`）；“换一组/更多技能”深色采用纯白、浅色采用不透明正文色；分类横向滚动不变。技能胶囊行下方、灵感大厅上方展示 1200px 宽「左 5 图精选轮播 + 右 2×3 创意工作台矩阵」Bento 区（`CreationFeatureShowcase`）：左栏 16:9 无字海报叠加左下角标题副标题，支持 5.5s 自动轮播（悬停/焦点/隐藏页/reduced-motion 暂停）与右下角磨砂左右切换按钮（无重复圆点条），按功能开关映射短剧 `/projects`、自由画布 `/canvas`、电商 `/ecommerce`（未开启回退图片模式引导）、技能库 `/skills`、素材库 `/assets` 且未登录优先拉起登录弹窗保留草稿；右栏 6 张横向胶囊卡配 `104×68px` 真图微缩封面与徽标（手机窄屏双行横向吸附滑动并预留右侧安全余量避让助手悬浮球），按功能开关进入对应工作台或回填切换上方创作模式，悬停预取路由。画布入口展示新建和最多3个普通画布，不足3个补教程，教程/全部链接居中；紧凑输入首次聚焦展开后保持，模型/素材弹层不触发收起。新标签交接保留选中模型与技能，将参考保存为真实节点后发送，原文显示与节点引用分离，重试不重建。12步教程使用暗遮罩和可操作目标高亮，跟随画布变换及门户菜单，支持暂停/返回/跳过；教学进度v2，旧6步进度重新开始但练习节点保留。团队入口保持原范围 | `web/src/pages/create/`、`web/src/stores/use-creation-preferences-store.ts`、`web/src/assets/create-showcase/`、`components/creation-mode-menu.tsx`、`components/model-picker.tsx`、`components/canvas/canvas-onboarding.tsx`、`lib/canvas/canvas-onboarding.ts`、`services/canvas-agent-launch.ts` |
| 顶部、加载与主侧栏 | 采用微冷色温侧栏底 + 桌面端无边框透明侧栏 + 与创作台一致的全幅贴边平铺主舞台架构（无外层悬浮圆角卡片框）；移动端（`< 1024px`）侧栏切换为独立 `fixed` 全高实色抽屉层（`z-index: var(--z-drawer)`，适配亮暗主题及水墨/仙观皮肤实底、安全区内边距与右侧柔和投影，展开时隐藏底层顶栏菜单触发钮防重叠穿模）。首屏、会话初始化与路由切换移除全屏品牌遮罩和提示字（如“正在打开创作空间”“加载较慢，仍在继续…”），统一为静默顶边流光细线，仅在离线或入口脚本加载失败时展示恢复卡片与版本自动恢复。侧栏与全局快捷键移除菜单搜索入口及命令面板（`workspace-command-palette.tsx` 已删除）；当前入口分组、顺序、名称、右对齐蓝紫微光 New 胶囊保持；桌面侧栏232px宽、菜单34px高与8px圆角，选中项采用珠光滑动胶囊与左侧渐变激光短竖条，激活图标同步着色；签到卡改为鎏金翡翠微光自适应表面，不再在深色模式下硬编码白底。顶栏无色底、边框或背景模糊且不显示面包屑，创作首页按钮浮在顶部背景之上；左上统一 Logo＋网站标题，移除该处个人/团队切换，桌面收起后仅点击 Logo 展开并保留键盘焦点，展开态保留收起按钮；右上操作区仅保留暖金微光积分胶囊、语言、阻尼钟摆动效公告铃铛和账户菜单；工作区积分入口使用20px暖金渐变四角星与余额，不显示单位文字；可见最多2位、title/ARIA最多6位，个人/团队来源、负值、未知值及钱包行为保持；简体中文入口使用「短剧工坊」和「电商影棚」，保留移动端菜单；侧栏“公司与团队”移至头像菜单，作为“团队创作”位于推广中心上方 | `web/index.html`、`web/src/components/ui/aceternity/full-screen-loader.tsx`、`web/src/components/layout/workspace-sidebar-nav.tsx`、`workspace-top-bar.tsx`、`system-announcement-center.tsx`、`app-top-nav.tsx`、`web/src/styles/workspace-product.css`、`web/src/styles/globals.css` |
| 积分标识 | 积分中心「可用积分」「充值记录」「积分套餐」、后台导航「积分运营」和团队「我的可用额度」的四角星跟随同组图标颜色。工作区与画布顶栏、充值明细、生成报价、模型价格、任务及其他积分标识保留暖金渐变。各皮肤保留相同轮廓，明暗模式切换配色。图标不替代余额文字和操作名称 | `web/src/components/ui/credit-star.tsx`、`web/src/constant/credits.tsx`、`web/src/styles/globals.css` |
| 顶栏积分来源 | 个人空间始终使用钱包的通用、图片和视频可用积分合计，不受团队功能开关影响；团队空间仅使用当前成员的团队额度。加载时显示未知状态，保留零值、负值及原有显示精度；空间划拨接口的通用积分含义保持 | `web/src/components/layout/workspace-top-bar.tsx`、`web/src/hooks/use-wallet-balance.ts` |
| 画布列表 | 保留搜索、项目筛选、排序和重置，不显示单独的「创作历史」按钮和抽屉。保留全局创作历史与编辑器内的生成历史。 | `web/src/pages/canvas/index.tsx` |
| 侧栏创作/画布历史 | 置顶、单击铅笔改名、导出、删除和状态挂载，移除侧栏历史搜索输入框，文本类记录使用 `Bot`（Agent）图标；保留游客/团队入口条件及紧凑列表，不恢复官方抽屉、日期分组、摘要和逐条时间标签 | `web/src/components/layout/workspace-sidebar-history.tsx`、`workspace-sidebar-history.css`、`workspace-sidebar-extension.tsx`、`web/src/hooks/use-creation-sidebar-history.ts`、`use-sidebar-canvas-actions.ts` |
| 创作台最近画布封面 | 优先选取可预览的图片，包括导入图和同款图。单图按比例铺满，多图沿用原拼图。没有可用图片时保留原有节点、视频和空画布预览。 | `backend/internal/canvas/user_data_page.go`、`web/src/components/canvas/canvas-project-card.tsx` |
| 历史同步展示 | 后台跨设备同步、账号隔离、冲突备份与串行持久化继续执行；创作页面不显示同步状态、查看历史副本及历史读取失败文案，读取不可用时保留重试；最近画布和技能读取错误同样只保留重试操作。上传与生成写操作仍反馈实际结果 | `web/src/services/creation-conversation-history.ts`、`creation-history-sync.ts`、`web/src/pages/create/` |
| 账户和签到 | 头像菜单保留40px头像、14px/600昵称、邮箱及用户组徽章，“个人设置”（原“个人主页”）为轻文字按钮，悬停出现浅底并进入个人设置页；问题反馈复用原弹窗并在账户浮层外挂载。“团队创作”位于推广中心上方，按真实空间显示名称及完整可用余额，空间名可省略、余额可换行但不截断或降低精度，读取失败不显示为零，遵循团队与积分开关。存储改为无强描边的信息行，保留HardDrive线性图标、已用/总量、管理空间及加载/重试/容量状态，已用值突出、总额辅助，不恢复积分块或独立容量卡。操作与更新日志、深色模式统一36px行高/16px图标/12px间距/13px文字；触控主行44px，主题整行可切换。退出登录固定最后，未悬停默认即为错误红色（文字与图标同色），悬停与键盘焦点叠加柔红底色并保留loading。账户菜单支持键盘打开进入首个链接、Escape返回头像，日志门户的Escape由弹窗自身处理。侧栏独立容量块继续移除；签到保留“每日积分”文案，小额奖励最多六位小数 | `web/src/components/layout/workspace-account-card.tsx`、`workspace-account-card.css`、`workspace-account-menu.tsx`、`workspace-sidebar-checkin.tsx`、`web/src/lib/sidebar-checkin.ts`、`web/src/lib/workspace-routes.ts` |
| 页内头像复用 | 自上传头像按当前账号与完整头像版本 URL 合并请求并共享一份已解码 Blob URL；顶栏、账户弹窗和设置页复用，不写入 localStorage 或 IndexedDB。退出、账号/头像版本/默认模式变化或会话失效时取消在途请求并回收旧对象 URL；第三方头像保留原图片展示方式 | `web/src/components/layout/user-avatar.tsx`、`web/src/services/user-avatar-cache.ts` |
| 助手形象和面板 | 短剧制作台保留顶栏助手入口，顶栏、总览、镜头讨论和工作区输入提示中的助手名称跟随后台配置。Lumi 头像；桌面画布首次打开默认停靠、面板默认宽度 530px，已有停靠与浮动偏好优先；桌面各页面沿用形象高度设置，窄屏另限高；保留当前折叠按钮，不恢复官方非画布桌面 120px 高度限制 | `web/src/assets/lumi-avatar.webp`、`web/src/components/canvas/canvas-agent-welcome.tsx`、`canvas-cloud-agent-panel-parts.tsx`、`canvas-cloud-agent.css`、`agent-launcher-position.ts`、`web/src/lib/canvas/agent-panel-layout.ts` |
| 主题切换动画与默认亮色 | 明转暗从按钮展开，暗转明沿用从左下向右上的圆形动画；未保存主题选择时默认亮色（白色 `light`），已保存选择优先 | `web/src/components/ui/animated-theme-toggler.tsx`、`web/src/stores/use-theme-store.ts`、`web/index.html` |
| 工作台画廊和工具示例 | 本地统一画廊外壳、工具示例、媒体预览及进行中和失败批次数。视频优先显示封面，悬停时加载播放器，无封面时仅近处预读。标签页隐藏时暂停列表轮询，返回后刷新，未变化的批次复用原卡片 | `web/src/components/ui/product/artwork-gallery-shell.tsx`、`artwork-gallery-shell.css`、`web/src/pages/workbench/{image-workbench-page,workbench-gallery}.tsx`、`workbench-composer.tsx`、`workbench.css` |
| 电商商品档案与图片 | 新建时可添加商品图、填写资料或继续最近项目。新建和创作均支持本地上传或从素材库多选，保留拖入与粘贴。商品图与风格排版、详情长图参考分开管理。商品图片与视频共用导航、工作区边距和侧栏宽度。桌面创作左侧展示商品资料、大图与横向缩略图，右侧依次编辑本轮清单、需求和生成设置，费用与操作放在面板底部。组合清单按行调整比例、数量和分组要求。图片新建页和方案区居中，最大宽度分别为 1000px 和 1440px。创作、方案、作品按同一商品切换，桌面可收起整个创作侧栏，窄屏单列滚动。面板内的生成设置始终展开，点击“更多设置”可直接定位。图片和分镜共用商品资料。统一模特可从内置库选择或上传，维护主辅关系，与商品图分开管理。本轮需求独立编辑。继续制作按偏好沿用风格、模特和上轮文字。主图、套图、详情页可分组制作，套图默认包含主图，各待制作位置可复用同项目同商品已采用的历史作品。商品素材可留作备用，普通方案可逐张选用本轮商品图。智能创作默认只策划，另可付费推荐视觉方向。选择、改写风格不自动提交，确认时区分先看方案与授权策划并出图。精准出图沿用直接生成。新方案默认勾选全部待生成项，清空后禁止提交，试做任意一张占本轮一个名额，余图手动确认。可把已保存的样稿用于指定分组或整套，参考容量不足提示改用描述。配文保存与参考原图改画面、重新设计分开，可框选或涂抹标注修改区域，批量改稿只处理明确勾选的版本，改稿先对比再采用。普通详情页可连续预览、增减与调整屏序。历史轮次按当时商品资料核对。恢复时区分空项目与损坏内容，本机无效图片清单不得覆盖有效记录，历史卡片仍可显示商品封面。新建单图 1 张，整套和详情预设为 8 张、9 屏，需求建议确认后生效。补充商品图默认追加。人物、无字和商品事实约束贯穿策划与出图，未核实卖点可补充或排除。英文否定资料不能作为肯定依据，转折后的说明独立核实。长图识屏及数量、费用变化后由用户确认。生成按方案勾选，已入库作品按任务版本勾选，默认交付仅本轮。可只看已选和整套预览，交付清单支持组内排序和移除，拼接与分组 ZIP 共用清单。列表状态、作品版本和下载资源均按当前账号批量查询，复用作品仍须核对项目和保存结果，打包时逐项复核 | `web/src/pages/ecommerce/`、`web/src/services/api/ecommerce.ts`、`web/src/services/ecommerce-session.ts`、`backend/internal/app/ecommerce.go`、`backend/internal/app/ecommerce_{rounds,download,agent_workbench,claim_guard}.go`、`backend/internal/repository/ecommerce.go` |
| 电商图片工具与作品 | `/ecommerce` 商品图片保留创作、方案与交付，图片工具复用项目、商品主图和工作台，作品可看本商品与全部历史。先恢复当前商品和本轮，历史分批补入。指定作品的链接保留历史定位，过期回包不能覆盖其他商品。商品图可作参考或视频首帧。图片与视频均优先展示商品工具，支持搜索全部已启用工具。图片工具和视频自由创作的上传与素材库按钮共用默认样式，数字人造型在视频素材下方独立分组。独立入口撤下，旧链接转到对应页内视图，保留工具、预设与参考图。 | `web/src/router.tsx`、`web/src/pages/ecommerce/index.tsx`、`web/src/pages/workbench/`、`backend/internal/app/agent_workspace_pages.json`、`workbench_bridge.go` |
| 解析与复刻 | 个人侧栏展开时「解析与复刻」显示 Hot，统一承接 `/remake` 与 `/toolbox/media-parse`。启用解析时提供分享链接，本地上传、素材库和文案不依赖解析服务。选定图像、封面、视频或实况后才导入个人资源，存入素材库需单独操作。文案和字幕可直接交给文本分析。先准备证据与分析报价，确认分析后可直接导出，制作同款另行报价确认。网页与 MCP 从 `backend/internal/prompts/remake_rules.json` 按分析项和实际参考素材选择通用规则，逐镜区分画面、字幕和声音依据。电商视频复用后台拆镜，画布保留快捷入口。原稿、改编稿和制作记录分开。保留完整时间范围、首中尾帧、可编辑分镜、数字人及替换素材、逐项试做和批量，保留画布图片反推及视频复刻。后台按用户、视频和分析配置缓存分镜证据。 | `web/src/pages/remake/`、`web/src/pages/workbench/media-parse*`、`web/src/lib/remake/`、`web/src/pages/canvas/use-{canvas-remake-analysis,remake-import}.ts`、`backend/internal/app/remake_media*`、`backend/internal/app/creative_library.go` |
| 电商与数字人长视频 | 商品视频创作、分镜与数字人视频共用时长规划、连续续拍、智能衔接和独立分镜。成片含续拍原片最长 120 秒，每批实际生成的模型档位总时长也不超过 120 秒。支持后台进度、暂停、按段重新核价、失败恢复及可选成片。只有系统视频模型参与托管，保留原单段流程和收费规则。 | `web/src/components/video-series.tsx`、`web/src/lib/video-series.ts`、`web/src/services/api/video-series.ts`、`web/src/pages/{digital-human,ecommerce,workbench}/`、`backend/internal/app/video_series*.go`、`backend/internal/{handler,model,repository}/video_series.go` |
| 数字人档案与创作 | 个人侧栏展开时「数字人」显示 New。个人空间 `/digital-human` 独立管理人物、造型、声线、动作与表演偏好，可从角色库导入。支持静默动作、自由表演、形象图、台词、旁白、音频参考和分段制作。网页和 MCP 使用 `backend/internal/prompts/persona_rules.json` 的人物与表演规则。台词转配音保留视频参数，数字人长视频可拆分动作并保存续拍设定。页面沿用工作区版心和边距。视频、图片、配音使用创作台的分组模型选择器，按系列与渠道浏览规格、价格、能力标签和近期调用状态。生成工具栏按模型能力显示画幅与清晰度、每段时长和设为档案默认入口。托管渠道按模型读取系统音色与本人的有效音色档案，重试前校验，旧值不可用时提示重新选择。非托管模型保留授权音色 ID。结果可在本地合成、混音并导出字幕。历史记录使用当次快照。画布、智能复刻、电商均可选择已保存的形象，模型能力和授权约束按实际输入检查。 | `web/src/pages/digital-human/`、`web/src/lib/digital-human/`、`web/src/components/digital-human/`、`web/src/components/model-picker.tsx`、`web/src/components/video-parameter-fields.tsx`、`web/src/services/api/creative-library.ts`、`backend/internal/{handler,app,repository,model}/creative_library.go` |
| 电商参考创作 | 商品图片和商品视频将商品资料与创作方式分行显示，名称和摘要上下排列，手机端三个创作入口等宽。无模板时在内容区居中展示对应媒体图标和短标题。图片新建页保留自由创作、参考案例、使用模板入口。参考设置用比例图标按钮，“自动”跟随参考图或原片。保留商品资料和案例素材隔离，按需进入智能复刻批量制作。候选稿按账号、商品和媒体类型在本机恢复，采用后才替换方案或分镜。单图、套图和长图分别绑定参考图或裁片。视频分析完整原片或所选片段，保留原片时间范围。整体、节奏、运镜、脚本分别限定改编时的借鉴范围。逐镜生成沿用已采用的画面、运镜和口播，原片观察仅供对照。逐镜试做、版本采用、单镜重试和生成剩余镜头均沿用工作台任务。分析和作品生成分别报价。 | `web/src/pages/ecommerce/remake-panel.tsx`、`ratio-picker.tsx`、`template-bridge.tsx`、`reference-plan.ts`、`video-script-plan.ts`、`video-script.tsx`、`web/src/pages/workbench/image-workbench-page.tsx`、`backend/internal/app/ecommerce_reference.go`、`ecommerce_agent_workbench.go` |
| 电商分镜配音 | 普通和复刻分镜共用配音入口，支持试配、补齐未配镜头、整篇旁白、版本试听与采用。脚本、任务和采用关系按账号及商品在本机恢复，配音结果沿用素材库。生成前报价，操作号用于回执丢失后找回，试听不重复计费。独立配音的镜头生成视频时不要求模型口播，支持时仅关闭对应生成任务的原声。合成时带入已采用的配音。 | `web/src/pages/ecommerce/video-voice.tsx`、`video-script.tsx`、`web/src/services/voice-generation.ts`、`web/src/pages/workbench/image-workbench-page.tsx`、`backend/internal/app/task_creation.go`、`audio_capability.go` |
| 电商视频配乐与合成 | 商品视频作品和分镜共用合成弹窗。可选素材库、上传或确认报价后用系统模型作曲。配乐操作号与版本按账号及商品在本机保存。按镜头顺序带入采用版或最近成功版，分别调节原声、配音和音乐，支持人声优先、淡入淡出与短音乐循环。手动试听、导出 MP4 或另存素材库，不覆盖原片。 | `web/src/pages/ecommerce/video-soundtrack.tsx`、`video-mix.ts`、`web/src/services/music-generation.ts`、`web/src/pages/workbench/`、`web/src/lib/drama/cut-audio.ts`、`episode-cut.ts`、`backend/internal/app/task_creation.go`、`audio_capability.go` |
| 电商页内商品视频 | `/ecommerce` 内切换商品图片、商品视频。视频创作、爆款复刻、脚本与分镜、作品共用页头和项目。分镜左侧集中预览、时间线、镜头排序和首帧，右侧编辑当前镜头、口播与配音，逐镜试做和批量生成共用底部操作区。保留本机完整草稿并自动同步分镜文本与时长，外部读取权限统一在 `/mcp` 管理，分镜页无单独共享开关。视频左侧可本地上传或从素材库添加首帧、尾帧和参考素材，遵循当前模型限制。单张操作使用指定版本，批量入口优先采用勾选作品，默认仅本轮。多图可选择首帧，分镜素材显示分组和版本，保留选中版本的资源。带入商品首帧后切回创作并定位到该图。电商页沿用全局悬浮助手的位置和收起偏好，支持拖动和键盘移动。镜头带入前核对商品依据。图片和视频之间只保留一处可见切换，分镜和窄屏作品视图可直接切回图片。分镜与图片共用商品草稿，手动保存。脚本、选中镜头和逐镜上传或从素材库选取的首帧按用户和项目在本机恢复。镜头可增删、移动、复制、修改首帧或改成纯文字，显示累计时间和口播估时。镜头时长和复刻时间必须为有效数值，素材按有效整数编号匹配，布尔值和数组不能用于绑定。重新策划成功才替换分镜。带入镜头可回到分镜、恢复先前的自由创作，视频作品回填前确认，生成均由用户主动提交。复用 `WorkbenchPage`，保留草稿、视频参数、本商品及全部账号历史。视频和脚本均校验本人电商项目及电商、商品视频开关。无电商项目的通用视频接口沿用原开关，资源归属、模型权限与计费保持 | `web/src/pages/ecommerce/video-script.tsx`、`web/src/pages/ecommerce/video-script-plan.ts`、`web/src/pages/workbench/image-workbench-page.tsx`、`web/src/pages/workbench/workbench-asset-picker.tsx`、`web/src/services/api/workbench.ts`、`backend/internal/app/workbench_bridge.go`、`task_creation.go`、`backend/internal/handler/workbench.go` |
| 技能读取、接力与脚本 | 普通生成联合读取文本，不增加模型调用。后端按入口、版本和授权读取多目录资料，记录文件和节选。短剧保留精选手册和选章，电商按策划模型的可用上下文和提示词字符上限选读。显式文本接力逐步核价和审批，独立 Python 执行器默认关闭，必须单独批准脚本摘要与版本。 | `backend/internal/skills/skill_context*.go`、`backend/internal/app/skill_chain.go`、`backend/internal/app/skill_sandbox.go`、`backend/internal/skillsandbox/`、`web/src/services/skill-runtime.ts` |
| 技能库发现页 | 顶部四个范围页签、搜索与行业推荐/安装入口；默认广场首页展示热门技能主预览与五项列表，点击条目切换预览，使用真实加入数排序，初始优先展示带图片的条目。搜索、分类、其它排序和后续页不展示热门区，清空筛选后只接受正确来源的结果；刷新保留当前推荐，首次加载预留骨架。返回窗口时继续检查策展分类，返回内容不变则保留原对象、不重复请求技能列表；分类或关联变化仍正常刷新。分类横排并支持二级分类，个人/平台分类管理与原权限保留；分类统一字重，未选项透明弱悬停，选中使用中性底色与细边。精选标题22px并与简介各预留两行，作者和分类用细线分隔，查看技能使用普通按钮；热门悬停与持久选中分开，计数预留等宽空间。媒体卡片与骨架统一16:9、8px媒体内缩，真实图片或可视区视频首帧保留；视频仅悬停/聚焦预览并遵循减少动态效果，失效/缺失媒体使用低对比类别图标封面，不重复正文名称与分类。卡片标题、摘要各预留两行，作者与统计对齐，统计区细线分隔、卡片短阴影、已加入弱化边界。加入、收藏、作者、统计和管理操作保持独立，默认每页20条，按容器宽度4/3/2/1列，手机范围页签为两列。已删除原页内左栏、文字卡片和旧主题覆盖，不恢复双实现 | `web/src/pages/skills/index.tsx`、`skills.css`、`skill-showcase-media.tsx`、`skill-catalog.ts`、`web/src/styles/workspace-product.css`、`globals.css` |
| 素材库浏览工作台 | 个人空间增加“我的素材／官方素材”来源切换（采用弹簧回弹滑块与高对比分段表面），官方页复用发布列表、独立详情与幂等导入；类型筛选按现有后端仅提供全部/图片/视频，业务分类排除方舟认证；全部列表中的音频可用，角色仅详情并指引画布引用。详情显示真实来源、授权和使用说明，缺失说明不声称可商用；账号切换隔离查询与导入结果，成功后旧GET不能覆盖已加入状态。个人页类型横向导航、搜索/文件夹/业务分类统一工具栏，批量模式原位替换并交接键盘焦点；保留真实计数与容量异常文字、三档密度、分页和跨页选择。媒体卡片统一4:3预览框，画面保持原比例；两行标题、独立铅笔和单行规格，来源/时间/项目放入详情。详情使用AppDrawer，预览优先、规格与归档分组，手机满宽；共享画布档案也加载同一样式。加载、刷新、空态、无结果、连接失败/本地未同步分别提示。旧页内侧栏、叠图空态、六张主题专用装饰图及配置退场，不恢复双实现；Eagle和素材选择器仍使用的共享布局保留 | `web/src/pages/assets/index.tsx`、`assets.css`、`asset-library-cards.tsx`、`asset-library-panels.tsx`、`asset-storage-usage.tsx`、`official-assets-panel.tsx`、`web/src/styles/globals.css`、`workspace-product.css`、`web/src/themes/` |
| 个人主题选择退场与个人设置中心 | 个人设置不提供界面皮肤选择；AppProviders和主题包直接读取站点activeSkin，删除个人skinId及选择枚举、解析覆盖hook和专属文案。设置中心去除外层整块大卡片框与导航双行描述，改为左窄单行分组导航栏 + 右侧 1140px 宽舒展内容区（问题诊断等子页同步铺满）；个人设置采用无遮挡水平创作者名片卡（柔和极光右翼 + `MagnetDotField` 磁吸点阵、双层光环可编辑头像、昵称/创作者或管理员身份徽章、账号与邮箱验证状态、快捷操作）+ 空间积分条 + 亮暗清晰边界的双列安全卡片与表单输入框 + 带按压形变回弹开关的消费报告卡片，保留密码、邮箱验证码、微信/LinuxDo 二次验证及头像裁剪逻辑 | `web/src/pages/settings/index.tsx`、`settings-page.css`、`profile-pane.tsx`、`profile-pane.css`、`diagnostics-panel.tsx`、`preferences-pane.tsx`、`web/src/stores/use-appearance-preferences-store.ts`、`web/src/components/layout/app-providers.tsx` |

### 灵感

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 大厅布局和偏好 | 四列 16:10 封面与封面下两行内标题＋底部对齐的作者署名行（`20×20px` 圆形头像配 `12px` 单行省略昵称：本人投稿直接复用 `UserAvatar` 同步顶栏头像/预设图标，其他投稿展示真实头像或首字徽章，作者本人未通过/待审作品同排右对齐展示状态轻胶囊），左上分类角标，右上按需展示「画布同款 / 精选 / 上新」微章；顶部双层发现工具栏：首层左侧为「每日推荐 / 精选佳作 / 最新上架 / 我的点赞」分段发现页签，右侧为「全部 / 视频 / 图片 / 画布同款」类型轻筛选、搜索框与主强调色「发布灵感」按钮，次层为平铺分类胶囊行；深色分类和作品标题纯白，浅色采用不透明正文色；封面分类始终为纯白13px/500，70%深色底确保明亮封面上清晰；作品区最大 1360px。封面不显示点赞/分享，视频及含视频成片的画布灵感均可悬停预览（无独立图片封面时以视频元数据首帧兜底）；详情为完整视口作品层，视频/图片（含画布灵感的视频或图片成片）按原比例居中完整展示，画布灵感右下「查看制作过程」仍进入对应修订的只读画布快照；播放器保留 Vidstack 引擎并使用灵感专用控件，2px 长进度线、透明播放/音量/清屏/全屏按钮固定底部，左下真实作者头像、昵称和标题，右下制作/点赞/分享浮在画面之上，播放空闲时随控件隐藏；作品信息默认收起到右侧暗色磨砂抽屉浮层（配独立内凹提示词舱、一键复制已复制状态胶囊及圆角内描边参考素材卡片，桌面端展开时保留左下作品署名与操作并自动让出面板宽度，窄屏自动收起），作者编辑/删除收进向上展开的次级菜单，打开时位于播放控件之上；不增加顶部其它作品缩略条或重复类型/分类。点赞仍为账号隔离的本地收藏，不展示累计数；分享只开放审核通过的自建作品。详情读取与编辑按 ID 原位更新，不因点击而置顶；仅展示服务器保存的用户自建作品，不混入外部案例或来源目录 | `web/src/pages/inspirations/index.tsx`、`inspiration-detail-modal.tsx`、`inspirations.css`、`use-user-inspirations.ts`、`web/src/stores/use-inspiration-store.ts` |
| 唯一灵感来源与退场保护 | 首页和灵感页只展示用户自建投稿；外部案例、来源筛选/署名、定时拉取、内容包安装更新和官方发现广场全部退场，不保留恢复开关。用户真实作者身份、审核、点赞、分享、画布快照与成片预览继续保留；以后官方合并不得恢复这些已退场入口、任务或配置 | `backend/internal/inspirations/`、`backend/internal/app/user_inspiration_bridge.go`、`user_inspiration_review.go`、`backend/internal/handler/user_inspiration.go`、`web/src/pages/inspirations/`、`web/src/pages/create/index.tsx`、`backend/internal/database/migration_custom.go` |
| 自建灵感轻量预览 | 用户投稿列表只返回预览与筛选信息，含作者昵称和头像地址；点击后立即展示媒体及作者并异步读取不重复展示字段的制作详情，修订变化或下架时关闭过期详情，编辑保留资源标识；用户投稿搜索按名称和分类；后台列表显式读取审核摘要字段，不加载完整画布、提示词和参考素材，空引用返回数组 | `backend/internal/handler/user_inspiration.go`、`web/src/services/api/inspirations.ts`、`web/src/pages/inspirations/` |
| 服务端自建灵感与审核 | 作者由后端登录身份写入，响应附真实昵称/头像；新建和编辑均待审，公众只读通过版本，作者可读本人待审/拒绝，管理员独立审核作品、素材与画布；编辑、审核按修订号校验；默认普通资源与灵感媒体上传上限放宽至 ≤ 200 MB（分片与直传均含边界）。编辑弹窗采用 `AppModal flush` 产品外壳与「图片作品 / 视频短片 / 画布模板」三向模式卡，分类字段使用高对比度输入配已有分类快捷胶囊点选，媒体采用 16:9 预览上传舱（图片仅作品、视频配双栏成片与截帧封面）；画布模板除冻结清洗快照及资源白名单外，支持可选指定视频/图片展示成片与封面（支持从视频成片截帧），未指定时服务端自动从画布快照提取首个图片封面与视频/图片节点成片并返回 `workKind`，不自动公开实时分享；预览和复制绑定同一修订，复制媒体进入使用者自己的存储。旧自建迁待审、旧文本可读但编辑须转换，旧关联画布由管理员显式准备快照；托管作品/封面/参考与快照资源均受引用保护，外部链接仍可能站外变更 | `backend/internal/inspirations/user_entries.go`、`backend/internal/app/user_inspiration_bridge.go`、`user_inspiration_review.go`、`upload_quota.go`、`backend/internal/platform/runtime_policy.go`、`backend/internal/handler/user_inspiration.go`、`backend/internal/canvas/canvas_share.go`、`backend/internal/repository/user_inspiration.go`、`resource_reference.go`、`backend/internal/model/models_inspiration.go`、`backend/internal/database/migration_custom.go`、`web/src/services/api/inspirations.ts`、`web/src/pages/inspirations/`、`web/src/pages/admin/inspirations/`、`web/src/pages/canvas/shared.tsx` |
| 分享直达与画布投稿 | 分享只复制纯网址 `/inspirations/:id`，独立入口复用原作品详情、不挂载创作台或自动公告，旧查询链接直接跳转；单条预览复用既有详情可见性。画布分享中的发现上架入口替换为「上架灵感」，复用既有编辑器、当前画布预选和审核保存流程 | `web/src/router.tsx`、`web/src/pages/inspirations/shared.tsx`、`use-inspiration-actions.ts`、`inspiration-editor-modal.tsx`、`web/src/components/canvas/canvas-share-modal.tsx`、`web/src/pages/canvas/project.tsx`、`backend/internal/handler/user_inspiration.go` |
| 灵感大厅与作品分页 | 列表仅展示用户作品。保留图片、视频和画布投稿、审核、服务端筛选与分页、轻量摘要、按需读取详情和画布。迁移 143 保留分页索引与预览，146 清理旧来源字段 | `web/src/pages/inspirations/index.tsx`、`web/src/services/api/inspirations.ts`、`backend/internal/app/user_inspiration_bridge.go`、`backend/internal/repository/user_inspiration.go`、`backend/internal/assets/inspiration_preview.go`、`backend/internal/database/migration_custom.go` |
| 导入画布媒体分享 | 普通分享和灵感快照保留经校验的 LibTV 官方 HTTPS 媒体直链及首帧，原片与预览地址分开；只读画布复用现有播放器按点击激活。旧空灵感快照通过编辑保存与审核新修订恢复，读取时不改写已审核内容 | `backend/internal/canvas/canvas_share.go`、`backend/internal/app/user_inspiration_bridge.go`、`web/src/components/canvas/read-only-canvas-stage.tsx` |

游客只读取已审核的用户自建灵感。首页灵感推荐、公开详情、预览、公开画布和作者头像在浏览器残留失效会话时按游客读取，不额外暴露本人待审和未通过作品。明确指定账号仍须通过账号归属校验。作者可在有效登录状态下读取本人的待审和未通过作品；写操作继续要求相应身份和归属，管理员只能批准实际检查的修订。用户填写的公开媒体地址属于自建作品，不等于系统抓取外部灵感目录。

自建灵感的作品、封面、参考和快照媒体使用现有 OSS/CDN 分发地址，本地文件沿用通用资源接口；灵感专用的修订号媒体代理已退场。审核、下架和删除控制灵感记录可见性，不撤销已返回的文件链接。编辑继续提交资源 ID，画布自动提取状态通过响应字段表达，不再解析媒体 URL 判断。

### 模型、计费与任务

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 图片模型超宽与超长画幅 | 声明式图片配置支持手动添加 1:8、8:1、1:4、4:1，按常用分辨率估算参考像素，可逐边修改。保留已有精确尺寸，生成侧仍按各自协议执行。 | `web/src/components/image-size-presets-editor.tsx`、`web/src/lib/image-size-presets.ts`、`web/src/lib/image-parameters.ts` |
| 全模态参考视频定价 | 开启全模态参考且允许输入至少一段视频时，后台价格模板与保存校验均支持「视频生视频」价格档。参考视频时长是否另计仍由原计费开关决定。 | `web/src/pages/admin/components/channel-model-templates.ts` |
| 积分与存储套餐 | 积分中心使用积分／存储分类与全宽档位网格，桌面4列、中屏3列、手机2列；弹窗采用全页签统一稳定的 `min(1160px, calc(100vw - 32px))` 宽度、`min(92dvh, 920px)` 外壳高度、固定标题副标题与微卡资产余额头，并在充值页将「积分套餐 / 存储空间套餐」与一级页签同行右对齐排列，省出纵向空间同时确保在「充值 / 我的订单 / 充值记录 / 消耗历史」间切换零位移跳动，订单列表保持清爽克制并配备语义状态轻胶囊；套餐卡片采用三段式呼吸层级（顶部价格积分折算核心区 + 中部虚线分隔双行副标题与勾选权益区 + 底部沉底促销倒计时与库存区，桌面完整展示两整排 8 档卡片），支持光标跟随聚光灯与 1px 遮罩流光描边、弹簧确认态，以及 4 种管理员可选卡面主题（`standard` 标准、`popular` 主推琥珀流光、`vip` 黑金尊享、`flash` 限时秒杀）。定制138为 `topup_products` 新增 `card_theme`、`subtitle`（60字价值副标题）、`perks_json`（最多4条勾选权益卖点）、`urgency_text`（24字紧迫感短语）与 `show_unit_value`（自动展示多送比例与单价折算）；后台编辑抽屉顶部吸顶常驻实时卡片预览（支持一键收起/展开）。前台充值列表按当前账号实时计算周期限购已用名额（含未关闭待支付与已入账订单），将周期限购已达上限、库存售罄、限时未开始或已结束的套餐自动关闭隐藏（下单/关单/入账或秒杀归零时即时刷新下架，管理后台仍完整保留展示）。积分不设过期清零。个人通用积分按赠送、充值、历史的顺序扣减，退款回原来源。普通套餐按订单快照拆分赠送与实付，总到账只入账一次，共用单笔流水和原发票入口。旧通用余额记入历史，不追溯拆分，专用积分及团队额度保持原规则，存储空间继续支持按天数或永久有效；真实限时商品展示秒级倒计时，限量商品展示剩余库存条。底部悬浮收银台同排展示实付金额、已省与到账摘要胶囊、支付渠道及流光确认按钮，窄屏渠道使用紧凑选择器；兑换码购买链接为空时隐藏兑换入口，旧入口回到充值页。赠送包含于实际总到账量，下单确认 `productRevision` 并在锁内核验，变更需重新确认，旧单保持价格权益快照。旧订阅专用积分池和配额继续退场；本轮采用官方按期绑定用户组的会员卡，保留普通充值布局和商品修订校验 | `web/src/components/layout/workspace-wallet-topup.tsx`、`workspace-wallet-topup.css`、`workspace-wallet-modal.tsx`、`web/src/components/payment/payment-orders-panel.tsx`、`use-payment-order-flow.tsx`、`web/src/pages/admin/payments/`、`web/src/lib/topup-product.ts`、`backend/internal/app/payment*.go`、`repository/payment.go`、`database/migration_custom.go` |
| 易支付二维码金额 | 易支付V1 API实际返回二维码时，合法money优先作为实收金额，缺字段用原请求金额、显式非法值拒绝。实收与二维码原子保存，扫码／订单页面及回调、查单、对账统一使用实收；商品价格和积分容量权益不变。刷新收银台按原商品价格与汇率快照重建请求，避免累计调整。V1跳转、submit及V2不覆盖金额；插件版本1.1.1，SDK可选amountFen只允许此路径使用 | `backend/payment-plugins/epay.go`、`backend/payment-sdk/types.go`、`backend/internal/app/payment.go`、`backend/internal/repository/payment.go`、`web/src/components/payment/`、`plugin-packages/official-payment-epay/` |
| 人工发票申请 | 成功入账的个人积分／存储支付订单支持一单一申请，订单与充值记录共享状态；兑换与赠送不开放。个人普票填写姓名和邮箱；企业普票／专票填写名称、税号和邮箱，数电票地址电话与银行资料选填。后台在支付充值页人工处理、退回、登记票号日期和核定人民币票额并上传PDF，再显式邮件发送；开票与邮件状态独立，失败不重新开票。PDF专用私有存储、本人／管理员鉴权下载；复用SMTP、邮件日志及现有界面壳，定制136只新增发票表，不改支付账务 | `backend/internal/{model,repository,app,handler}/payment_invoice*`、`backend/internal/auth/email.go`、`web/src/components/payment/payment-invoice-dialog.tsx`、`web/src/pages/admin/payments/payment-invoices-panel.tsx`、`web/src/services/api/payment-invoices.ts` |
| 模型名称 | 选择器、后台排序、任务和短剧使用渠道标签/真实模型名，避免仅展示分类 | `web/src/stores/config-model-options.ts`、`web/src/lib/drama/model-choice.ts`、`backend/internal/app/channel_order.go`、`model_catalog.go`、`drama_models.go` |
| 按次分时计价 | 按北京时间、星期和时段选择售价，首条命中，任务创建锁价；模板、报价、展示和结算保持一致 | `backend/internal/model/token_price_rules.go`、`backend/internal/app/channel_model_pricing.go`、`channel_models_pricing.go`、`finance.go`、`logical_model_quote.go`、`web/src/lib/model-pricing.ts`、后台价格表单 |
| 视频提示词优化与费用 | 能力、默认值、报价、任务/账单快照、审批和各生成入口传递优化开关；基础费用之外按次收取优化费；批量改基础价不清零优化费 | `backend/internal/app/model_capability*.go`、`cloud_agent_media*.go`、`finance.go`、`provider_protocol_request.go`、`backend/internal/model/models_finance.go`、`web/src/lib/model-capabilities.ts`、`model-pricing.ts`、`web/src/components/video-settings-panel.tsx`、`web/src/stores/use-config-store.ts` |
| 管理员补录 Token 用量 | 校验真实输入/输出/缓存用量，按订单快照结算，并在服务端检查权限 | `backend/internal/app/finance.go`、`backend/internal/repository/finance_billing.go`、`web/src/pages/admin/` 账单组件、`web/src/services/api/wallet.ts` |
| 待核对账单手动重试 | 事务锁定任务与账单；依据当前账单及最近提交证据决定是否能退款重试；证据不足或读取失败仍拒绝 | `backend/internal/app/task_lifecycle.go`、`task_billing.go`、`backend/internal/repository/finance.go`、`finance_billing.go` |
| 文本响应及错误日志 | 空正文、仅思考、输出达到上限、响应不完整/非法明确失败；保留上游状态和用量；可能计费的响应校验失败进入核对；Gemini 输出上限传递，普通文本按既有开关选择 Developer API 原生 SSE，关闭时保持非流式 | `backend/internal/app/provider_text.go`、`provider_text_agent_stream.go`、`provider_text_stream.go`、`text_wire.go`、`provider_http_client.go`、`agent_model_failure.go`、`analytics_enrich.go`、`task_billing.go` |

直连任务首次领取及用户授权重试在数据库事务内写入 `not_sent` 尝试记录，崩溃接管和新一轮重试使用明确证据。旧无记录任务仍受 `Attempts > 1 && ProviderRequestID == ""` 保护，`submission_unknown` 或已接受却无恢复 ID 的请求继续阻断；不能仅凭 RouteRun 数字、清空 Attempts 或删除历史记录判定安全。主要入口为 `backend/internal/repository/repository_tasks.go`、`logical_models.go`、`finance.go` 和 `backend/internal/app/model_router_attempts.go`、`provider_submission.go`、`task_worker.go`。

### 插件、存储与交付

登录界面。独立页和弹窗共用右侧表单，左侧分别保留后台品牌影片和四项功能介绍。首次显示或从找回密码返回时默认密码登录，验证码和第三方入口仍跟随后台开关。协议初始不勾选，密码、验证码、第三方登录和补充注册均要求主动勾选。无密码账号通过 OIDC 重新验证身份时同样需主动确认。两步验证保留单输入框的六格动态码、恢复码切换和首次绑定，找回密码支持邮箱与短信，保留原有邮箱验证码和两步验证。入口见 `web/src/components/auth/` 和 `web/src/pages/auth/auth-scene.tsx`。

账号两步验证。个人设置显示启用状态及剩余恢复码数，开启和更换按核验身份、绑定验证器、保存恢复码分步展示，关闭时单独提示风险。保留管理员默认必须绑定、普通用户默认自愿、后台四项独立策略和现有登录弹窗及整页入口。所有新登录统一在 `backend/internal/auth/totp_login.go` 判断是否需要短期验证，验证成功后才颁发 12 小时管理员会话或 30 天普通会话。保留 `backend/internal/auth/totp*.go`、`repository/totp.go`、`handler/auth_totp.go`、定制迁移 149、150 和 `web/src/components/auth/auth-totp-form.tsx`、`pages/settings/profile-totp-card.tsx`、`pages/admin/components/totp-settings-section.tsx`。

音频协议的本地扩展：Provider 的 `audio` 声明统一控制参数、参考素材、是否需要正文与输出类型，复用现有声明式执行器、任务和资源恢复。音乐、多角色对白、变声、分轨、转写、音色资料与 HTTP 语音对话不新增厂商专用接口；多音频完整入库，逐曲 metadata 和后续来源编号保留，音频参数随节点保存与重试。保护 `backend/internal/protocol/audio_contract.go`、`backend/internal/app/audio_capability.go`、协议结果/目录投影以及前端音频参数、任务、画布、素材相关调用链。第三方协议以独立 JSON 提供，由管理员自行新建，未新增内置插件包。

音频定价：渠道可在所绑定协议的范围内启停参数、限定候选值、调整默认值与参考素材上限。按真实型号解析 `referenceByModel`，音频参数名称、选项与填写说明优先从前端 `create.audioSettings` 语言包读取，自定义字段沿用协议文案。枚举、开关或是否引用视频用于选档，按次、输出秒、输入时长、申报分钟和普通或汉字双倍千字符共用原有报价、订单与成本快照。保护 `backend/internal/app/audio_billing.go`、`audio_capability.go`、`model_router.go`、`web/src/lib/audio-parameters.ts` 和后台渠道模型编辑器。

本次变更记录（2026-12-11）：增加声明驱动的音频参数与有序对白编辑，打通无正文处理、多音轨、文本/资料/文件结果、来源曲目编号及再次生成；音频连接测试回到通用任务，并移除无调用的旧前端厂商请求实现。第三方协议交付为 38 份独立 JSON，涵盖 46 个公共型号的 49 种用法。验证采用隔离工作区，并逐段合并并行 3D 任务对共享文件的修改。未调用真实付费模型，未实现 WebSocket 实时通话或新的字符/分钟售卖计费；音色登记结果可复制编号使用，未自动写入角色音色档案。

| 内容 | 保留的行为 | 主要代码入口 |
| --- | --- | --- |
| 3D 模型生成 | 首页、画布与世界引擎复用文字、单图、多视图及中文参数标签和说明。素材库保留 3D 模型上传、筛选、查看和下载，不提供生成入口；`model` 节点保存操作、参数、视角与素材身份，沿用任务轮询、转存与恢复。后台按协议、上游型号、操作及有效规格配置固定按次价格，服务端统一解析计价默认值，报价和建单共用参数，最具体规格优先、默认档回退，未配置匹配价不开放；随机种子和 `face_limit` 不参与定价，不按上游积分点数实际用量结算。节点展示文件信息或可用缩略图，模型加载在世界引擎内完成；世界引擎同时保留生成与选择已有模型素材。Agent/MCP 沿用媒体目录、生成审批和回写。官方 Tripo 1.0.2 增加 creation 作用域，第三方六型号保持可粘贴协议 JSON；不另建供应商 API、存储或钱包链路 | `web/src/pages/create/`、`web/src/components/model-settings-panel.tsx`、`components/assets/model-generation-modal.tsx`、`components/canvas/`、`lib/canvas/generation-contract.ts`、`lib/model-pricing.ts`、`services/api/generation-task.ts`、`services/project-asset-sync.ts`、`backend/internal/canvas/contract/`、`internal/app/channel_models_pricing.go`、`model_router.go`、`task_creation.go`、`logical_model_quote.go`、`cloud_agent_media*`、`provider_protocol*`、`task_media*`、`plugin-packages/tripo-official/`、`plugin-packages/cangyuan-tripo3d.protocol.json` |
| 音频与模型创作历史 | 首页五种模式保留各自模型与参数，音频按实际输出展示多音轨、文本、资料或文件；历史复用原修订接口，保存音频参数、模型操作及参数、受控曲目来源身份和资源结果摘要，云端校验归属，临时地址不持久化。非音频输出禁止按输出秒数计价，audio/mixed 保留既有首个音频实测结算，按次计价保持 | `web/src/pages/create/`、`stores/use-creation-preferences-store.ts`、`pages/tasks/task-detail-modal.tsx`、`backend/internal/app/creation_history.go`、`channel_models_pricing.go`、`logical_models.go`、`finance.go`、`logical_model_quote.go` |
| 管理员邮件群发 | 邮件记录页提供全体用户、逐行邮箱和搜索多选用户三种收件方式；主题与纯文本正文复用现有通知模板、SMTP 和发送日志。批次冻结去重收件人，管理员幂等键防重复提交；已有 Worker 逐封领取投递，进度来自持久明细，未知结果不自动重发，重启继续未领取项。无邮箱/无效邮箱用户统计跳过；不套用验证码登录的已验证资格 | `web/src/pages/admin/email-logs/`、`web/src/services/api/email.ts`、`backend/internal/app/email_broadcast.go`、`backend/internal/repository/email_broadcast.go`、`backend/internal/model/models_email.go`、`backend/internal/handler/email_routes.go`、定制迁移 142 |
| 验证码登录与注册 | 后台「登录与注册」复用现有认证策略开关，保存时保留其他策略并刷新公开登录配置。已有账号须启用且对应邮箱或手机号已验证。符合注册策略的新用户通过登录验证码核验后补齐注册资料，双重验证只补另一项，提交前重新勾选协议。邮箱找回统一提示未注册用户先注册。登录发码统一受理，投递成功后才启用票据。沿用六位码、十分钟有效、五次尝试和一次性消费。已有账号的登录票据绑定凭据摘要，改密后失效。邮箱比较忽略大小写，管理员实际更换邮箱时清除验证状态。统一验证码与个人邮箱验证共享六十秒冷却及每小时五次、每天二十次额度，跨 UTC 日期仍保留冷却 | `web/src/components/auth/`、`web/src/pages/admin/components/access-settings-panel.tsx`、`email-settings-panel.tsx`、`web/src/pages/admin/settings/runtime-policy-settings-page.tsx`、`backend/internal/auth/verification.go`、`auth.go`、`account.go`、`backend/internal/repository/notifications.go`、`backend/internal/app/admin_users.go` |
| 数据库定时备份 | 后台独立配置计划、本地/平台/独立对象存储及两端保留数，默认关闭。定时备份保留一套工作线程和已有备份记录，手动任务在受理时固定存储目的地。SQLite分步在线副本，PostgreSQL单任务无压缩导出、短锁等待和迁移协调；固定缓冲、限速、取消、磁盘空间预检与4GiB密文上限。age标准加密，恢复私钥独立下载不入DB/备份；备份含DB及.settings-key，不含素材。持久任务唯一时间槽与单活跃槽、续租、崩溃恢复；定制迁移 151 补齐旧库备份文件核对标记，只回填空值；每次冻结backup范围存储地址凭据，仅按精确对象键清理。新备份成功才淘汰旧成功备份，上传失败保留有限本地失败副本，localKeep=0仅成功上传后删除；HostUpdater排除定时备份目录防重复归档 | `backend/internal/database/migration_custom.go`、`backend/internal/backup/`、`backend/internal/app/database_backup*.go`、`backend/internal/repository/database_backup.go`、`backend/internal/model/models_database_backup.go`、`backend/internal/handler/admin_database_backup.go`、`web/src/pages/admin/settings/database-backup-settings-page.tsx` |
| 登录注册人机验证 | 后台「登录与注册」统一选择关闭、Turnstile 或极验第四代；沿用已保存的 Turnstile 配置，两个服务的密钥分别加密保存，浏览器只读取当前服务公开 ID。极验 bind 模式在业务提交前挑战，每次受保护动作均由服务端以固定 HTTPS 地址、HMAC-SHA256 签名和 5 秒超时二次校验；缺失、过期、重复、错误或网络异常不放行。覆盖密码/验证码登录、普通/微信注册补全及公开登录/注册/找回密码发码；个人绑定和重置密码最终验证码规则不变。配置切换、取消、卸载与迟到回调不提交旧验证结果，注册成功后的会话恢复不重复注册 | `backend/internal/auth/captcha.go`、`geetest.go`、`turnstile.go`、`auth.go`、`verification.go`、`email.go`、`password_reset.go`、`web/src/components/auth/`、`web/src/pages/admin/components/captcha-settings-section.tsx`、`web/src/services/api/captcha.ts` |
| 本地插件 | 保留 `baicheng-seedance`、`bby-h3`、`cangyuan-midjourney-direct`、`cangyuan-seedream-layers`、`video-reference-urls`；保留 MiniMax Hailuo V2 的优化参数映射。官方支付包按目标架构可复现构建，标准支付程序相同内容在新解包时优先硬链接。仅允许清理失去引用且可逐文件重建的旧支付运行副本，禁止按调用频率或文件年龄清理安装包和模型协议 | `plugin-packages/` 相应源码和发行包；`baicheng-seedance`、`cangyuan-midjourney-direct`、`video-reference-urls` 当前只有发行包 |
| CDN 与地址缓存 | `cdnIncludeBucket`；按资源用途分发；配置变更触发当前页、跨标签及持久缓存失效；媒体刷新授权地址，按账号隔离 | `backend/internal/storage/delivery.go`、`objects.go`、`backend/internal/app/resource_access.go`、`web/src/services/api/resources.ts`、`web/src/hooks/use-resource-access-revision.ts` 及媒体调用方 |
| 公开外观资源缓存 | 公开助手动画及 `assets/logo`、`assets/logo-dark` 在后端已有缓存头时不追加默认重新验证策略。Logo 使用最长边512px、保留透明度的展示副本，优先采用更小的WebP，否则使用缩小PNG；旧图自动派生、原件和引用保留。仅实际内容版本匹配时长期缓存，旧版本跳转禁止缓存，未版本化入口重新验证；外观读取并行准备两图并限制后端转换等待预算，其余路径及缺少后端缓存头的响应继续使用原有规则。前端初始化及刷新外观不再设置4秒自动取消，页面继续异步打开并在响应成功后应用配置 | `nginx.conf`、`backend/internal/app/appearance_logo.go`、`backend/internal/handler/appearance.go`、`web/src/services/appearance-bootstrap.ts` |
| 用户 IP 来源 | 登录与访问日志、兑换核销、本地连接设备配对、按 IP 限流和 Turnstile 只读取 `X-Visitor-IP`，缺失保持空值，不回退其他标头或连接地址；入口提供可信标头，应用 Nginx 仅透传并用于访问日志 | `backend/internal/handler/`、`backend/internal/logging/http.go`、`nginx.conf` |
| OSS 配置事务 | 配置、存储位置和启用状态原子提交；连接测试/发布使用版本条件拒绝迟到结果；旧资源固定创建时的存储位置 | `backend/internal/app/settings.go`、`storage_location.go`、`backend/internal/repository/repository_storage_resources.go`、平台/个人 OSS 表单 |
| S3 浏览器上传 | 仅 `provider=s3` 短期签名 PUT；固定使用后台/个人配置的 S3 API Endpoint，不使用展示/CDN 自定义域名，不自动试两套地址；复用解密和存储选择，后端核验、条件复制、原子配额与完成登记；上传占用时间显式按微秒写入，完成及旧占用校验保持严格；可恢复失败以同一上传身份走原服务器路径；其他厂商及特殊系统素材保持原上传方式 | `web/src/services/api/resources.ts`、`backend/internal/handler/resource_direct_upload.go`、`resource_upload_session.go`、`backend/internal/app/resource_direct_upload.go`、`backend/internal/repository/resource_direct_upload.go`、`backend/internal/storage/s3_upload.go` |
| 私有上传与发版 | 日常上传私有分支；显式手动发布先过质量检查，再发布镜像、Release 和更新器；`.changes` 汇总未发布中文记录 | `.github/workflows/publish-private-images.yml`、`publish-images.yml`、`quality.yml`、`scripts/collect-release-notes.mjs`、`scripts/install-host-updater.sh`、`docs/design/dynamic-update.md` |
| Host Updater | 私有镜像名前缀、稳定后清理旧备份和本项目未引用镜像；保留当前容器引用；回退允许重拉旧镜像，因而依赖网络和仓库权限 | `backend/internal/hostupdate/manager.go`、`manager_ops.go`、`sources.go` |
| SQLite 知识统计与任务引用查询 | 按来源索引筛选后统计知识条目。新任务使用素材引用索引，未回填的个人任务在 SQLite 下按用户逐行预筛，保留团队快照、任务状态和原始文档的引用校验。 | `backend/internal/repository/ecommerce_knowledge.go`、`backend/internal/repository/resource_reference.go`、`backend/internal/repository/task_resource_references.go` |
| 数据库双账本 | 官方主迁移 133、独立迁移 7 与本地定制迁移 158 分离；仅在身份/结构完整匹配时转换旧混号记录，保留时间和校验；退场小说迁移不在新库重放；保留灵感和优化费迁移 | `backend/internal/database/migration_custom.go`、`migrations.go`、`schema.go`、`backend/cmd/migrate-sqlite-postgres/main.go`、`scripts/remove-novel-data-postgres.sh` |
| 升级前协议绑定 | 插件启动同步前，将尚未绑定的旧模型固定到升级前真实包摘要；核验包/ID/版本/provider，事务完成凭证防重跑；价格、能力和启用状态不重置 | `backend/cmd/server/main.go`、`backend/internal/app/legacy_model_protocol_binding.go`、`backend/internal/repository/finance_channel_models.go` |

测试隔离、发布验证适配、Agent 工具描述压缩和 policy/compiler 版本、技能引用读取，以及 Agent scope/插话 `runId` 衔接属于维护差异。合并时核对调用链，不把整个模块永久锁定为不可更新。

## 已退场或已采用官方实现

- 灵感大厅赞助卡片、投放管理和曝光／点击统计已移除。定制迁移 160 清理三张专用表，144 仅用于校验旧库账本。合并时保留作品分页与审核，不恢复赞助入口、接口或建表逻辑。

- 独立 `/welcome` 公开欢迎页、专属素材、后台开放开关、`/public/welcome` 接口及站点地图登记退场；保留首页创作区、登录注册与非欢迎页媒体，不随官方同步恢复该独立入口。

- 图片共享比例定制已撤回，比例配置、能力投影、路由校验及旧尺寸处理恢复官方 `a2ecc6a083431886a9b78b5d78dce047fd7c6cc2` 的对应实现。自建插件使用 `encoding: "ratio"` 和 `values/default` 预置比例，可按分辨率配置相同或不同的选项；不再保留 `ratioScope`、`suggestedValues` 或共享列表兼容分支。预置 `openai-images-ratio` 的源码和发行包随后按确认清单移除，改由管理员在后台新建独立 ID 的协议；升级后旧内置插件自动撤下，历史归档保留用于已受理任务回查。原模型不会自动改绑，需选择新协议并检查各档位选项。
- 本轮按用户明确确认采用官方会员卡：周、月、季、年卡按生效时段绑定既有用户组，支持续卡、换卡和普通通用积分赠送。会员订单同时校验 `productRevision` 与 `membershipVersion`，配置更新递增商品修订，沿用原支付与账务。旧会员专用积分池、旧配额与订阅表仍退场；130–132 仅保留历史身份，133 清理旧结构后再执行官方扩展迁移 5，不修改或重跑历史清理。原充值、三类积分池、团队、发票与独立存储定制保留。
- 短剧技能原文导入改用官方 `SkillLibraryColumn`、`useSkillMethodFile` 与版本化方法读取链路，支持全库检索、长文件处理及按模型窗口选读；旧 `SkillSourcePicker` 和专用 API 包装按本轮确认清单退场，不保留两套选读入口。
- 官方发现广场、发现画布管理、外部灵感目录及上新同步已按 2026-12-11 的明确决定全部退场，替代此前采用官方离线内容包及发现广场的安排。来源署名与来源页随外部内容一起移除，用户作品的真实作者身份保留；外部同步和内容包下载、安装、更新、回退不再运行，也不保留启用开关。旧内容卷只保留已被用户作品引用的媒体 URL 可读，不再提供目录。后续官方合并必须按此边界逐段适配，不得自动恢复退场代码、配置和入口。
- 创作台生成区的 Agent 模式按用户要求退场，仅保留文本、图片、视频，默认文本。删除专用执行与结构化消息组件、普通项目关联、显式图片/文本资料注入和创作历史 Agent 字段；不恢复专用兼容分支。画布 Agent、全局助手、短剧页面上下文、画布交接与教学继续保留。
- 创作模板整套功能已按用户要求移除：创作台模板栏、模板中心、个人/官方模板管理、各处保存与从模板新建入口、模板参数恢复和前后端接口全部退场；定制迁移 128 删除模板表，125–127 仅保留迁移账本身份。灵感、画布分享与复制、生成工作台和其场景预设继续保留，不根据旧模板记录恢复入口或兼容分支。
- 设备媒体缓存优先显示已按用户要求退场，以官方 `292dc4d9` 为显示行为基线：撤回显示入口优先读取 IndexedDB、音视频本地源及其失败回退扩展；保留官方原有的画布图片内存预览、上传预热和导出/抽帧缓存。S3 浏览器直传与独立的 CDN 地址刷新继续保留，不根据旧记录重新引入该显示定制。
- 龙影水墨、云鹤仙观已采用官方共享 JSON、默认注册、升级补齐和前端定义；保留当前主题选择，不保护旧手工安装方式。
- 钱包已采用官方 `WalletHistory/expenses` 和行结构，旧 `WalletActivities`、折叠账单行不恢复。头像菜单的容量卡是另一项定制。
- 世界引擎、位移运镜、预演手册、音频渠道、视频连续性和短剧精修增量来自官方，不标为本地原创。
- 小说工作台、已撤回的电商工具创作、工具/预设 Skills 绑定和商品连续视频，不根据旧更新记录重新加入。
- `dashscope-minimax-video` 与 `metaso-h3` 已分别使用本地发行身份 `2.0.2`、`1.0.4`；历史同版本碰撞与处理经过见追加记录，不再将旧版本号写作当前待处理状态。官方本轮未更新这两包，仍保留已发布身份与摘要校验。
- 上一轮 16 个同版本插件已逐一核对 ZIP 成员路径与内容，与官方完全相同，仅 ZIP 容器摘要不同，保留原本地包身份：`agnes-video-25`、`coolhs-wan3-relay`、`dashscope-wan-video`、`doubao-streaming-tts`、`km-kemei-video`、`lxmone-video-suite`、`maxforai-video`、`newapi-video-generations-v1`、`rolldek-wan-video`、`seedance-mini1`、`volcengine-ark-agent-plan-seedance`、`volcengine-ark-agent-plan-seedream`、`volcengine-ark-seedance`、`volcengine-jimeng-image`、`volcengine-jimeng-video`、`volcengine-mediakit`。不通过修改登记、忽略摘要或改版本号掩盖包身份差异。
- MiniMax Hailuo V2 保留本地 `2.0.6` 的 `request.promptOptimization → context_ir_enabled` 映射；官方本轮仅由 `2.0.4` 升至 `2.0.5`，未更新替代该协议行为。`newapi-media-task-v1` 与 `seedance-videos-compatible` 则采用官方 `2.0.2` 原包与匹配源码，完整引入尾帧参考及结果地址解析更新。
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

### 2026-11-29：移除创作台技能胶囊

- 创作台输入框下方不再显示技能推荐胶囊、“换一组”“更多技能”及技能预览浮层，模板区直接承接输入区，沿用现有模板间距。
- 清理推荐专用组件、随机推荐与宽度测量、加载状态、CSS 及六份对应语言文案；保留输入框 `@` 技能候选、引用解析、权限检查与生成提交协议。技能库入口继续保留。
- 代码入口为 `web/src/pages/create/index.tsx`、`creation-workspace.tsx`、`creation-workspace-empty.tsx`、`creation-product.css` 和 `web/src/i18n/messages/areas/create/`。未删除整个源文件或测试文件；验证结果见本次交付说明。

### 2026-11-29：创作台顶栏与内容密度调整

- 工作区顶栏移除色底、边框、模糊和面包屑，保留按钮、工具插槽及移动端菜单。创作首页进一步将操作区浮在页面之上，把剧照和渐变背景移到首页外壳，使背景延伸到顶部，不再留下独立的 56px 底色条；页面仍为按钮预留安全空间，历史异常提示和滚动后的快捷输入避让顶部操作区。
- 侧栏品牌区恢复真实 Logo＋站点标题；收起态仅一个 Logo 按钮负责展开，展开后仍可回首页并单独收起。键盘触发切换时将焦点交给新按钮，外部状态变化不抢焦点。删除仅用于原品牌区的 `web/src/components/layout/team-space-switcher.tsx`，保留公司与团队及右上空间目录入口。
- 开场标题改用 `--typ-display-md`（32px）；输入区到模板上边距为 12px，模板到创作台内嵌灵感区间距为桌面 16/16px、手机 12/12px。按用户追加要求，将首页顶部留白由 8vh 的 clamp 改为直接 1vh，窄屏同步；独立灵感页面间距不变。
- 入口为 `web/src/components/layout/workspace-top-bar.tsx`、`workspace-sidebar-nav.tsx`、`workspace-sidebar-history.css`、`web/src/styles/globals.css`、`workspace-product.css`、`web/src/pages/create/index.tsx`、`creation-product.css`、`web/src/components/creation-templates/creation-templates.css`、`web/src/pages/inspirations/inspirations.css`。
- 验证边界：首版透明化已通过构建、lint及38项组合测试，团队DOM用例在导入阶段30秒超时；另有焦点专项4项通过。首版真实页面已检查明暗、390px、Logo键盘展开和空间目录。后续修正“顶部仍有底色条”和改为1vh时，用户明确要求不编译测试，因此最终样式未再构建或浏览器验收，不将前述首版结果当作最终视觉通过。未提交、未部署。

### 2026-11-29：精简顶栏右侧入口

- 按用户要求移除顶栏主题切换、团队邀请、空间额度和问题反馈四个按钮，保留积分、语言、系统公告、账户菜单、移动端侧栏按钮及页面工具插槽。
- 只清理 `web/src/components/layout/workspace-top-bar.tsx` 中四个入口的 JSX、图标、事件导入及主题状态订阅；团队积分仍按当前空间显示，其他页面的共享功能与组件保留。本记录替代上条关于右上空间目录入口保留的约定。
- 按用户要求未编译、未运行测试或浏览器验收，仅核对代码引用与差异。未删除整个文件，未提交、未部署。

### 2026-11-29：账户菜单入口与头像复用

- 账户身份区保留头像、邮箱、昵称和用户组徽章，角色标签替换为“个人主页”浅底圆角按钮与箭头，进入 `/settings?section=profile`；账户操作列表用“问题反馈”替换原设置入口，点击先关闭账户浮层再打开独立反馈弹窗，沿用反馈功能开关。
- 侧栏“公司与团队”入口移入头像菜单推广中心之前，命名“团队创作”，进入 `/teams`；显示当前路由对应的空间名和用户可用积分，个人页显示个人空间余额，团队页只显示该团队成员账户余额，不混用公共池/冻结额，不把失败或缺失结果显示为零。保留团队内成员、钱包导航。
- 团队工作区仅新增放行个人反馈的读取本人记录、提交反馈与上传附件三种接口，不扩大其他接口权限；后端鉴权与数据归属检查不变。
- 自上传头像新增页内内存共享：同账号同版本并发请求合并，菜单或设置页重建图片时直接使用已加载对象 URL；账号或头像变更时释放旧缓存并取消旧请求，不做跨刷新持久化。第三方头像继续原有直接加载，设置页资料查询骨架仍按原数据查询流程显示。
- 修改入口为账户卡片/菜单及样式、侧栏导航、`user-avatar.tsx`、新增 `web/src/services/user-avatar-cache.ts`、`workspace-routes.ts` 和六种语言的账户文案。按用户要求未编译、测试或浏览器验收，仅进行引用、类型合同及差异的静态核对；未提交、未部署。

### 2026-11-29：完整移除创作模板

- 按用户最终要求删除创作模板功能，取代此前关于模板中心、首页模板展示和保存模板的全部保留约定；本轮曾实施的模板中心改版与分页也随功能一起移除。创作台输入区下直接承接现有灵感区。
- 删除模板中心和后台模板管理页面、共享模板卡片/保存弹窗/启动钩子、画布模板选择器、模板 API 及后端领域/模型/仓储/handler/bridge/别名；同步清理用户/后台导航、懒加载与预取、游客路由、六种语言导航键，以及创作台、电商和图片/视频工作台的保存入口与 `?template=` 恢复逻辑。
- 定制迁移 128 删除 `creation_templates`，125–127 转入退场账本，仅用于校验已有升级历史；移除模型注册、默认模板初始化及 SQLite → PostgreSQL 迁移清单。原画布、公开分享、资源文件、灵感与历史审计保留，其他同名提示词/模型参数模板不属于此功能。
- 按用户要求只做静态引用、调用链与差异核对及改动文件格式化，未编译、测试或浏览器验收；本轮未执行数据库迁移、未提交、未部署。

### 2026-11-29：恢复创作台技能胶囊

- 按用户确认的方案，在个人创作台空态输入框和灵感区之间恢复技能胶囊，替代此前移除整行技能推荐的约定。技能区与 1040px 输入框对齐、上间距 16px，最多展示 6 个已加入技能；浅底细边配小图标与名称，已引用显示勾选，换一组保持稳定到下一次主动切换，窄屏可横滑。
- 点击技能沿用现有 `@` 引用与去重逻辑，焦点回到输入框；独立简介入口支持鼠标、键盘和触屏，简介直接使用已加载的目录文案，不额外下载技能详情或展示媒体。保留技能库与详情入口、加载/空态/失败重试和账号权限隔离，不恢复已删除的创作模板。
- 修改入口为 `web/src/pages/create/index.tsx`、`creation-workspace-empty.tsx`、`creation-workspace.tsx`、`creation-product.css` 和六份 `web/src/i18n/messages/areas/create/` 文案。按用户要求只做静态核对与格式化，未编译、测试或浏览器验收；无整文件删除，未提交、未部署。

### 2026-11-29：技能胶囊单行与悬停简介

- 按用户追加要求删除可见“常用技能”标题及胶囊尾部简介图标，胶囊、“换一组”和“更多技能”同排且不换行；动作位于右侧，胶囊超宽时横向滚动。
- 简介由整个胶囊悬停触发，键盘仍可打开并进入预览，点击胶囊保持引用与输入框焦点回移；清理独立简介按钮及其专用样式、六语言文案，不新增详情网络请求。
- 修改 `creation-workspace-empty.tsx`、`creation-product.css` 与六语言创作页文案；仅做格式化和静态核对，未编译、测试或浏览器验收，无文件删除，未提交、未部署。

### 2026-11-29：收紧技能胶囊间距

- 技能胶囊与输入区之间的上间距由 16px 改为 8px（`--space-2`），同排布局与悬停简介保持。入口为 `web/src/pages/create/creation-product.css`；只核对差异并格式化，未编译、测试或浏览器验收。

### 2026-11-29：灵感作品布局与投稿审核

- 按用户确认方案重做新建/编辑：取消文本选项和一句话描述，图片仅作品，视频保留封面与截帧，作品/封面/参考缩为紧凑媒体行；画布模板选择前置，选中后隐藏并不提交普通媒体与提示词字段。
- 卡片显示左上分类和封面下标题，移除封面点赞/分享。详情采用作品主舞台与底部作者/操作，图片、视频和旧文本共用结构，真实作者信息由后端提供；点赞保留本地行为，分享限公开通过版本。修复详情读缓存总是前插导致的点击重排。
- 新增后台灵感审核页面；新建和每次编辑待审、通过后公开，修订号防止陈旧编辑与误审。定制迁移 129 保留旧作品并转待审、删除用户描述列，旧文本可读但编辑需改类型，旧画布显式准备快照后审核。画布快照、白名单与资源副本保证审核内容固定、复制后独立，原画布分享功能保留。
- 托管媒体和头像经灵感当前修订授权；补作品/封面/快照资源删除保护。外链仍可能由站外改内容，本地收藏不代表服务端点赞数。前端使用他人的托管参考素材时先保存为当前账号资源，生成协议继续按本人归属校验。
- 主要入口为灵感页面/API、后台审核页面、画布共享预览与后端灵感领域/桥接/仓储/handler、画布清洗及迁移；HTTP、数据库与代码地图已同步。仅做静态审查与格式化，现有相关测试的合同已同步但未运行；按用户要求未编译、测试、浏览器验收或执行迁移，未提交部署。

### 2026-11-29：灵感详情全视口播放

- 实际查看即梦视频详情后，按用户反馈将灵感详情从普通居中弹窗和独立底栏调整为完整视口媒体层，保留原比例、黑色留边与底部作者/操作浮层；不增加顶部其它作品缩略条。作品信息改为默认收起的侧面板，不再参与播放器高度分配。
- 详情懒加载现有 Vidstack 播放器，新增可选封面、浮层 children、控件色系和大小布局参数；灵感使用深色及固定底部控件，其他调用默认行为保留。视频浮层随播放控件显隐，键盘焦点、信息面板和管理菜单打开时保持可用；尺寸限制只作用于灵感弹窗。
- 入口为 `web/src/pages/inspirations/inspiration-detail-modal.tsx`、`inspirations.css`、`web/src/components/video-player.tsx`。在已有本地服务真实打开作品，检查 1440×900 与 390×844 的外壳/媒体边界、作品信息、控件位置及播放空闲隐藏；外壳从 (0,0) 覆盖视口、scrollHeight 等于视口高，视频保持 contain。未重新构建、运行自动化测试或部署。

### 2026-11-29：灵感播放器独立控件

- 按用户要求参考即梦视频详情的控件比例与交互，灵感详情不再渲染 `DefaultVideoLayout`；保留 Vidstack 媒体引擎，独立组合进度、时间、播放、音量和全屏基础组件。默认2px通栏进度，悬停/拖动加粗；20px透明图标与真实分钟秒数分列两侧，音量滑条按需显示，底部渐变和控件160ms显隐。
- 增加清屏开关，仅隐藏作者/作品操作，播放操作仍可唤回；Escape先退出清屏。暂停、加载、拖动、键盘聚焦或作品信息/菜单打开时保持控件可见，普通播放空闲时隐藏。没有多码率来源时不虚构清晰度菜单。
- 新增 `web/src/pages/inspirations/inspiration-video-controls.tsx` 与对应CSS，`VideoPlayer` 提供自定义控件插槽并传递无音轨状态；清除灵感对默认vds控件的布局覆盖和已无调用的色系/大小布局接口，画布等其它播放器继续默认布局。
- 已在现有本地服务检查1440×900和390×844真实视频页面：默认布局DOM为0，播放/暂停、键盘快退快进、拖动进度、静音、清屏/Escape及作品信息键盘打开可用，媒体与外壳保持视口范围。系统全屏按钮在内置浏览器未实际进入全屏，保留库原生能力，未宣称该项验证通过；未构建、运行自动化测试或部署。

### 2026-11-29：灵感作品管理菜单避让播放控件

- 作品详情的编辑/删除菜单改为向上展开；打开时提升作品浮层层级，避免播放进度条遮挡菜单或截获点击，菜单仍挂载在播放器内部。
- 入口为 `web/src/pages/inspirations/inspiration-detail-modal.tsx` 与 `inspirations.css`。已在现有本地服务检查桌面与窄屏展示，实际点击编辑进入表单；桌面两个菜单项的中心均命中菜单自身，未执行删除。完成改动文件格式化和差异检查，未编译、运行自动化测试或部署。

### 2026-11-29：技能库发现布局与废弃代码清理

- 根据用户确认的 Lalor 参考方向，技能库采用横向范围导航、热门主预览与紧凑列表、分类胶囊和媒体封面卡片。保留四种范围、搜索防抖、服务端排序、两套分类、20/40/80分页、深链详情、收藏/加入与管理员安装/编辑/工作台操作。
- 热门仅取公开、最多加入、第一页且无搜索分类的结果；记录成功查询的来源，避免清空搜索时把旧结果误标热门。主预览默认选前五项中有图片的技能，排行顺序不变；媒体仅使用已有展示素材，图片懒加载，视频进入视口才加载首帧并按交互预览。
- 直接替换旧结构；清理活跃全局样式与两套主题中约883行旧技能规则，删除旧字形/分组辅助函数、六份废弃文案键及原布局专属测试断言，权限测试定位同步语义标签。未删除整份文件，也未保留旧页面开关或兼容分支。
- 在已有本地服务检查1440×900、1024×768、768×1024、390×844及内置面板宽度，验证明暗主题、热门切换、搜索空态/清除、分类、我的技能、分类弹窗和详情。页面无横向溢出，桌面四列、手机单列与两列范围导航，键盘热门项焦点为2px可见轮廓。未执行加入/删除/分类创建等写操作，策展二级分类与减少动态效果仅核对代码，视频预览成功路径受部分既有外链失效限制。已格式化本次页面文件并检查差异，按用户要求未构建、类型检查、自动化测试或部署。

### 2026-11-29：创作台背景去图与主题统一

- 读取即梦首页 HomeCreate 脚本、实际DOM与CSS后，参考其顶部局部柔光向下消退的结构，使用两层径向渐变、一层低对比明暗渐变和不透明语义底色实现。沿用现有布局、32px标题、1vh留白、技能间距与浮动顶栏；没有引入背景动画、图片、SVG纹理或运行时绘制。
- 删除 `creation-product.css` 明暗剧照伪元素、滤镜/遮罩及旧背景token；移除龙影水墨和云鹤仙观的首页图片层、专用isolation与共享纹理选择器中的首页分支。原照片仍用于风格选择与灵感，皮肤hero仍用于登录场景，因此未删除共享资源文件。
- 已在真实本地首页检查经典明暗1440×900、浅色390×844、龙影水墨浅色与云鹤仙观深色，背景计算值仅为CSS渐变、伪元素content为none，顶栏和首页均从y=0开始；手机宽度与scrollWidth均为390，标题32px、顶部间距8.44px。静态复核其余皮肤组合；未穷举全部视口和皮肤明暗组合。验证后恢复经典深色。页面CSS已格式化、差异检查通过，未编译、自动化测试或部署。

### 2026-11-30：输入框细腻流影与聚焦退场

- 在用户确认基础上，参考即梦输入框闲置流影与聚焦退场交互，自行实现两片低饱和蓝青反射和窄幅柔亮边缘，主要分布在输入框下部；使用CSS渐变与14/19秒不同步的transform交错缓动，明暗分别调整强度，没有复制其MeshGradient着色器或增加依赖。
- `creation-workspace.tsx` 只在首页输入形态、无文字/附件且未忙碌时标记空白；`creation-product.css` 用伪元素承载，不挡文字和按钮。聚焦600ms淡出并暂停，有内容保持隐藏，清空失焦恢复；IntersectionObserver与页面可见性共同控制离屏/后台暂停，观察实际DOM节点以覆盖优化面板切换时的节点替换；减少动态效果与no-motion关闭装饰。
- 已在现有本地服务验证经典明暗1440×900与浅色390×844：空白流影运行，聚焦opacity=0且paused，输入文字并失焦仍隐藏，清空失焦恢复，滚动离屏后paused；手机页面宽度390无横向溢出。验证文本已清空，主题恢复经典深色。附件/忙碌/减少动态效果、后台切换和节点替换路径仅静态审查；未编译、类型检查、自动化测试或部署。已格式化变更文件并通过差异检查，无文件删除。

### 2026-11-30：增强输入框流影的运动可见性

- 用户反馈初版近乎静止；浏览器采样确认动画存在，但单程14/19秒、中心位于框外下方和低透明度使变化难以察觉。替换原关键帧为8/11秒两条独立闭合路径，扩大横纵位移和形变，将色影中心移入输入框并增加局部对比；负延迟让初次展示直接处于流动阶段，不增加运行时动画逻辑或依赖。
- 聚焦600ms淡出、内容/附件/忙碌时隐藏、离屏/后台暂停和减少动态效果关闭继续沿用。真实本地预览在刷新后检查桌面1440×900与面板窄屏、经典明暗，连续观察到光影位置/形状变化；计算transform随时间变化，聚焦仍暂停并淡出。一次热更新保留的暂停状态在刷新后恢复，本轮未据此添加额外兼容分支。未编译或自动化测试，已格式化CSS并完成差异检查。

### 2026-11-30：修复创作台外沿圆角露底

- 根因是创作台外层stage仍继承共享12px圆角和overflow裁切，既有直角规则只匹配非spatial页面。将创作台的is-creation-workspace加入原直角规则，空态与对话均生效；输入框和卡片圆角不变，不增加尾部覆盖或修改主题切换动画。
- 在已有本地页面切换浅色再切回深色，stage计算圆角均为0，四角命中首页内容，输入面板保持16px；窄屏截图确认无圆角露底。作用域通过真实路由class核对，团队创作路径同样使用该class。本轮未编译或自动化测试，差异检查通过，无文件删除。

### 2026-11-30：工作台菜单精修与字体统一

- 按已确认的六项方案保留侧栏底色、宽度、行高、圆角及400字重，收敛导航重复CSS；主导航暗色图文提亮、统一20px图标容器与8px图文间距，New移至行尾并避让皮肤装饰，快捷键显隐保留占位。悬停轻于持续选中，移除逐项入场，保留键盘焦点和减少动态效果；浅色分组文字加深以改善对比度。
- 根AntD绑定现有字体token，移除body第二套行内字体；仅语言和账户浮层添加单层外壳淡边与现有双层阴影，其它Select/Dropdown/Popover仍保持原合同。不新增依赖、测试文件或独立演示页，不删除已有文件。
- 现有5个专项文件共28个测试通过（导航状态、路由加载、侧栏主题、AntD主题、菜单密度）。真实页面检查经典明暗、1440px桌面及390px手机、展开/收起、Logo焦点交接、语言和账户浮层；菜单保持36px/8px，手机无横向溢出，账户内部容器无重复阴影。英文长菜单保持单行截断并避让New，选中路由仅有一个底板；浅色主导航分组对比度约4.91:1，键盘焦点有2px轮廓。验证后恢复中文、经典深色、创作台和原视口。减少动态效果和非经典皮肤采用源码复核，未宣称完成全部运行验收。
- 完整前端构建尝试在本次未修改的 `web/src/pages/inspirations/index.tsx` 读取 `UserInspiration.description` 时被类型错误阻塞，未记为构建通过。共享工作区的其它改动保持，未提交、推送或部署。

### 2026-11-30：个人创作台生成、画布与 Agent 入口整合

- 按用户确认的整套方案，个人空间首页增加“生成 / 画布”页签。生成区将 Agent、图片、视频、文本收进输入框内的模式菜单，参考素材改为左侧叠卡入口，模型选择器收窄，发送使用圆形向上箭头；顶部纯CSS蓝青柔光保留，旧双层流影替换为单条细边9秒流动，聚焦及非空/忙碌时隐藏，离屏/后台暂停并遵循减少动态效果。
- Agent模式通过页内挂载槽复用布局中唯一助手实例，保留会话、模型、技能、审批、停止、队列和事件流，不创建多个命名Agent或将其伪装成文本生成。关联项目只接受当前账号已有项目，服务端校验归属并读取基本资料、冻结用户与项目偏好；普通项目上下文不开放画布或短剧写工具。
- 画布页签读取最近3个普通画布并在服务端排除教学用途；有0–2个时补教程卡，有3个时保留文字教程入口。紧凑文本输入先创建并保存画布，再在新标签页以选定模型启动真实Agent；交接使用固定请求/会话身份、持久化完整请求和回执及跨标签互斥，超时重试沿用原幂等键，恢复不得清除后续轮次的待确认请求。会话快照合并保留其它标签新建的会话，当前会话选择按标签保存；这不等于同一会话草稿已获得完整跨标签隔离。
- 新手引导覆盖移动缩放、添加文字、添加图片、连接节点、填写提示词与认识Agent共6步；按账号复用同一教学画布，可再次打开而不清空练习节点，教程本身不自动提交生成。教学用途随画布同步，普通最近列表与教程入口分开处理；团队空间不增加本次个人入口。
- 主要入口为 `web/src/pages/create/`、`components/creation-mode-menu.tsx`、`components/agent/`、`components/canvas/canvas-cloud-agent-panel.tsx`、`pages/canvas/project.tsx`、`lib/canvas/canvas-onboarding.ts`、`services/canvas-agent-launch.ts`、`cloud-agent-conversations.ts` 及后端Agent项目上下文、画布用途与分页过滤。替换已退场的三模式外置胶囊和双流影，不保留旧入口兼容分支；保留本次范围外的定制。
- 完整前端构建、后端 `go build -p 1 ./...`、前端 lint 和差异检查通过；8个既有前端专项文件共75项通过，其中历史和面板的负载超时用例在编译完成后单独复跑通过，面板专项另覆盖32项真实组件场景。后端项目上下文归属、偏好、并发幂等和教学画布分页专项通过；OpenAPI YAML解析与字段检查通过。
- 在真实编译页面核对经典明暗主题、1440px桌面和390px手机布局、单实例页内Agent、文本模型入口、细边动画及聚焦暂停；手机无页面横向溢出。实际执行一次纯文本交接：原创作页保留，新标签画布打开、Agent按选定模型收到原文并返回结果；教程确认、添加文本、跳步、关闭与恢复进度、复用既有节点均已检查。未运行全部皮肤、屏幕阅读器、PostgreSQL/Redis集成或图片/视频付费生成流程；减少动态效果与其余教程步骤采用代码核对。未提交、推送或部署。

### 2026-11-30：侧栏节奏与账户弹窗层级精修

- 按用户确认的Affect UI借鉴方案，保留侧栏底色、224px宽、36px行高、8px圆角、14px/400正文、统一图标与左侧选中竖线；弱化选中底板描边并取消内高光，分组标题对齐图标盒，字距改为0.02em，移除组间重复顶部留白及旧固定黑色分隔规则。
- 账户保留现有外壳宽度、圆角和边影；昵称突出、个人主页轻量化，存储去掉白底图标块和整圈强描边，已用与总量分层。功能行与日志、主题共用尺寸和对齐，退出登录移至末尾；团队余额独立换行并保留六位精度及原加载/权限语义。旧账户布局CSS随真实组件替换移除，无文件删除或新增依赖。
- 补齐键盘打开进入首链接、Tab顺序及Escape回头像；Escape限定真实DOM边界，不截获更新日志门户事件。主题label关联原Switch，点击文字也能切换；退出按钮专用规则抵消AntD图标的负外边距，触控行44px，减少动态效果继续生效。
- 完整前端构建与lint通过；现有侧栏状态、存储、菜单密度、登录入口、主题共5个专项文件23项通过，团队积分精度专项1项通过（其余8项按名称过滤）；未新增测试文件。两份账户组件的Impeccable静态扫描无发现，定向Prettier及差异检查通过。
- 真实编译页面检查经典明暗、1440px/1280px桌面、390px与320px窄屏：菜单保持既定尺寸，分组标题与图标盒同为x=20px，普通账户行36px且全部图标列一致，六位余额完整，无页面横向溢出。验证Enter/ArrowDown打开、Tab进入存储、Escape返回头像、日志与反馈独立关闭、主题整行切换、退出焦点红色以及侧栏收起/展开；未执行退出或提交反馈。恢复经典深色与原视口。长昵称/长团队名、存储失败UI、真实触控、全部皮肤及减少动态效果未逐项运行覆盖，相应布局与状态分支采用代码复核。未提交、推送或部署。

### 2026-11-30：统一创作输入与可操作高亮教学

- 按追加确认，替换此前将助手浮窗挂到首页的实现；删除 `agent-inline-mount.tsx`、`agent-inline.css` 和全局面板专用分支。四模式共用创作台输入与消息布局，Agent每轮绑定当前创作ID，运行详情和审批使用既有事件与API，首轮不读取全局助手历史；模型、项目、技能和资料随请求冻结，恢复只读取原轮次。
- 输入区无素材时叠卡在左、文字在右上；有素材时使用顶部紧凑缩略条和下方文字。画布入口使用同一输入组件的紧凑形态，展开后不受门户弹层焦点影响；技能选择和@候选可直接引用已加入技能与当前素材。新标签交接先保存实际节点与资源，再发送固定身份首轮；TXT/Markdown上传携带正文，既有文本素材携带服务端身份。
- 顶部点阵仅在柔光区域渐隐，生成/画布页签用蓝青和少量暖色选中材质，画布快捷链接居中并减小空白。重建12步教学遮罩、动态镂空与目标旁提示卡；添加/右键子菜单和模型弹层可操作，连线步骤开放节点间区域。旧教学进度升级为v2但不清理练习画布节点。
- 后端校验图片/纯文本资源、文本素材与Agent关联归属；已存在的Agent请求及运行身份禁止后续同步剥除或换绑，明确返回消息冲突。创作历史媒体准备保留文本素材身份，不冒充上传文件。移除调查阶段日志和临时代理探针，保留范围外修改。
- 验证包含前后端全量编译、lint、现有创作/Agent/历史/键盘专项；真实页面核对独立Agent首轮与回复、刷新恢复、模型弹层不折叠、上方素材下方输入及@候选、教程节点创建/提示词填写/模型选择。未执行图片或视频付费生成、PostgreSQL集成、全皮肤及真实触屏验收；最终检查结果见本轮交付。未提交、推送或部署。

### 2026-11-30：生成区 Agent 与页面同步提示退场

- 按用户确认删除生成区Agent菜单、执行控制器、专用消息视图、项目选择、相关前后端参数/上下文及专属测试段。完整删除 `use-creation-agent.ts`、`creation-agent-message.tsx`、`creation-history-conflicts.tsx` 与 `cloud_agent_input_resources.go`；共享画布Agent和逻辑模型看图能力保留，不删除运行数据。
- 初次进入与新建创作使用文本模式；移除模式持久偏好，图片/视频模型参数仍正常记忆，选取已有创作时可按消息恢复对应普通模式。
- 删除页面同步/冲突/读取失败提示及六种语言的历史副本文案；后台同步和冲突备份继续，读取失败保留重试入口，实际生成/上传写入失败仍按原操作反馈。
- API、数据库JSON说明与有效清单同步收敛。前端完整构建、后端 `go build -p 1 ./...`、lint及差异检查通过；历史/画布交接/页面上下文63项、生成参数/拖放/提交门17项、默认文本1项通过。助手面板外层30秒检查两次超时后直接运行相同fixture，32项场景全部通过；后端偏好、短剧、无画布运行、文本运行与历史专项通过。真实页面确认默认文本、三模式菜单、切换图片后刷新回文本、历史状态行消失及画布入口保留。未运行PostgreSQL/Redis集成、全皮肤或付费生成；未提交、推送或部署。

### 2026-11-30：工作台菜单两轮精修

- 统一字体、导航图文与状态反馈，整理New和快捷键占位；选中态减轻描边并取消内高光，分组间距与标题起点统一。账户存储去掉反色图标块和强边框，统一功能、更新日志及主题行，退出登录移到末尾。
- 补齐账户键盘打开后的首焦点和Escape回焦点，日志门户保留独立键盘关闭；主题文字可点击，退出图标消除负外边距。保留既有业务查询、权限和加载语义。
- 本次只上传本聊天可独立成立的修改；个人主页按钮与团队余额排版依赖其它未提交入口改造，保留在工作区，未纳入本次提交。头像缓存、品牌折叠、顶栏精简、模板退场及其它页面和后端变更均不纳入。
- 组合工作区完成构建、lint、24项专项测试及经典明暗/桌面/320与390px窄屏运行检查；拆分提交树单独进行类型、构建和相关专项验证，具体结果随本次交付说明。未新增测试文件、未发版或部署。

### 2026-11-30：创作台多色页签与输入工具精修

- 按用户确认保留多色页签和技能、分类横向滚动。生成/画布入口收为248px宽、36px选项高，以蓝青叠加局部暖光，明暗各自配色；输入面板改两层短阴影并减弱点阵、顶面高光和四角线。参考叠卡72px、减小倾角，写作区和底栏左右20px、手机12px；技能胶囊32px、浅底细边，名称使用不透明正文色，辅助文案保持层级。
- 仅首页生成输入工具条重排为模式/模型/参数和技能/引用/语音/优化两组，文本流式与思考等级放入参数弹层，复用原Switch与离散滑条，保留默认意图、模型支持范围及回调。Enter/方向键打开并进入控件，Escape返回触发器，忙碌时关闭并禁用。对话态与画布入口的原工具顺序保持；窄屏按可用空间换行，模型按钮随外层缩小，录音继续使用可收缩的不换行布局。
- 工作区顶栏使用16px/1.8 Coins替换礼盒，顺序为余额与弱化单位；34px高、8px圆角、弱底细边无内高光，手机44px且不裁切数字。可见最多2位、完整提示与ARIA最多6位，个人/团队归属、负数、未知值和钱包行为保持；共享礼盒组件、画布与皮肤专属标识未修改。
- 完整前端构建、lint、定向Prettier与差异检查通过；生成配置、引用拖放真实组件、提交门、思考入口和滑条5个文件22项通过（213断言），积分入口专项1项通过（10断言）。两份TSX的Impeccable静态扫描无发现。复用现有测试文件，没有新增依赖、测试文件或独立HTML。
- 真实页面检查经典明暗、1440px/1280px桌面、390px/320px窄屏及生成/画布切换，技能文字为rgb(243,243,245)、opacity为1，技能与分类overflow-x均保留auto。核对参数开关和档位回显、Escape回焦点、参考素材选择器打开/取消、模型按钮不越界；恢复默认思考、流式开启和经典深色，未提交生成或上传。最终构建已更新默认3000预览，临时3001开发预览已停止。真实录音、触控设备、负数/大额余额、全部皮肤、减少动态效果及屏幕阅读器未逐项运行覆盖，相关分支采用代码核对。未提交、推送或部署。

### 2026-11-30：彩色积分入口与手机页签减重

- 按用户反馈，工作区积分入口在原Lucide Coins内使用唯一ID的金橙渐变描边，显示20px图标与余额，移除单位文字及其CSS；默认透明底、无边框和阴影，悬停/按下保留4%/6%弱底与键盘焦点。保留个人/团队归属、2位可见/6位完整提示、负值、未知值及钱包行为。
- 页签表面绘制统一移至伪元素；手机与触控在44px命中区域内显示36px轨道和32px选中面、228px宽，保留多色渐变及原选择语义。替换旧触控增高规则，不同时保留两套表面。
- 删除活动全局中旧反馈按钮及单位样式、极窄屏隐藏积分图标规则；删除语言菜单失效反馈选择器、团队目录的旧space-credit-pill规则，以及两套皮肤的顶栏积分底色/hover覆盖。后四个文件共62行纯删除，团队目录仍用的适配和画布共享礼盒、主题积分标识保留；未删除整份历史分片文件或扩展到无关代码清理。
- 前端完整构建、定向Prettier和差异检查通过，现有积分专项1项/12断言通过。真实页面检查经典明暗1440px桌面、390px与320px手机，默认积分表面rgba(0,0,0,0)、border0、无阴影；SVG渐变ID与描边匹配，数字单独展示。手机计算轨道36px、选中32px、按钮44px，页面无横向溢出；验证生成/画布切换和键盘激活，以及积分中心打开与Escape关闭，未执行支付。最终3000构建已更新，临时3001服务已停止，恢复深色及原视口。两套皮肤和reduced-motion采用源码核对，未实测团队钱包、负数/大额余额或真实触控。未提交、推送或部署。

### 2026-11-30：灵感分类与作品文字清晰度

- 核对真实计算样式：分类筛选和技能“换一组/更多技能”原为72%前景色，作品标题原为不透明近白，封面分类原本已是纯白。直接修改原规则与组件色token，深色分类、标题及技能操作统一纯白，浅色仍用不透明正文色，选中项反色与禁用反馈保留。
- 灵感分类从12px升到14px；封面分类从12px/400升到13px/500，深色底透明度58%升到70%，不重复覆盖已有白字。技能推荐与分类横向滚动、四列封面布局和业务行为保持，无文件删除、依赖或测试新增。
- 前端完整构建、Prettier和差异检查通过；真实默认3000页面核对经典明暗、1280px桌面和390px手机。深色四类文字均为oklch(1 0 0)、opacity1，浅色封面外文字为rgb(29,29,33)；分类14px，封面分类13px/500，手机页面无横向溢出，技能与分类overflow-x仍为auto。恢复深色及原视口。两套皮肤、真实触控和屏幕阅读器未逐项运行覆盖，本轮纯CSS未新增或重复运行逻辑测试；未提交、推送或部署。

### 2026-11-30：技能库卡片与发现区精修

- 保留四范围、左侧精选与右侧五项热门、分类和4/3/2/1列网格。精选标题和简介各预留两行、分类与作者增加轻分隔，查看技能降为普通按钮；热门悬停使用弱底，当前预览使用独立中性底色和边界，人数固定右对齐。
- 媒体与加载骨架统一16:9；缺失或失效媒体用类别图标和轻底色，移除重复名称与分类及其废弃样式。卡片正文标题与摘要各预留两行，作者和统计保持同一底线，统计区以细线分隔；使用现有短阴影并弱化已加入边界。分类字重固定，修正二级分类旧背景盖住悬停反馈的问题。
- 未改数据、权限、排序、加入收藏、媒体选择或视频播放逻辑，未新增依赖、测试文件或删除文件。前端完整构建通过；全局Bun 1.4.2的既有用户权限专项两次停在加载阶段，终止后改用机器上现有的项目声明版本Bun 1.3.9，2项测试、17条断言全部通过。定向Prettier、差异检查通过，两个TSX的Impeccable静态检测无发现。
- 真实构建页面核对经典明暗、1440px桌面、1024/768px及断点附近、390/320px窄屏，未发现页面横向溢出；确认16:9媒体、42px标题槽、两行摘要、热门切换高度稳定和Tab/Enter焦点，分类、搜索空态/清除及详情入口正常。真实触屏、全部皮肤、屏幕阅读器、异常作者长度及视频成功播放未逐项覆盖，减少动态效果和媒体失败分支采用源码复核。未提交、推送或部署。

### 2026-11-30：素材库浏览布局重设计

- 素材页移除二级纵向分类栏，以横向类型导航和单工具栏组织搜索、文件夹、业务分类与密度；批量模式原位替换，保留跨页选择，进入/退出时交接键盘焦点。卡片4:3完整预览、标题固定两行、规格单行，铅笔入口常可发现；来源、时间与项目归属收进档案。
- 档案改用AppDrawer，保留全部媒体、角色设定与方舟认证分支，主预览在前、规格和归档信息分组，手机满宽；画布直接打开共享档案也加载同一样式。容量只读/超额保留文字，加载、刷新、错误、本地缓存与无结果区分呈现。
- 删除旧页专用布局、叠图空态及六张主题专用装饰图、主题字段和失效导出；Eagle、选择器共用的封面、多选、音频、档案与网格规则保留，并将Eagle独有旧几何限定到其真实根。未新增依赖、测试文件或兼容实现。
- 已有素材专项37项通过；同步后的布局/密度专项13项通过（其中5项与前轮重复），合计45个既有用例覆盖格式、多选、跨页删除、改名、工具栏与密度。前端构建和lint通过，三个TSX的Impeccable静态检查无发现；真实页面核对经典明暗、1440/768/390/320px布局、搜索空结果/清除、类型筛选、跨页选择、键盘进入/退出多选、分类弹窗取消和手机满宽档案，页面无横向溢出。
- 本地旧素材存在未绑定资源标识、缩略图不可用的记录，按真实数据呈现；未执行真实上传、删除、共享或认证写入。全部皮肤、真实触屏、屏幕阅读器、连接故障与超额容量未逐项运行覆盖，相关分支和reduced-motion采用源码核对。未提交、推送或部署。

### 2026-11-30：官方素材浏览与个人主题选择退场

- 素材库个人空间增加“我的素材／官方素材”来源切换，官方页使用现有发布接口提供搜索、类型和业务分类筛选、密度、分页、独立详情与加入个人库。详情重新确认发布状态，按资源标识解析媒体地址，呈现来源和授权说明；未提供授权时明确提示。现有后端仅接受图片/视频类型筛选和五种普通业务分类，因此不生成必然失败的音频/角色/方舟认证筛选请求；全部列表仍能展示音频和角色，角色仅可查看并指引画布引用，不调用不支持的个人导入。
- 导入按账号及会话隔离，防连续提交；写成功后取消旧列表读取再更新已加入状态，刷新失败不误报写失败。同账号离开官方页仍刷新个人列表，换账号则丢弃旧结果；音视频手动重试重新挂载，自动资源地址刷新仍保留播放进度。
- 个人主页删除界面主题选择，清理个人skinId、覆盖解析hook、枚举和六种语言专属文案；所有界面直接读取管理员站点主题。明暗模式及个人助手形象、私有上传和账号隔离保持。同步相关专题文档及原有测试，无新增兼容层、测试文件或整文件删除。
- 主题相关11项、素材布局/密度13项专项通过；原有素材交互harness扩充后6项真实React用例通过，覆盖原改名与官方库查询、导入错误/重试/连点锁/旧请求、详情下架、稳定URL重试、换账号及卸载。完整前端构建、lint、定向格式化和差异检查通过，设计静态检查无发现。真实页面读取当前官方素材，核对预览/授权详情、类型筛选与空结果、来源键盘切换、经典明暗及1440/320px无横向溢出，个人界面主题入口已移除。
- 没有向真实账号导入素材或改动服务端配置；写操作通过模拟API的真实React测试验证。真实视频/音频成功播放、团队账户、全部皮肤、屏幕阅读器和真实触屏未逐项运行覆盖。未提交、推送或部署。

### 2026-11-30：官方两次发布全量同步

- 从本地 `b0838b36` 的隔离工作树执行 `git pull --no-rebase --no-ff --no-commit --no-tags upstream a2ecc6a083431886a9b78b5d78dce047fd7c6cc2`。合并范围包含官方 `v1.8.7.2` 与 `v1.9.0`，同时复核此前已合入的官方变化和最终树；本地同名私有标签不作为官方基线。
- 逐段引入三类积分池、Agent 冷归档和完整 SSE 分帧、请求协议编辑与快照绑定、跨渠道模型分组、即梦导入、短剧分段制作与剪辑、精选技能和灵感离线内容包。官方迁移 110–119 与原文、名称、checksum 一致，定制 129 与三类迁移账本校验保留；优化费、按次分时价、手工用量、重试证据接入官方预留、结算和退款链。
- 主页默认文本和生成/画布入口、导航历史、Lumi、素材库与官方素材来源、个人皮肤退场、自建灵感审核快照、S3 直传/CDN、X-Visitor-IP、私有发布及升级器来源继续保留。短剧技能选读采用官方新入口，删除获批的旧选择器、专用样式和 API 包装；另经用户确认删除已无调用且与官方解析器重复的 `backend/internal/app/skill_context.go`。
- 按官方迁移旧技能目录、图库文件与重复构建产物，保留官方新包、许可、退休逻辑与既有用户关系；16 个内容等价插件保留已发布 ZIP 身份，真正发生协议变化的包采用官方新版本，详细例外见上方有效清单。
- 补回历史覆盖的通用身份验证文案、画布节点输入与图片预览样式及手势性能观察；没有定制依据的旧覆盖不继续保护。本地 CDN 强制刷新与官方分镜并发缩略图请求统一到同一代请求，旧代及跨账号结果仍拒绝。
- 对逐字节校验的电商技能许可/正文、图库署名及工具合同夹具固定 LF，保留官方内容和摘要，不放松校验。官方新增测试适配现有存储事务、任务尝试记录和本地 UI 入口；测试数据及断言继续验证真实合并后的合同。
- 验证：前端生产构建（含 TypeScript）与 lint 通过；50 个现有测试文件、356 个去重顶层用例通过，其中包括图库离线安装、精确重打包与缓存 2 项，React harness 子用例不重复计入。后端 app 去重 223 个顶层专项、23 个 HTTP 顶层专项通过，repository 重点复跑 29 项、canvas 3 项通过，另有数据库、技能、协议、资源、生产、权限等 18 个包全包通过；失败的 SQLite 句柄及测试密钥初始化夹具修复后单独复验。server 与跨库迁移 CLI 仅做编译检查，不表述为真实迁移执行。
- 插件生成 5 项通过，126 个有源码的发行包 manifest 与源码一致，30 个支付平台成员的归档格式/执行标志核验及 5 个 Windows 支付程序非法输入冒烟通过。真实前端生产构建复用现有开发后端，检查经典明暗、1440/390/320px、默认文本、参数键盘回焦、生成/画布、技能详情、素材来源与图片预览；不等同于新后端完整联调。
- 最终浏览器复验确认技能原图 Escape 只关闭顶层预览并将焦点还给原按钮；修复限定在官方新增的 `SkillShowcaseCover` 调用方，不改变共享弹窗行为。
- 本地未覆盖：PostgreSQL/Redis 依赖用例、Linux 图库文件锁、真实容器/Nginx/在线升级回退、真实供应商生成及支付网络、全部皮肤与触屏/屏幕阅读器。Host Updater 部分 Unix 权限与脚本夹具在 Windows 失败；原工作区 Pi Node 18 项中 16 项通过、2 项因系统禁止创建符号链接失败。原有 5 个 Windows 运行目录修复继续保留为未提交内容，不混入官方合并提交。

### 2026-11-30：个人顶栏积分合计补齐

- 根据代码复审确认，团队功能开启时个人顶栏此前读取空间划拨的通用余额，漏掉图片与视频专享积分。顶栏改为按当前路由空间选择来源：个人复用已有钱包三池合计，团队继续读取成员额度。
- 沿用现有图标、布局、精度和钱包入口；后端空间额度及团队划拨合同保持。更新现有钱包组件测试覆盖个人、团队、加载和隐藏状态，没有新增测试文件或删除文件。
- 前端完整构建（含 TypeScript）、定向 lint、Prettier 和差异检查通过；钱包与顶栏 8 个顶层测试通过，其内现有 React harness 7 项通过，覆盖团队开关、三池合计、成员/公共池区分、加载、零值、负值、精度和隐藏入口。Impeccable 源检查无发现。复用真实3000开发预览确认个人顶栏完整提示与钱包同为7.888136，Enter打开、Escape关闭并回焦；没有改动账号余额或执行支付。团队与非零专享积分使用模拟API的真实组件验证，未另做全部主题、响应式、触屏和屏幕阅读器回归；未提交、推送或部署。

### 2026-11-30：电商商品视频同页复用与独立开放

- 商品视频改在 `/ecommerce` 内懒加载并复用现有 `WorkbenchPage`，商品图片和视频保持挂载以保留各自编辑状态与已提交任务。场景、预设使用局部参数，不覆盖电商项目地址；隐藏模式的门户弹层不显示。进入视频前取得已保存的本人电商项目，保存失败可重试，账号切换拒绝旧结果。
- 新首帧成功读取后替换旧首帧，单图上限下也可多次交接；失败保留原图。跨商品的目录重试、参数复用和素材读取核对编辑世代，避免迟到结果覆盖新商品。批次冻结原项目身份，已提交任务及回执不因切换被错绑。
- 电商视频目录与生成、重试及 Worker 准入统一检查项目归属、电商总开关和商品视频子开关，取消对独立影视创作开关的依赖。系统模型和自定义渠道均传递电商项目身份；普通影视目录/路由/生成仍受原开关约束，收费、模型及资源校验保持。后台提示、OpenAPI 和 API/电商专题同步。
- 前端5个现有测试入口共9个顶层用例通过，其中电商真实组件harness共51项；另验证共享工作台的系统/自定义项目传递、首帧切换、跨商品往返迟到结果拒绝及原批次身份。完整构建、lint、定向格式和差异检查通过，设计源检查无发现。后端8个app顶层专项、HTTP电商/SSE与6种目录权限场景、OpenAPI路由专项通过；没有新增测试文件或删除文件。
- 本地真实配置为电商及商品视频开启、独立影视关闭：页内视频场景可读、图片/视频往返草稿保留、路径维持 `/ecommerce`，独立 `/toolbox/video` 仍被关闭。检查经典明暗、桌面及390/320px窄屏、键盘切换与场景弹层，无页面横向溢出；恢复原主题和视口。未运行真实收费生成、支付、上传或供应商请求，首帧与在途任务等边界采用模拟API的真实组件及后端专项；全部皮肤、真实触屏、屏幕阅读器未逐项验证。未提交、推送或部署。

### 2026-11-30：五档会员与模型专用积分

- 增加标准版、进阶版、高级版、豪华版、至尊版，分别配置月季年规格、赠月、原价与售价、积分兑换比例及联动定价、发放周期与有效期、模型额度、任务上限、额外存储、折扣、活动时间、限购及文字权益。迁移预置五档十五份零价停用草稿；管理员完成定价与上架后才能购买。
- 复用现有一次性支付、通知与对账流程，报价版本必须与购买确认一致，价格或权益变化需重新确认；付款按不可变快照开通，重复通知不重复发放。续费与换等级接续现有已购服务，年付十二个月赠三个月在月发配置下得到十五个月服务及十五期积分；没有自动扣款或即时补差价升级。
- 通用会员积分进入个人钱包并保留批次来源，可支付个人积分消费，不能通过团队划拨改变用途或期限；模型专用积分独立绑定稳定模型标识，不能跨模型使用。按模型专用、会员通用、普通余额顺序冻结，失败退回原来源，到期来源不变成可用充值余额。任务准入含排队并在事务锁内检查会员期；额外存储到期不删除文件，续期不重复叠加容量。执行中路由重试保持下单时会员倍率。
- 增加会员套餐、我的会员及后台会员管理，采用工作台token、分级徽章、月季年切换、套餐卡片和分组权益；购买前呈现实际期限、赠月与排期，个人页分模型展示余额及发放记录。单套餐用量测算复用服务端模型报价，分别展示通用和本模型专用额度，次数与秒数仅为估算；没有独立张数/秒数额度或套餐模拟器。
- 前端完整构建、最终类型检查、lint及五个现有文件的47项专项通过（237条断言）；后端app、repository、database、handler会员/支付/计费/任务准入/存储等专项通过，另验证缺失和过期方案版本禁止创建支付单。OpenAPI YAML解析、定向格式化和差异检查通过。扩充既有测试，没有新增测试文件、依赖或删除已有文件。
- 后端扩展范围验证曾遇到Windows SQLite句柄清理、目录Sync权限和测试密钥环境失败，未宣称全量测试通过；未执行PostgreSQL/Redis集成、真实支付交易或真实会员路由浏览器验收，明暗/窄屏/键盘/reduced-motion目前仅源码核对。代码留在独立会员分支，未修改真实账号数据库，未提交、推送或部署。

### 2026-11-30：会员编辑表单滚动修复

- 会员编辑分支补上已有AdminPageFrame的scroll开关，使用后台统一滚动容器，解决固定高度外层截断价格、模型权益及末尾说明输入项的问题。没有调整公共布局、套餐配置或计费行为。
- 前端完整构建、Prettier检查与Impeccable静态检测通过。真实页面在1280×720深色桌面滚到末尾并输入后还原，Tab可进入补充规则且焦点完整可见；390×844窄屏确认末尾输入可达、无横向溢出，恢复原视口并关闭验证页。未保存测试输入或修改套餐数据；浅色、真实触屏及屏幕阅读器未单独验证，无新增动画。未提交、推送或部署。

### 2026-12-01：会员接入主工作目录与回退保护

- 在当前主目录版本上合入会员及表单滚动修复，保留已有积分总额、电商页内视频、请求协议和其他未提交修改。官方迁移119与定制130并存；没有回退官方更新或引入旧版公共组件。
- 将模型专用批次和现有图片／视频／通用积分池接入同一资金分配流程，通用池金额再跟踪会员通用来源；保留Agent能力券规则、历史冻结订单、音频人工核对、SQLite事务锁。锁后统一计费时刻，恢复退款订单只追回最终退款来源，排除早期换线释放；部分恢复的净退款来源同步显示。报价剩余部分明确可由适用能力池支付。
- 整合副本前端构建、48项专项及后端repository/app/database/handler相关专项通过；修复后另跑会员、能力池、Token和音频账务回归，后端服务及迁移程序编译通过。备份库升级和主库升级均确认账号、原有余额、流水、账单、支付订单与任务原字段逐行一致，SQLite完整性正常。
- 接入前保留全部受影响文件、原有未提交差异、索引、旧服务程序及一致性数据库备份，提供默认只检查、显式Apply才恢复的回退脚本。脚本核验当前文件与接入后哈希，拒绝覆盖后续改动；数据库恢复要求停机，且先备份当前库。已通过包含数据库停机条件的只读演练，未执行实际回退。数据库回退会撤销接入后的测试数据，不能只回退旧代码继续使用130库。
- 主目录后端已在本机8080启动并通过就绪与迁移状态检查；前端启动被自动审批拒绝，3000等待手动启动，本次未完成主目录浏览器联调。未运行真实支付、付费模型生成、PostgreSQL/Redis集成或服务器部署；临时预览库的试填套餐没有导入主库。未提交或推送。

### 2026-12-01：会员模型来源统一到现有可用目录

- 主库实际使用渠道模型，独立逻辑模型表为空；会员页改用原model-catalog的channels[].models并筛选available，复用能力配置、默认参数和价格档。已保存但不可用的模型保留名称和禁用提示，读取失败显式重试，不新增模型列表接口或模型记录。
- 会员保存、发放、余额、测算和专用积分抵扣统一使用channelModelId；账单membershipChannelModelId固定首次来源，线路调整继续保留。同名不同渠道独立记账；测算和普通报价共用现有渠道准入/规格选择流程。定制131转换旧会员引用并删除旧列，非空旧引用无法唯一定位时事务失败，原130身份保持。
- 前端构建与55项现有专项通过，后端database/repository/app/handler的会员、目录、保存、报价、计费、退款恢复和迁移专项通过。备份库及主库升级逐行确认原余额、订单、套餐和模型数据保持不变；本轮回退脚本的代码与数据库只读演练通过，未实际回退。
- 主目录实际页面已验证模型下拉选择和文本用量测算，既有接口仍返回50个可用模型且均有能力规格。未保存浏览器试填权益，未调用付费生成或支付；保存和抵扣通过真实服务/仓储测试覆盖。窄屏、浅色、真实触屏和PostgreSQL/Redis本轮未重复验证。代码和本地服务已更新，未提交或推送。

### 2026-12-01：后台会员用量测算退场

- 按用户确认删除会员用量测算组件、专用应用服务、HTTP handler与service别名四个文件，移除页面入口、专用API/类型/CSS及仅供测算的计费模式辅助逻辑。正常渠道报价恢复单入口，保留真实报价、模型可用性、套餐保存与积分抵扣流程，不新增兼容入口或数据库迁移。
- 仅删除既有测试中的测算专用段，会员保存、目录投影、不可用模型拒绝及报价与实际冻结同源回归继续保留。前端完整构建及53项专项通过，后端app/handler会员、支付和报价专项通过；格式与残留引用检查通过。
- 实际后台编辑页确认无测算区块，模型积分、活动限制及说明保留，底部说明仍能通过Tab聚焦且完整可见。没有保存套餐数据或执行支付/生成；浅色、窄屏、真实触屏和PostgreSQL/Redis本轮未重复验证。代码备份保留，未提交或推送。
- 新后端程序编译成功并已更新本地服务，原测算POST接口经3000代理返回404，就绪检查正常，数据库版本维持131。

### 2026-12-01：会员日期选择、权益文案与自由徽章配色

- 活动起止时间替换为后台统一日期时间选择器，整框点击、Enter打开、Escape关闭、确认与清空均可用；结束时间早于开始时间即时提示。日期浮层在可见区域内翻转和平移，保留8px面板边距，窄屏将日期与时间上下排列。“补充规则”统一改名“会员权益”，原benefitNotes内容保留。
- 会员徽章改为任意不透明HEX颜色，取色器与输入框同步、摘要实时预览，并根据背景亮度选择可读的黑白文字。前后端统一badgeColor合同，定制迁移132按实际存储的五种旧样式转换套餐、已购会员及支付快照；未知旧值拒绝迁移，用户组badgeStyle不变。
- 前端完整构建、最终类型与定向格式检查通过；四个现有测试文件中29项通过，钱包子进程封装遇到30秒启动超时，直接运行同一钱包harness的7项断言测试全部通过，未修改超时配置或宣称整组通过。后端database/repository/app会员与支付专项、服务与迁移程序编译通过；Impeccable静态检测无结果。
- 主目录真实后台验证了深浅主题、1280px桌面及390px/320px窄屏、日历边界与清空、非法日期范围、取色器键盘关闭、颜色保存后刷新回显以及黑白背景自动配字色。测试后恢复原套餐颜色与空日期，核对套餐和规格业务字段未变化；真实触屏、屏幕阅读器和系统reduced-motion切换未实测，未执行真实支付、付费生成或PostgreSQL/Redis集成。
- 主库升级到定制132并通过完整性和原业务数据核对；保留代码、数据库及旧服务备份，沿用有哈希保护且默认只读的回退脚本。数据库升级后的可运行回退需要同时恢复备份库，不能仅退旧代码。代码和本地服务已更新，未提交或推送。

### 2026-12-01：完整移除会员功能

- 按用户确认删除18个会员专用前后端文件及6份未发布的会员更新记录，移除套餐购买、我的会员、后台配置、徽章入口、会员支付商品、定期积分、模型专用积分、会员折扣和配额接入。前一轮讨论的独立赠分、双积分包及新退款方案没有实施。
- 共享账务恢复通用／图片／视频三池的预留、换线调整、结算、退款和晚成功补扣，保留个人任务准入账户锁、冻结金额一致性校验与普通存储扩容到期缓存修复。团队成员关系、用户组徽章与定价、充值、团队钱包、存储购买以及其他未提交修改保留；共享测试文件只清除会员专用段。
- 定制133先检查不存在会员订单和权益资金，再清理六张会员表、15个会员商品及10个专用列。130–132仅保留原账本身份校验，不执行旧功能迁移。副本和主库均通过升级与verify；逐行比较196张保留表，除会员商品和新增退场迁移记录外原数据一致，SQLite完整性正常。
- 前端构建、58项现有专项、定向格式和差异检查通过；后端database/repository/handler专项与其余app专项通过，服务及迁移程序编译成功。团队文本集成测试在临时密钥创建的目录Sync处遇到Windows访问拒绝，未进入任务流程，因此该项未验证通过；未执行PostgreSQL/Redis集成、真实支付或付费生成。
- 主目录3000真实页面确认后台及个人会员入口消失，支付仍提供积分和存储两类商品，个人资料、钱包余额与历史账单可读取；旧会员购买与后台路由显示404，登录态会员接口返回404。没有保存浏览器测试输入；本轮未重复明暗切换、窄屏、触屏或屏幕阅读器验收。
- 保留删除前的代码、一致性数据库及服务程序，带哈希保护的回退脚本通过含停机条件的只读演练，未实际回退。新后端已更新本地主目录服务；没有提交或推送。

### 2026-12-01：积分中心套餐展示与购买确认升级

- 积分中心改为积分／存储分类切换，套餐完整呈现价格、总到账权益、基础与赠送组成、参考价优惠、推荐及短卖点。桌面独立结算区、移动底部支付栏、单商品和空态布局按现有工作区组件与token实现；移除钱包持续流光，库存和限时信息按真实销售状态展示，不添加会员订阅或模型权限。
- 后台商品编辑分为商品信息、售价与到账、展示配置、销售限制，支持任意HEX徽章和未保存实时预览。赠送是现有总额度的子集，积分和容量仍一次发放；存储赠送同包到期，单价仅比较同币种且存储期限相同的商品。付款、后台订单和回执继续读取冻结后的订单权益。
- 商品更新与购买均核对revision；过期版本返回payment_product_changed并要求重新确认，不自动下单。补齐首次幂等读取与版本核对之间的并发落单恢复，避免误清空重试标识；同一幂等键改变商品或支付方式仍拒绝。
- 定制134增加商品及订单展示、赠送与版本字段，不调整旧商品价格、额度、上下架和订单。副本完整比较196张表的原列原记录一致，主库升级及verify通过；启动后再次确认商品、账务、素材、资源和任务原数据不变，仅内置知识与技能启动同步表有运行时更新。没有保存真实商品配置或执行付款。
- 前端构建、最终类型检查、13项支付／存储纯测试、11项钱包组件harness及6项历史SSR断言通过；钱包wrapper的30秒模块加载超时仍如实记录，直接harness运行完成，未修改超时阈值。后端迁移、商品校验、金额换算、库存／周期／限时、赠送一次履约、幂等和HTTP接口专项通过，服务与迁移程序编译成功。
- 本次钱包修改范围未报告设计静态检测问题；globals.css其他区域有5条既有提示，未改动。自动审批拒绝本地前端启动，即使用户明确允许恢复3000仍被阻断；用户随后要求先交付代码、暂不验收页面，因此真实页面视觉、明暗、窄屏、触屏及键盘验收尚未完成，不能将构建或harness替代为浏览器通过。
- 主后端已更新，前端3000保持未启动状态；未启动3011／8089隔离服务，临时隔离示例数据库已清理。保留代码、数据库及旧服务回退备份；未执行PostgreSQL／Redis或真实支付验证，未提交、推送或发版。

### 2026-12-01：积分中心紧凑档位布局

- 按确认方案移除用途说明、一次付款提示、右侧购买明细及重复信息，套餐改为全宽4／3／2列网格。卡片取消空占位和长卖点堆叠，名称与徽章同行，整元价格不显示无意义小数，长描述与卖点在选中套餐说明中展开；支付方式、实付金额和按钮集中底部，存储期限与真实销售约束保留。
- 充值弹窗最大宽度调整为1000px，高度随内容收缩且保持可滚动上限。真实页面发现fieldset标题继承全宽后挤压支付选项，已用局部样式恢复标题和内容宽度；320px底部金额标签允许整行换行，避免拆字和横向溢出。仅修改前端、现有测试与必要记录，未改后端、商品、余额或数据库。
- 构建、格式和差异检查通过；现有钱包harness11项全部通过（179条断言），覆盖七档选择、赠送、说明展开、存储期限、跨币种、版本冲突及钱包来源。真实3000检查1280px四列、820px三列、390／320px两列，深浅主题、说明键盘展开、支付方式方向键切换和存储空态；正常桌面卡约140px，390px带优惠卡约150px，长内容在极窄屏自然增高。
- 真实目录当时仅一档积分商品，七档选择由现有harness覆盖，未伪造或新增线上套餐。验收恢复原深色主题和窗口尺寸，留下积分中心供用户查看，没有提交支付；真实触屏、屏幕阅读器及系统reduced-motion切换未单独实测。保留本轮文件回退备份，未提交或推送。

### 2026-12-01：套餐信息去重、紧凑付款栏与兑换入口

- 按确认范围移除卡片可见商品名、每百单位价格、长简介、卖点及折叠套餐说明，保留准确售价、总到账量、含赠送、优惠、存储期限及可售状态；商品身份保留在无障碍标签。底部取消可见支付方式标题与权益摘要，金额、渠道和确认按钮同排，手机复用统一选择器，局部覆盖公共最小宽度避免遮挡付款按钮。
- 兑换入口同时依赖积分功能和去空白后的兑换码购买链接。空链接、空白链接及打开期间清空时不显示兑换页签和表单，旧兑换入口回充值，提交函数也校验同一条件；后台兑换码管理和现有兑换接口保持。
- 用户确认后在本地主库新增7个积分与5个存储展示样例，统一人民币、启用、一次性不限量，包含赠送及参考价展示，名字和徽章明确标记展示样例。总量与价格按确认清单写入，事务内核对原商品完整行和账户、订单、流水、存储授予记录不变。未创建支付订单或修改任何余额；样例为可真实下单商品，未作为程序种子或迁移发布。
- 前端构建与格式、差异检查通过；15项支付与账单断言通过，钱包wrapper在30秒模块加载阶段超时，直接运行同一harness12项全部通过（238条断言），未调整超时阈值。新增兑换配置、直接入口、运行中清空与七档选择断言，测试文件保留。
- 真实3000验证8档积分（含原商品）及5档存储、金额切换、无重复信息和兑换入口隐藏；1280px桌面卡约112px、付款栏约41px，390／320px渠道选择器与按钮不重叠，支持键盘选择、内容滚动及深浅主题。真实触屏、屏幕阅读器、系统reduced-motion切换和实际支付未实测。
- 保留本轮代码和一致性数据库备份，记录12个精确样例ID及原始行，提供默认只读的文件回退与样例清理工具；样例有支付引用或被修改时拒绝自动清理，不回滚整库覆盖后续数据。原服务持续运行，未重启后端、未提交或推送。

### 2026-12-01：套餐简介与卖点紧凑展示

- 按确认范围删除后台套餐预览及专用样式、全表单监听和失效单价辅助逻辑，商品编辑抽屉收为620px单列，保留销售配置、颜色校验与原保存路径。
- 前台在价格和额度下显示一行简介、前两项卖点，空内容不占位；详情或+N独立按钮打开完整文案浮层，不改变套餐选择。浮层支持键盘打开、滚动、Esc关闭及焦点返回；使用标准浮层挂载和居中避让，修正320px下被弹窗裁切及越界的问题。自定义徽章在推荐标签前，存储生效提示及六语文案同步移除。
- 前端构建通过。现有钱包harness补充简介与卖点、徽章顺序、独立详情、完整内容及焦点断言，并补齐浮层使用的DOM环境；支付与账单专项15项通过，其中真实钱包wrapper包含12项组件用例，未新增测试文件或调整超时。真实页面验证1280px、390px、320px、深浅主题、键盘开关及套餐切换；后台确认无预览且表单可滚动，桌面套餐卡约135–157px高。卡片和详情浮层均保留reduced-motion降级。
- 本次只修改前端与必要记录，未修改真实商品、订单或余额，未提交支付；真实触屏、屏幕阅读器和系统reduced-motion切换未单独实测。保留本轮文件回退备份，原服务持续运行，未提交或推送。

### 2026-12-01：套餐文案完整退场与易支付二维码实收

- 按确认范围完整移除前台简介、卖点、详情浮层和后台输入、回填、提交、校验、API及运行时字段；定制135删除商品介绍和卖点两列，134历史迁移身份保留。清理旧钱包商品卡、旧渠道布局、主题流光和失效token、历史CSS分片中的钱包副本，以及无调用的“全部”分类兼容类型；仍使用的订单、流水、兑换和支付状态规则保留。两历史样式分片仅删废弃规则，不格式化其他内容。
- 推荐位于选择圆圈左侧，与自定义徽章分区；套餐回到紧凑金额／总到账量／赠送／优惠／期限布局。后台继续使用无预览单列表单。
- 易支付1.1.1的V1 API实际二维码响应支持money：有效十进制金额作为实收，缺字段用原请求金额，显式空值、null及非法值报错。SDK字段传入宿主后校验路径和安全整数范围；金额与二维码原子保存，并通过旧二维码／实收快照条件拒绝并发旧响应覆盖。扫码、订单和后台实收展示与查单、通知、对账核验采用同一实收值；原套餐价格和积分容量权益不变，刷新以原商品金额和汇率重新计算请求基准。
- 最终前端构建通过；直接钱包harness13项／299断言通过，涵盖金额调整、缺省及其他渠道隔离、订单重开不重复创建和紧凑卡结构。包装器仍因30秒模块加载超时失败，未扩大超时或宣称其通过。后端金额、充值履约、权益校验和易支付专项34项通过；POSIX脚本RPC用例在Windows跳过，另有插件真实Windows二进制5项本地假网关RPC冒烟全部通过。数据库4项专项通过，另验证并发修改拒写及最终服务构建。
- 易支付单包六平台构建、执行权限、ZIP完整性、源码文档及包版本一致性检查通过，其他四个支付插件包哈希保持。主库升级前备份，副本及主库逐一核对196张表：只删除两列、增加135记录，其余原列原记录一致，完整性和schema verify通过。未创建真实支付订单、未改变账户余额。
- 为迁移暂停了本地主后端热更新，前端3000保留。自动审批拒绝恢复8080启动命令，仅返回blocked by policy；用户明确要求先交付代码、暂不启动，因此本轮真实页面验收和本机插件启用尚未完成。已准备手动恢复脚本；恢复后须在后台按原值保存易支付渠道配置以绑定1.1.1，历史配置保留。代码及一致性数据库备份、旧可执行和旧插件包保留，未推送或发版。

### 2026-12-01：成功支付订单人工申请数电发票

- 复用成功支付订单、钱包弹窗、后台表格和平台SMTP，新增单表申请与必要私有PDF读写；一单唯一申请，不增加自动开票、抬头簿、批量合并或旧协议兼容。个人普通票仅姓名／邮箱必填；企业普通／专票需企业名称／税号／邮箱，地址电话及银行资料选填，前后端同步剔除个人表单的企业字段。
- “我的订单”和真实支付充值记录共享状态摘要，后端批量读取；待付款、关闭、兑换及赠送不开放。管理员开始处理后锁定用户修改，退回后允许在原申请修改重提；开票登记仅允许处理中，填写票号、日期、人工核定人民币金额并上传不超过10MiB的PDF，已开票抬头及文件冻结。原订单实收与积分／存储权益保持。
- PDF存于专用私有目录，文件键由服务器生成，校验大小／类型／哈希，本人及管理员鉴权下载，所有发票接口禁止缓存。邮件明确手动发送，复用日志、SMTP和已有通知模板；MIME扩展支持PDF附件，发送版本抢占防重，超时未知不自动重试。SMTP确认DATA后视为已接收，不因QUIT断连误报失败；发送失败保留已开票状态。
- 后端邮件MIME、SMTP边界、数据库迁移、归属、防重复、退回重提、版本冲突、发送租约、文件篡改、HTTP全链路专项通过；无真实邮件发送。前端14项钱包harness通过（328断言），支付与账单包装专项15项通过（含上述harness），构建与lint通过。新建迁移136已在副本执行，196张原表结构及原记录不变，新发票表为空；主库升级及verify通过。
- 本地8080后端热更新已恢复，3000前端继续运行。真实页面验证成功订单及充值记录同一入口、个人／企业切换、明暗主题、390／320px无横向溢出、长表单键盘与滚动，以及后台发票页签空态；未提交真实申请或上传票据，因此后台有数据的处理抽屉和真实邮箱最终送达未实测，接口流程由既有专项覆盖。已恢复原深色主题，未修改订单或余额，保留代码／数据库／旧服务备份，未推送。

### 2026-12-02：常驻通知主题、倒计时与轻量点阵

- 常驻通知将内容分类与视觉分开，五种模板带主题图标及静态轨道、星轨、票券、礼物彩带、声波等装饰；模板选择、后台预览与前台共用组件。支持自定义纯色／渐变、文字和强调色、标签与行动入口，清理旧四种类型配色分支。按用户要求将倒计时放最前，文字图标随后排列。
- 独立设置距开始／距结束，展示期另设；服务端返回校准时钟及下一边界。起始包含、结束不包含，结束型归零退出列表，开始型归零显示已开始。多公告6秒轮播，支持前后、暂停、悬停／焦点／后台及减少动态暂停；当前项按ID保留，后台刷新失败时仍按已知到期时间本地撤下，控制按钮持有焦点时不恢复轮播。
- 创作首页柔光缩小并降低亮度，点阵略放大；普通工作区共用小范围鼠标点阵响应，按需合并到单次rAF，静止不启动持续循环。用户追加反馈后删除移动光圈底色，仅保留22%强调色的局部点阵；画布与密集编辑器不接入，触屏、隐藏页、拖动和减少动态时停止响应。无新增渲染依赖、Canvas或WebGL。
- 定制137增加六列并一次映射原通知类型；副本和主库迁移及verify通过，197张旧表原列原记录核对一致。现有1条公告的原12列未变，未新增公告、发布活动或保存后台验收草稿。API、OpenAPI及数据库文档同步，代码、数据库和旧服务备份保留；仅清理迁移验证临时副本。
- 最终前端构建及30项通知配色／标题／倒计时专项通过，真实组件harness最终7项／83断言及独立包装器通过，涵盖焦点保留、刷新失败后连续到期、隐藏／关闭停表。测试依赖导入耗时曾触发超时，移到DOM初始化后的模块加载阶段并补齐异步刷新等待后通过，未扩大超时。后端公告、迁移专项及服务编译通过；handler为编译检查、没有测试用例。前期后台静态回归中一项无关文件读取超时，单独重跑通过。没有执行PostgreSQL集成、真实触屏／屏幕阅读器或性能帧率测量。
- 初版已核对真实明暗、桌面与390／320px、编辑滚动及预览顺序。用户随后明确取消本地预览验收，因此最终装饰与去光圈版本仅做代码、格式、类型和构建检查，不宣称该版本完成浏览器视觉验收。3000／8080沿用现有主目录服务；未提交、推送或发版。

### 2026-12-02：公告模板扩充与轮播控件精简

- 按确认范围删除公告条暂停／播放按钮、局部状态、图标引用及六语专用文案，控件保留前后切换、位置与关闭；6秒轮播以及悬停、键盘聚焦、隐藏页面和减少动态时的暂缓规则保持。首页动画的同名播放／暂停文案仍有调用，未清理。
- 新增夜紫烟花、电影首映、银蓝冬日、奶油花笺、黑金礼遇五套模板，总数十套。新模板分别采用放射烟花、胶片孔带、雪花松枝、花叶曲线与宝石几何，提供三套深色和两套浅色配色；复用现有图标体系、缩略图与前后台内容组件，静态装饰不参与布局、不新增循环。倒计时仍最前，可自定义配色。
- 前后端模板枚举、API及OpenAPI同步；使用现有字符串字段，无新增迁移或数据修改。现有公告专项覆盖十种模板创建、读取、更新归一化和读回；不保存真实公告或发布活动。
- 前端构建通过，30项通知专项共516断言通过；组件harness7项／86断言及包装器通过。后端TestBanner专项通过，格式、差异和OpenAPI解析检查通过。按用户要求未进行本地浏览器视觉验收，也未实测触屏、屏幕阅读器和性能帧率。
- 主目录与聊天工作区同步本轮修改，保留修改前文件和哈希清单；未删除整文件、提交、推送或发版。

### 2026-12-02：本地发行检查补齐

- 个人顶栏积分合计修复纳入发行；数据库转换清单补齐发票申请表，存储设置仅统一代码格式。
- 套餐折扣统一多语言插值合同，中文显示折数，其他语言使用对应优惠百分比；真实钱包组件覆盖中文五折与英文50%优惠。创作台新建画布补齐现有显式点击统计，不在自动恢复过程中重复计数。
- 现有回归测试同步头像缓存、模型弹层重建、参考内容平铺轨道和紧凑钱包布局；任务重试先准备测试账户，余额断言等待真实查询完成。短剧创建包装器补齐65秒外层限制，覆盖其原有60秒子进程上限，子测试时限和断言未变；未增加测试文件或恢复退场交互。
- 本次按用户要求在本地Linux容器完成发行验证和镜像构建，不调用GitHub Actions；独立BAT发布工具仅作为本地文件交付，不纳入仓库。

### 2026-12-02：首页加载与公开 Logo 缓存优化

- 正常动态加载交回浏览器原生模块预加载与导入，删除无条件二次下载；资源探测仅用于真实传输失败，保留503重试、CSS共享等待与失败清理、404/410版本恢复，以及浏览器缓存失败模块时的手动重载入口。首页继续使用当前路由和导航意图预取，本轮不改后台管理页的空闲预取。
- 六语目录按语言聚合后懒加载，中文访问只加载中文，其他语言保留中文兜底；业务模块执行前等待文案就绪。控件语言、日期库和共享日期语言数据分别拆包，避免语言入口反向执行业务启动。原语言切换整页刷新、两份小型个人文案和完整目录测试继续保留。
- 两套可选主题的代码、CSS和字体声明按当前站点皮肤加载；注册通知订阅组件，迟到的其他主题不会覆盖当前画布配色。经典主题、个人助手偏好、既有明暗切换与品牌配置保持。
- 明暗 Logo 自动生成最长边512px、保留比例和透明度的展示副本，优先使用更小的无损WebP，缺少编码器等情况下使用缩小PNG；新上传预热，已有资源无需重传。输出内容哈希控制URL、ETag和长期缓存，旧版本重定向禁止缓存；原件及引用关系保持，无数据库迁移。上传与读取共用两路转换限制、派生缓存限制容量；外观读取等待最多2秒，超时先给未版本化小图入口，共享生成独立限时，后续图片读取可复用。
- 前端最终生产构建与格式检查通过，产物依赖断言确认六种控件语言没有业务启动回边、经典主题启动不含可选主题字体或其他五语目录。对比修改前已有本地产物：中文语言相关资源（含运行库）1,118,417字节降至234,506字节，gzip 347,203降至84,965；启动CSS 1,236,505降至910,468字节，gzip 214,219降至126,034。这是产物对比，不是浏览器或线上耗时测量。
- 预加载/启动/路由专项34项、语言/入口/外观专项32项、主题/外观专项19项通过（各组存在重叠，不合计）；钱包历史SSR6项及直接组件harness14项通过。钱包包装器仍因原有30秒子进程模块加载超时失败，未提高时限。后端使用已有C编译器启用CGO后，外观专项及最终Logo转换、透明度、原件保护、并发取消、等待预算、内容版本/304/替换专项通过；2048×1024透明PNG测试样本45,005字节缩为2,280字节WebP。原有公告视频Range用例因Windows目录同步返回拒绝访问失败，对应存储业务文件未改动，不宣称该用例通过。
- API文档、主题维护说明和独立更新记录同步；未新增测试文件或删除已有文件。按用户要求没有启动本地预览，未覆盖真实浏览器的明暗主题、键盘、响应式、reduced-motion及性能计时；本机缺少Nginx，未运行代理配置验收。未提交、推送或部署，线上收益需发布后实测。

### 2026-12-02：异步语言加载的发行测试补齐

- 发行全量检查发现欢迎页测试移除入口静态导入后未提供 `i18nReady`。修正既有测试的初始化替身，验证外观立即且仅请求一次、语言就绪后才进入欢迎页，以及外观请求不阻塞入口；启动异常直接反馈测试，不吞错或等待超时。
- 同轮复测发现独立媒体版本预览子进程未执行测试预加载，可能在语言未就绪时挂起渲染。该既有fixture在导入业务模块前等待真实语言初始化，保留原缩略图、双击放大、滚轮、关闭和选择断言，不增加固定延时或扩大测试时限。生产代码和发布检查规则保持。
- 使用与一键发布相同的Linux工具镜像、Bun 1.3.9、两核与5GB内存，固定已上传源码并仅覆盖本次两个测试文件，执行 `bun run test`：最终3921项通过、0失败、99791条断言、572个文件；此前主机启动专项23项通过。未重跑后端、预演浏览器E2E或完整发行流程，没有上传镜像或创建Release。测试初始化变更与上方首页按需加载实现共同保留。

### 2026-12-02：内置资料升级覆盖与知识来源补齐

- 技能首次升级先更新展示字段、随后用旧快照整行保存版本，导致封面和简介被写回旧值。已统一版本提交为字段白名单与来源身份、原版本/哈希、管理员正文标记的条件写入；版本和文件索引同事务提交，冲突清理本次生成的包，不复活已删除技能。作者明确提交的资料与Markdown仍一起保存，资料和包统计修复各自限定列，内置同步在SQL写入时复核管理员编辑标记。
- 电商内置知识更新补写来源提交号，新版仅变化来源元数据时也能升级；旧内容哈希算法保持。相同版本仅在KB15–17正文冻结的技能身份/提交、链接、许可与发行内容一致，且旧提交为空或匹配已知历史值时补齐。未知同版差异保留并报告，人工正文、审核拒绝与来源停用保护保持；写入核对读取后的完整相关快照，防止并发覆盖。
- 调查覆盖服务启动中的技能、提示词、工作流、工具/工作台、系统模型、默认用户组、电商离线包/知识/行业字典同步，以及近期商品、订单、发票、公告迁移注册。除上述两类问题，未确认其他漏迁移；只补缺失、保留运营配置的已有策略保持。三账本ready仅能证明迁移记录吻合，本轮没有读取线上全部物理表或业务记录，不据此宣称线上全库完整。
- 先运行真实失败用例确认两类缺陷，再验证修复。技能包75项通过，新增5类SQLite/PostgreSQL子场景均通过；最终另复跑首次升级、历史新正文旧展示恢复与第三次幂等。电商知识5项顶层专项分别在SQLite及PostgreSQL通过，含6类并发字段变动、NULL来源提交、升级、不降级和事务回滚。另运行现有PostgreSQL渠道网站旧版升级及素材ID迁移2项，通过真实隔离schema检验迁移；PG测试采用本地PostgreSQL 16，与生产数据隔离。
- 数据库结构、迁移账本及接口字段没有变化，维护说明和独立更新记录同步；未新增测试文件或删除文件。按私有日常上传规则运行相关专项，未执行全量发行脚本、前端浏览器验收或生产数据库修复；新版本部署后由正常启动执行已确认的资料补齐，未知差异仍需逐项核对。

### 2026-12-03：发行外观样本与预演就绪校验

- 外观版本URL测试曾把资源ID文本写成PNG文件，新Logo派生无法解码后按正常规则返回无版本入口。既有测试改用真实PNG，并在版本合同用例中预热两份派生图；版本URL、审计、资源ID隔离断言和生产超时降级规则保持。
- 真实Chrome复现预演点击误判：角色弹窗的页签已进入DOM，冷渲染时祖先仍透明且处于入场状态；切换道具后首批同步WebGL缩略图又会阻塞点击采样。测试先独立等待弹窗可见且入场完成、当前道具卡图片解码完成，添加后等弹窗及遮罩退场，再执行原8秒点击与hover稳定检查。没有禁用动画、合成按钮点击或跳过添加/撤销/关闭断言，也未修改产品组件。
- 点击失败保留最后阻塞原因、坐标、祖先动画、命中元素和采样耗时，便于区分真实遮挡与环境延迟。测试进程只使用临时浏览器配置，结束清理自身进程与临时文件；未增加测试文件或修改CI门禁。版本发布仍须完整Quality checks通过后才构建和公开Release。
- Linux下6项外观专项通过；诊断版及入场等待版完整Chrome E2E各75条通过，额外单核压力运行复现先后不同的首次渲染/关闭时序失败，未记为通过。最终等待版本在双核真实Chrome中复验添加、撤销和关闭19条全部通过；全场景和其余质量检查继续由正式发布工作流验证。

### 2026-12-04：Gemini 普通文本原生流式

- 普通文本生成复用后台模型 streaming 与本次请求 stream 的既有判定，对 Developer API 的 generateContent 请求在启用时切换 streamGenerateContent 并设置唯一 alt=sse；保留渠道、鉴权、请求体和其他查询参数，按路径识别以支持自定义插件身份。
- 复用现有 SSE 解码及任务增量推送，分离正文和思考摘要，按 Gemini finishReason 判定终态并保留后续 usage 帧；完整 JSON 回退复用同次响应，不重新生成。原生错误与不完整流沿用已有文本响应校验。
- 范围仅包含普通文本任务；非流式、Agent、Vertex、浏览器直接代理、媒体传递与计费归一规则保持。插件配置仅在聊天中提供，不新增或改写发行包；验证扩充既有专项文件。

### 2026-12-04：图片比例配置恢复官方实现

- 按确认范围撤回共享比例定制，七个前后端生产文件中的相关逻辑恢复官方 1.9.0 提交 `a2ecc6a083431886a9b78b5d78dce047fd7c6cc2`；三份现有测试恢复对应官方用例。混合文件保留视频提示词优化，Gemini 普通文本流式及其他未提交改动保持。
- 比例插件改用官方 `values/default` 预置十三项比例，保留 `encoding: "ratio"`、异步轮询、URL 字符串参考图、输出格式和型号规则；版本提升到 1.1.5，同步源码文档、内嵌文档及发行包，避免改写同版包身份。
- 不新增数据库兼容层，不操作真实模型配置或历史任务；启用多个分辨率的旧共享模型应检查并保存各档位的比例设置。没有删除文件、提交、推送或部署。
- 验证：八个完整恢复文件与官方内容哈希一致，两个混合文件仅保留视频提示词优化差异；前端72项／539断言、完整构建、协议及不依赖SQLite的应用图片参数专项通过，插件包三个成员与源码一致。首次后端运行中的旧渠道计费与Gemini超宽比例两组数据库专项因本机CGO关闭无法启动SQLite，未记为通过；未做真实浏览器的明暗主题、响应式、键盘焦点、对比度、reduced-motion或真实供应商请求验收。

### 2026-12-04：预置比例图片插件退场

- 按用户确认删除 `openai-images-ratio` 的发行包、manifest、README 和接口文档四个专用文件，移除依赖该包的专用测试块，保留其他图片协议及测试。替代协议 JSON 在聊天提供，使用独立 ID `custom-images-ratio`，不再新增本地插件源码或发行包。
- 沿用现有镜像复制和启动对账：发行目录缺失的内置请求插件自动标记撤下，不再出现在插件列表或可选协议中；历史摘要包仍供已受理任务回查，不能创建新的上游任务。后台自建协议为上传来源，不随内置包退场删除；没有新增专用清理分支、数据库迁移或模型自动改绑。
- 扩充原有退场测试，覆盖真实包升级、删除和重启，以及两版归档保留、不可新选、原摘要解析和自建协议保留。没有运行实际部署、修改业务数据库或清理线上历史归档。
- 验证：内置退场回归与官方协议包目录专项通过，打包目录扫描不再包含旧比例插件，格式和差异检查通过。替代JSON已核对独立ID、命名空间、比例枚举、JSON参考图、固定异步及轮询字段；未进行供应商请求或容器构建，升级行为由隔离临时目录的真实运行时测试验证。

### 2026-12-04：前台视觉架构升级、AI 创作坊光感微巧思与冗余代码清理

- 前台全局外壳升级为微冷深空黑曜石（暗色 `#08090e` / 主舞台 `#0f1117`）与云母瓷白（亮色 `#eef1f7` / 主舞台 `#fafbfe`）色温体系 + 无分割线侧栏 + 桌面端内嵌圆角舞台（`App Shell Inset`），主舞台顶部注入无点阵天际柔光顶线与蓝宝石微光细描边。
- 侧栏品牌行下方新增 `⌘K` 快速搜索磨砂胶囊入口（收起态自动转为紧凑图标按钮）；导航激活态采用珠光母贝胶囊与左侧渐变激光短竖条，配备蓝紫微光 `New` 徽标与鎏金翡翠微光自适应签到卡；右上角积分入口升级为暖金微光胶囊。
- 移除首屏、会话初始化与路由切换的全屏品牌遮罩和提示字（如“正在打开创作空间”“加载较慢，仍在继续…”），统一为静默顶边 2px 流光细线，消除加载期顶栏色差闪烁；离线或入口资源 404/503 失败时仍弹出恢复卡片并保留自动版本恢复。
- 删除前台普通工作区顶部青色点阵组件 `WorkspacePointerField` 及对应样式；创作台去除四角十字取景线，升级为紫蓝青棱镜渐变标题高亮词、珠光母贝 `生成 / 画布` 胶囊切换器、内置慢速极光呼吸光晕与聚焦光环的立体输入舱，以及悬停展开扶正的双层拍立得参考图叠卡；同步清理未被引用的 `CreationEmptyBanner`、`CreationFeaturedWorks` 与 10 份历史遗留拆分样式文件（`globals-1..4,6,7.css`、`admin-ui-1..4.css`）。
- 重设计设置中心与个人主页，去除整块大卡片包裹和双行导航说明，改为紧凑分栏导航 + 极光斜纹横幅数字创作者名片卡（双层发光环头像、身份徽章、账号与邮箱状态）+ 带语义色彩玻璃图标块的安全与通知卡片；同步升级二级内容库标题计数胶囊与卡片悬停高光景深，并精简创作台、灵感大厅、技能库、素材库、自由画布、短剧、插件中心、任务中心和推广中心的冗余解释性副标题与空态废话文案。
- 验证：启动恢复、工作区路由加载、侧栏主题与签到、设置间距、鉴权入口等相关专项测试、`bun run lint` 与 `bun run build`（含 TypeScript 类型检查与 Vite 生产打包）执行核验；按约定未启动本地开发服务器，真实浏览器交互与视觉表现待预览或部署后复核。

### 2026-12-05：默认亮色主题、磁吸点阵、Agent 模式命名与个人设置精修

- 站点未保存主题选择时默认切换为亮色（白色 `light`，同步 `use-theme-store.ts` 与 `index.html` 首屏脚本）；账户弹窗“退出登录”在未悬停默认状态即显示错误红色（含图标），并将原“个人主页”更名为“个人设置”（六语言同步）。
- 按用户确认移除侧边栏全部菜单搜索入口：删除 `workspace-command-palette.tsx`、移除侧栏顶部 `⌘K` 搜索胶囊与全局快捷键监听，并移除侧栏创作记录的“搜索对话”输入框；画布内部节点搜索保持不变。
- 创作台原“文本模式 / 选择文本模型”界面展示更名为 `Agent 模式` / `选择 Agent 模型`，模式菜单、未配置自定义图标的文本模型及侧栏创作记录统一使用 `Bot` 图标；底层 `mode: "text"` 协议与接口契约保持不变。
- 新增基于物理弹簧模型的弹性磁吸点阵组件 `MagnetDotField`（按 `18–22px` 自适应加密铺排、三次 Smoothstep 平滑力场与逐点余弦边缘羽化，消除矩形硬切边，遵循 `prefers-reduced-motion`），布置于创作首页启动台、短剧工作室空态引导卡及个人设置身份名片右翼；同步为分段控制器（`SegmentedControl`）、开关（`Switch`）、顶栏公告铃铛（阻尼钟摆）和用户提示词复制按钮（`Copy → Check` 弹簧形变）接入精细微动效。
- 重构短剧空态引导卡与素材库“我的素材／官方素材”分段控件对比度；修复个人设置身份卡彩色横幅遮挡昵称的问题，放宽设置中心右侧内容宽度至 `1140px`（问题诊断同步铺满），并强化亮色背景下卡片、输入框与开关轨道的清晰边界。
- 验证：多语言目录、侧栏历史与创作路由、启动恢复、工作区路由加载、侧栏主题与签到、个人资料校验、设置间距、菜单密度等专项测试，`bun run lint` 与 `bun run build` 执行核验；按约定未启动本地开发服务器。

### 2026-12-05：创作首页精选海报轮播与创意工作台矩阵

- 顶栏通知铃铛外层容器补齐 `inline-flex` 居中对齐与嵌套 SVG 统一尺寸描边（`16px` / `1.75`），消除与语言切换、账户头像的基线偏差。
- 在个人创作首页技能胶囊行下方、灵感大厅上方新增「左 5 图精选轮播 + 右 2×3 创意工作台矩阵」Bento 展示区（`web/src/pages/create/creation-feature-showcase.tsx`、`creation-feature-showcase.css` 及 `web/src/assets/create-showcase/banner-*.webp`、`thumb-*.webp` 共 11 张无字电影级 WebP 资源）：保留上方常用技能胶囊行，并将其悬停卡片升级为「顶部 16:10 封面照片/静音视频预览（按用户会话与版本缓存懒加载 `getSkill`）+ 标题 + 两行简介 + 右下 `简介 >` 详情跳转」；左侧 16:9 无字主视觉底图叠加原生锐利白色标题与副标题，支持 5.5s 自动切换（悬停、焦点、隐藏页及 `prefers-reduced-motion` 自动暂停）、右下角左右微按钮与方向键控制（移除重复的圆点条），分别映射短剧工作室（`/projects`）、自由画布（`/canvas`）、电商 Agent（已启用进 `/ecommerce`，未启用平滑回退切换至图片模式并聚焦输入框）、技能库（`/skills`）与素材库（`/assets`），未登录优先拉起登录弹窗以保护输入框草稿；右侧 6 张横向胶囊卡采用 `104×68px` 真图微缩封面窗（黄铜胶片盘聚光、夜海星芒取景框、棚拍商品聚焦框、分屏老人抱猫剧照、分屏舞者光影对比、三卡扇形剧照叠放）配双行文案与徽标，按功能开关直达对应工作台或一键切换回填上方创作模式，并在指针悬停与聚焦时预取目标路由；六语言目录同步。
- 验证：多语言目录、创作台素材与引用、画布交接、模块预取、工作区路由加载、鉴权入口与站点流量等专项测试，Prettier 单文件格式化、`bun run lint` 与 `bun run build` 执行核验；按约定未启动本地开发服务器。

### 2026-12-05：积分中心营销化重设计、商品配置扩展与常驻通知动态模板升级

- 定制迁移 `138`（`topup_product_merchandising`）为 `topup_products` 增加 `card_theme`（`standard` / `popular` / `vip` / `flash`）、`subtitle`（60字价值换算副标题）、`perks_json`（最多4条、每条24字勾选权益卖点）、`urgency_text`（24字促销短语）和 `show_unit_value`（自动展示加赠百分比与单价折算）；积分账本、入账、冻结与消费结算保持不设到期清零，存储空间继续沿用天数或永久有效配置。
- 重构积分中心前台界面与收银台（`workspace-wallet-topup.tsx`、`workspace-wallet-topup.css`、`workspace-wallet-modal.tsx`、`payment-orders-panel.tsx`、`globals.css`、`overlays.css`）：统一全部页签的稳定弹窗宽度（`min(1160px, calc(100vw - 32px))`）与高度（`min(92dvh, 920px)`）、固定标题副标题与微卡资产余额头，并将充值页的「积分套餐 / 存储空间套餐」与一级页签同行右对齐排布，消除页签切换位移并释放纵向空间；充值卡片采用三段式呼吸层级（顶部价格积分折算区 + 中部虚线分隔双行副标题与勾选权益区 + 底部沉底催促倒计时与库存区，桌面完整呈现两整排 8 档卡片），引入指针跟随径向聚光灯与 1px 遮罩流光描边、弹簧确认态、主推琥珀/黑金尊享/限时秒杀分层卡面、加赠比例与单价折算胶囊、勾选权益清单，以及真实限时商品秒级跳动倒计时与限量库存进度条；底部收银台增加「已省金额 + 到账额度」摘要胶囊与微光扫过确认按钮；管理后台套餐编辑抽屉同步新增对应输入项与前台同源实时卡片预览。
- 升级常驻通知视觉、动态微效与全年佳节模板（`banner-notice.ts`、`banner-announcement-content.tsx`、`banner-announcements.css`、`admin-banner-announcements-panel.tsx`、`admin-ui.css`、`announcement.go`）：重构原有 10 套模板为双层景深矢量丝带与精细构图，引入柔和斜向流光掠影、毛玻璃呼吸光环主题徽标与晶格倒计时牌；新增 `nebula`（星云幻彩）、`cyber`（赛博霓虹）、`champagne`（流光香槟）、`emerald`（翡翠流萤）、`coral`（炽焰狂欢）5 套动态商业模板，以及覆盖全年节庆的 `spring`（新春赤金）、`lantern`（元宵花灯）、`sakura`（春樱漫舞）、`dragonboat`（端午苍翠）、`qixi`（七夕星鹊）、`midautumn`（中秋月华）、`national`（盛世华诞）、`carnival`（岁末狂欢）8 套限定模板（共 23 套，遵循 `prefers-reduced-motion`），补充“佳节”表情素材分组，并将后台样式模板选择器按「常规与科技 / 尊享与大促 / 全年佳节限定」三组排布。
- 验证：后端商品营销字段与常驻通知模板专项测试、前端通知预设与钱包专项测试、Prettier 格式化、`bun run lint` 与 `bun run build` 执行核验。

### 2026-12-06：极验第四代与统一人机验证配置

- 将人机验证配置归入后台「登录与注册」，可选择关闭、Turnstile、极验第四代。复用现有系统设置记录并保护已有 Turnstile ID、密钥和启用状态，保存后由单一 provider 决定验证服务；极验验证 ID 可公开，密钥加密存储且不回传，空密钥保留已有值。原外观页入口及旧 Turnstile 管理接口退场。
- 极验使用官方脚本与 bind 模式；服务端依据配置，以 HMAC-SHA256 签名调用固定 HTTPS 校验地址，禁止重定向，5 秒超时，异常不放行。每次业务操作独立验证，由极验检查凭据过期与重复使用，不自建不完整的重放缓存。
- 保护密码登录、验证码登录、普通注册、微信注册补全，以及公开登录/注册发短信和邮件、旧注册邮件入口与找回密码发码。保留个人联系方式绑定、找回密码最终验证码校验和注册成功后只恢复会话的语义。取消挑战不发请求；迟到回调、卸载或切换方式后的旧发码响应不能覆盖新表单。
- 合并官方变更时保留统一验证入口和全部服务层保护点、两个提供商互斥配置与密钥保留、前后端请求类型和 OpenAPI 合同。对应 `.changes` 记录随功能维护。
- 验证：后端认证专项（含子场景 61 项）与接口路由专项通过；前端认证交互、注册/微信恢复、密码找回及既有后台/登录入口回归通过，前端构建通过。真实后台检查配置读取、服务选择、必填错误、撤销、明暗主题与窄屏；密钥保存/空值保留用真实组件配模拟接口验证。未使用真实极验密钥做端到端挑战、未发送真实短信或邮件，未全量测量对比度或第三方组件 reduced-motion。

### 2026-12-06：灵感详情页磨砂信息层精修与首屏资源拆包加速

- 优化灵感详情展映页（`inspiration-detail-modal.tsx`、`inspirations.css`）：将右侧作品信息面板升级为影院级半透明磨砂玻璃抽屉浮层，消除顶部重复标题感并支持右上角胶囊选中态切换；为提示词补齐独立深色内凹舱与 `复制 → 已复制` 状态胶囊，优化参考素材圆角内描边容器与无下划线打开胶囊；桌面端展开信息面板时保留左下角作品标题、作者与操作按钮并自动让出面板宽度（窄屏自动收起，遵循 `prefers-reduced-motion`）。
- 拆解首屏启动包静态重依赖与按需加载（`require-feature.tsx`、`router.tsx`、`app-top-nav.tsx`、`workspace-top-bar.tsx`、`creation-feature-showcase.tsx`）：解除 `RequireFeature` 对 `user-session.ts` 的顶层静态导入（消除 72 个画布状态与 `@tiptap/*` 富文本模块进入首屏 `app-bootstrap`）；按需懒加载 `AuthScene`、`StudioOpening`、`CanvasRefreshShell` 及首次打开才挂载的 `WorkspaceWalletModal`（顶栏积分胶囊支持悬停/聚焦预取）；创作首页轮播改为首屏仅加载当前首张海报，其余幻灯片在浏览器空闲或交互时静默预热，保持所有页面视觉渲染完全一致。
- 验证：灵感封面与引用、启动入口、路由加载、钱包弹窗等专项测试，Prettier 单文件格式化、`bun run lint` 与 `bun run build`（对比首屏 chunk 体积缩减）执行核验。

### 2026-12-06：低负载数据库定时备份

- 新增后台数据库备份页面、API、持久任务表和定制迁移 139，默认关闭；每日/每周/间隔计划采用时区与持久时间槽，单活跃任务、分布式续租与取消，配置 revision CAS。SQLite 使用分步在线副本，PostgreSQL 单进程无压缩导出、短锁等待、迁移协调和归档目录检查；固定缓冲、限速、空间预检、4 GiB 密文上限，不把速度限制描述成数据库 CPU 上限。
- 复用现有对象存储协议，独立 backup 范围冻结地址与凭据；平台、独立存储和本地互斥，下载私有回源，清理仅精确对象键。本地/远端分别保留最新 N，上传失败保留有限失败副本并保护旧成功备份，取消时已上传的密文也纳入保留。大备份使用浏览器原生附件下载，不读入完整 Blob。
- age 流式加密数据库与存在时的 `.settings-key`，恢复私钥独立文件和下载接口，不进入数据库或定时备份包；密钥原子发布、导出指纹绑定，其他实例不得抢领无法解密身份对应的任务。租约失效禁止写成功状态，重启按受管任务找回密文和清理中断临时目录。镜像增加 PostgreSQL 17 客户端，Host Updater 排除定时备份目录，保持原升级回退范围。
- 合并时保留备份入口、单任务与密钥身份约束、备份范围存储快照、只在新成功后清理及错误不可吞没的语义；源码功能、迁移/转换清单和接口文档同步维护。
- 验证：真实并发 SQLite 在线备份→age 解密→隔离恢复及完整性测试通过；应用层 9 项备份专项通过，覆盖保留 0/N、失败保护、存储快照、受限删除、取消和租约；升级备份目录排除专项通过。前端仅本次 5 文件的隔离工作区构建通过，主工作区 lint 通过；主工作区完整构建曾被并行修改的懒加载类型错误阻断。未进行真实 PostgreSQL/云厂商联调、生产镜像构建和完整浏览器明暗主题/响应式/对比度验收。

### 2026-12-06：新建灵感弹窗重设计、画布模板视频成片预览修复与灵感发现筛选栏

- 重构新建/编辑灵感弹窗与修复分类输入对比度（`inspiration-editor-modal.tsx`、`inspiration-editor.css`、`globals.css`）：采用 `AppModal flush` 产品外壳与「图片作品 / 视频短片 / 画布模板」三向模式切换卡，媒体上传升级为 16:9 预览视窗并支持双栏视频+截帧封面；分类输入改用高对比度输入配已有分类快捷胶囊点选，并修复 Ant Design 6 单选/AutoComplete 搜索态内层 `.ant-select-input` 文字透明问题，确保亮暗主题下输入文字清晰可读。
- 修复画布模板灵感的封面与视频/图片成片展示（`user_entries.go`、`user_inspiration_bridge.go`、`models_inspiration.go`、`inspiration-detail-modal.tsx`、`inspirations-page.tsx`）：允许 `mode == "canvas"` 保存并校验可选封面与图片/视频展示成片（纳入资源引用保护与后台审核预览），未手动指定时自动从冻结画布快照中提取首个有效图片封面与视频/图片节点成片并返回 `workKind`；大厅卡片支持画布视频悬停预览及无图视频首帧兜底，详情页支持直接全屏播放画布视频成片且点击「查看制作过程」继续进入对应修订的只读画布快照。
- 升级灵感大厅发现与筛选体验（`inspirations/index.tsx`、`inspirations.css`）：新增「每日推荐 / 精选佳作 / 最新上架 / 我的点赞」分段发现页签与「全部 / 视频 / 图片 / 画布同款」类型轻筛选，卡片右上角按需展示克制的「画布同款 / 精选 / 上新」微章。
- 验证：后端灵感与画布包测试、前端灵感专项测试、Prettier 单文件格式化、`bun run lint`、`bun run build` 与 Impeccable 设计检测器执行核验。

### 2026-12-06：灵感 200MB 上传扩容、充值限购自动下架、运营常驻预览与周期双阶段活动通知

- 放宽单文件上传限制至 ≤ 200 MB（`runtime_policy.go`、`upload_quota.go`、`resource_direct_upload.go`、`user_data.go`、`user_inspiration_review.go`、`use-user-store.ts`、`inspiration-editor-modal.tsx`）：将默认 `ResourceUploadMB` 从 50 MB 提升至 200 MB 并统一为含边界（`<= 200 MB`），长视频自动走 8MB 分片上传或 S3 直传，新建灵感弹窗同步提供前置大小校验与友好提示。
- 后台实时预览吸顶常驻与重复标签修复（`payments-page.tsx`、`payments-page.css`、`admin-banner-announcements-panel.tsx`、`admin-ui.css`）：将支付商品编辑抽屉的「前台卡片实时预览」提至顶部吸顶舱（支持一键收起/展开），将常驻通知弹窗的「前台效果实时预览」固定在滚动表单上方；清理支付套餐表单手写的重复 `（可选）` 文案。
- 充值套餐限购/售罄/过期前台自动下架隐藏（`payment.go`、`payment_products.go`、`workspace-wallet-topup.tsx`、`workspace-wallet-modal.tsx`、`use-payment-order-flow.tsx`）：按当前登录账号统计各周期限购商品滚动窗口内的有效占用订单数（含已入账与未关闭待支付订单，关单自动释放恢复），前台自动隐藏周期限购已满、库存售罄、限时未开始或已结束的套餐，并在下单、支付入账、关单与限时归零时即刻刷新商品网格。
- 常驻通知支持按周循环与双阶段倒计时、充值/签到快捷触发及模板推荐配色（定制迁移 `140` `banner_recurring_schedule`，涉及 `models_project.go`、`migration_custom.go`、`announcement.go`、`banner-notice.ts`、`banner-title-editor.tsx`、`banner-announcements-slider.tsx`）：新增 `weekly`（按北京时间勾选星期与时段循环，预热期自动显示「距开始」、活动期无缝切换显示「距结束」，支持相邻全天合并计时）与 `auto`（单次活动双阶段自动切换）倒计时模式；提供「打开积分充值 / 打开存储扩容 / 立即签到领积分 / 兑换码中心」快捷动作预设，前台点击直接打开充值弹窗或完成每日签到；标题编辑器根据当前所选模板或自定义底色动态推荐双背景端点对比度 ≥ 4.5:1 的重点文字配色胶囊。
- 验证：前端通知、标题与钱包专项测试、Prettier 单文件格式化、`bun run lint`、`bun run build`、后端 `go build ./...` 及文档类型检查执行核验。

### 2026-12-07：移动端工作区实色侧栏抽屉、常驻通知条与创作首页窄屏体验修复

- 修复移动端（`< 1024px`）展开侧栏透明穿模与宽度截断（`globals.css`）：将桌面无边框透明侧栏规则限定于 `min-width: 1024px`；移动端侧栏与遮罩升级为 `position: fixed` 全视口独立抽屉层（`z-index: var(--z-drawer)`，高于常驻通知条、顶栏与助手悬浮球），恢复亮/暗主题及龙影水墨、云鹤仙观皮肤的不透明实色表面、顶部/底部安全区内边距与右侧投影，移除 `max-width: 680px` 下错误的 `180px` 锁宽使右上收起按钮与底部签到卡完整呈现，并在侧栏展开时隐藏底层顶栏菜单触发钮以消除重叠碰撞。
- 优化手机窄屏（`< 640px` / `< 720px`）常驻通知条、创作首页与灵感筛选栏排版（`banner-announcements.css`、`creation-product.css`、`creation-feature-showcase.css`、`inspirations.css`）：将手机端常驻通知条收敛为右上紧凑控制组＋左侧两行内标题与紧凑倒计时/行动胶囊同排布局，消除三行堆叠臃肿；创作首页主标题在窄屏采用流体字号与两侧安全边距，技能推荐胶囊占满首行带右侧渐隐、「换一组/更多技能」右对齐不再硬截断胶囊；工作台矩阵与页面滚动区预留右侧/底部安全间距以避让右下角助手悬浮球，灵感发现页签窄屏支持横向滚动不折行。
- 验证：侧栏主题与签到样式契约测试、Prettier 单文件格式化、`bun run lint` 与 `bun run build` 执行核验。


### 2026-12-07：全量同步官方更新并接入会员卡与发现广场

- 固定官方提交 `2437fbb9`，从本地 `cce49bfc` 在独立工作树三方合并全部 345 项变化；原工作区未提交的 Agent Windows 目录适配与测试格式不纳入此次发布。
- 按用户明确确认采用官方会员卡，接入本地商品 `productRevision`、会员 `membershipVersion`、限购与营销快照；会员配置修订递增，普通充值、存储、发票与积分池保持。历史定制 133 与官方扩展 5 顺序不变，会员到期刷新接到实际懒加载钱包宿主。
- 官方发现广场与本地用户投稿审核、画布成片展示分别保留，共用官方只读画布与脱敏快照；账号切换清除点赞/预览状态，关闭预览取消前台请求，复刻轮询串行且成功只处理一次。公开路由限流保持 `X-Visitor-IP` 单一来源。
- 首页精选轮播与右侧工作台矩阵按用户再次明确的要求保留本地完整组件、样式和 11 张专属图片；素材/技能/灵感布局、导航和移动侧栏继续保护。团队邀请查询与红点接到头像菜单的团队创作入口，独立官方修复照常引入。
- 新增短剧批产、画布拼图、音轨分离、资源按需预览、相对媒体地址恢复、精确报价与音频时长统计；保留本地模型名、分时价、优化费、CDN/直传、200 MB 上传和 OSS 配置事务。
- 插件核对 131 个归档均通过 CRC；106 个与官方字节一致、16 个仅 ZIP 容器差异、4 个明确本地发行版本/内容差异、5 个纯本地包。本轮仅新增官方 9 个插件路径，既有包未重打。Gemini ZIP 的有效成员与原协议包相同，不作为新协议功能发布。
- 本轮后端 95 项与历史 279 项差异已全量分类；API 规范重复支付路径已合并，全文 285 个路径通过唯一键校验。前端调用链、静态模块路径和重命名已核对。前端类型检查、生产构建和会员后台/下单专项已通过；短剧完整交互 18 项、团队完整交互 3 项及素材改名专项通过。多步骤真实组件用例设置独立期限，保留全部业务断言。完整发行验证结果按本次交付及发行日志为准，历史官方验收记录不代替本地验证。


### 2026-12-07：追加同步样片、移动画布与短剧调度修复

- 在第一阶段合并基础上固定官方 `v1.9.2` 的 `ff1211f7`，逐项核对新增 125 个变化路径，无删除或重命名；相对最初官方基线累计 444 项。本次发布仍为私有 `v1.9.4`，原工作区未提交内容继续排除。
- 第二阶段 125 项最终核对为 73 项与官方内容/类型/模式一致、48 项组合、4 项明确保留：私有 VERSION、账户卡片、普通顶栏和无适用选择器的首页样式；相关手机画布积分与空间额度能力接入现有账户菜单，并未遗漏入口。无缺失或未解释差异。额外四项组合对应官方迟到视频及文本重试缺陷的最小修复与回归：分段删除时避免空指针，已付费 take 保留且不复活分段；排队/运行的新任务不被旧结果覆盖；同名模型切换渠道时按已保存协议绑定核验，损坏身份明确报错，原任务、账单和尝试记录保留。
- 完整引入 Seedance 2.5 样片及成片升级，固定本人同画布成功样片、原模型渠道与协议摘要；保留分时计价、优化费字段及样片分流前的参数校验。普通/样片选项接入本地实际 `renderModelOption`，不恢复整文件旧实现。
- 三个方舟插件采用官方原包与配套源码：普通 Seedance 和 Agent Plan 升为 2.0.2，Seedance2.5 升为 1.0.4；原同版本包仅 ZIP 容器差异已核实，其他定制插件不重打。
- 移动端合入触摸节点拖动、长按新增、双指接管、窄屏面板/工具/弹层和设置导航滚动。共享只读 Stage 补齐所属指针、取消与失焦清理；缩放菜单保留教学入口。普通工作区精简顶栏、真实余额来源、账户卡片、设置布局及首页轮播矩阵保持；手机画布把积分中心与空间额度接到现有账户菜单普通操作行。
- 官方短剧结果保留、失败模型切换、draft资产排产和可执行时长修复完整吸收；原任务、账单、权限与引用保护保持。
- 既有专项夹具增加样片选项及只读画布触摸断言，不新增自写测试文件。完整发行检查针对最终提交在无 CPU 配额的隔离 Linux 环境重新执行，结果以发行日志与交付为准。

### 2026-12-10：灵感媒体直接使用 OSS/CDN 地址

- 新建、编辑、列表、详情和只读画布返回现有存储展示地址，删除灵感专用媒体路由、修订鉴权及前端地址解析；上传预览与视频截帧封面同步使用资源访问结果。
- 审核与修订只控制灵感记录、画布读取和写操作；媒体链接不随灵感下架或删除撤销。画布复制在服务内部读取源文件，“使用灵感”直接读取公开素材并保存为使用者自己的资源。
- 编辑通过资源 ID 关联新媒体，自动提取的画布作品与封面使用仅响应字段标记，避免 URL 格式改变后误转为手动素材。不增加依赖、签名、刷新或撤销机制。

### 2026-12-10：技能预览复用轻量目录并消除焦点重复刷新

- 已加入技能目录增加只含类型和访问地址的媒体列表，首页预览直接读取；删除专用详情请求、媒体缓存、并发去重、加载状态及骨架样式，完整详情继续服务详情、编辑和文件工作台。
- 策展目录重新获取后比较完整内容与用户范围，未变化时保留原对象，避免窗口聚焦间接重复请求技能列表；分类及技能归属变化仍正常同步。

### 2026-12-10：移除公开外观请求的4秒自动取消

- 删除前端外观初始化及刷新专用的超时常量、定时器与取消控制器，较慢的成功响应仍可更新站点名称和Logo；保留原有异步启动、刷新请求合并及失败处理。

### 2026-12-10：灵感作品预览与制作信息分开加载

- 自建灵感列表只返回预览和筛选所需字段，详情不重复返回展示数据；点击后立即展示图片或视频，异步加载提示词、素材及画布信息，编辑继续保留资源标识。
- 保留公开及作者可见性和修订一致性；用户投稿搜索按名称、分类匹配，静态目录搜索行为保持。
- 作者昵称和头像地址随轻量列表返回，打开预览不再等待制作信息后替换默认作者；详情移除重复作者字段，新建和编辑后的列表缓存同步保留作者信息。

### 2026-12-11：全站工作区统一使用本地定制舞台背景并移除官方左蓝右粉 Aurora

- 移除 `AppWorkspaceShell` 中的官方 `studioAurora` 分支、`.creation-aurora-backdrop.is-studio` 左蓝右粉光球节点及 `workspace-product.css` 中整段 `.creation-aurora-*` / `.is-studio-aurora` 半透明毛玻璃横幅覆盖。
- 修正 `globals.css` 内嵌圆角舞台选择器为 `.app-workspace-shell.is-spatial:not(.is-creation-workspace) .app-workspace-stage`，使图像/视频生成工作台（`/toolbox/image`、`/toolbox/video`）、电商 Agent（`/ecommerce`）、画布列表（`/canvas`）、短剧工作室（`/projects`、`/projects/new`）、推广中心（`/referral`）、任务中心（`/tasks`）、插件与 Eagle 素材库（`/plugins`、`/plugins/eagle`）、团队空间（`/teams`）等全部用户工作区页面统一复用与个人设置一致的 `--user-shell-bg` 沉降外壳、`--user-page-bg` 舞台、`--user-stage-horizon` 顶部微光和 `--user-stage-ring` 圆角边界；创作首页与画布编辑器保持各自专属视觉契约，龙影水墨等皮肤继续按各自规则生效。
- 清理 `workbench.css`、`ecommerce/composer.css`、`ecommerce/output-gallery.css`、`projects/drama.css`、`plugins/plugins.css`、`plugins/eagle.css`、`teams/teams.css` 末尾为适配官方 Aurora 叠加的半透明 `backdrop-filter` 覆盖，复用既有的 `--user-surface` 与 `1px solid var(--user-border)` 实色卡片体系（含共用 `artwork-gallery-shell.css` 与 `tasks-page.css` 列表细边）；推广中心 `referral/index.tsx` 与 `referral-page.css` 接入 `studio-collection-page` 版心及 `--user-*` 表面 token，替换旧 `--card-surface` 灰块。
- 后续合并官方更新时：不得恢复 `app-top-nav.tsx` 的 `studioAurora` / `creation-aurora-backdrop` 渲染，不得恢复 `.is-studio-aurora` 或各工作区页面的半透明 Aurora 毛玻璃补丁。

### 2026-12-11：精简创作台输入栏按钮、保持对话及模式模型记忆、补齐灵感卡片作者署名

- 移除 `CreationComposer` 底部工具栏冗余的「技能」弹窗按钮与独立 `@` 触发按钮，删除已无引用的 `web/src/pages/create/creation-skill-picker.tsx` 及 `.creation-skill-picker*` 样式；保留输入框内键入 `@` 唤起引用面板与首页下方技能推荐胶囊两条轻量主路径。
- 调整创作台默认模式与刷新恢复契约：仅在首次打开（无已有对话消息且无已保存模式偏好）时默认进入 `Agent 模式`（`text`）与对应 Agent 模型；已有对话初始化与刷新时优先读取 URL `?conversation=` 或最近有消息的对话，自动恢复该对话最后使用的模式与兼容模型；用户在空对话中手动选择的模式写入 `useCreationPreferencesStore.preferences.mode`，模型写入 `useConfigStore`，刷新不再被强制跳回空 Agent 模式。
- 灵感大厅卡片（`web/src/pages/inspirations/index.tsx`、`inspirations.css`）在标题下方新增底部对齐的作者署名行（`20×20px` 圆形头像 + `12px` 单行省略昵称，右侧同排承载本人作品待审/未通过轻胶囊），本人投稿复用 `UserAvatar` 保持与顶栏头像一致，详情弹窗共享统一署名解析避免内置精选显示“未署名作者”。

### 2026-12-11：移除创作台输入框内部模糊色斑并修复画布收起态发送按钮裁切

- 移除 `web/src/pages/create/index.tsx` 与 `creation-product.css` 中的 `.creation-composer-aurora` 双色径向渐变模糊层及浮动动画，避免浅色底面下出现 8-bit 模糊色带环纹，保持纯净实色输入表面与聚焦描边光环。
- 将 `creation-entry.css` 中画布入口 `.is-canvas-entry` 及 `data-expanded="false"` 收起态布局移出 `@layer utilities`，使其正常覆盖 `globals.css` 未分层的 `.creation-chat-dock` 相对定位与无边框覆盖：恢复卡片 `1px solid var(--user-border)` 边界与聚焦光环，并将右侧发送圆形按钮在收起态单行高度内垂直居中定位，消除底部裁切。

### 2026-12-11：消除会话页顶部色差条并重塑思考等级滑块外观

- 移除 `globals.css` 中残留的 `.app-workspace-shell.is-creation-workspace` 与 `.app-workspace-stage` 旧 `--workspace-page !important` 背景覆盖，使创作会话页（含团队创作页）顶栏与会话区统一继承 `--user-shell-bg` / `--user-page-bg`，消除顶栏灰底色差横条；将顶栏「画布中继续」按钮改为与顶栏图标一致的无框柔底轻量按钮（`.creation-toolbar-continue`）。
- 升级共享思考等级滑块（`web/src/components/thinking-level-slider.tsx`、`web/src/components/thinking-level-slider.css`）：采用 `16px` 精致胶囊圆角轨道与 `12px` 独立 `1px` 浅灰描边实心白滑块（顶部 `2px`、起点左侧 `2px`、柔和投影，不受弹层透明 `--border` 影响），并将创作会话态（`variant="thread"`）的 Agent「流式输出 + 思考等级」统一收纳进 `TextSettingsMenu`「参数」弹层，与创作台首页保持一致；支持动态多档（`["auto", ...levels]`，2–7 档），不渲染轨道下方多档文字、仅保留右侧当前档位文案，最低档保留 `16px` 起步填充、最高档隐藏定位圆点；内置高 DPI Canvas 渲染 7 条对角柔光带与 64 个连续积分相位星点（色相按 `212 + ratio² × 58` 从冷灰蓝平滑过渡至站内 Indigo 与淡紫，自适应明暗主题）；采用原生 `requestAnimationFrame` 实现 500ms 无超调切档滑行、80ms/320ms 按压缩放与拖速驱动拉伸倾斜及 `stiffness 400 / damping 23` 弹簧归位，保留原生 `<input type="range">` 键盘/触屏/无障碍契约、页面隐藏暂停、`prefers-reduced-motion` 静态呈现及卸载清理，不引入外部重型动画库。

### 2026-12-11：灵感分享直达、画布投稿入口复用与 LibTV 媒体展示修复

- 分享复制纯网址，独立页直接复用既有作品详情；旧查询链接在创作工作区挂载前跳转，单条预览接口复用现有权限和完整条目。
- 画布分享移除发现广场发布表单，改为打开既有灵感编辑器并预选当前画布，保留服务端保存和待审流程。
- 分享清洗保留 LibTV 原片与首帧直链，只读画布补齐现有视频播放激活；灵感自动展示复用清洗后的快照内容。历史空快照需重新保存并审核，不在读取路径替换快照。
- Nginx 与开发内容中间件区分灵感页面 ID 和内容包文件，直开及刷新不再被静态 404 拦截；视频封面样式对齐实际播放器元素，手机端保持原比例。

### 2026-12-11：复用邮箱验证码登录并补齐后台入口

- 后台新增现有 `emailLogin` 策略的即时保存开关，前台复用登录页与弹窗共用的验证码表单、SMTP、人机验证和会话流程，不新增登录接口、表或依赖。
- 登录票据记录并校验已有凭据摘要，使改密和密码重置前发出的验证码失效；最终邮箱比较与查找的大小写规则一致。管理员实际更换邮箱时撤销原地址验证状态。
- 复用数据库通知额度，将六十秒冷却与日期窗口分开；统一验证码与个人邮箱验证保持每小时五次、每日二十次限制，并共用相同冷却规则。

### 2026-12-11：灵感仅保留用户自建，退场官方发现与外部内容

- 按用户明确决定，首页和灵感页仅保留本地用户自建投稿；保留当前画廊与编辑布局、作者昵称头像、审核与修订、账号隔离点赞、既有分享、只读画布、复制和成片预览。外部来源筛选及署名、静态案例目录、定时/手动上新、发现画布管理、广场预览/点赞/复刻和相应后台开关全部退场。
- 用户灵感服务只保留投稿与审核依赖；移除外部 HTTP 客户端、同步锁、后台循环和发现专用资源保护。普通画布分享、用户灵感快照清洗、用户作品资源引用保护以及已复制画布继续保留。
- 定制迁移 141 `retire_discover_and_external_inspirations` 删除 `inspiration_feed_entries`、`discover_canvases`、`discover_canvas_likes`、`discover_canvas_clones` 四表，删除 `system_settings` 中 `inspiration_feed`、`inspiration_feed_sync` 两行，并仅从 `feature_availability` 裁掉 `homeHallMode`、`inspirationSourcesVisible`。用户灵感、原画布、媒体资源、已复制作品、通用审计和其余功能配置不在删除范围。
- 官方迁移 87、121 与定制迁移 124 的原执行逻辑及账本身份保持，新库按顺序执行后由 141 清理；完成迁移后四表不存在，后续启动不会重跑旧迁移复建。运行模型清单和跨库迁移清单移除退场表，历史模型仅供旧迁移识别，不提供运行入口。SQLite 转 PostgreSQL 前须先通过当前版本的源库迁移校验，避免把未清理的旧设置复制到已完成 141 的目标库。
- 构建和部署不再获取外部灵感内容包。旧 Web 内容卷不再公开目录和来源信息，仅保留用户作品可能引用的既有媒体 URL；不直接删除用户数据或媒体文件。升级须先备份数据库及数据目录；恢复旧发现数据需要匹配的升级前备份，不能仅回退镜像。
- 本记录替代 2026-12-07 中“官方发现广场与用户投稿并存”以及此前“采用官方离线灵感内容包”的有效安排；历史记录保留作为经过，今后官方同步不得据此恢复已退场功能。独立安全与共享能力修复仍按调用链适配。
- 前一轮隔离验证包含主目录既有未提交改动：前端 26 项专项测试、生产构建与 lint，后端用户灵感、权限、资源引用与画布专项、迁移表覆盖检查及服务编译通过；SQLite 与 PostgreSQL 17 验证首次清理、重复迁移、异常配置阻断与用户作品保留，真实 Nginx 镜像验证离线启动、深链刷新、旧目录 404 及媒体和静态资源保留。跨库工具整包测试中的旧冷历史归档用例在 Windows 的临时数据库清理阶段失败，未修改该无关测试；未执行真实浏览器视觉与交互验收。本次提交另行排除邮箱登录、独立灵感分享、LibTV 展示和输入栏修改；收敛后的独立提交树通过改动文件格式、前端类型、25 项专项与 lint、后端用户灵感/权限/画布专项、SQLite 清理及迁移表覆盖检查，API 规范与中文更新记录校验通过。完整发布检查仍由手动发版流程执行。

### 2026-12-11：管理员邮件群发

- 在既有邮件记录页增加群发入口，支持全体用户、逐行指定邮箱和搜索多选用户，复用后台控件与邮件 API 调用方式，显示批次进度及逐邮箱结果。
- 复用 SMTP、通知模板和邮件日志，新增必要的批次与收件明细两表；冻结去重名单、幂等创建和条件领取防止重复提交或多实例重复领取。
- 后台逐封投递，收件地址互不可见；结果不确定时保留待核对状态，重启继续尚未领取的地址。接口、数据库与跨库迁移清单同步更新。

### 2026-12-11：灵感分页与赞助后端

- 按用户最终范围，仅保留分页、精简响应、按需读取与赞助卡片；撤回本轮抖音登录／邮箱补全注册、官方播放器、来源署名与派生关联、可复用／欣赏参考新分类及跨模式组合输入。原有登录、投稿审核、画布分享和复用保持。
- 公共列表按服务器分页和摘要投影读取；管理列表不加载完整画布、提示词和参考数组；预览从冻结快照及资源白名单维护。赞助独立少量投放，关联灵感未审核时不投放，统计不作为计费依据。
- 开发库已有143–145记录，保留其名称与校验值，新增146移除已取消的五个来源字段与索引；保留分页预览、赞助和其它聊天的MCP内容。API类型、接口规范和数据库文档同步收敛。
- 前端灵感大厅接入服务端分页（`page/pageSize/q/category` 与 `hasMore` 翻页）、公开赞助卡片穿插展示及基于可见性去重的曝光/点击上报；后台「创作与扩展」新增「灵感赞助」（`/admin/inspiration-sponsors`）管理页与按日统计抽屉；灵感卡片封面调整为 16:9 并精简底部分页栏文案。

### 2026-12-11：移除 `/welcome` 公开欢迎页

- 按用户要求移除 `/welcome` 独立欢迎页及其前端入口、静态素材、外观设置页开关与后端 `/public/welcome`、`welcomeEnabled`、sitemap `/welcome` 及 Nginx `/welcome` 配置。

### 2026-12-11：3D 模型生成与 Tripo 协议

- 通用能力增加 `model`，沿用 `canvas_model` 任务、声明式协议、分离回查、资源转存与恢复、素材登记和按次积分账单；文字、单图和多视图通过同一合同提交，没有新增供应商专用 HTTP 接口、数据库表或依赖。
- 素材库和世界引擎共用生成窗口，结果作为既有模型素材保存并加入场景；任务中心增加模型分类与下载。世界引擎原有素材选择、模型加载和场景行为保持。
- 官方 `tripo-official` 插件当前发行版为 `1.0.1`，支持 H3.1、P1、P2；第三方六个型号共用 `cangyuan-tripo3d.protocol.json`，由协议管理直接粘贴发布，不生成第三方包。当前插件输出未压缩三角面 GLB，供应商字段映射及约束保留在插件；宿主不写 Tripo 专属分支。
- 合并官方更新时保留协议能力与结果类型、前后端任务投影、模型素材幂等登记、三种操作的价格匹配以及两处生成入口。接口规范和请求协议文档同步更新。
- 验证：隔离工作区中协议与模型目录包测试通过；应用层 65 项（含子场景）通过，覆盖真实建单、报价与钱包预留、模型下载失败后的原任务恢复与素材入库；前端相关专项测试、类型检查、生产构建、lint、Prettier 与 UI 静态检测通过。Windows 恢复测试复用已有密钥夹具，不修改生产密钥行为。未调用真实付费上游，未执行浏览器交互、明暗主题、响应式、键盘与对比度验收；未运行完整发行检查及 PostgreSQL/Redis 集成。

### 2026-12-11：外部 Agent 直接调用 MCP

- 新增入站 Streamable HTTP MCP，外部 Agent 自己选择网站或本地技能并执行创作，站内助手无需参与推理。现有出站 MCP 市场和连接继续独立使用。
- 用户通过个人设置创建按功能、画布范围和有效期限制的专用访问令牌；明文仅创建时返回，服务器只存哈希，撤销和账号状态在执行时复验。
- 直接开放技能目录、检索与版本化文件读取，画布及结构化节点、预演、模型目录、单项媒体生成准备与提交、任务与资源读取。生成保留网站独立审批，准备/提交/完成分开记录，报价与依赖变化拒绝旧提交，后台负责已提交任务回写。
- 新增定制迁移 145 的访问令牌和操作回执两表；共享媒体准备沿用原站内调用链，不创建伪造聊天或助手步骤。批量统一审批、OAuth 和浏览器页面控件不计入本次已开放能力。

### 2026-12-11：修复 Tripo 同版本包摘要冲突

- 官方 Tripo 补充接口文档并重新打包后，已安装包和新包都标记为 1.0.0，触发启动时的发行身份冲突。将官方生成源、清单、嵌入文档和发行包同步升为 1.0.1，供应商请求与响应合同不变；第三方协议 JSON 保持原文件及版本。
- 保留宿主的同版本摘要校验与旧包归档，通过现有升级流程解决，不清空安装记录、不改渠道绑定。已有协议运行时测试增加旧版升级和再次启动回归。
- 隔离回归先复现同一冲突，再验证升级、旧版解析和二次启动通过；官方包完整性及 Tripo 请求/响应专项通过。开发环境已自动加载 1.0.1、保留 1.0.0 归档并恢复监听 8080。

### 2026-12-11：MCP 提示词安装与授权编辑

- 按确认方案将客户端配置代码框替换为快速接入：选择已有授权或自动新建，设置功能、画布、期限及可选 IP/CIDR 白名单，再复制安装提示词。安装指南为后端嵌入的无凭据 Markdown，真实 SHA-256 随提示词提供；客户端自动识别、合并私有配置、调用只读能力验收，不覆盖其他 MCP 与技能。
- 密钥前缀统一为 `wsyh_mcp_`，旧 `yc_mcp_` 停止认证，原授权和业务记录保留供重新安装。定制迁移 147 增加授权 revision/IP 字段、客户端凭据和限时安装票据；长期密钥只存哈希，同 claim 的短期加密回执支持断线重试，到期定时清理。父授权编辑即时生效，旧未提交媒体审批因 revision 变化需重新准备，已提交任务继续恢复。
- 白名单仅使用项目既定的可信入口 `X-Visitor-IP`，应用 Nginx 仍透传；必须由外层入口覆盖并限制绕过，不能将该功能宣称为应用自行识别客户端网络。安装地址固定本站同源，正常 HTTPS 校验，仅回环开发允许 HTTP；不引入宝塔程序或不明来源执行文件。
- 沿用现有设置样式、主题和审批内容；安装提示词只在组件内存，退出、切换账号或授权失效后清除。抽屉可编辑授权且使用修订冲突检查，安装状态区分未领取、已领取和真实能力调用验证。

### 2026-12-11：首页音频与模型、画布 3D 及共有合同补齐

- 首页在既有 Agent 文本、图片、视频之外增加音频与模型模式；沿用模型目录、参数面板、任务提交及报价。音频按合同处理无正文操作和 audio/text/mixed/data/file 输出，历史保存 settings.audio、settings.model 与持久结果摘要，引用保留受控曲目身份和模型视角；不恢复已退场的首页专用 Agent 执行流。
- 画布增加 model 节点和对应生成、重试与恢复链，使用 modelOperation、modelParameters 及 front/left/back/right 引用角色。模型文件、素材和节点保持同一资源身份；节点展示文件卡片或已有缩略图，世界引擎继续负责加载模型，并保留“生成”与“从素材库选择”两个入口。
- Agent 与外部 MCP 复用现有媒体能力注册、模型查询、生成准备、独立审批和回写；模型参数与操作纳入重新准入摘要，收费任务不通过新工具或第二套钱包提交。音频文本、资料和文件结果回写文本节点，原任务结果继续作为完整结果来源。
- 非音频输出 text/data/file 的按输出秒数计价在后台配置、报价和建单时拒绝；audio/mixed 与旧音频输出保留原时长结算，按次计价保持，不增加按输入时长、累计音轨、字符或分钟收费。Tripo 图生不再显示不会发送的补充描述。
- 官方 Tripo 生成源、清单、接口文档与发行包升至 1.0.2 并增加 creation 作用域，第三方协议 JSON 同步作用域；旧发行摘要与已有任务锁版保持。此记录扩展此前两处 3D 入口的安排，历史 1.0.1 升级记录仍保留。
- 合并官方更新时保护首页五模式及历史资源合同、画布模型节点与视角、世界引擎已有素材选择、Agent 同链审批回写和非音频输出价格校验。主要入口见上方有效清单；未新增数据库表、供应商接口或依赖。
- 验证：隔离前端构建、lint 与 171 项专项通过；末尾音频参数快照和审批显示增量通过 typecheck 与 28 项专项。后端扩展专项 65 项通过、1 项失败、1 项跳过；失败为此前 MCP 抽取导致的 `TestCloudAgentMediaMalformedJSONKeepsStrictFeedback`，跳过 PostgreSQL 并发用例。新增合同、价格、历史、回写及 Tripo 升版测试通过；模型 protocol/capability/app 专项另有 26 个主用例全通过，覆盖请求校验、回执、按操作报价预留、原任务恢复入库及拒绝仅预览图的成功响应。未调用真实上游 API；本地 3000 端口拒绝连接，未完成浏览器交互、明暗主题、响应式、键盘或对比度验收。

### 2026-12-11：音频与 3D 独立上传核对

- 上传时按改动片段分离 MCP、工作台模板及其他并行任务，只提交音频与 3D 所需代码、协议、测试和更新记录。独立版本保留原 Agent 参数校验顺序，原 MCP 混合工作区中的校验失败用例在此版本通过。
- 补齐执行入口的空提示词判断：单图和多视图建模可不填写文字，文生模型及其他原有必填模式保持原合同；既有测试新增八个操作场景，先复现后通过。
- 上传版本在最新私有分支基线上隔离检查：前端类型检查及 199 项专项通过，协议、能力和应用层 19 个后端主用例通过。沿用本轮此前的构建证据；真实供应商调用、浏览器验收及 PostgreSQL/Redis 集成未覆盖。

### 2026-12-11：灵感分页与赞助上传验证

- 收藏、精选与媒体筛选在分页前由服务端执行，收藏沿用本地顺序；GET列表和只读POST收藏查询共用可见性限制与摘要响应。
- 曝光仅在卡片可见且页面未隐藏时记录，失败允许重试，按北京时间跨日重新记录；统计仍仅用于运营参考。
- 独立提交只包含143、144、146迁移；开发工作区其他功能的迁移保持原状，验证使用隔离数据库。

### 2026-12-11：工作台模板占位符、独立字段和素材绑定

- 在现有图像/视频工作台预设上增加可配置字段：短文本、多行文本、单选、多选、数字、开关、素材引用。每个预设独立维护字段及默认值；素材复用工具输入槽位，不另建上传或任务系统。
- 后台字段编辑支持排序、占位符插入、字段改名同步、默认值/必填/选项/范围/输出前后缀配置与试填预览。前台按字段显示表单，提供完整提示词预览与转自由编辑；切换场景仅按稳定槽位保留素材，避免人物图误绑定商品图。
- 服务端在系统模型和个人渠道两种入口统一校验真实预设、版本、填写类型、素材归属与槽位，严格单次替换占位符，不递归解析填写文本。0和false保留；缺失、非法值、模板版本更新分别明确报错。通用任务必须携带一致的工作台来源与功能范围，不通过后补标记绕过功能开关。
- 定制迁移148新增workbench_presets.fields_json，保留原预设正文、启停和版本；任务快照及公开详情返回原模板、字段、填写值与素材关系。历史模板已更新时显示旧内容并要求选择当前模板后再提交；原任务重试仍使用原输入。
- 合并官方更新时保护上述字段合同、两条提交路径及历史投影；本次不增加条件表达式、脚本、拖拽布局或独立数字人模块，不修改模型执行和计费规则。接口与数据库专题文档、OpenAPI和独立更新记录同步维护。

### 2026-12-11：MCP 接入迁入主侧栏独立工作台

- 将外部 Agent MCP 接入从个人设置子面板迁移为主侧栏「创作资源」分组下的一级工作区页面 `/mcp`（收起态显示 `MCP`，附 `New` 徽标），移除个人设置内的重复入口，并保留 `/settings?section=mcp`（含 `&operation=` 参数）向 `/mcp` 的自动无感跳转；后端媒体生成审批链接同步更新为 `/mcp?operation=...`。
- 重构 `/mcp` 界面层级：顶部展示支持客户端徽章与一键复制服务端点（移除表单内重复的站点地址折叠项）；页签实时显示有效令牌计数与待授权请求高亮角标；「快速接入」升级为桌面双栏工作台（左栏权限选择卡片矩阵与授权配置、右栏吸顶安装提示词与实时连接状态舱）；「令牌管理」与「操作审批」改为结构化圆角卡片列表并统一接入高对比语义色状态胶囊（有效/已连接为绿色，已过期/待授权为橙色，已领取/已提交为蓝色，已撤销/失败/已拒绝为红色）。
- 同步补齐四张 MCP 表的跨数据库迁移清单，并保持共享媒体准备函数原有的 JSON 与模型字段校验顺序；此提交不包含其他工作区页面样式调整。
- 跨数据库迁移覆盖检查同时发现已存在的三张灵感赞助表未登记，补齐赞助、每日统计与去重收据清单，保留既有业务结构与行为。

### 2026-12-12：欢迎页退场与工作区界面收尾上传

- 补齐公开欢迎页前后端、Nginx、专属素材与相邻测试的退场；更新接口规范，不删除电商模特、灯光预设、画布封面或助手动画。合并官方更新时保留欢迎页退场边界。
- 用户工作区主舞台采用全幅贴边布局，普通主题和龙影水墨去掉外层边距、圆角与阴影；创作首页删除残留的 `creation-composer-aurora` 装饰元素。主要入口为 `globals.css`、`themes/longying-ink/shell.css` 和 `pages/create/index.tsx`，保留已有交互、主题和移动端抽屉。

### 2026-12-12：MCP 容量只读访问与后台灵感摘要补齐

- `storage_guard.go` 对 MCP 授权管理、安装交接和协议入口按用途放行；各写入工具仍由 `MCPCallTool` 校验当前账号容量，生成继续沿用任务准入，不放开普通内容写入。
- `AdminUserInspirations` 显式选择审核列表字段并返回空引用数组，详情仍按需读取；保留公开列表服务端筛选、收藏顺序和分页，沿用现有分页接口回归断言。
- 官方同步时分别保护容量控制层次和后台摘要合同；不以整文件覆盖方式回退已提交的灵感筛选、赞助统计、MCP 校验和跨库迁移登记。
- 验证：隔离工作区前端类型检查、lint、52 项现有专项及后端 9 个专项主用例通过，覆盖欢迎页关联启动与开关、MCP 超容量授权安装及读写边界、后台灵感列表权限和摘要；OpenAPI 与五份中文更新记录校验通过。界面静态检测只报告原有字体、渐变和动效建议，未改动这些既有设计。未执行浏览器明暗主题、响应式、键盘、焦点、对比度与 reduced-motion 验收，未执行完整构建、发行检查及 PostgreSQL/Redis 集成。

### 2026-12-12 外部 Agent MCP 生成审批与恢复

- 工具按授权分组，显式选模并返回可定位到字段的错误。预算采用整数微积分，试算不写入任务或草稿。
- 同一画布每批最多 20 项，准备整批提交或回滚。网站按选择核对 3D 参数、参考图视角与报价合计，批准后仍由外部 Agent 逐项幂等提交。撤回及确认失效只释放尚未提交的草稿引用。
- 审批摘要分页并独立统计，操作和任务可按授权找回。归档仅压缩终态请求和准备正文，永久保留幂等身份、报价、任务编号和回执。

### 2026-12-12：创作台与画布首次加载优化

- 创作台和画布复用路由预取与实际渲染的模块实例，登录确认后即可和本地数据恢复并行下载。合并启动小文件时保留公共页、创作台和编辑器的加载边界，避免素材库或设置页带入编辑器。
- 预演、视频播放器、画布工具和助手聊天界面按需加载。合并时保留原有布局与样式优先级、历史会话滚动、输入焦点、助手事件订阅和待发队列。
- 仅复用同一轮初始化中的重复读取。账号切换、日志恢复、加锁复读、自动保存和远端确认仍走原流程。隔离生产构建和 324 项专项测试通过，Chrome 使用模拟接口检查首次打开、路由切换、历史消息和预演入口，未接入真实计费或跨设备服务。

### 2026-12-12：启动资源并行、按需浮层与长会话及大画布性能

- `web/build/startup-chunks.ts` 仅预载应用入口的静态依赖，排除 HTML 已引入的文件，不提前启用样式或加载动态路由。合并时保留层顺序、语言包失败恢复、登录与用户范围检查。
- `web/src/pages/inspirations/` 由封面负责临近视口加载，预览时才给视频设置海报。详情、发布弹窗与 `web/src/pages/canvas/project.tsx` 的节点编辑器按需加载；`web/src/components/ui/lazy-surface.tsx` 仅推迟浮层首次挂载，后续输入、关闭和焦点恢复仍由原组件控制。省流、离线和慢速网络不因悬停下载节点面板。
- `web/src/pages/create/` 保持全部历史消息可定位，仅延后较早的非流式文本正文排版，镜号和镜头列表一次生成。`use-canvas-render-model.ts` 让配置节点和引用菜单共用输入索引，保留原输入顺序、批次继承、工具引用清空与生成参数转换。不要把渲染缓存用于提交、计费、自动保存或同步确认。
- 隔离生产构建、前端 lint 和 601 项专项测试通过。Chrome 用模拟接口验证冷启动、长历史定位、键盘与浮层、明暗主题及宽窄视口，并检查节点拖动、模拟保存回执和刷新后位置。未接入真实计费、跨设备同步或生产网络。
### 2026-12-12：四媒体创作工具与电商视频范围隔离

- 合并图片生成与影视创作侧栏入口为「创作工具」，保留原分类深链，增加音频和 3D 分类。四个开关独立控制，新增类型默认关闭，不限制创作台或画布。后台改为「工具管理」，复用原字段编辑器，增加固定素材用途、模型操作与输出限制、适用入口及音频示例。
- 工作台两条提交路径、报价、历史和失败重试接通音频/3D，复用现有媒体能力、资源、任务和计费。音频按真实结果展示多音轨、文本、资料及文件，3D 可下载、按需预览内嵌 GLB 并送入画布；图片可传入视频或 3D，音频可作为视频参考，目标槽位校验后回填且不自动提交。
- 通用工具与电商商品视频在目录和写路径同时按适用范围校验，重试保留原模板快照并重新检查当前开放与入口权限。既有商品项目与电商开关保持；仅精确匹配未编辑旧种子的商品视频工具补充电商入口，管理员目录不被覆盖。
- 本期仅实现直接生成，不预埋多步或 Agent 空执行器，不将音乐、分轨或口型等工具名称当作已配置能力。后续官方同步须保留四媒体合同、两条提交路径、素材用途、账号隔离和电商范围校验；接口、存储专题及更新记录同步维护。
- 验证：隔离工作区前端 98 项专项、类型检查、生产构建与 lint 通过；真实组件在 StrictMode 下覆盖音频和单图建模的系统模型/个人渠道两条提交路径。后端领域、仓储、建单计费历史、权限及 HTTP 专项 39 个主用例通过，PostgreSQL 团队路由 1 项因未配置测试库跳过。浏览器使用真实生产构建与受控接口响应，检查桌面/窄屏、明暗主题、模板表单、音频混合结果复制、GLB 首次加载与键盘旋转缩放；未调用真实收费上游、未完成实际登录会话联调，未逐项测量对比度或模拟 reduced-motion；未跑全量发行检查。

### 2026-12-12：视频工具持久化流程与商品上下文

- 在四媒体直接生成基础上接通 `reference_remix` 与 `guided_storyboard` 两个实际执行定义，工具分类、适用入口和执行方式分别维护。参考视频分析返回可编辑镜头卡；Agent 使用真实运行时与伴随画布，只提供分镜规划工具，规划结束后由用户导入和确认，不替用户提交媒体生成。
- 定制迁移 149 增加流程与步骤两表，版本、幂等、报价有效期、完整媒体及 Agent 请求加密、任务回执恢复、存储额度和资源引用保护一起实现。方案确认与阶段费用批准分开，重复批准不能重复建单；局部重做保留旧结果，`ShotHash` 相同的未变镜头可复用，旧合成准备态失效。
- 成片沿用现有 `timeline_render` 做顺序拼接、画幅适配和可选旁白混音，要求部署环境提供 ffmpeg/ffprobe；字幕返回独立 SRT，不新增时间轴编辑器或烧录字幕承诺。仍只使用当前已接入渠道，不包含数字人、精准口型、模型权重下载或新推理服务。
- 商品页切换前保存当前版本，读取当前项目原图、本轮成功作品和用户填写/已采纳到草稿的商品及 SKU 卖点，不把 AI 计划推断提升为事实；平台规格仅按用户点击应用，视频草稿往返保留，历史限定当前商品。目录、写路径与流程输入均保留商品范围和版本校验。
- GitHub 方案用于比较步骤组织、镜头拆解与参数交互，落地提示词按本项目现有渠道合同原创整理；不复制外部模型权重、示例人物素材或未知授权模板，不把开源推理项目视为已接入 API。本记录扩展前述一期仅直接生成的阶段范围，历史记录保留。
- 合并官方更新时同时保护流程表与迁移、批准及恢复调用链、受限 Agent 工具清单、镜头复用与电商事实边界；接口、数据库专题和独立更新记录同步维护。验证结果在本次交付时按实际执行报告，不以文档更新代替验收。

### 2026-12-12：多步视频制作的恢复、版本选择与费用确认

- 商品资料和轮次未变时重新进入视频制作不再递增项目版本。首轮初始化、归档、真实修改与并发冲突仍按原规则处理。
- 视频与旁白分别核对生成输入，默认使用最新成功结果，可逐镜明确选版；报价复用不延期，改参后旧报价失效。合成核对实际采用的媒体和时长，重做失败保留旧版。恢复保存沿用原任务和订单，回执按全方案汇总。
- 制作页保留原有双栏与窄屏页签。镜头按行展开编辑、按需预览和选版。只批量准备缺失项，待确认、Agent 上限和实际结算分开呈现。模型和合成环境按实际配置预检，未启用旁白时可保留字幕。
- 同步时保护定制迁移 150、步骤选版接口、保存恢复事务、计费回执和逐镜复用规则，不改变普通创作与电商的独立准入。

### 2026-12-12：原片片段对照与分镜参考图

- 分镜编辑里按需加载原片，使用原视频时间码和关键帧定位，到片段末尾暂停。仅接受初始输入中就绪视频的有效区间。
- 手动编辑可上传、选取素材库图片、替换、移除和调整顺序；每镜最多八张不重复的自有就绪图片。图片写入镜头方案，保留初始分析输入和自动规划的引用范围。
- 单镜候选图复用图片创作准入、报价确认、任务和保存恢复。生成不自动换图、不参与合成选版；用户选用后保存并重新确认方案。换图和排序只影响对应镜头的视频复用，不影响未改动的旁白。
- 同步时保护工作台步骤的图片类型、单图数量、素材归属校验、资源引用和费用确认；不改变全局助手或普通创作入口。

### 2026-12-12：工作台分镜生成、接戏和分阶段执行

- 参考视频改编按原片实际时间记录观察，另写新镜头；受限 Agent 导入保留独立静帧、运动、镜头语言、对白与承接关系。用脚本节点和分镜行标识确定镜头身份，不按显示序号找旧结果。
- 两条工作台规划入口内置中文指令，不改全局 Agent 或新增提示词配置。按影策字段重新编写，方法参考 [ViMax 的起始帧、运动与终态拆分（MIT）](https://github.com/HKUDS/ViMax/blob/87eaee0ad92963942fab24dce9cbbbf405b4c1ab/agents/storyboard_artist.py#L73-L97)、[Wan2.2 的图生视频动作改写（Apache-2.0）](https://github.com/Wan-Video/Wan2.2/blob/1ea34ff48f87168174e12956e200b1d908b1c5ff/wan/utils/system_prompt.py#L61-L70) 和 [NarratoAI 的按时间观察与片段概括（MIT）](https://github.com/linyqh/NarratoAI/blob/29a11b6cdf61b69ba90321fc5babc160e0ca2657/app/services/documentary/frame_analysis_service.py#L17-L35)。不引入这些项目的服务、代码或模型依赖。
- 分镜细节按画面、动作、衔接分组。保存时检查镜内图片编号与承接对象，重排或删除后不自动改接。旁白时长为非阻塞估算，合成仍以真实音视频时长为准。
- 同步时保护各阶段实际输入与复用判断的一致性。静帧只用于候选图；视频可按明确承接关系带入上一镜的镜尾状态；旁白只读正文。原片观察仅供对照，不触发成品失效。保留方案确认、逐阶段报价及费用批准。

### 2026-12-12：工作台分镜视频首尾帧

- 在原参考图工具条选择视频用图方式。普通参考保留原行为；首尾帧按本镜一至两张图的顺序绑定，复用现有选图、换图和排序，不自动选用候选图。
- 视频模型按用图方式检查能力。报价和执行只使用已确认方案中的顺序和角色，仍需用户确认费用；切换方式不改变出图或旁白输入，不跨方式复用视频。

### 2026-12-12：电商 Agent 工作台升级与手机端适配

- 在保持「左策划与结果画廊 + 右创作输入与参数」双栏实色舞台、页内商品视频切换及现有后端 `/ecommerce/*` 协议兼容的前提下，全面升级 `/ecommerce` 操作工作台与移动端体验：顶栏项目标题支持铅笔入口单击就地改名；创作台顶栏新增显式 `AI 策划 / 直接出图` 双模式胶囊与分项积分构成说明；场景矩阵扩展为 6 类核心场景＋按需展开 6 类专业场景（模特场景、多 SKU 图、卖点信息图、Amazon A+、尺寸标注图、产品三视图），6 项高级图文参数改为带实时摘要的渐进折叠面板。
- 新增 `product-dossier-panel.tsx` 并恢复 `web/public/ecommerce-models/*.png` 14 套官方模特三视图，承载结构化防幻觉商品事实档案（核心卖点、材质成分、规格容量、真实尺寸、包装配件、品牌调性、价格带、外观细节锁定，支持一键免积分采纳 AI 识别结论，缺必填项自动展开）、多 SKU 批量列表与逐项张数/参考图绑定、内联模特参考栏（官方内置 14 套多市场真人模特与陈列假人弹窗及智能推荐、本地上传、`/assets` 个人与官方素材库选取，支持主/辅模特切换并保留 `catalogId` 真人/假人摄影约束）及跨境多语种/多平台裂变弹窗（8 套高频跨境市场预设与 36 平台 × 12 语种组合、Amazon 纯白底与阿拉伯语右起排版提示）。参考图上传、参考模式与 SKU/模特均接入 `WorkbenchAssetPicker`（同步打通官方素材页签自动入库解析）；已提交需求气泡移除硬编码「特惠通道」前缀，支持一键回填微调与恢复已隐藏参考图。
- 左侧结果画廊新增「网格 / 长图连拼 / 货架模拟」三种检视模式，单槽位重绘保留 `v1/v2` 版本胶囊即时切换；「修改这张」升级为左原图与文案对照、右快捷微调词与参数的双栏编辑面板；大图预览支持键盘左右翻页、卖点与提示词一键复制、「作为参考图」回流及整套结果「送入画布」自由画布交接；风格库弹窗迁移至 `AppModal flush`。后台「电商 Agent 配置 → 阶段模型」展示当前主/备模型识图张数上限及低于 4 张时的多图策划提示。
- 全面适配手机端与触控设备（`<= 760px`、`<= 460px`、`@media (hover: none)`）：底部页签预留 `safe-area-inset-bottom` 并动态显示进行中/已完成徽标，提交生成后自动切至作品流、回填需求或选图后自动切回创作页；输入框在移动端采用 `16px` 字号防止 iOS 自动放大；历史项目、参考图、模特卡与作品卡片在无悬停触屏设备上常显操作按钮并消除悬停死角。
- 合并官方更新时保护上述双栏工作台功能、页内商品视频首帧交接、无毛玻璃实色表面约定及移动端交互；不恢复旧自由画布电商模式或独立悬浮吉祥物聊天窗。
- 验证状态：30 个电商与后台专项测试文件、51 项真实页面生命周期 harness 用例与 2 项后台防乱序/窄屏布局 harness 用例全部通过（本机 Bun 1.4.2 下两份 `Bun.spawnSync` 嵌套子进程包装器直接执行对应 harness 通过）；`bun run typecheck`、`bun run lint`、`bun run build`、19 个修改文件 Prettier 校验、`.changes/` 记录格式解析及 Impeccable 静态 UI 检测（`0` 告警）全部通过。未启动本地 dev server 执行真实浏览器与真机触控联调，未调用真实付费上游模型。

### 2026-12-12：本地 UI 审查回归修复

- 电商跨市场自动创作等待目标草稿和报价，跳过确认仍使用新的平台与语言；当前项目和归档轮次保存最多50个图片版本，校验任务归属、类型、项目绑定与当前版本，普通素材删除和孤儿清理识别未选中版本产物。保留明确彻底删除的原有语义，不恢复已被旧实现丢弃的版本关系。
- 灵感列表在服务端完成媒体、精选、标题/分类和有序收藏筛选后分页；收藏使用有界只读查询，不落服务端偏好，也不放宽作品审核可见性。分页列表缺少某条作品不再被当作详情失去权限的依据。
- 历史对话等待模型目录后补回原模型，手动改选、切换会话或账号优先；Agent参数弹层关闭后销毁动画。充值目录在窗口可见时每30秒串行刷新、返回前台立即刷新，关闭或下单时停止。
- 电商图库与灵感详情复用统一复制工具，等待真实结果后反馈；恢复8张打光示意图、4张文件夹封面和1张电商商品示例原图。按本次要求保留后台小额积分预览逻辑。
- 主要入口：`pages/ecommerce/`、`services/api/ecommerce.ts`、`app/ecommerce*.go`、`model/models_ecommerce.go`、`repository/resource_reference.go`、`pages/inspirations/`、`services/api/inspirations.ts`、`inspirations/user_entries.go`、`repository/user_inspiration.go`、`handler/user_inspiration.go`、`pages/create/`、`components/layout/workspace-wallet-modal.tsx`、`hooks/use-copy-text.ts`。接口说明与独立更新记录同步维护。
- 验证：隔离副本中前端91项专项通过，涵盖跨市场跳过确认提交、充值目录刷新与账号隔离、弹层键盘开关和动画退出后卸载、复制降级及历史路由；灵感分页与HTTP权限、新旧电商版本保存/归档/切换、未选中版本校验及资源保护后端专项通过。类型检查、lint、16个前端文件格式检查和UI静态检测通过；13张恢复素材与原版本字节一致。未执行真实付费模型、PostgreSQL/Redis集成或浏览器明暗主题/响应式/触控/对比度验收；更大范围电商测试因本机CGO关闭未通过，未记为业务回归通过。
- 生产构建的TypeScript阶段通过，Vite模块转换在180秒和300秒的有限时验证中未完成，已停止本次构建进程，未将生产打包记为通过。临时验证副本清理被自动审批拦截，未绕过该限制。

### 2026-12-12：电商归属与世界引擎回归修复

- 电商项目保存和历史轮次更新都验证当前图片与历史图片任务的项目归属；旧项目任务只有已存在的同槽位记录才可继续编辑。
- 世界引擎人物 GLB 加载中或失败时显示由体型、肩宽、头部比例与配件决定的简化轮廓；人物资源错误接入统一重试状态，添加人物预览提供单独重试。
- 坐标和提示词复制统一按真实复制结果反馈，并复用多语言失败提示。窄屏保留保存状态和重试入口，右键菜单按实际尺寸避开窗口边缘并在短视口内滚动；时间轴恢复鼠标和键盘高度调整。

### 2026-12-12：世界引擎静止镜头录制

- 从开始采集时计算镜头时间，避免将编码器首次启动的等待时间录成片头。送帧结束时若编码器尚未就绪，等它启动并处理排队帧后再正常停止。取消和渲染错误仍立即终止录制。
- Chrome 回归检查静止深度视频与动态画面的实际播放时长、帧时间及画面变化，录制中取消后核对采集轨道状态。脚本直接启动 Vite，Windows 下按本次启动的进程树清理并确认端口已释放。

### 2026-12-13 撤回本轮创作工具与电商改版

- 按用户要求恢复本轮改版前的电商 Agent、四媒体创作工具、场景选择及积分图标，保留此前已有的模板字段、素材绑定、视频分镜、报价和项目归属。
- 撤回本轮新增的母子工具、独立工具字段、分析技能配置、自定义流程和后台阶段提示词，恢复原有内置提示词与工具预设。
- 数据库定向恢复原工具配置并撤销定制迁移 151；保留迁移 148–150，以及账号、项目、任务、素材和其他功能的数据。

### 2026-12-13 恢复图片与影视创作分开时的旧版界面

- 按用户确认继续回撤早期 Gemini 电商改版，恢复图片生成、影视创作两个独立导航入口，以及电商原有场景、表单与结果布局。前一条回撤记录仅代表中间阶段，此条为最终有效状态。
- 撤回四媒体独立工具页、工具分镜流程与定制迁移 149、150，保留基础模板字段及迁移 148。此前的四媒体工具和分镜记录在本地退场，不恢复其入口与运行表。
- 保留首页与画布音频/3D生成、MCP、加载优化及已有商品图片版本与资源归属保护。账号、项目、任务、素材不回退。

### 2026-12-16：云端助手写入核验与批次成果恢复

- 短剧创建和新增分集只认本轮对应工具的成功写入回执。已送达插话可取消或补充要求，回答原问题才可跨轮延续。普通调度和 Pi 共用一次写入提醒，恢复时接回在途步骤，不重放已消费提醒。
- 问卷确认单仅允许原运行、原画布及可写权限一致时留档。批次上限按条目报价合计，不含收费重试。首条成功回写后才能放行；恢复保存和回写使用原任务，不修改删除、锁定或改绑的节点。
- 同步保护：保留 `cloud_agent_action_contract.go` 的回执来源、`cloud_agent_pi_model.go` 的恢复边界、`cloud_agent_plan.go` 与问卷组件的双端校验，以及 `cloud_agent_media_batch.go` 和 `task_media_recovery.go` 的同事务恢复。工具合同为 v17，不恢复免审批收费重跑。
- 隔离验证：后端应用 130 项、事件回放与分页 4 项、前端 18 项通过，类型与格式检查通过。提示词和 Agent 域测试中，Windows 缺少创建符号链接权限，目录清理用例未通过，排除该用例后其余通过。使用本地模拟上游，未验证真实渠道计费。

### 2026-12-16：云端助手创作行为合同 v29

- 在 `backend/internal/prompts/agent-system-policy.md` 重组创作判断、画面证据、局部改稿、专业技能选择与场景交付，覆盖八类运行事件。同步 `agent_policy_test.go`、提示词专题与 HTTP 合同说明。
- 同步保护：保留唯一版本化主合同、动态助手名称和原有工具裁剪；正文不超过 11,000 UTF-8 字节。不把提醒、表单或技能当作审批，不将恢复已有成果解释为允许收费重做。工具清单仍为 v17，不更改独立业务预设。
- 隔离验证：按 Git 存储的 LF 手册运行，应用专项 180 项通过；Windows 本地 CRLF 手册在 v28 和 v29 均有三项示例解析失败，未改手册。提示词与 Agent 包测试通过（排除已知缺少符号链接权限的清理用例）。未进行真实模型对照或成稿盲评。

### 2026-12-16：独立创作工序提示词与优化器配置

- 短剧制作台在设定、分集、拆镜与段视频写作中分别处理事实来源、悬念兑现、表演调度和可执行起幅；原分镜转录、静音、定稿对白与镜序仍按既有规则。电商商品分析和文案用可追溯资料，不再以虚构履历设定文案身份。
- 画布与创作首页从现有生成配置传入优化上下文，按实际绑定标记首尾帧，不把图片选择顺序当作绑定。列表模式分别约束图片事实与视频时序。入口见有效清单，调用方为 `canvas-node-prompt-panel.tsx`、`creation-workspace.tsx` 和 `canvas-prompt-optimizer-drawer.tsx`。
- 同步保护：不替换后台自定义模板，不改画布原生分镜合同、电商工作台输出结构、联网和审批。保留优化器字段白名单、素材选择与原有工具输出结构。
- 隔离验证：制作与电商包 122 项、应用专项 51 项、前端 89 项通过，前端类型检查通过。模拟文本请求未验证真实模型效果，未使用付费渠道。

### 2026-12-19：默认站点品牌改为万世映画

- 前后端统一默认站名、标签页标题、站点介绍和页脚版权。登录页、登录弹窗、工作区和管理侧栏共用彩色 Logo，浏览器图标沿用现有外观配置。原图压缩为 192 × 192 的透明 WebP，移除旧 SVG 及专用遮罩样式。
- 保持静态入口的中性标题和顶部加载条。保留自定义品牌、明暗图标切换、英文标识和独立的画布助手名称，不改写已保存的设置。

### 2026-12-21：恢复暖金四角星积分标识

- 恢复 12 月 13 日回撤中涉及的积分图标。工作区顶栏和画布紧凑入口分别使用 20px 和 16px 四角星，钱包、团队、任务、模型选择、工作台、电商和后台沿用相同图形。移除旧皮肤对积分标识的单独替换。
- 合并时保留 `web/src/components/ui/credit-star.tsx` 中每个图标独立的渐变 ID、`web/src/styles/globals.css` 中的明暗配色和现有余额精度、键盘入口及无障碍名称。报价、计费和页面流程保持原样。
- 隔离验证通过前端构建、类型检查、lint 及 8 份专项测试共 46 项。Chrome 使用模拟接口检查实际构建的任务页和积分中心，覆盖桌面及手机宽度、明暗模式、减少动态效果、键盘焦点与弹窗开关。未连接真实支付渠道。

### 2026-12-21 · 账号两步验证

- 密码、验证码、微信、LinuxDO 和 OIDC 登录共用两步验证。合并认证改动时保留首位管理员的受限绑定、5 分钟票据、5 次错误上限、动态码时间步和恢复码的一次性消费。不得提前写入正式 Cookie 或记录登录成功。
- 在个人设置启用、换绑、关闭后会撤销全部旧会话。无密码 OIDC 首绑和使用最后一个恢复码登录的换绑授权只用于当前会话，不代替密码和邮箱操作的重新核验。保留安全设置的既有布局及后台策略独立保存。Windows 首次创建站点加密密钥时只同步密钥文件，保留其他平台的目录同步。
- 开发阶段隔离验证通过 100 项后端专项、84 项前端专项、类型检查、生产打包和定向格式检查。按私有远端最新代码合入后复跑 18 项后端专项、84 项前端专项和类型检查，均通过。完整跨库迁移清单已覆盖 MCP、灵感赞助和两步验证表，定制迁移 149 和新表复制使用 SQLite 验证。未连接真实 PostgreSQL 或第三方登录服务，未做浏览器扫码联调。

### 2026-12-21：画布拉伸、吸附、预览与操作反馈

- 手动拉伸共用 `use-canvas-node-resize.ts` 和 `canvas-node-resize-motion.ts`，节点、相邻连线和选框共用临时几何。保留原图比例、背板内边距和取消手势。吸附只在单次拖动内保留目标。合并时保留标题草稿、确认时的编辑租约和快捷保存前的提交。
- `canvas-node-media-content.tsx` 中的辅助预览复用既有缩略图、缓存和解码队列。保留本地及外部图片降级、原图编辑与下载，取消加载不能触发新原图请求。搜索区分最近编辑、实际匹配和展示上限。空视口判断使用节点实际交集，手势结束后提示，不自动移动视口。
- `canvas-frame-node.tsx` 仅为普通折叠背板显示任务摘要。`canvas-sync-status.tsx` 根据保存状态显示图标和提示，保留创作首页原展示策略，不改变持久化、同步冲突处理及计费逻辑。
- 隔离构建、类型检查、lint 和 17 份专项测试共 151 项通过。Chrome 在受控接口下检查生产构建的拉伸、撤销、吸附、标题取消与保存、搜索、任务摘要、缩略图以及明暗主题、窄屏和减少动态效果。100 和 300 节点的连续平移采样未观察到屏外分帧补挂回调在手势中执行，保留原调度。未验证真实云端协作、实体触摸设备或付费模型。

### 2026-12-21 · 画布节点放置、选区操作与快速撤销

- `canvas-generation-layout.ts` 和 `use-canvas-viewport-controller.ts` 计算可用空间，保留用户指定位置及单文件替换行为。`use-canvas-upload.ts` 按原顺序和实际尺寸给多文件排版，整体插入后限制并发上传，区域放不下时允许向外延伸。撤销整批时不把传输进度作为编辑步骤。
- `use-canvas-selection-controller.ts` 和 `use-canvas-keyboard.ts` 在拖动复制和方向键长按时只预览，结束后一次提交。Ctrl+Alt 拖动和多选 Ctrl+D 共用 `canvas-node-copy.ts`，Mac 使用 ⌘ 和 Option。合并时保留 Alt 减选、文本输入和浮层焦点保护、选区内部连线重映射、候选图继承的有效上游参考与任务隔离。普通单选沿用节点菜单的副本或参数变体行为。
- `canvas-connections.tsx` 和 `use-canvas-connection-controller.ts` 支持选中普通连线后就近断开，保留端口拖动和特殊连线规则。普通背板从菜单解散时保留并选中子节点。`use-canvas-history.ts` 在回放前提交尚未记入的输入，区分连续输入和独立编辑，绘图克隆与上传结果归入对应创建步骤。保留历史上限、原有同步和权限约束。
- 隔离环境下类型检查、生产构建、lint 和 35 份专项测试共 239 项通过。Chrome 使用受控接口验证真实画布的新增避让、混合文件拖入及整批撤销、上传中独立编辑、快捷键与拖动复制、短线断开、背板解散、明暗主题、390 像素窄屏、焦点、减少动态效果与模拟触摸。未连接真实云端、调用付费模型或使用实体触摸设备及 Mac。

### 2026-12-21 · 画布编辑与内容保护

- `project.tsx`、`use-canvas-project-lifecycle.ts` 和 `canvas-drawing-storage.ts` 在删除节点和清空画布时保留本地绘图文档、预览及渲染。合并时保留编辑器删除整个项目成功后按账号和项目清理画稿的边界。`use-canvas-keyboard.ts` 隔离世界引擎、绘图和图片编辑的快捷键与粘贴。
- `use-canvas-upload.ts` 以指针实际命中的顶层节点判断单文件替换，保留锁定、折叠和用户后续选择。`use-canvas-generation.ts` 仅将同一进行中任务的进度更新合入历史快照，保留用户编辑、重做分支及原有终态回写。
- `use-canvas-previs.ts` 复用空位查找。`canvas-node-copy.ts` 和 `use-canvas-node-operations.ts` 隔离副本场景和镜头，按原顺序合并内部连线与有效上游参考，批次候选图各入口共用复制逻辑。`use-canvas-selection-controller.ts` 和 `canvas-frame.ts` 仅允许拖动副本进入可用普通背板，保留原件及背板颜色。
- 隔离验证覆盖类型检查、生产构建、lint、格式检查和 46 份专项测试共 309 项。Chrome 的真实画布路由使用受控接口复测画稿恢复、拖入与选区、快捷键、生成进度、参考顺序、候选图副本、背板归属、镜头独立性和新增避让。未连接真实云端或付费模型。

### 2026-12-21 · 大画布总览与世界引擎分镜

- 100 个节点起按已挂载数量、缩放和节点屏幕尺寸判断总览。普通图文只留交互区域，重叠、编辑、选中、正在拖动或有特殊内容的节点保留原组件。图片准备队列在每次出队时按可见性排序，复用原有资源访问、缓存和取消机制。
- 镜头卡优先使用已回写图或本机缓存的真实构图，未拍过的场景使用静态俯视图。切换镜头与关闭编辑器不自动上传构图。预览、录制及第二屏共用镜头求值，监看在静止时保留上一帧，动态天气和播放继续更新。静态世界转动观察相机时复用阴影，正式输出仍按目标帧计算。道具先生成当前分类缩略图，其他分类空闲时分批补齐。
- 分镜支持同场景新增镜头，也可以新建独立空白镜头、复制或从最后可见帧接拍。接拍固定人物姿势、位置和摄影机，不沿用旧的运镜与走位。双人对话按当前站位在轴线同侧增加三台摄影机和三个镜头，可一次撤销。
- 参考图仅用于当前工作台对位，不参与镜头导出。掌镜用 Enter 记点，保存为独立机位和可编辑的位置、朝向关键帧。移动物体时显示承托面落点，Alt 暂停吸附，竖直手柄保留手动调高。

### 2026-12-21 · 失效会话下的公开灵感浏览

- `backend/internal/handler/user_inspiration.go` 统一处理灵感列表、筛选查询、详情、预览、只读画布和头像的可选登录。未指定账号或声明游客时，认证返回 401 才按游客权限读取已审核内容。保留明确账号绑定、禁用账号、修订校验和其他服务异常的原有处理。
- `backend/internal/handler/user_data_page_test.go` 覆盖推荐页原始查询、过期与失效会话、已审核和待审内容可见性、只读画布及头像，并检查账号不匹配、写入、复制和审核权限。

### 2026-12-21 · 两步验证通过后登录会话写入修复

- 在 `backend/internal/database/migration_custom.go` 追加定制迁移 150，保留 149 的名称和校验值。对已登记 149 的旧库，仅补齐 `auth_sessions` 缺失的 `totp_verified_at` 或 `totp_setup_until`。旧会话的验证时间与绑定授权保持原值，缺失列新增后为空。
- `backend/internal/database/migrations.go` 同步定制版本。保留 `migrations_test.go` 对旧库重复升级、已有会话保留和新会话字段写入及读取的回归检查。

### 2026-12-11：3D 规格定价与参数中文说明

- 首页、画布和素材生成窗口共用的模型设置显示中文字段标签、选项与说明，协议原始参数名和值保持。后台价格条件根据绑定协议及上游型号筛选，支持 `selector.operation` 和 `texture/texture_quality/geometry_quality/quad/pbr/texture_size/smart_low_poly` 中当前型号有效的规格。
- 服务端统一解析计价默认值，报价和建单读取同一组生成参数；最具体匹配档优先，通配或无条件档回退，未启用或未配置价格不开放。`seed`、各类随机种子及 `face_limit` 不参与价格档匹配。当前仍按规格固定按次价预扣和结算，不宣称按上游积分点数实际用量结算。
- 合并时保留共享参数本地化、按协议与型号校验价格条件、服务端默认值及报价/建单一致性；主要入口为 `model-settings-panel.tsx`、`lib/model-pricing.ts`、后台价格档表单、`channel_models_pricing.go`、`model_router.go`、`task_creation.go` 和 `logical_model_quote.go`。未新增计费制度、接口或数据表。
- 验证：前后端规格定价专项已通过，覆盖价格条件、默认值、报价和实际预扣；完整构建与 lint 由本次集成验证统一汇总，未调用真实付费上游。

### 2026-12-11 · 音频参数与计价

- 音频能力由协议声明，管理端可按实际型号收窄可选范围并编辑默认值。创作页和画布显示中文标签，选档及请求保留原始值。
- 音频报价、下单、重试和成本快照使用相同的参数及用量口径。千字符含场景说明与每句台词；输入音频时长按服务端解码结果计量，按申报分钟时使用与上游相同的参数。原有按次和按输出秒数结算继续有效。
- 已有渠道不自动更换协议或覆盖价格。升级时在原协议发布新版本，再将相应渠道模型切换到该版本。

### 2026-12-11 · 音频参数多语言

- 创作、画布与渠道定价共用音频参数翻译。六种界面语言均在前端解析，协议参数名、音色编号、报价选择器和上游值不随语言变化。合并时保留自定义字段的文案回退。

### 2026-12-21 · 数据库备份调度缺列修复

- 在 `backend/internal/database/migration_custom.go` 追加定制迁移 151，`migrations.go` 同步版本。旧库缺少 `database_backups.artifact_reconciled` 时按现有模型补列，将空值回填为 `false`，让调度器能核对未处理的备份文件。保留已完成标记、任务状态、更新时间和迁移 139 的台账记录。
- 合并时保留独立升级步骤与 `migrations_test.go` 对两种旧表结构的覆盖。隔离 SQLite 环境在修复前复现缺列报错和空值漏查，修复后 15 项迁移、备份及恢复专项通过。未在实际业务库或 PostgreSQL 上执行迁移。

### 2026-12-21 · 世界引擎内置 3D 素材

- 将两批经过校验的 GLB 与预览图独立放入静态目录，来源和授权见同目录 `CREDITS.json`。前端懒加载搜索目录，后端只嵌入目录数据。同步构建时保留根 Dockerfile 中对应的目录复制步骤。
- 在「搭世界 → 素材」或「添加到场景 → 3D 素材」选择模型。组合场景保留尺寸和内部拍摄空间，可在场景列表选中后整体调整。自有模型可在属性中切换「作为整套布景」。动画片段跟随模型骨架，保留原始片段名称供导出和重开使用。
- `previs_scene_read` 用 `modelQuery` 检索，每次最多返回 12 项。审批后的 `object_add` 仅能依据目录编号引用本地模型，回读不暴露文件地址。保留原 63 种程序化道具和 7 套可调整的外景布置。

### 2026-12-22 · 短剧编排与制作工具

- 分镜编排按镜头及剧情段来源核对操作，提交前预览手写提示词、参考容量、时长及续接变化。历史版本由定制迁移 152 单独保存原文与分镜，恢复前留稿，历史媒体纳入删除保护。
- 连戏表按集加载出场记录，造型冲突可定位编排。核对标记和逐句配音草稿按账号及作品隔离，采用的配音与字幕跟随剪辑。模型分析、配音生成均需手动发起。
- 3D 预演提供七种取景预设，按指定机位逐镜取帧。勾选后可下载联络表或追加到当前剧情段，首尾帧可连接画布视频节点。普通截图和原有对话机位继续使用。

### 2026-12-22 · 短剧导演台与分镜审阅

- 片场按段展示监看画面及横向缩略图，按镜展示动作、台词、时长和出镜设定。保留逐段调模型、手动参考、历史版本对比和现有 3D 预演入口。镜头搜索限当前作品，指定段提交仅放行所选段和所需参考。
- 已有分镜在重写或重新导入后先生成待选稿。采用与放弃都核对集版本，等待决定时保留原分镜和队列。保留撤销和失败时恢复原稿的路径。手写稿随自动参考排序调整编号，移除仍在引用的素材时提示处理。
- 精剪换版沿用剪点及占用时长。批注与成片来源映射存于本机，缺少映射时仅按播放时间定位。保留用户已有的剪辑草稿和清空选择。

### 2026-12-21 · 世界引擎新增素材的落点与聚焦

- `canvas-previs-workbench.tsx` 和 `previs-placement.ts` 以当前自由视角、机位或正交视图的观察中心为落点。普通新增在 3 米内优先寻找空位，拥挤时选择重叠较少的位置。批量排布保留相对间距，组合布景仍按原点放置。右键取点、演员走位和明确指定的坐标保持原样。
- `previs-viewport.tsx` 和 `previs-frame-bounds.ts` 按新增对象的尺寸、观察方向与视口比例对自由视角取景一次。遇到已有物件遮挡时尝试切换观察方向。保留模型尺寸和拍摄机位，手动平移、普通选择或更新模型信息不会重复触发新增聚焦。

### 2026-12-21 · 电商商品档案、逐图审阅与广告分镜

- `ecommerce/index.tsx`、`product-brief.tsx` 和 `planner.ts` 支持直接使用商品资料策划，逐图展示购买问题、画面依据和预计消耗。审阅与出图分开，上一轮授权不带入新任务。保留方向推荐、逐屏参考、直接出图与未提交图片续做。
- `result-gallery.tsx` 与 `workflow.ts` 按任务版本保存配文，修改画面时优先使用所选作品。合并时保留轮次归属校验、版本关系和原有批量导出范围。
- `video-script.tsx`、`video-script-plan.ts`、`task_creation.go` 复用后台策划模型和任务报价。合并时保留商品专属的分镜交接与历史筛选，普通生成入口不传这些参数。镜头之间不自动串联提交。
- 验证覆盖隔离环境下的电商页面、工作台任务和电商后端专项。模拟接口核对了多轮策划、首帧、按张计价、配文保存和分镜恢复，未调用付费供应商。

### 2026-12-22 · 电商创作、审阅和分镜交接

- `ecommerce/index.tsx` 和 `composer.css` 在窄屏创作区显示商品档案，收到新方向或待审方案时定位一次。勾选项决定报价和提交范围，清空勾选不再恢复整套出图，保存已选任务回执后可继续剩余图片。
- `output-gallery.css` 为作品筛选和导出保留换行高度。`output-gallery.tsx`、`result-gallery.tsx` 和 `workspace.css` 让改稿弹窗使用可用宽度和单一关闭入口，保留独立编辑浮层的关闭操作。
- 手机端电商面板与广告分镜复用工具栏助手入口，离开时恢复原布局。`workbench/image-workbench-page.tsx` 仅在商品首帧交接时显示创作面板并定位首帧，保留现有视频参数与草稿。

### 2026-12-22 · 短剧审阅、生成、配音与剪辑衔接

- 选段报价、补图与提交核对实际参考和容量。提示词按镜头区分人物、造型、场景和道具，编辑后只沿有效续接关系更新下游状态。
- 候选分镜保护原稿，恢复单镜按资源身份调整引用。定制迁移 153 保存恢复后的媒体暂缓状态，文字确认与生成分开。
- 本机配音按操作号查回已有任务，按编排提交后的镜头标识整理录音和字幕。批注跟随原素材位置。连戏复核关联两镜，3D 预演可按来源同步脚本和参考图。

### 2026-12-22 · 世界引擎剧情道具

- 在世界引擎的 3D 素材库新增「剧情道具」分类，覆盖随身出行、信件交易、首饰梳妆、洗护家务、通信影音、书写阅读、课堂美术、医疗护理、玩具纪念物、桌游游艺、运动比赛和维修户外。尺寸按常见实物估算，模型按适合摆放的方向保存。
- 合并时保留 `previs-model-paths.ts` 对 `m_` 编号的校验、`previs_model_library.json` 的编号与中文检索词，以及 `web/public/previs/library/` 下同名模型、预览图和授权记录。前后端共用目录，助手仍须通过审批才能放置道具。
- 隔离验证覆盖 105 件道具的 Chrome WebGL 渲染、米制尺寸、横竖画幅取景、素材与授权对应关系，以及助手按名称和编号查找、审批后放置和回读。前端类型检查、预演专项和 Go 助手专项通过。

### 2026-12-22 · SQLite 知识统计与素材引用查询

- `EcommerceKnowledgeDomainStatusCounts` 先通过现有来源索引筛选，再按知识领域和审核状态分组。保留来源前缀匹配范围，包括历史来源。
- `resourceReferenceTasks` 对个人账号一次检查 8 至 100 个无通配符的素材 ID 时，按用户逐行筛选任务。合并时保留团队素材检查、上层原文校验和任务状态传递，PostgreSQL 继续在库内筛选。
- 隔离工作区使用只读 SQLite 连接对照原查询，知识统计分组和任务文档一致。核对了执行计划、不同批量、大小写、通配符、用户和团队范围。

### 2026-12-22 · 短剧创建与制作台布局

- 制作路线卡的说明样式仅应用于正文，保留选中圆点的居中布局。列表和新建页统一支持文稿及分镜表，保真导入选项随创建页加载。
- 固定分集报价按连续分组后的每组一集计算，实际建档仍提交原始章节、选中位置和每集章数。自动预算跟随报价，手动填写的上限和草稿原值优先，包括明确设置的 0。
- 创建页和制作台按可用宽度排布，选章、文字步骤、剧集标题和工具不互相遮挡。删除本集保留在更多菜单内，桌面收起剧集栏后仍可在手机切换剧集。

### 2026-12-22 · 电商图片与分镜资料录入、模特选择

- 撤销电商页面对助手入口的接管，保留原有悬浮、拖动和收起操作。快速生成沿用创作栏内的图片与视频切换，分镜及窄屏作品视图在顶部切换。
- 图片和广告脚本共用一份商品资料，直接展示名称、品类、说明和已核实卖点。保存商品资料仍走原有草稿保存流程，广告目标、时长及逐镜编辑继续按用户和项目缓存在本机。
- 统一模特接回内置图库与本地上传。内置图先入库为当前账号素材，保留目录标识和主辅关系。添加和移除模特不替换商品图，白底图、智能匹配和生成规则不变。

### 2026-12-22 · 电商创作需求、报价与本轮交付

- 输入原文与创作参数分开。确认前展示建议场景、张数、人物和文字限制，取消后保留原设置。商品资料和主图可以单独发起策划，新上传的商品图默认追加。
- 图片及分镜引用当前商品或该历史版本的依据。推断的规格、性能与活动信息先核实或排除，参考图不提供本商品参数。
- 逐屏参考按真实屏数确认出图费用。出图前复核所选图片的价格，报价变化时暂停，刷新后保留手动续做。历史与本轮分开计数，保存失败仅重存，取消单列。
- 默认仅交付本轮已保存作品，可主动勾选历史版本。审阅区在窄屏换行，技术说明可展开。电商页默认收拢助手至顶栏，展开后仍可拖动。

### 2026-12-22 · 电商商品创作、方案审阅与作品交付

- 新建页集中展示商品上传、创作用途、需求、平台和最近项目。上传后可放大原图、切换素材和编辑商品资料，商品图片与视频共用原有切换入口。切换用途时保留素材，避免带入已清空的上一轮指令。
- 智能创作默认先看方案。推荐方向、策划和出图分别展示本次费用，四个方向直接在方案页选择，风格库按需打开。只有明确授权的任务允许策划后按核对过的报价出图。白底图可凭商品名称和主图精准出图。
- 方案按张展示画面、文案和依据。多图可确认试做任意一张，使用原方案的图片任务和回执。作品页可回到方案继续剩余项，已提交项不重复生成。当前作品和历史版本分开展示，交付区统一处理勾选、导出、拼长图和商品视频。

### 2026-12-22 · 同一商品分组制作、样稿与改稿交付

- 商品档案保留长期资料。使用“用此商品继续创作”时按偏好带入风格、模特和上轮文字，默认清除临时要求。更换商品另开项目。
- 主图、套图、详情页共用一份制作清单，按组设置数量、画幅和要求。套图默认包含主图，历史主图复用后不再提交该张。普通制作合计最多 20 张，详情页先策划。
- 试稿计入本轮。指定样稿版本后按适用范围重算参考图和费用。保留真实商品、模特及必要参考，容量不足时明确提示使用视觉描述。剩余图片仍需确认。
- 普通详情页连续预览和拼长图沿用当前屏序，增减屏幕不删除原素材。单图改稿先保留为候选，采用或恢复已保存版本不新建任务。按轮次、作品和任务定位，交付时相同任务仅计一次。
- 多图下载按主图、套图、详情页和其他作品分类。分镜和首帧沿用选定版本的资源，切换作品不自动提交视频任务。

### 2026-12-22 · 电商页恢复全局悬浮助手

- 撤销电商页专用的顶栏停靠和自动收起逻辑。进入商品图片、视频和分镜视图时，助手沿用全局位置和收起偏好。

### 2026-12-22 · 电商生成设置常驻展开

- 创作面板直接显示模型与规格、文案与视觉选项。新建页的“更多设置”将焦点移到生成设置标题，桌面整栏收起和其他分区的折叠行为保持原样。

### 2026-12-23 · 电商商品素材、交付与视频分镜

- 商品图库区分本轮与备用素材。普通图片在方案内逐张选图，报价和提交使用相同的参考图数量。历史作品按已采用的任务版本复用，保留原比例和来源资料。
- 整套预览和导出共用交付清单。清单内移除和排序不改原方案。局部标注作为生成指引，批改逐张核价、提交和保存候选版本，未采用时继续交付原版。
- 视频与分镜沿用商品页的素材区和设置区布局。分镜显示镜头顺序、时长和口播估时，脚本与视频独立报价。首帧、镜头和作品回填只更新待编辑内容。

### 2026-12-23 · 电商商品图片工作区间距

- 商品图片移除桌面与手机上多余的外层留白，与商品视频沿用同一套页边距。新建页和方案区在大屏上可展示更多内容。
- 仅收紧图片素材区内商品资料、偏好和保存操作之间的纵向间距，视频和分镜的表单布局保持原样。

### 2026-12-23 · 电商创作从素材库选取素材

- 商品图、风格排版和逐屏参考共用素材库选择器。已同步素材复用资源 ID，按选择顺序去重，本机图片上传成功后再添加。商品图和借鉴图各自保留原有用途与数量限制。
- 商品视频左侧与生成面板复用素材添加流程。分镜可逐镜更换或移除首帧，手选首帧跟随本机脚本保存，不写入商品图或脚本策划素材。选图不触发生成。

### 2026-12-23 · 图片生成与影视创作并入电商 Agent

- 商品图片新增图片工具，复用主图和商品资料。按项目或账号查找图片与视频，方案交付的勾选和版本仍独立保留。项目切换后清空上一个商品的工具状态。
- 撤下两处独立页面、侧栏入口和专用页面壳，首页与导航目录改为对应电商视图。原工作台链接转入电商页，进入视图或带入素材均不自动生成。短剧、画布、创作台和悬浮助手位置保持原有行为。

### 2026-12-23 · 电商商品图片与视频爆款复刻

- 在商品图片、商品视频中分别加入「爆款复刻」。支持本地上传、素材库选择和从作品带入参考。先独立报价并分析，采用前保留原稿，采用后保留已生成作品。
- 图片策划按本次商品与案例快照校验参考来源，分别处理单图多款、套图逐张对应和详情长图逐屏改编。文案使用已核实的商品资料，也可选择无字画面。
- 视频复用后台策划模型的视频输入能力。分镜可回看对应原片区间，确认后按镜头独立提交生成任务。保留各镜头的任务和版本，失败可单镜重试，暂不自动拼接。

### 2026-12-23 · 电商分镜配音

- 分镜支持当前镜头试配、批量补齐和整篇旁白，选择系统语音模型、音色及语速，报价确认后生成。配音版本可试听、采用和下载，结果进入素材库。文案或镜头顺序变化后提示更新。
- 配音操作号与任务按账号和商品保存，回执丢失后沿用原操作找回。采用独立配音后，生成对应视频时不要求模型朗读口播，有原声开关的模型仅对该镜关闭。暂不混音或合成成片。

### 2026-12-23 · 电商视频配乐与合成

- 单条作品可进入「配乐与合成」，普通和复刻分镜可点「合成完整视频」。逐镜配音按视频实际时长定位，整篇旁白与逐镜配音互斥。缺少视频会提示镜号，配音超长需确认截断。
- 背景音乐支持上传、从素材库选择及系统模型作曲，任务回执丢失后沿用原操作号找回。复用浏览器剪辑能力试听、混音及合成，默认仅关闭配音镜头原声，配乐初始音量为 20%。成片可下载或独立保存到素材库。

### 2026-12-23 · 电商交付、审批明细与画布性能

- 电商图片沿用创作、方案和作品流程。报价与出图共用素材规则，交付区分已入库资产和原图资源，历史作品按轮次编号。移除已无调用的旧结果画布及其拖拽、排布、吸附、紧凑历史、设置与确认、策划动画和队列代码。合并时保留现用图库、生成动效、版本采用、恢复和扣费校验。
- 电商实现位于 `web/src/pages/ecommerce/` 的 `index.tsx`、`workflow.ts`、`flow.ts`、`continuation.ts`、`output-gallery.tsx`、`result-gallery.tsx` 和 `image-versions.ts`。商品事实由 `planner.ts` 与 `backend/internal/app/ecommerce_claim_guard.go` 校验，镜头时间和素材编号由 `video-script-plan.ts` 校验。
- 列表、保存和下载由 `backend/internal/app/ecommerce.go`、`ecommerce_rounds.go`、`ecommerce_download.go` 和 `backend/internal/repository/ecommerce.go` 按账号读取。合并时保留项目归属、旧任务原位置、非当前版本、文件顺序、大小限制和读取时的复核。
- 画布避让和批量连接位于 `web/src/lib/canvas/canvas-generation-layout.ts`、`canvas-batch-connection.ts`。审批由 `web/src/services/api/agent.ts`、`web/src/lib/canvas/agent-approval-presentation.ts` 和 `web/src/components/canvas/canvas-cloud-agent-panel-parts.tsx` 共同维护，合并时核对服务端操作与显示名称，保留可定位节点和场景的区别。
- 工作区使用 `web/src/services/api/ecommerce.ts` 的恢复校验，`web/src/services/ecommerce-session.ts` 读写检查点时复用图片清单校验。合并时保留正常空项目、可用缓存的版本优先级和历史列表的封面回退。读取损坏的服务端草稿或方案时，应提示恢复失败，禁止把损坏内容保存为空白项目。
- 隔离样本对照了 48,000 次画布计算、9,600 组订单状态、383 组正常方案、270 组草稿和 41 组后端查询结果。密集单列 5,000 个节点时，避让计算中位数由 309.63 毫秒降至 0.32 毫秒。SQLite 列出 100 个各有 20 张图片的项目时，查询从 2,102 次降至 7 次，耗时从 443.60 毫秒降至 52.18 毫秒。仅代表这些样本，小选区个别操作略慢。
- 前端专项 303 项通过，扩展检查 356 项通过。另有一项分镜面板测试依赖旧变量名，在修改前版本同样失败。类型检查、生产构建、ESLint、Prettier 和 gofmt 通过。构建提示部分分包超过 500 KB，检查入口和本地资源引用未发现缺失。后端专项 273 项直接通过，另 3 项手册测试在隔离副本将 Markdown 换行改为 LF 后通过。PostgreSQL 只检查了生成的 SQL，未运行实库并发、在线知识同步或真实计费验证。

### 2026-12-23 · 画布交互与工作区加载

- `web/src/stores/canvas/use-canvas-store.ts` 和 `web/src/pages/canvas/use-canvas-project-lifecycle.ts` 按账号、空间与项目单独保存视口。合并时保留内容修改的草稿、恢复和同步流程，避免旧项目响应覆盖当前视口。
- `web/src/pages/canvas/use-canvas-selection-controller.ts` 在开始拖动后才建立索引，`web/src/lib/canvas/canvas-project-domain.ts` 按排序锚点查询吸附位置。渲染范围由 `use-canvas-render-model.ts`、`canvas-gesture-render-window.tsx`、`canvas-project-world-layers.tsx` 和 `web/src/lib/canvas/` 下的可见性与视口逻辑共同维护。合并时保留完整选区、拖入视野的节点、单节点编辑与撤销。
- `web/src/lib/workspace-route-modules.ts` 并行恢复会话和加载个人目标页面，挂载仍遵循原有权限。`web/src/pages/ecommerce/index.tsx` 优先恢复商品和当前方案，后台补齐历史作品。合并时保留跨项目与轮次校验、历史定位和失败重试。
- `web/src/pages/workbench/workbench-gallery.tsx` 优先使用视频封面，按可见范围与预览动作加载播放器。`image-workbench-page.tsx` 在页面隐藏时暂停列表轮询，返回时合并刷新并复用未变内容。合并时保留手动刷新、详情预览和已提交任务。
- 隔离构建、类型检查、ESLint、Prettier 和 144 项前端专项通过，包含电商页面的 75 个场景。3,600 组吸附对照结果一致。Codex 内置浏览器使用生产构建和模拟接口验证了 100、1,000 和 5,000 节点画布，以及视频列表和延迟返回的电商历史。页面隐藏和恢复由专项测试模拟。100 条作品首次展开仍约需 1 秒，5,000 节点保存时曾短暂提示本地保存失败，随后已同步，刷新后位置保留。

### 2026-12-23：MCP 接入与素材库

- 授权预览和外部工具发现共用权限过滤。保留既有令牌的画布、期限、IP 限制和付费媒体审批。操作记录独立按时间排序，定制迁移 154 为新回执保留来源名称，不回填旧记录。
- 素材库沿用个人素材和资源校验，引用时验证画布快照、所有权和幂等键。指定画布授权不开放全局素材目录。
- 站内连接测试不写入配置，刷新时只保留定义未变化工具的授权和参数限制。修改模板的名称、简介或官网不再清空安装配置，关键配置变更仍需重新检测。

### 2026-12-23 电商 MCP 与画布批量预览

- 电商读取独立授权，受项目归属、功能开放和个人范围限制。作品只返回成功媒体任务，资源 ID 按素材权限及归属过滤。通用任务工具只处理当前用户的画布任务。
- 定制迁移 155 增加独立的分镜共享字段。仅登录商家可共享、更新和撤回，版本冲突需重新读取，不影响原项目自动保存。
- `canvas_preview_edits` 复用画布节点与布局计算，不创建写入回执。正式写入在重放检查后校验当前快照，保留站内 Agent 原有处理方式。

### 2026-12-23 电商 Agent 图片与视频创作布局

- 图片与视频沿用同一商品的项目切换，工具和复刻页与创作页使用一致的导航、边距和操作位置。窄屏按内容顺序单列浏览，生成设置常开，悬浮助手沿用全局位置。
- 商品图以大图和缩略图切换为主，组合制作逐组调整比例、数量和要求。分镜按画面与当前镜头分区编辑，保留配音、配乐、合成、费用确认和 MCP 共享入口。

### 2026-12-24 · 素材库移除 3D 模型生成入口

- `web/src/pages/assets/index.tsx` 移除生成按钮和弹窗，`web/src/components/assets/model-generation-modal.tsx` 去掉仅用于刷新素材库的回调。世界引擎仍可生成模型、保存到素材库并加入场景。
- 同步官方更新时保留素材库的模型上传、筛选、查看和下载，不恢复生成入口。首页和画布的模型生成保持不变。
- 隔离工作区内，素材库相关的 27 项测试和前端类型检查通过。使用 happy-dom 挂载实际页面，明暗主题下均确认生成入口已移除、模型筛选可用、上传菜单能触发文件选择。未在真实浏览器中上传或生成模型。

### 2026-12-24 电商分镜自动同步和统一授权

- 取代电商分镜页的手动共享、更新与撤回入口。保留本机草稿，按商品同步五项分镜字段，已有快照沿用。首帧、参考素材、配音文件和视频版本不随分镜同步。
- 外部访问由 `/mcp` 的「读取电商」权限管理。保留项目归属、功能开关、指定画布限制、只读和版本冲突保护。清空最后一镜保留版本戳，空白浏览器不清空远端。

### 2026-12-24 登录方式与认证表单

- 独立页保留左侧品牌影片，弹窗保留原来的品牌介绍与功能卡片。合并时保留 `web/src/components/auth/auth-login-form.tsx` 的密码优先顺序、手动切换和提交登录才勾选协议的行为。发码或取消人机验证不勾选，补充注册时手动取消后须重新同意。
- `auth-recovery-form.tsx` 以两步展示发码与重置；`auth-totp-form.tsx` 与 `totp-fields.tsx` 支持六格动态码和单框恢复码。保留原有验证、会话和回跳规则。
- 隔离环境中 46 项专项测试、直接运行的 18 项认证交互和 13 项微信交互通过，类型检查和 lint 通过。浏览器使用模拟接口验证登录、找回及动态码交互。按要求停止构建和后续检查，水墨选中笔触与窄屏标题间距微调未复测。

### 2026-12-24 个人设置两步验证

- 在 `web/src/pages/settings/profile-totp-card.tsx` 和 `profile-pane.css` 中更新启用状态、恢复码余量、开启与更换验证器的分步弹窗及关闭风险提示。保留管理员强制策略、密码与 OIDC 身份核验、恢复码消耗提醒、提交锁和保存后重新登录的流程。
- 个人设置与登录共用 `web/src/components/auth/totp-fields.tsx` 和 `totp-fields.css` 的六格动态码输入、单框恢复码、二维码和恢复码列表。同步时保留六种语言的状态与步骤文案。
- 按用户要求，本次个人设置改动及相应的共用组件调整未运行测试、构建或浏览器检查。

### 2026-12-24 工作区创作入口更名

- 简体中文导航中的「短剧工作室」改为「短剧工坊」，「电商 Agent」改为「电商影棚」。工作区标题、首页入口、导航兜底名称和后台功能开关的位置说明同步使用新名称。
- 保留 `/projects`、`/ecommerce` 和各自的功能开关，保留折叠导航简称及后台配置名。合并时同步维护 `web/src/i18n/messages/zh-CN.ts`、`areas/create/zh-CN.ts` 和 `web/src/constant/navigation-tools.ts`。

### 2026-12-24 精简画布列表工具栏

- 从 `/canvas` 列表页移除「创作历史」按钮、弹出抽屉和对应的开关状态。其他历史入口与本机删除记录的存储保持原样。
- 按用户要求未运行检查、测试或构建。

### 2026-12-24 短剧工坊助手名称

- 短剧顶栏、总览制作助手、剧本和剧情段的讨论入口、画布分镜编辑器及工作区输入提示统一使用 `useEffectiveCanvasAppearance().agentName`。保留完整名称的悬停提示和镜头编号等无障碍信息。
- `web/src/pages/projects/detail.tsx` 继续提供顶栏入口，`web/src/components/canvas/canvas-cloud-agent-panel.tsx` 沿用原来的挂载方式和审批状态。保留项目、分集和镜头上下文以及其他页面的悬浮助手。

### 2026-12-24 短剧工坊配音与分集操作

- `studio/voice-room.tsx` 和 `voice-room.css` 在固定深色时间轴上为缩放框配套设置主题前景和背景，窄屏保持与「定位本句」同行。缩放仍只改变轨道宽度。配音间助手标签显示当前工序，保留剧本的助手协议和顶栏入口。
- `studio/episode-rail.tsx` 区分输入法合成与搜索提交，回车按当前输入和筛选条件定位。剧情段和任务详情用 `useCopyText` 复制，剪贴板不可用时提供备用方式和失败反馈。
- 隔离工作区 6 个专项测试文件共 33 项通过。Chrome 使用模拟接口在实际短剧页面验证浅色、深色与窄屏缩放，覆盖分集搜索、助手标签切换、复制降级和失败提示。未调用真实生成模型。

### 2026-12-24 首页及全局视觉升级（第一阶段 01–15）

- 顶栏、侧栏与公告条克制化：顶部公告按 `classic`（36px 实底无侧边纹样）与 `commerce`/`holiday`（40px 保留静态纹样）分层，移除无限扫光、漂浮贴纸动画、呼吸光环与荧光胶囊，后台预览与模板色块同步透传 `data-group`；默认 `person` 头像改为“昵称头像”，按用户标识映射四色低饱和圆底与纯白首字（无有效首字时回退实心剪影，字号随容器直径 `cqi` 自适应），顶栏升级为 28px，账户卡片改为圆形，保留自定义上传、第三方头像、其余 7 套预设及会员光环；顶栏积分胶囊改为中性表面并保留 18px 暖金四角星；侧栏选中态改为干净中性底色，移除渐变、阴影与发光竖条，移除侧栏与首页卡片共 6 处硬编码 `New`/`Hot` 标签，签到卡改为中性表面与正文色积分数字。
- 创作首页布局与交互重构：首页标题改为高对比单色并移除顶部双色环境光；`MagnetDotField` 降低透明度与磁吸幅度，并通过 `.creation-home-scroll` 容器查询（`min(1240px, 100cqi)` + `overflow-x: clip`）消除侧栏展开时的横向溢出；生成/画布页签改为中性实底激活态；首页空态输入底栏一体化并补齐图片张数多语言单位（如 `1张`）；参考内容入口扶正前卡并去除弹簧过冲；推荐技能移除未选态重复星标，选中与未选中预留 `Check` 占位保持同宽，桌面端通过隐藏非交互测量行与 `ResizeObserver` 按实际渲染尺寸、间距与「换一组」按钮占位计算完整可见项并避免隐藏项进入 Tab，移动端保留横滑渐隐；`CreationFeatureShowcase` 改为 1304px 四列网格（海报占 1 列、2×3 矩阵占 3 列，卡片统一中性描边，取消 5.5s 自动轮播改为手动切换），与下方 1304px 灵感广场对齐并改用容器查询断点（`>1000px` 保持四等列、`<=1000px` 海报占满、`721–1000px` 三列、`<=720px` 两列 12px 列间距、手机端保留 8px 双行横滑）；创作期间（输入框聚焦、有草稿/附件、技能预览或参数/模型/模式/素材弹层打开）自动暂停顶部公告轮播与磁吸点阵交互。
- 同步更新 `web/test/user-avatar.test.tsx` 与 `web/test/workspace-sidebar-checkin.test.ts` 旧断言。按用户要求，本次未运行测试、类型检查、lint、构建或浏览器验证，由 Codex 负责本地浏览器调试。

### 2026-12-24 首页及全局视觉升级二阶段（16–18 与实测修正）

- 实测视觉与交互修正（替代一期冲突处）：`banner-announcements.css` 与 `banner-title-editor.tsx` / `banner-title.ts` 仅将非节日 `classic`/`commerce` 桌面公告条最小高度提升至 44px、默认标题字号调至 14px（中等偏粗），`holiday` 保持 40px / 12px 默认字号与装饰，后台字号默认项随模板分组联动；`<=639px` 手机端隐藏侧边装饰与徽标、`<=419px` 非节日公告隐藏装饰性标签，优先保证两行标题、操作与右上控制同屏不三排堆叠；`globals.css` 与 `workspace-product.css` 将侧栏选中态源字重改为 `600` 并配浅靛蓝底、3px 短指示线与品牌图标，深色保持高对比；`globals.css` 移除顶栏积分胶囊外壳与描边，仅保留 18px 暖金四角星与余额；`creation-workspace-empty.tsx` 与 `creation-product.css` 撤回按宽度切片与隐藏测量行，恢复桌面及移动端每组最多 6 项全渲染左右横滑，按滚动溢出状态按侧轻渐隐，换组仅在总数 >6 时显示并自动回起点，普通标题不省略；`globals.css` 为 `.creation-home` 引入 `--creation-home-bg` 局部变量，`creation-product.css` 在浅色空态首页混合 4.5% 蓝靛底色衬托白色输入区，同时保留自定义皮肤、深色与非空态；`creation-entry.css` 切换激活态统一蓝靛强调；`inspirations.css` 移除卡片正文 `flex: 1` 与作者行 `margin-top: auto`，消除单行标题下方大空隙。
- 灵感大厅、文案统一与列表/悬浮助手收尾（16–18）：`pages/inspirations` 统一四页签、媒体筛选、搜索与发布按钮 32px 高度及蓝靛选中态，窄屏（`<=640px`）页签隐藏图标紧凑排布、媒体筛选独立一行、搜索与发布同排显示，卡片悬停与 `focus-visible` 增强边缘与标题反馈；空值或服务端默认“未分类”作品不再渲染左上角标，`inspiration-cover.tsx` 区分“暂无封面”与“封面加载失败”提供低饱和占位，加载态改为 8 卡片 16:9 骨架网格；统一 `pages/ecommerce`、`create/zh-CN.ts` 与 `inspiration-editor-modal.tsx` 前台旧文案为“电商影棚 / 素材库 / 创作历史 / 灵感广场”，`ecommerce/admin-models.ts` 用户可见报错改用面向用户的“电商影棚的模型配置”说明；`workspace-state.tsx` 为 `WorkspaceLoadingState` 新增可选的 `projects` / `canvas` / `assets` 缩略图骨架变体，`pages/projects/index.tsx` 标题统一为“短剧工坊”并在首次加载与首次失败时保留页头操作且不误报 0 部，`pages/canvas/index.tsx` 与 `pages/assets/index.tsx` 匹配对应缩略图骨架且素材库首次失败无缓存时仅保留一处明确失败与重试提示；`canvas-agent-launcher.tsx` 与 `canvas-cloud-agent.css` 将默认悬浮助手入口尺寸与拖动边界统一收敛至 64px（内部球 50px）并降低静止阴影与模糊强度，保留原有配置与交互。本次由 Codex 负责浏览器调试，未在本地运行检查或服务。

### 2026-12-24 首页卡片色调、侧栏标记与技能分类图标补改

- `creation-feature-showcase.tsx` 与 `creation-feature-showcase.css` 局部恢复短剧工坊（`cinema` 淡蓝 + New）、自由画布（`emerald` 青绿）、电商影棚（`amber` 琥珀 + Hot）、商品视频（Hot）及对应明暗三色轻渐变、边框与 hover 色调，保留 1304px 四列对齐、手动海报、功能开关与 `/ecommerce?mode=video` 路径。
- `workspace-sidebar-nav.tsx` 仅为短剧工坊、电商影棚、MCP 接入恢复 `isNew: true`，折叠隐藏并保留现行选中态与权限。
- `creation-entry.css` 撤回“生成 / 画布”页签选中态颜色改动，按 HEAD 恢复中性文字与明暗轻渐变激活表面，不影响参考图、首页底色与灵感广场色彩。
- `creation-workspace-empty.tsx` 与 `creation-product.css` 为技能胶囊恢复按分类显示的 `CategoryIcon`（安全回退 `Boxes`），与选中态 `Check` 共用固定 16px 图标槽（15px 图标、6px 间距、左右 12px 留白、32px 高度），移除 `max-width: 19rem` 限宽，保留每组 6 项横滑、按侧渐隐、换组与键盘预览。本次未运行任何检查、构建或服务，交由浏览器复测。

### 2026-12-24 电商影棚侧栏标签

- 侧栏电商影棚改为琥珀色 `Hot`，明暗主题与首页入口一致。短剧工坊和 MCP 接入保留 `New`。两种标签沿用折叠隐藏和皮肤装饰点避让规则。

### 2026-12-24 首页标题渐变与灵感筛选栏

- 默认创作首页标题沿用原有强调范围和字重，恢复浅色与深色主题各自的渐变色。自定义标题保持原样。
- 灵感广场桌面端两行控件合计 60px，文字 12px。容器宽度不超过 720px 时保留较大的点击区域，分类仍可横向滑动。筛选、搜索和发布逻辑不变。

### 2026-12-24 电商复刻、短剧审阅与发布回归

- 电商复刻摘要、短剧连续性卡片和分集改写对白改用浅底或细边框区分内容，保留导航选中标记。
- MCP 工具预览等待异步结果，创作引用拖放使用模拟浏览器的图片构造器。预演模板与分镜面板回归用例对齐当前创建和复制流程。
- 补齐旧库升级样本的用户角色、短剧与电商表。跨账号事件回放用已完成两步验证的管理员会话检查数据隔离，保留 404 断言。生产迁移和鉴权逻辑不变。

### 2026-12-25 世界引擎内置模型发布

- 内置模型、缩略图和署名文件由当前镜像直接提供，保留原访问路径。缺失文件返回 404，旧卷同名文件不会覆盖当前版本。
- Web 发布用共享目录的文件锁互斥，发布进程中断后自动解锁。启动宽限期调至 60 秒。保留入口页最后切换和历史资源保留策略，不清理旧卷中的模型或用户数据。

### 2026-12-25 全模态参考视频定价

- `channel-model-templates.ts` 在模型支持 `reference_to_video` 且参考视频上限大于 0 时，将 `video_to_video` 纳入可选计价方式。合并官方更新时保留模板与保存校验共用的映射，保持后端按实际输入素材匹配价格档的规则。
- 隔离工作区复现第 5、6 档报错后，验证六档按秒价格通过前端校验，参考视频上限为 0 或缺少全模态参考能力时仍可拦截不兼容档位。价格模板和视频深度专项测试共 16 项通过，前端类型检查通过。未在线上提交配置。

### 2026-12-26 图片模型超宽与超长画幅配置

- `image-size-presets-editor.tsx` 与 `image-parameters.ts` 通过 `image-size-presets.ts` 为四种画幅计算匹配的参考尺寸。支持逐边手填像素，编辑默认画幅时保留其选中状态。合并官方更新时保留配置与生成校验的边界，沿用后端的像素与比例一致性校验。
- 隔离环境中验证组件添加、手改、默认值和重新打开，检查后端配置校验、序列化回读和不匹配尺寸拦截。5 份专项共 86 项通过，前端类型检查通过。未在线上保存、调用上游或做浏览器验收。

### 2026-12-26 积分标签与导航图标配色

- `workspace-wallet-modal.tsx`、`admin-shell.tsx`、`pages/teams/wallet.tsx` 在上述五处使用 `CreditStar` 的单色模式。合并官方更新时保留各处的选中态与同组图标配色，顶栏和充值明细继续使用默认暖金渐变。
- 隔离工作区核对五处单色与两处渐变渲染，格式检查通过。积分图标、钱包明细、团队分页与后台导航共 12 项通过。钱包弹窗与顶栏的外层测试在 30 秒超时，单独执行内部 15 项交互用例全部通过，耗时约 48 秒。未做浏览器验收。

### 2026-12-26 首页与灵感大厅搜索抓取

- 合并官方更新时保留首页与 `/create` 的 Nginx SSI 配置、静态入口降级和后台 SEO 字段。站点地图只列首页，放行前端资源和游客初始化所需的只读地址，保留素材及私人业务鉴权。
- 灵感摘要复用匿名推荐第一页，最多 24 条。只输出公开标题、分类和稳定封面。保留外观保存、重置以及作品审核、编辑、删除后的缓存失效处理。创作台布局、灵感弹窗及其他路由保持原样。

### 2026-12-26 世界引擎构图与普通预演视频

- 「回写构图」从同一镜头取得当前帧与完整普通预演，录制前用静帧预热编码器，防止首次录制短镜头时丢失后半段。保留截图、镜头录制和窗口录制的下载入口。
- 每个镜头的 `composition` 保存图片和视频节点 ID。重复回写原位更新，草稿和撤销操作保留画布最新关联，整组复制时改指副本。普通视频只与图片连线，白膜和深度输出另用预览图，避免单独覆盖已配对的图片。

### 2026-12-27 智能复刻与数字人

- 保留商品创作原有采用、逐镜制作与恢复规则，通用分析、换主体和模板批量集中到独立复刻页。画布支持从图片生成复刻草稿，图片与视频可带入深度分析，改编素材和可编辑分镜可送回来源画布或新画布。
- 视频分析通过后台 FFmpeg、FFprobe 与内置 Python 脚本取得原片时间和画面证据。只提取关键帧不发起模型任务。生产与开发镜像均需包含这三项依赖。
- 数字人和模板按版本保存，普通运行记录按版本校验并仅保留最新进度。新增定制迁移 156 维护档案、修订、素材引用和拆镜任务，转库工具同步登记。合并官方版本时保留以上数据和接口，升级前备份数据库。个人空间既有任务接口不变。

### 2026-12-27 同步官方 v1.9.3

- 画布保留同类锚点二分查找、屏幕像素吸附、多选视口裁剪、画稿撤销与单轮廓复制。将官方可选网格、边缘平移、自动整理、多选删线和页签接入同一控制器。框选与显示层共用可见连线，拖线替换参考沿用接收者、锁定、类型和循环校验。入口见 `use-canvas-selection-controller.ts`、`canvas-gesture-render-window.tsx`、`canvas-resource-mention.ts`。
- 短剧保留原导入布局、分章预算、分镜改写确认、手选参考和逐段尾帧等待。自动换模和自动润色由用户开启，文本格式修复独立运行。视频质检明显过短、黑屏或近乎静止时可自动重生成一次，可能再次计费。同步及异步回调共用 `drama_segment_video.go` 的原任务校验，重排不绕过预算，保留已付费版本。普通尾帧提取失败仍复用原视频。
- 登录协议改为主动勾选，补注册和第三方重新认证同样适用。登录邮箱发码采用后台投递，成功后启用票据，失败可查后台记录。保留密码优先、两步验证、群发及发票附件。入口见 `auth-login-form.tsx`、`backend/internal/auth/verification.go`。
- 积分来源按 `repository/payment.go` 的订单快照拆分，例如到账 120、其中赠送 20，则充值记 100、赠送记 20。仍为一条流水。语音转写在判断免费之前应用本地按次分时价格。工作台乐观更新继续保存 `fields_json`。复制灵感画布时按预留编号提交，失败清理副本后按实际扣费日退还上传额度。
- 保留本地站点标志、首页灵感摘要、轮播矩阵、侧栏、助手、外部 MCP、世界引擎库和电商版本链。新增本地连接与素材解析按开关开放。审核 141 个插件包，其中 138 个有对应源码清单，154 个请求协议标识无重复。保留自有插件和旧模型协议绑定。三维模型测试识别分离式回查的已受理回执。易支付保留二维码实付金额，网关按新要求使用 HTTPS。
- 对照版本间实际 Git 差异，在组合合并的 484 项中，236 项的增删块与上游完全相同，247 项逐块适配定制、调用或测试。另 1 项是仅移动路径的 `cut-audio-tools.tsx`，迁移后与原本地内容完全一致。独立分支另有 39 项关联路径，含 22 项前端、14 项后端、2 项文档和 1 份更新记录。主工作区的未提交修改不参与本次核对。
- 补查了个人侧栏导出、验证码登录找回入口、折叠背板边界、严格角色参考、临时读取失败、设备配对 IP、语音失败提示和并发下单版本校验。折叠背板内的子节点对外连线仍按官方限制单击选取，框选不能命中这种折叠连线。
- 验证覆盖主站类型检查、生产构建、Bun 专项、Go 后端专项、本地连接服务全部 Go 包及桌面端前端构建。主站首批 63 个文件中 371 项通过、4 项失败，修正换行断言及钱包进程时限后逐组重跑，4 项均已通过。额外复测覆盖拖动、连线、账号、导出和转写。开发机使用 CGO 与隔离 SQLite，复查数据库迁移、付费结果留存、质检重排、计价、配额、登录和桥接 HTTP、WebSocket、MCP。质检和计价采用测试服务，未调用真实付费模型。
- 本次未在生产数据、PostgreSQL、Redis、真实第三方支付或发信环境复验，也未执行全套 CI、原生桌面打包和浏览器全流程。构建仍有体积和动态导入提示。私有发布和服务器升级另行操作。

### 2026-12-27 在独立工作树整合复刻、数字人、构图视频与图片尺寸

- 原工作区的 50 份修改、58 份新增以 `95aff2e82` 为基线生成独立快照 `c20cb6260`。在 `d42f374ed` 上三方合并，未改原工作区或同步分支。此前官方合并的统计对应合并前的独立同步提交，当前应用保留主迁移 133、独立迁移 7 和定制迁移 156。
- 保留图片超宽和超长画幅的精确像素映射、世界引擎同一镜头构图与普通预演视频配对，重新导入时按新节点和行编号重建成对输出、分镜连线和草稿引用。入口见 `backend/internal/canvastransfer/rewrite.go`、`web/src/pages/canvas/use-canvas-previs.ts` 与 `web/src/lib/remake/canvas-transfer.ts`。复刻转入新画布沿用官方草稿恢复，原画布继续按已有 ID 打开。
- 智能复刻和数字人保留个人入口、模板、历史及素材授权。数字人按渠道接入系统音色和本人有效档案，旧档案不静默换声。电商批量选择仅跳过无法预览的草稿，采用和保存仍严格校验。侧栏继续保留本地连接、素材解析和 MCP，页面按需加载。
- 复刻和数字人素材引用接入 `resourceReferenceCollector`。素材删除同时复核历史版本与正在读取的原片，已结束或过期的拆镜缓存可重建。关键帧和音轨使用 `UploadGeneratedResourceFile`，不占用普通上传越过容量上限的资格。保留 Python、FFmpeg、FFprobe 运行依赖和四张表的 SQLite 转 PostgreSQL 登记。
- 对照本地起点、原工作快照、已合官方提交与整合树，108 份文件中 66 份与快照 Git 对象一致，23 份完整保留双方增删，19 份按接口和业务要求适配。另 11 份关联文件覆盖删除复查、画布包引用重写、数字人音色共用逻辑、已有测试和更新记录，没有删除原有文件。
- 验证包括前端类型检查、生产构建、画布与电商等专项、迁移与转库清单、档案权限及版本、素材删除、画布包导入和真实本地视频拆镜。前端 26 个文件 191 项中首轮一项预演外层进程超时，其 29 项内部交互独立通过，随后含该外层测试的 10 个文件 84 项全部通过。数字人音色使用隔离的模拟音色库验证可用、过期、切换账号和取消。未联调真实模型、生产数据库、PostgreSQL 与 Redis，未进行浏览器整站验收或发布。

### 2026-12-27 外部 MCP 创作与本地连接协作

- 从整合提交 `ba2f29a7c` 独立扩展。保留原画布生成的先审批再提交、批量回执和电商只读规则。新业务使用独立的 `mcp_work_actions` 表及定制迁移 157，已登记转库清单。新工作单由本人在网站批准后执行，外部只查询原单。旧授权可按需编辑，未兑换的旧安装提示词需要重新生成。
- 复刻可拆镜取帧、按原镜号分段分析、改编、保存模板、组合商品和逐行试做。数字人可导入角色、维护造型、查询授权音色、制作形象图、自由或静默表演、台词视频、音频参考视频及试听旁白。本人确认相关形象、声音和动作权利。网页保留未保存编辑，写回冲突时保留原任务。
- 短剧按章节和来源格式创建。审批校验内容、任务和模型，调度心跳不作内容修改。启动、失败项重试和预算在事务中校验，已批准的制作可在作品页暂停。设备执行只允许已支持的固定任务。团队划转复核空间权限，站内包领取凭证只在网站处理。
- Bridge 统一画布正文和连线、任务结果、同名模型的渠道选择、命令参数与短剧审批回查。下载入口只展示已配置的匹配文件，安装和设备配对仍需另行操作。
- 工作单只在同一记录版本上回写。结构化容量不足时保留已提交的原任务并提示处理容量，恢复后重试写回。服务重启后回收失效审批和中断的执行记录，不重新派发。
- 隔离验证覆盖 164 个不同的 Go 后端顶层专项、12 个 Bridge 测试、CLI 编译与 stdio 握手。开启相关站点功能时，逐页发现的工具与权限预览一致，旧完整授权 51 个，限定画布 41 个，全部 19 项授权 122 个。Bridge 本机可发现 20 个工具。验证使用测试账号和隔离绑定配置。
- 主站类型检查、生产构建、改动文件 lint 和格式检查通过。前端首轮 115 项专项通过，最终另跑审批组件 29 项及转交、复刻等 53 项，部分覆盖重叠。4 篇 MDX 编译与接口引用检查通过。构建有分包和动态导入提示。两项 PostgreSQL 场景因未提供独立测试库而跳过，未执行真实设备、上游扣费、原生安装包、浏览器整站和完整 CI 联调。

### 2026-12-27 电商影棚创作方式与参考设置

- 商品图片和视频共用带下划线的创作方式切换。右上角新建项目仅显示加号，保留悬停提示和无障碍名称。
- 参考上传与素材库按钮使用相同底色。参考比例沿用原有模型规格和跟随规则。电商数字人和模板空列表只显示简短状态，读取失败仍可重试。

### 2026-12-27 电商资料栏与模板空状态

- 商品栏只展示资料、编辑入口及当前视图需要的历史筛选。创作方式独立使用分段控件，移动端窄屏收起装饰图标。模板无内容时复用 `EmptyState`，保留读取失败和重试操作。
- 图片工具与视频自由创作去掉首个上传按钮的选中样式。视频素材区下方用 `ComposerSection` 区分数字人造型标题和用途提示，保留原选择与引用行为。

### 2026-12-27 合入电商影棚后续改动

- 原工作区的 113 份文件按当时磁盘内容备份。相对 `c20cb6260`，100 份保持原样，8 份有后续修改，另有 5 份进入变更清单。用快照 `aa2358718` 在 `fc825e0a9` 上完成三方整合，未从原工作区覆盖整仓。两份电商更新记录随本次合入保留。
- `web/src/pages/ecommerce/index.tsx` 保留分行商品资料、创作方式和新建入口，并保留草稿预览容错、写入前解析失败提示和采用方案时的严格校验。`ratio-picker.tsx`、`remake-panel.tsx` 按比例展示，选择后保留模型的实际尺寸。`template-bridge.tsx` 保留读取失败重试和个人空间限制。`web/src/components/digital-human/picker.tsx` 的自定义空状态仅在传参时启用，工作台视频参考图仍按数字人档案和权限规则校验。
- 10 份前端源码中 9 份与新快照内容一致。电商首页分别对照快照和独立分支，双方增删逐行保留。主站类型检查、生产构建、改动文件格式与 lint 检查通过。14 个测试文件的 135 项通过，其中页面恢复套件核对 79 个内部场景。另用真实比例组件验证自动跟随、同一比例的精确像素、横竖屏和禁用状态。未启动浏览器整站联调或调用付费模型。构建仍有分包和动态导入提示。

### 2026-12-27 MCP 授权功能分组

- `web/src/pages/mcp/mcp-access-setup.tsx` 的新建授权和编辑令牌共用一份功能清单。19 项按用途分组，读取与对应操作相邻。整体和分组计数按当前显示项更新。电商关闭时，已授予的电商权限仍可撤销。
- `web/src/pages/mcp/mcp-page.css` 按表单容器宽度排列双列或单列，整行可点，保留键盘焦点和主题颜色。同步时保留现有 3 套快捷方案、指定画布限制、权限依赖、审批提示和工具预览。
- 隔离工作区的授权组件测试 30 项、配置与请求测试 21 项通过。覆盖两种授权入口、选中计数、前置权限提示、电商显隐、指定画布清除与旧令牌复用。类型检查、生产构建、改动文件的格式与 lint 检查通过。已检查构建产物中的窄屏和焦点样式，未在浏览器进行整站验收。

### 2026-12-27 MCP 授权标签与已选清单

- `web/src/pages/mcp/mcp-access-setup.tsx` 的 `ScopePicker` 将同日的四组展开列表改为标签切换。非当前分组的复选框保留在同一个表单中，跨组勾选和提交时保留原选择。读取、编辑、费用审批和画布范围等授权规则保持不变。
- 点击「已选」数量，在原位置只列出已选功能。点击清单中的分组行进入对应标签，或再点总数回到查看清单前的标签。`web/src/pages/mcp/mcp-page.css` 按容器宽度排列标签，窄屏四组分为两行，权限列表不设独立滚动条。
- 隔离工作区内 31 项组件用例及 21 项配置与请求用例通过，覆盖跨组保留、已选清单、键盘导航、空状态、授权范围和编辑保存。类型检查、生产构建、格式与 lint 检查通过。已检查构建产物的隐藏面板、窄屏排列和焦点规则，未启动浏览器整站验收。

### 2026-12-27 MCP 移除快捷授权方案

- `web/src/pages/mcp/mcp-access-setup.tsx` 的新建和编辑表单均移除快捷方案单选行及预设匹配逻辑，`mcp-page.css` 同步移除对应样式。新建时仍从 `read`、`skills`、`resources` 三项开始。旧记录中的快捷方案已退场，同步时保留逐项授权、标签切换、已选清单与指定画布限制。
- 勾选生成媒体仍会补齐读取画布、编辑画布和读取素材，取消依赖项时仍联动撤销。已有授权、审批和服务端校验规则保持不变。
- 隔离工作区内授权组件 31 项、配置与请求 21 项测试通过。新建和编辑均校验快捷方案已移除，画布范围选择保留。类型检查、生产构建、改动文件 lint、格式检查与 MCP 专题文档编译通过。未启动浏览器整站验收。

### 2026-12-27 MCP 授权区尺寸对齐

- 新建授权和编辑令牌共用 `web/src/pages/mcp/mcp-access-setup.tsx` 与 `web/src/pages/mcp/mcp-page.css`。标题、标签和权限名称采用表单标签字号，分组计数使用现有 `mcp-tab-badge`，已选清单图标沿用同页小图标尺寸。同步时保留工作区通用复选框和控件高度。
- 收紧权限卡片的纵向间距，长说明按内容换行。保留窄屏两列标签、单列权限、整行点击、键盘焦点、已选清单与权限联动。
- 隔离验证通过授权组件 31 项、配置与请求 21 项、类型检查、构建、格式与 lint 检查。已核对通用尺寸变量、组件逻辑及构建产物中的页签计数、键盘焦点和窄屏规则，未做浏览器视觉验收。

### 2026-12-27 MCP 统一接入和按需确认

- 侧栏只保留 `/mcp`。快速接入说明远程连接和本机连接的用途，本地设备沿用独立的站点开关、设备身份、配对流程及本机信任规则。原 `/bridge`、配对和审批链接继续可用。主要入口为 `web/src/pages/mcp/index.tsx`、`web/src/pages/bridge/index.tsx` 和 `web/src/router.tsx`。
- 远程按需模式以高级设置为申请上限。每次安装独立确认，连接只含允许范围内的画布、素材、技能和生成申请。账户、项目、记忆、电商、短剧、智能复刻、数字人、画布转交和本地设备分开申请。个人工作区的 `client-trust.tsx` 展示申请，关闭后可在「已信任连接」处理。原手动令牌和已有权限不自动扩大。
- `backend/internal/app/mcp_client_trust.go`、`mcp_client_call.go`、`backend/internal/repository/mcp_client_consent.go` 以用户、安装凭据、父授权版本和功能隔离决定。首次连接的单次许可仅供下一次业务调用，查看能力不消耗次数。专项单次许可绑定工具和参数摘要，申请与单次许可各限 15 分钟且不超过授权到期。始终允许随授权调整、到期或撤销失效。费用、肖像、声音、动作、转交和本机任务审批保留。
- 定制迁移 158 登记客户端选择与按需模式，按需连接下的画布回执关联具体安装，旧手动记录沿用原规则。停用客户端使未执行的授权和报价失效，已提交任务保留结算和回写。撤销专项同时取消该安装和该功能的待处理工作单。
- 本机工具展示为「创作连接器」。新 MCP 配置名为 `local-connector`，技能名为 `creative-connector`，公开工具使用 `connector_*`。兼容旧工具调用、旧安装配置、配对身份和旧安装包文件名。同步时保留站内助手连接第三方 MCP 的独立入口。
- 在隔离工作区验证。后端专项 83 项、本机连接器 15 项、MCP 组件 44 项及路由等专项 40 项通过。复测包括同名客户端隔离、单次授权、撤销、旧工具兼容、配对和站内审批，实际启动本机 MCP 并发现 20 个中性名称工具。主站与桌面前端构建、主站类型与改动文件检查、文档编译和接口引用检查通过。
- 未配置独立 PostgreSQL 测试库，两个相关子用例跳过。未做原生桌面打包、真实设备安装、付费模型、生产数据库及浏览器整站验证。主站构建保留现有分包与动态导入提示。

### 2026-12-28 支付插件构建和运行缓存

- `plugin-packages/build-packages.sh` 统一五个官方支付包的临时文件时间、权限和打包顺序。相同源码、构建环境和目标架构下不因重复打包增加摘要。保留通用及平台入口、原有请求协议发行物和校验规则。
- `backend/internal/app/protocol_plugins.go` 仅对同次解包、同一支付插件中内容完全一致的本机程序入口复用硬链接，不支持时写入独立副本。已就绪的运行目录继续复用，替换时保留前一版支付原包。
- `payment_worker.go` 启动维护任务，`payment_runtime_cleanup.go` 启动十分钟后首查，之后每六小时检查，单轮最多深入核验 16 个到期候选。七天从发现目录没有引用时算起，重新登记引用或重建目录会重置观察期。保留当前、前一版、历史协议、本进程加载过及未完成订单所需的版本。共享实例、服务排空和升级维护期间避让。
- `payment_runtime_verify.go` 要求同摘要原包完整、只提供支付能力、就绪标记和可执行文件与原包相符。异常路径、额外内容、损坏或缺失原包均跳过。只回收可重建的旧支付运行文件，不删除任何原始安装包。停用和低频模型不因使用时间被移除。
- 隔离验证覆盖两轮 Linux amd64 和 arm64 共 20 份支付构建产物。在不同源码路径、时间和时区下，同架构五个包的字节摘要一致，入口内容和权限校验通过。后端 70 个顶层专项通过，包含模型停用一年后再启用、支付回执、历史引用恢复、运行文件重建和硬链接回退。Windows 下 2 个 POSIX 用例与 4 个软链接子场景跳过，未在 Linux 生产主机执行清理或进行真实支付。

### 2026-12-27 电商参考视频提示词

- 参考视频分析保留真实切点和展示顺序。改编分别提取整体结构、节拍、镜头运动或脚本逻辑，按当前商品资料改写，不移用原片人物身份、品牌和承诺。没有商品露出的铺垫镜头可以不指定商品首帧。
- `video-script-plan.ts` 只对有 `original` 的逐镜任务补充拍摄和一致性要求。首帧含人物时沿用造型，未填口播时不补对白，独立配音继续单独制作。普通视频、商品图片、分镜数据格式及任务提交流程保持不变。

### 2026-12-27 工作区顶部背景

- 移除普通工作区主内容区的顶部渐变，和创作台一样使用主题底色。保留皮肤纹理、电商上传卡片的局部背景、画布编辑器及管理后台的原有样式。

### 2026-12-27 经典皮肤普通页面底色

- 创作台首页、数字人和电商影棚的通栏区域统一跟随 `--user-page-bg`，浅色为 `#F8FAFD`，深色为 `#0F1117`。保留侧栏、卡片、按钮和分隔线的原有样式，不调整专业编辑器或其他皮肤。

### 2026-12-28 数字人页面布局与模型选择

- 数字人页复用工作区最大内容宽度与横向留白，档案列宽度不超过 420px，创作区随可用空间伸缩。保留小屏单列滚动和宽屏创作面板定位。
- 生成和配音模型复用 `ModelIcon` 与 `ModelLabel`。使用 `ToolButton` 展示模型规格，画幅附比例示意，较长列表折叠时保留当前值。只转换显示文案，档案和任务沿用原模型编号与参数值。

### 2026-12-28 数字人模型分组与渠道搜索

- 数字人使用创作台共用的 `ModelPicker`，仅在数字人页开启系列与渠道搜索。窄屏有多个系列时先显示系列，搜索仅命中一个系列时直接展开其渠道。
- 视频、图片沿用 `models` 筛选，配音沿用 `ttsModels`。搜索只过滤展示列表，选择时保留完整渠道标识。重选当前渠道保留规格和授权状态，失效模型仍需手动重选。

### 2026-12-28 数字人生成参数工具栏

- 数字人移除模型搜索和常驻参数说明，保留分组、渠道、价格、标签与状态。窄屏先展示系列列表，目录刷新后当前系列失效时返回列表。
- 视频和图片用创作台共用的 `FrameSettingsMenu` 展示画幅、清晰度，视频用 `VideoDurationMenu` 设置每段时长。仅将当前模型支持的有效秒数写入草稿，音频驱动仍按各段声音匹配时长。
- “设为档案默认”沿用原有档案编辑和保存流程。保留模型编号、原始档位、分段、报价和权限规则。

### 2026-12-28 电商与数字人长视频

- 数字人生成工具栏的模型按钮默认透明，仅悬停时显示底色，保留键盘焦点。长视频只在数字人视频和电商商品视频开放，创作台、智能复刻、短剧和画布不增加入口。
- 两页沿用现有系统模型目录与协议。规划区可选总时长、衔接方式和自动合并，分别展示模型计费档位和取用时长。数字人保留造型、动作、语音授权和分段配音，商品视频保留商品事实及各镜头独立配音设置。续拍沿用原片和模型规格，新内容由用户填写。
- 确认前分别试算，确认后服务端按版本、租约和逐段费用上限推进。续接取上段保留内容的末帧或自然片尾的择优帧，原片追加和成片采用现有时间线渲染。已生成片段和可找回结果受保护。部署环境需要 FFmpeg 和 FFprobe。
- 定制迁移 159 新增 `video_series` 与 `video_series_resources`，同步转库、素材引用、路由清单和 API 文档。官方同步时保护制作进度、作用域校验和任务订单与段回执的事务绑定。

### 2026-12-28 长视频时长上限

- 电商和数字人的长视频保留 30、45、60 秒预设，自定义总时长最长 120 秒。续拍按原片实测时长计算剩余整秒数，配音超出可用时长时提示调整。
- 模型生成档位合计与含原片的成片时长分别限制为 120 秒，关闭合并时同样校验。后端在报价、重新核价、确认时校验并在合成前复查，保留历史作品、原单段流程和升级前已运行的批次。

### 2026-12-28 解析与复刻工作台

- 个人侧栏的「素材解析」和「智能复刻」合并为「解析与复刻」，两个原地址都进入同一工作台。保留首页解析入口开关、个人登录守卫和团队边界，画布、电商、模板和记录的直达参数继续优先。
- 分享链接复用原平台目录、价格、解析服务和预览下载组件。解析、参考分析与生成分别触发。同一次解析按选定素材复用导入结果，切换素材来源或返回解析结果无需再次解析。外部地址只在本次工作台会话中使用，切换账号后清除。
- 用户可单独存入个人素材库；用于复刻时只导入选中的资源。文案与字幕直接进入文案分析。试听音频保持原有平台限制。

### 2026-12-28 复刻分析与制作规则

- 网页和 MCP 共用图片构图、材质、光线、镜头运动、动作衔接和文案规则。分析记录保留实际输入依据，改编保留原稿，制作按目标时间轴和实际素材用途组织提示词。模板仅提取可复用特征，手工填写的内容仍由用户核对。
- 后台拆镜缓存使用 `shots-v2`，过滤瞬时闪光，保留符合条件的短插镜，在现有采样预算内补长镜头的空档。旧分析记录保持原样。电商按选段对应原片时间，原片只提供拍法与节奏，商品外观和卖点取自当前素材及资料。
- 画布保留原有快速反推与手动拆镜。保持分析和制作分开确认，不增加模型专用优化步骤。

### 2026-12-28 数字人表演与续拍

- 单段制作按实际输入和模型能力选用首帧或普通形象参考，报价与提交同步。网页和 MCP 按模式区分造型、动作、场景、表演和声音。复刻替换场景时不带入原场景，纯文字复刻不引用未附的照片或已隐藏的场景。
- 从台词视频先配音时保留当次模型、画幅、清晰度、动作开关和表演要求。带回视频时重新确认音频授权，按实际时长匹配档位。独立配音只朗读原文。
- 自由表演与静默动作按明确的动作顺序和目标时长分配片段。新增长视频记录保存可复用的人物和表演设定，续拍不重复台词、动作视频或配音。智能衔接改为独立起镜时，只移除标记为自动生成且未手改的衔接句。

### 2026-12-28 数字人与解析复刻侧栏标签

- 工作区侧栏复用已有标签样式，数字人显示 New，解析与复刻显示 Hot。收起时隐藏标签，保留访客可见性和原有跳转地址。

### 2026-12-28 技能引用与顺序协作

- 创作台、画布、短剧和电商共用技能包文本读取，保留各工序的原有格式。以明确的技能 ID 声明跨包依赖，自动引用只读取用户已加入或拥有、启用且允许自动使用的版本。普通多选继续合并为一次请求。
- 显式技能接力在原创作记录中保存 2–6 步文字计划。逐步核价、确认与提交，前一任务成功后才把成稿作为材料传给下一步。手册和成稿不能批准任务、执行脚本或变更计划。
- 脚本权限与安装权限分离。默认配置无执行能力，独立 Linux 服务按脚本路径、包版本和摘要核对审批，在受限容器中运行，缺少隔离条件时拒绝执行。保留原复刻后台内嵌的抽帧程序。

### 2026-12-28 电商商品分类与视觉知识更新

- 采用 Shopify 2026-08 稳定分类，合并英文副本和双语索引。保留 14,606 个分类的路径及 93,007 条属性关联，撤回版独有的 49,686 个分类和 2 条礼品卡二级方法按来源与原文校验清理。历史任务快照不改写。
- 电商知识新增 25 条商品摄影、移动端主图、渠道图片与交付核对摘要。普通策划与完整策划按适用条件读取，保留审核与来源开关，抖音和 TikTok 的专有要求分别匹配。

### 2026-12-28 电商细分类名称保留与识别

- 在 `backend/internal/ecommercecatalog/` 保留 Shopify 2026-10 版独有的 49,686 个细分类的中英文名称，供行业品类搜索与商品识别使用。开环礼品卡和闭环礼品卡均可关联现行“礼品卡”分类。商品图策划保留命中的细分名称，具体功能与规格仍须核实。
- 合并更新时保留扩展词与稳定目录的分工。指定品类优先，歧义词结合行业判断。沿用稳定版分类 ID，不把旧分类写回 KB18、KB19 或另建英文副本。此前对数据库中重复和失效记录的清理仍有效。
- 已逐项比对历史与现行内置分类，确认全部细分类可映射到 8,019 个稳定版上级分类。

### 2026-12-28 电商影棚创作技能

- 商品图片和商品视频使用同一选择器，默认智能匹配。手动时可在同一个列表混选电商技能和已安装技能，按所选顺序解析，不自动追加其它创作方法。图片和视频分别保留选择，项目切换按账号和项目版本恢复。
- 图片方向推荐、策划、商品视频脚本和参考分析在服务端读取所选方法。直接生成和模板采用使用简短执行要求。技能不能覆盖平台要求、商品事实、项目归属和任务确认。

### 2026-12-28 电商技能安装与策划选读

- 电商创作技能安装和个人技能读取取消原有的 32,000 字节门槛。保留权限、来源、启停和既有任务快照。安装时 ZIP 与解压总量各限 1 GiB，单项技能的入口和引用正文合计最多 8 MiB、64 份。
- 商品图策划优先完整读取自动匹配的技能，超出模型可用容量时选读相关章节。模型输入同时预留商品已确认信息、参考素材、分批要求与输出空间。选读提示记入任务的 `metadata.ecommerceSkillWarnings`，必要内容仍放不下时提示调整。

### 2026-12-28 管理员维护数字人和独立复刻规则

- 后台「提示词模板」管理数字人 19 项和解析与复刻 23 项，复用版本、启用和审计机制，内置首版可恢复。
- 网页和 MCP 逐次读取适用的生效规则，保留核价正文与历史记录。个人提示词偏好和 MCP 模板列表仍只提供原有通用模板。

### 2026-12-28 电商创作恢复自动匹配

- 撤除商品图片、商品视频、参考及模板的技能自选和专用选项接口。只有自动匹配继续参与新策划，复用旧作品时去除系统原先追加的手选技能后缀。
- 保留电商后台技能管理、长手册选读、平台与商品约束、历史结果及在途任务校验。不影响个人技能库、创作台、画布和短剧工坊。

### 2026-12-28 撤除数字人和独立复刻的后台规则配置

- 撤除两组后台编辑与版本入口及运行时读取接口，网页和 MCP 新任务使用项目内置规则。后台只管理现有通用模板，历史规则版本保留在库中，不展示、不再参与新任务。
- 保留已有任务正文、失败重试快照和历史返修数据。数字人档案、独立复刻分析与制作、后台抽帧及电商自动匹配不变。

### 2026-12-28 移除创作台素材解析快捷入口

- 移除创作台生成页的素材解析快捷组件及专用查询。后台配置保留，首页显示开关不再控制该页面。侧栏、解析服务和原有链接继续可用。

### 2026-12-28 访客侧栏显示数字人和 MCP 接入

- 未登录时，个人侧栏按原分组显示「数字人」和「MCP 接入」。点击后沿用登录流程并保留目标页面，团队侧栏和访问权限不变。

### 2026-12-29 大画布缩放、拖动与图片尺寸回填

- 缩小时按同一帧的镜头和新增节点范围绘制普通图文预览，不替换已挂载卡片。总览仍按原阈值进出，编辑、悬停、重叠、锁定和特殊内容继续使用原组件。
- 拖动越过阈值时直接显示首次位移，后续按帧合并。连线统一变暗，移动时只重算关联路径。点选和框选复用屏内候选列表，没有裁剪变化时复用可见连线。保留批量表裁剪、选中线、剪刀命中、网格吸附、边缘平移及取消恢复。
- 图片加载后仅将原图尺寸同步到同一素材的历史快照，切换画布或账号时清理待处理的测量结果。用户调整外框、替换图片、移动节点仍独立记录撤销。

### 2026-12-29 验证码登录后补齐注册信息

- 登录页与弹窗共用 `web/src/components/auth/auth-login-form.tsx` 和 `verification-fields.tsx`。新用户验证邮箱或手机号后，凭一次性注册凭据完成注册，双重验证只向另一项发码。邮箱找回密码的受理提示增加注册指引，未注册邮箱仍不发找回邮件。
- 与官方同步时保留 `backend/internal/auth/verification.go`、`auth.go` 和 `backend/internal/repository/notifications.go` 中的注册策略复核与凭据消费。核验登录码后不提前创建新用户或登录会话，注册凭据不延长原有效期。已有账号沿用原有登录与两步验证，发码限额不变。
- 隔离验证通过后端认证包、注册与登录相关的仓储和 HTTP 测试、分层检查，以及前端认证交互、六种语言文案和类型检查。邮件与短信使用模拟投递。

### 2026-12-29 创作台画布封面取图

- `backend/internal/canvas/user_data_page.go` 从画布中选取最多四张可预览图片，识别站内资源、公开分享副本和受信导入地址。`web/src/components/canvas/canvas-project-card.tsx` 在原拼图格内按比例裁切图片。合并时保留无可用图片时原来的前四个媒体节点及展示逻辑。
- 隔离环境中通过画布列表、资源、分享与导入专项测试和前端类型检查。用同款画布的节点数据验证组件输出三格拼图，七种无图场景的预览数据与修改前一致。未做浏览器实测。

### 2026-12-29 移除灵感大厅赞助功能

- 本条替代此前保留赞助投放、统计和跨库复制的约定。`web/src/pages/inspirations/index.tsx` 直接按作品列表渲染，`web/src/router.tsx` 和后台导航移除赞助页，`backend/internal/handler/api.go` 不再注册相关接口。后续同步保留普通作品、分页、筛选、收藏和审核。
- `backend/internal/database/migration_custom.go` 将 144 转为历史校验项，160 删除投放、每日统计和去重记录三张表。新库不建表，`backend/cmd/migrate-sqlite-postgres/main.go` 不复制这些表。保留用户作品、素材和通用管理员审计。
- 隔离副本通过 35 项前端专项测试、Lint 和生产构建，产物中未发现赞助路由、请求和样式。后端灵感业务、HTTP 接口、OpenAPI、SQLite 新库与旧库重复迁移、历史账本和跨库复制清单专项检查通过。未连接真实 PostgreSQL，未做浏览器实测。
