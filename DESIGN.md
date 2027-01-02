# 万世映画 · Editorial Cinema Studio 设计规范 (DESIGN.md)

## Overview

本文件是本项目的唯一权威视觉与交互设计规范（Single Source of Truth），面向人类设计师、前端工程师与 AI 编码代理。项目定位为**面向影视短剧、电商视觉与多模态数字内容的编辑级暗房与画册工作台（Editorial Cinema Studio）**。

整体视觉体系融合三大行业标杆：

1. **作品即界面（Dribbble / Runway 准则）**：界面框架退隐为无色差的温润云母纸面（Light）与深曜石暗房（Dark）。影视画幅、分镜海报与商品成片是页面中唯一的色彩主角，拒绝用彩色渐变卡片底纹、发光描边或高饱和装饰抢夺作品注意力。
2. **瑞士编辑栅格与黄金首屏比例（Awwwards / Apple 准则）**：克制字号阶梯、紧凑字距（`-0.015em` 至 `-0.025em`）、严格的二级对齐版心（`840px` 专注创作启动台、`1240px` 四列紧凑工坊矩阵与灵感画廊）以及 1080p 首屏折叠预算控制（工作流区锁定 `82px` 紧凑高度，下滑浏览作品时不弹出遮挡视线的顶部浮动输入框），拒绝阶梯式错位版心与套娃容器。
3. **精密工具效率（Linear / Figma Operate 准则）**：画布、工作台与后台属于高频操作界面（Operate Mode），优先采用 `1px` 细分割线与亮度层级划分区域，保持 `28px / 32px / 36px` 三档严谨控件高度、单一高反差主行动按钮与内联实时积分反馈。

全局样式令牌与组件实现同步落地于 `@web/src/styles/globals.css`、`@web/src/styles/workspace-product.css` 与 `@web/src/lib/app-theme.ts`。

## Colors

色彩系统严格执行 **95 / 4 / 1 无色暗房配比**：

- **95% 中性表面** 暗色工作区侧栏与主舞台统一采用深曜石基底（`--user-shell-bg` 与 `--user-page-bg` 同为 `#0A0A0C`），亮色工作区以微纸侧栏（`--user-shell-bg: #FAFAFB`）承托纯白主舞台（`--user-page-bg: #FFFFFF`），并以 `1px` 垂直细线区隔，卡片与输入台通过明度抬升与单向顶光拉开层级。首页输入台使用抬升表面（暗色 `#141417`）。暗色创作首页顶部叠加克制无色暗房顶光洗墙（`~4.8%` 柔光向下自然衰减至透明，不侵染下方实拍与画廊），严禁高饱和多色极光球或全屏毛玻璃雾化层。
- **4% 细线与墨色层级** 用 `--user-border` 的 `1px` 细边分隔区域。正文、说明和辅助文字分别使用 `--user-ink`、`--user-ink-muted` 和 `--user-ink-soft`。常规工具图标悬停或选中时提亮为正文墨色。
- **1% 高反差主行动点与影棚琥珀微标**：每个独立功能视区至多保留一个高反差实心主行动按钮，使用 `--button-primary-bg` 和 `--button-primary-fg`。次级区域入口一律退居描边或柔和中性抬升态（「画布」页签「新建画布」中心图标块静止态采用带细边的中性抬升底，悬停或聚焦时才点亮为主行动实色）。影棚古铜琥珀（亮色 `#92400E` / `#B45309`，暗色 `#F59E0B`）仅用于积分星标、签到细描边与待领提示和状态微章，禁止涂抹在常规工具触发器或技能列表图标上。

```yaml
colors:
  primary: "#17171A"
  on-primary: "#FFFFFF"
  secondary: "#52525B"
  on-secondary: "#FFFFFF"
  tertiary: "#92400E"
  on-tertiary: "#FFFFFF"
  background: "#FFFFFF"
  on-background: "#18181B"
  surface: "#FFFFFF"
  on-surface: "#18181B"
  surface-container-low: "#FFFFFF"
  surface-container: "#F4F4F6"
  outline: "#E4E4E7"
  outline-variant: "#D4D4D8"
  inverse-surface: "#0A0A0C"
  inverse-on-surface: "#F4F4F5"
  error: "#B91C1C"
  on-error: "#FFFFFF"
```

| 语义角色     | 亮色模式 (Seamless Porcelain) | 暗色模式 (Cinema Obsidian)   | CSS 变量映射 (`@web/src/styles/globals.css`) |
| ------------ | ----------------------------- | ---------------------------- | -------------------------------------------- |
| 侧栏壳层底   | `#FAFAFB` | `#0A0A0C` | `--user-shell-bg` |
| 主舞台背景   | `#FFFFFF` | `#0A0A0C` | `--user-page-bg` |
| 次级内嵌表面 | `#F4F4F6` | `#111114` | `--user-surface-muted` |
| 实色工作表面 | `#FFFFFF` | `#121215` | `--user-surface` |
| 抬升工作表面 | `#FFFFFF` | `#141417` | `--user-surface-raised` |
| 悬停表面     | `#ECEEF1` | `#1D1D21` | `--user-surface-hover` |
| 按下表面     | `#E4E4E7` | `#26262B` | `--user-control-pressed` |
| 主正文墨色   | `#18181B` | `#F4F4F5` | `--user-ink` |
| 次要文案色   | 正文色 64% | 正文色 67% | `--user-ink-muted` |
| 弱辅助文字   | 正文色 46% | 正文色 46% | `--user-ink-soft` |
| 标准细边框   | `rgba(24, 24, 27, 0.08)` | `rgba(255, 255, 255, 0.075)` | `--user-border` |
| 主行动按钮底 | `#17171A` | `#F5F5F7` | `--button-primary-bg` |
| 主行动按钮字 | `#FFFFFF` | `#131313` | `--button-primary-fg` |
| 影棚琥珀点缀 | `#B45309`（文本 `#92400E`） | `#F59E0B`（文本 `#FCD34D`）  | `--user-studio-accent`                       |

## Typography

字体栈以 `Inter Variable` 搭配中文系统无衬线字体（`PingFang SC`、`Hiragino Sans GB`、`Microsoft YaHei`），代码、参数与精确数值采用 `JetBrains Mono Variable` 并开启 `tabular-nums` 等宽数字对齐。

排版遵循瑞士编辑克制原则：

- **降半阶字号，升一级对比**：拒绝臃肿的 `40px+` 营销大字；创作启动台主标题控制在 `28px`（移动端流体收拢至 `20px-24px`），工作区页头标题控制在 `20px-22px`，模块标题 `15px-16px`，正文与控件 `13px-14px`。
- **禁止渐变字与眉标**：所有标题一律使用纯实色 `--user-ink`，严禁彩虹/蓝紫/金橙渐变裁切文字（`background-clip: text`），严禁在标题上方堆叠全大写字母眉标（Eyebrow Label）。

```yaml
typography:
  headline-display:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 28px
    fontWeight: 600
    lineHeight: 1.22
    letterSpacing: "-0.025em"
  headline-lg:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 1.28
    letterSpacing: "-0.02em"
  headline-md:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.015em"
  showcase-title:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  body-lg:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.65
    letterSpacing: "0px"
  body-md:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: "0px"
  body-sm:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0px"
  label-lg:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  label-md:
    fontFamily: "Inter Variable, Inter, PingFang SC, Microsoft YaHei, system-ui, sans-serif"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: "0px"
  label-sm:
    fontFamily: "JetBrains Mono Variable, Inter Variable, PingFang SC, monospace"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0.01em"
```

## Layout

全站采用 `4px` 基础空间步进（`4 / 8 / 12 / 16 / 24 / 32 / 48 / 64px`）。普通工作区的桌面布局采用全屏无缝平铺舞台。全屏画布编辑器 `/canvas/:id` 和运营后台 `/admin` 沿用独立布局。

- **桌面端（≥1024px）** 侧栏展开宽 `232px`，亮色采用微纸底 `#FAFAFB` 与纯白舞台 `#FFFFFF` 形成轻建筑分层，暗色与右侧舞台共用深曜石 `#0A0A0C`，取消外圈留白、圆角套盒与浮板阴影，右侧仅以 `1px solid var(--user-border)` 垂直细线安静区隔。品牌行右侧依次放公告铃铛与折叠按钮。导航及历史独立滚动，按剩余内容显示上下渐隐。工作区顶栏仅在扩展槽有工具时显示。创作对话顶栏高 `56px`，左右各留 `20px`，背景与舞台同色，仅用 `1px` 通栏底线分隔消息区。空槽不占高度，页面自己的命令栏与运营公告横幅各自保留。
- **通栏吸顶页头** 自由画布列表、短剧工坊列表、技能库、解析与复刻、数字人、MCP 接入和电商影棚的页头从舞台顶部开始，最小高度 `56px`。背景使用 `88%` 的 `--user-page-bg` 和 `12px` 背景模糊，`1px` 底线贯穿舞台。页头控件和正文分别按版心对齐。正文上方留 `24px`，底部留 `48px`。窄屏工具可换行。
- **导航与历史** 主导航分组常驻展开，组间留白 `18px`，去掉分割线和分组折叠箭头。导航分组和历史标题左侧统一留 `10px`，字号 `11.5px`、字重 `500`、字距 `0.01em`，颜色为 `--user-ink-soft`。普通导航项在亮色与暗色下分别使用 `78%` 和 `76%` 的 `--user-ink`。数字人「上新」采用克制暖琥珀微章。整栏收起时隐藏分组标题。历史记录在透明的 `16×16px` 槽内显示 `14px` 线性图标，画布统一用 `PanelsTopLeft`，创作记录保留类型名称供读屏；行内重命名输入框采用 `32px` 高、`1px` 中性细边，聚焦时仅加深细边而不叠加粗外环。
- **创作台侧栏** 个人创作台与其他工作区一致展示「创作记录」与「画布项目」快捷入口，同时保留顶部「画布」导航和画布页签中的最近项目。新草稿没有消息且未置顶时，仅高亮「创作台」，历史区不增加「新创作」选中行。对话有消息或已置顶时，才标记对应历史项。
- **固定底部** 上层为高 `36px`、带极淡细边的中性积分条，下层为无框的头像、昵称与箭头。侧栏与顶栏余额最多显示两位小数，侧栏悬停提示和无障碍名称保留最多六位小数。个人空间可签到时，余额右侧的细边按钮仅显示短文案「签到」。英文、日文、韩文、法文和德文分别使用 `Check in`、`チェックイン`、`출석`、`Pointer` 和 `Check-in`。悬停提示与读屏名称保留完整奖励数值，例如 `0.002` 积分。领取后原位切换为「充值 ›」，整行高度不变。团队空间显示当前成员的团队额度。侧栏展开时，账户菜单在账户行正上方左对齐（`topLeft`），含浮层外壳总宽 `240px`。仅在折叠为 `64px` 窄轨时向右上方展开（`rightBottom`）。点击菜单顶部头像和昵称所在的整行即可进入个人设置。语言入口位于深色模式上方，子菜单在桌面向右展开，窄屏上从语言行下方展开。桌面访客可直接在底部登录、注册或切换语言。
- **折叠与移动** 桌面折叠后保留 `64px` 窄轨，底部按公告、积分、头像顺序垂直居中排列 `36×36px` 按钮。移动端（≤1023px）舞台贴边，取消外边距、圆角与边框。顶栏保留菜单、积分、公告和头像，导航改用抽屉。各入口按登录状态、所在空间及功能开关显示。

全站页面统一收敛为**四大空间原型与布局范围控制标准**：

1. **创作启动台首页（`@web/src/pages/create/index.tsx`）—— 二级对齐版心与交互对齐纪律**：
   - **第一级 · 专注创作启动台与对话流（首页 `max-width: 840px` / 对话态 `860px`）**：主标题、高反差「生成 / 画布」切换胶囊、双页签全宽（`100%`）实色输入台与单行横向推荐技能条严格共享 `840px` 居中版心，进入对话后，顶栏横跨舞台，消息流与粘性输入台共用 `860px` 版心，输入台上方渐隐至舞台底色。首页与聊天态共用纯 CSS 合成层连续旋转 `HoverBorderGradient` 流转细边输入舱外壳（不附加鼠标跟随聚光阴影）；未添加附件时，首页与聊天态写作区左侧统一放置 `56x66px` 竖向「+ 参考内容」入口卡（右侧并排文本编辑区，添加附件后自动切换为顶部紧凑横滑参考胶片条），底部主控组保持 `模式 -> 自适应模型 -> 参数` 简洁序列，右置语音、提示词优化、清空与高反差圆形发送钮；单行推荐技能横滑条右侧渐隐遮罩拓宽至 `52px`（左侧 `36px`）并预留末尾滚动内边距；「画布」页签四卡启动网格统一 `174px` 高度，最近画布复用安静点阵与拼图预览（`quiet mosaic`）及 `1px` 顶部分割信息栏，「新建画布」中心 `38x38px` 图标块静止态保持中性微抬升、悬停或聚焦点亮为主行动色。
   - **第二级 · 精选工作流实拍 Bento 矩阵（最大宽度 `1240px`，桌面总高 `180px`）** `@web/src/pages/create/creation-feature-showcase.tsx` 与下方灵感画廊严格左右对齐。采用「左 1 张跨两行电影实拍主卡（`412×180px`）+ 右侧 2×2 四张实拍缩略图工作流卡（每张 `84px` 高）」的 Bento 层级：左主卡承载短剧工坊（开关关闭时回退为剧本拆分镜），配真实 35mm 电影胶片雨夜双图实拍（`web/public/images/showcase/drama-hero-{1,2}.webp`）、左下柔暗遮罩压双行白字与右下角静默 `< >` 手动切换按钮（禁止自动轮播）；右侧 2×2 四卡分别为自由画布（极简海岸实拍）、电商影棚（自然光琥珀瓶静物实拍，开关关闭时回退为图片创作）、数字人（暖阳人文肖像实拍）与解析与复刻（两帧同款街拍实景 `2px` 双联画对比），每卡采用「左 `128×72px`、`8px` 同心圆角 `16:9` 实拍图 + 右侧垂直居中 `14px` 标题、右上微箭头与单行 `12px` 工序副文」。首页向下滚动浏览灵感画廊时不弹出顶部浮动快捷输入条。中等宽度（`<= 960px`）主卡通栏置顶 + 下方 `2×2`，手机端（`<= 580px`）主卡置顶 + 下方四卡单行横滑。
2. **集合目录页** 自由画布 `/canvas`、短剧工坊 `/projects` 和技能库 `/skills` 使用通栏吸顶页头。画布列表、短剧工坊在左侧显示 `15px` 页面标题，用竖线分隔标题和筛选控件。技能库保留 `<h1 className="sr-only">` 无障碍地标。右侧放搜索、排序与操作按钮。画布页的「按项目」下拉筛选器用 `1px` 细边与范围切换胶囊区分。技能库将分类、结果计数与排序选择器放在同一工具行。素材库 `/assets` 与任务中心保留各自的工具栏，素材库常规视图只显示一次总数，回收站保留紧凑返回栏。目录默认版心上限为 `var(--product-content-max)`（`1480px`）。网格全面升级为**无外框封面优先卡片（Frameless Cover-First Cards）**——去除外层套娃白卡与冗余内边距，`1px` 细边直接包裹媒体画幅（画布库与素材库 `4:3`、短剧库 `16:10`、技能库 `16:9` 贴边封面；技能广场精选卡右翼封面严格保持 `16:9` 完整画幅不裁切横幅文字，热门技能榜采用同级 `1px` 细边实底卡并标注 `人` 单位），标题与元数据裸排于封面下方；无封面镜头画布采用暗房微点阵承托清晰节点胶囊，素材库透明/空白首帧媒体框衬以微点阵影棚底纹，短剧空封面采用 `SLATE · 9:16` 场记板并加强剧集进度轨道对比度，素材卡片改名铅笔按钮在细指针设备下悬停或聚焦显隐。
3. **专业生产工作台** 电商影棚 `/ecommerce`、数字人 `/digital-human`、解析与复刻 `/remake` 与 MCP 接入 `/mcp` 使用通栏吸顶页头（左置角色/工序进度或控制台页签，右置记录抽屉、模板库或可复制端点；电商影棚叠加 `42px` 平齐商品上下文与创作方式次栏）衔接 **`1px solid var(--user-border)` 垂直/水平细线划分的无缝 T 字工作台**（左舞台 `--user-page-bg` / 档案册 + 右参数检查器 `--user-surface`）。解析与复刻（`/remake`）的分析模型与生成模型统一复用全站 `<ModelPicker>` 系列分组浮层（展示真实子型号、图标、渠道与单价，杜绝只显示重复目录系列名），首步链接解析台聚焦 `940px` 居中舞台并保留 50 平台双轨无缝滚动跑马灯（支持悬停/聚焦暂停、点击展开复制链接教程卡、全部 50 平台检索弹窗及 `prefers-reduced-motion` 静态折行降级）；数字人双栏内部统一 `54px` 头部水平基线并收敛分区底线、微签与空媒体槽的残余橙色为中性墨色（仅保留暖金积分星标）；MCP 快速接入将「远程接入 / 本机连接」收拢为与三步工序同排的紧凑胶囊切换器，并将底部提示与主操作按钮锚定于卡片底栏；电商影棚全子视图（创作、图片工具、参考案例、使用模板、方案、作品与商品视频）统一使用中性深墨色激活态与 `1px` 细边检查器控件（`38px` 模型选择器、凹槽分段切换与线框比例卡、多行折行灵感词胶囊、去重报价双按钮底栏），空态商品素材上传槽统一放大并锁定居中取景框比例（`max-width: 760px`、`min-height: clamp(320px, 46dvh, 480px)`、`max-height: 500px`）消除局促感与跨页签跳变，电商、短剧、数字人、解析与复刻、技能库与素材库全面去除装饰性琥珀边框（仅保留积分星标、侧栏上新微章与告警语义色），作品画廊合并为 `44px` 单行底线工具栏并采用去外框空态与 `1px` 单色推荐工具卡。
4. **万世映画 · 暗房导演画布（`/canvas/:id`）与全局浮动助手安全区**：彻底摒弃旧版 `56px × 48px` L 型黑色外框与内嵌大圆角盒模板，升级为**无外框全屏无限舞台（Frameless Infinite Darkroom Stage）**——暗色采用 `#0E1014` 曜石暗房底配精细微点阵，亮色采用 `#F4F5F7` 温润云母纸底配 `#FFFFFF` 纯白实色浮岛；四周控件全部收敛为 `1px` 中性细边配顶沿微高光的建筑悬浮岛（顶部 `top: 10px` 悬浮 `38px` 高、`12px` 圆角三区胶囊岛：左上品牌归航+项目多标签岛、中央显式文字 `画布 | 资产` 双态分段胶囊、右上 `[搜索 · 导入 · 专注]` 与 `[✦ 积分 · 头像 · 发布与分享]` 双胶囊岛；左侧 `left: 12px` 垂直居中悬浮 `44px` 宽、`14px` 圆角纯图标导演工具坞，按钮 `34×34px` 隐藏嘈杂四字底标改为右侧即时悬浮标签与左侧 `2×12px` 影棚琥珀固定指示线，展开抽屉为 `left: 64px` 独立 `16px` 圆角面板；空白画布中央呈现 `620px` 宽 `16px` 圆角一体化「暗房场记台」，整合顶部琥珀点场记徽章、四轨横向 `52px` 创作工序卡与底部 Agent 剧本输入舱；左下视图缩放与底中画布主工具条统一为 `12px` 圆角建筑胶囊，双击/右键节点菜单统一为 `#16181F` / `#FFFFFF` 实色暗房面板，默认展开 `4×2` 八宫格高频节点：文本、图片、视频、音频、剧本、角色卡、手绘与批量创作表，其余节点与资源归入折叠区）。画布编辑器允许配置完整尺寸助手形象——当右侧 Agent 关闭或处于浮动窗口态时保持顶部三区悬浮胶囊，当 Agent 停靠右侧（`data-agent-docked="true"`）时顶部三岛自动合并为 `48px` 全宽实色建筑顶栏（去除内嵌浮岛套娃框，宽屏下将 `画布 | 资产` 严格居中于左侧画布舞台轴线），右侧面板以 `inset: 48px 0 0 auto`、`border-radius: 0` 与 `1px` 垂直细线构成无缝 T 字形分栏，顶置 `42px` 二级标题栏与 `14px` 圆角暗房输入舱；而在非画布的常规工作区与创作首页中，右下角浮动助手（`@web/src/components/canvas/canvas-agent-launcher.tsx`）高度严格封顶于 **`108px`** 并贴靠右下安全边距，严禁遮挡 `1240px` 主版心右侧的功能卡片或操作按钮。

## Elevation & Depth

通用面板以细边划分区域。首页输入台、精选工作流和侧栏选中项允许搭配轻微投影和顶沿内高光。

- **Level 0 · 舞台基底（Canvas Stage）** 桌面工作区亮色以 `#FAFAFB` 侧栏衬托 `#FFFFFF` 主舞台，暗色统一采用 `#0A0A0C` 并以 `1px` 垂直细线分隔；暗色创作首页顶部允许叠加无色克制暗房顶光洗墙（`~4.8%` 柔光向下自然衰减），不叠加外框或彩色光斑。
- **Level 1 · 静态工作面（Hairline Surface）**：`--user-surface` 搭配 `1px solid var(--user-border)`，默认 `box-shadow: none`。适用于工具微卡、表单面板与分栏模块。
- **Level 2 · 核心交互台与悬停微浮（Interactive Desk）** 输入舱亮色外壳用 `9.5%–14%` 深墨色顶浅底深勾边配顶沿内高光与三层宽幅桌面接触影（聚焦柔和加深）；暗色外壳顶沿白色高光抬升至 `24%`（聚焦 `30%`）并向下衰减至 `5.5%`，配深层贴地暗影与 `14%` 顶沿内高光。工作流实拍卡片与灵感画廊封面统一采用「正上方单向受光」逻辑：暗色工具卡叠加极微弱顶亮底暗表面梯度、顶沿 `1px` 细高光与悬停斜向柔光，电影主卡与画廊封面保留克制顶沿高光与轻微上下暗角收口，悬停时加深边框、上移 `1.5px` 并对实拍画面施加 `scale(1.03–1.035)` 柔缓推进。启用减少动态效果时停用位移、缩放与光效过渡。
- **Level 3 · 模态与浮层（Popover & Modal）**：下拉菜单、参数浮层、技能预览卡与 `AppModal` 采用实色表面、中性 `1px` 细边（或 `inset 0 0 0 1px` 内描边）与克制下沉阴影，分组间以 `1px` 细线清晰区隔，遮罩层保持低模糊度中性暗化。

## Shapes

圆角半径按容器尺度严格分级，禁止把胶囊圆角用于大面积卡片，也禁止内外圆角不对齐的嵌套：

- `none`（`0px`）用于移动端舞台、全屏画布编辑器、分栏分割容器与全屏沉浸预览。
- `sm`（`6px`）用于紧凑按钮、工具芯片与快捷键提示框。
- `md`（`8px`）用于标准按钮、输入框、选择框和侧栏菜单项。
- 常规分段控件、MCP 页签及 3D 操作选择采用 `10px` 外槽和 `7px` 选中块。普通小号分段控件为 `8px / 6px`，媒体清晰度档位按钮为 `6.5px`。暗色选中块保留顶沿 `1px` 内高光与轻微投影。
- `lg`（`12px`）用于无框作品封面、标准弹窗子块。
- `showcase`（`14px`）用于精选工作流主卡与工具卡；右侧工具卡内嵌 `128×72px` 实拍图采用同心 `8px` 圆角（`14px - 6px` 内边距）。
- `stage`（`14px`）用于精选工作流主卡与常规卡片圆角；桌面与移动端工作区舞台保持 `none`（`0px`）。积分中心抽屉仅在顶部两角使用 `20px` 圆角，左右及底边贴齐视口。
- `xl`（`16px`）：创作启动台核心输入容器与模态对话框外壳。
- `full`（`9999px`）限头像、开关、状态圆点、纯图标发送圆键与世界引擎视口内的点位和高度标记。专业工坊的文字按钮及常规选择框使用标准或紧凑圆角。

```yaml
rounded:
  none: 0px
  sm: 6px
  md: 8px
  segmented-track: 10px
  segmented-item: 7px
  media-tier: 6.5px
  lg: 12px
  showcase: 14px
  stage: 14px
  xl: 16px
  full: 9999px
```

## Motion & Micro-interaction

动效服务于空间方位感与即时响应，拒绝循环扫光、自动轮播与炫技弹跳：

- **快速精确反馈**：悬停、按下、页签切换与焦点环在 `140ms` 内完成，退出快于进入（`150ms` vs `220ms`）。
- **单一克制入场**：作品封面悬停仅做 `scale(1.025)` 柔缓推进（`240ms`），箭头图标做 `1.5px` 对角微移；严禁循环呼吸灯、漂浮贴纸与磁吸点阵干扰写作专注度。
- **无障碍动效兜底**：全局所有过渡与关键帧动画必须响应 `prefers-reduced-motion: reduce`，开启减少动态效果时立即关闭位移与缩放过渡并暂停预览视频自动播放。

```yaml
motion:
  state-change:
    duration: 140ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.2, 0, 0, 1)"
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.16, 1, 0.3, 1)"
  surface-exit:
    duration: 150ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.3, 0, 1, 1)"
```

## Voice & Content Strategy

文案风格定位为**沉稳、内行、直达创作动作的影视与视觉工作室语言**：

- **具体且可操作**：按钮与入口直接命名真实交付物（「短剧工坊」「电商影棚」「自由画布」「引用技能」「新建画布」），不使用空洞的「AI 智能赋能」「一键开启奇幻之旅」等口号。
- **零冗余副标题**：当标题已清晰表达功能时，省略解释性废话；微卡副标题严格限制在单行 `10-16` 字以内，说明核心工序（如「剧本拆镜、角色定妆与成片」「商品主图、详情与带货短片」）。
- **真实数字与状态**：积分消耗、图片张数、分辨率与任务状态使用精确可读的真实数值，未知或计算中状态诚实展示，绝不虚构装饰性百分比或假统计项。

## Components

核心组件令牌契约如下，所有前景色与背景色组合均满足 WCAG AA `>= 4.5:1` 对比度要求（主按钮与正文实际对比度 `>= 16.5:1`）：

- **统一选择框** `UnifiedSelect` 默认 `appearance="field"`，使用 `8px` 圆角和中性细边。常规高 `34px`，`small` 或 `sm` 高 `28px`，宽度由所在工具栏决定。柔和无边底显式使用 `soft`，仅指定的胶囊场景使用 `pill`。世界引擎浮动顶栏选择框宽 `92px`。
- **媒体参数和思考档位** 图像和视频参数分组线以上留出 `8px`，比例按钮最小高度 `44px`，图文间距 `4px`。3D 面板共用分组标题与开关行，超过四种操作时使用选择框。文本工具栏使用 `TextThinkingControl`，只对已声明能力的模型展示有效档位。
- **工作区外壳（`workspace-stage` / `sidebar-nav-item`）** 桌面与移动端舞台均保持全屏无圆角（`none`），桌面端由侧栏右侧 `1px solid var(--user-border)` 细线无缝分隔。侧栏导航高 `34px`。导航与历史的当前项统一用无边框、无投影的轻柔中性填充（亮色 `rgba(24, 24, 27, 0.055)`、暗色 `rgba(255, 255, 255, 0.08)`）`8px` 圆角选中行，去掉左侧琥珀竖线。当前导航图标与文字均用 `--user-ink`，当前历史标题用相同墨色和 `500` 字重。
- **创作输入台（`composer-desk` / `hero-headline`）** 首页与聊天态共用 `16px` 圆角实色输入舱。首页输入台使用 `--user-surface-raised`，亮色为 `#FFFFFF`，暗色为 `#141417`。外覆纯 CSS 合成层 `conic-gradient` 连续流转细边（`HoverBorderGradient`，无 JS 定时器、窗口切出悬停锁死或鼠标跟随聚光阴影），消除内外双层边框叠床架屋；无附件时首页与聊天态写作区左侧统一展示 `56x66px` 竖向虚线微底「+ 参考内容」入口卡，有附件时顶部展示紧凑横滑参考胶片条，底部一体化工具栏左排模式、自适应紧凑模型与参数控件，右侧收纳辅助工具与圆形发送钮。
- **创作对话流、暗房生成态与情境错误恢复卡（`@web/src/pages/create/creation-workspace-messages.tsx`）**：文本流式输出针对中文自动切换字符级平滑渐现（`sep="char"`）与 `2px` 呼吸竖线光标，思考过程采用 `affectUI` 风格紧凑微光胶囊与 `2px` 极简左竖线折叠轨（流式结束即平滑收起，无延迟跳变），回答完成后底部浮现安静的 `复制 / 重新生成` 动作栏；图片与视频结果去除「你的图像已创建」等冗余套话，多图支持单张悬停浮现半透明工具条（`用作参考图 N` + 单张下载），底栏提供 `28px` `1px` 细边操作胶囊；生成中占位卡摒弃科技蓝，采用实色暗房微点阵底面、克制微光标题、暖琥珀状态呼吸点与高对比三段式工序条（`排队 / 生成 / 保存`）；生成失败卡采用 `1px` 实色细边表面配 `34x34px` 语义图标盒，精准透传素材或画布上限原因并提供一键跳转清理或充值恢复入口。
- **精选工作流实拍 Bento 矩阵（`showcase-tool-card`）** 左侧 `412×180px` 满幅电影实拍主卡（`14px` 圆角、左下柔暗渐变压白字、右下 `< >` 手动双帧切换）搭配右侧 `2×2` 等高 `84px`、`14px` 圆角纯净实色卡片（内边距 `6px 14px 6px 6px`），与 `1240px` 版心对齐。每张右侧卡片左侧内嵌 `128×72px`、`8px` 同心圆角 `16:9` 实拍图（解析与复刻采用 `2px` 缝隙双联实拍对比），右侧文字区垂直居中紧凑排布（标题 `14px` `600` + `4px` 间距 + 单行 `12px` 副标题），悬停轻抬 `1.5px` 并柔缓推镜 `1.035`，完整响应 `prefers-reduced-motion: reduce`。
- **灵感封面占位** 缺少封面或加载失败时，在原画幅内显示间距 `14px` 的中性微点阵。图标与 `11px` 提示文字垂直居中、间隔 `6px`，文案分别说明无封面或加载失败。
- **推荐技能条与线框参数/预览浮层（`skill-pill` / `status-micro-badge`）** 推荐技能胶囊用 `3.5%` 中性底色和 `4.5%` 细边，悬停时提亮。保留右侧 `52px` 渐隐，技能条下方与精选工作流间隔 `26px`。创作台、电商检查器与画布图像/视频/音频参数浮层（画布统一 `340px` 宽、`min(560px, calc(100dvh - 56px))` 防裁切视口高度与独立亮暗主题变量作用域）共享同一套媒体参数控件体系：统一采用「左标题 + 右侧 `tabular-nums` 当前值」头部与 `1px` 分组细线，「自动尺寸」独占首行通栏使标准宽高比严整排布为对称 `4x2` 网格，画幅图标采用 `1.25px` 相机取景器线框，质量、清晰度、生成张数（配内联 `− / +` 步进胶囊）、音频模式/语速及视频枚举时长共享 `affectUI` 风格 `3px` 内边距凹槽分段托盘，连续视频时长采用 `4px` 纤细圆角滑轨配内凹数值步进框，输出开关采用无底盒单列全宽对齐行。
- **暗房导演画布悬浮岛与场记台（`canvas-topbar-island` / `canvas-workspace-rail` / `canvas-entry-slate`）**：画布浮岛统一使用实色表面（亮色 `#FFFFFF` / `#E4E4E7` 描边，暗色 `#16181F` / `rgba(255, 255, 255, 0.09)` 描边与 `inset 0 1px 0 rgba(255, 255, 255, 0.06)` 顶沿高光），移除搜索与导入按钮的旧版青蓝荧光色；左侧 `56px` 图文直显导演工具坞常驻展示图标与双字工序短名（保留完整 `aria-label` 与键盘焦点，收起态不遮挡打开的节点输入面板，展开抽屉时主动抬升层级），顶部整理/分区/引用提示胶囊统一避让至顶栏浮岛下方安全区，左下视图缩放胶囊专注视图/整理/连线/缩放控制（不重复底中主工具坞的选择与抓手模式切换），与双击/连线创建菜单共享同一暗房建筑圆角与层次语汇。
- **积分中心（`@web/src/components/layout/workspace-wallet-modal.tsx`）** 底部抽屉宽 `100vw`，左、右和底边贴齐视口，顶部留 `clamp(32px, 5dvh, 48px)`。仅可点击顶部遮罩或按 Esc 关闭，抽屉内省去返回按钮、Esc 键帽和关闭图标。暗色模式下遮罩用 `rgba(3, 4, 7, 0.74)` 与 `6px` 背景模糊，抽屉底色为 `#12151B`，边线和顶部内高光分别为 12% 和 8% 不透明度的白色。
- **积分中心导航、购买与账单列表** `52px` 吸顶栏与内容区共用最大宽度 `1420px`、左右边距 `clamp(16px, 2.2vw, 32px)` 的居中宽版版心。左侧切换视图，右侧两格均高 `30px`。可用积分最多显示两位小数，浮层展示六位小数精度的余额与冻结明细；顶栏存储格显示已用和总容量。「积分充值」与「存储扩容」统一采用同构套餐网格（省去独立底部存储进度块，仅在超限或只读时显示内联提醒），分类旁按当前类别展示单行权益提示。支付方式保持行内平铺按钮（`affectUI` `ToggleGroup (Clean)` `variant="buttons"`，不使用下拉框），在桌面与移动端均保持紧凑水平胶囊与 `16px` 无底盒品牌图标。「我的订单」「充值记录」「消耗明细」统一收纳进 `1px` 细边圆角账本表面（含紧凑说明与总数徽章、列头、语义图标/状态胶囊/模型微签、空态及底部分页），卡密兑换居中单列排布。
- **套餐卡片（`@web/src/components/layout/workspace-wallet-topup.tsx`）** 桌面网格采用 `subgrid` 对齐四段内容（头部、价格权益、卖点清单、底部转化区），同排购买按钮底部齐平。支持 `standard`（标准简约，高优惠档位自动强化顶沿色带与描边）、`popular`（主推优选，琥珀古铜）、`flash`（限时特惠，绯红珊瑚）、`vip`（尊享黑金，亮暗统一曜石香槟金）四档卡面风格；自定义角标与「推荐」徽章并排不覆盖。移除总积分旁的四角星图标；赠送比例以独立 `多送 +XX%` 胶囊展示（不再使用括号备注），折算单价胶囊默认关闭并支持按商品开启。底部按策略展示紧迫感提示、实时倒计时胶囊（`timed`）或剩余库存进度条（`inventory`，剩余 `<= 20%` 转警示色）。
- **工作区吸顶页头、无框封面画廊卡与双栏发布弹窗（`studio-command-bar` / `frameless-media-card` / `inspiration-editor-modal`）** 通栏吸顶页头最小高度为 `56px`，底线厚 `1px`。画布、短剧、素材与电商最近商品卡片统一采用无外框封面优先结构（`12px` 媒体圆角 + `1px` 细边 + 裸排双行信息）；短剧制作台（`@web/src/pages/projects/detail.tsx`、`@web/src/pages/projects/create.tsx`）新建导入台共享 `920px` 对齐版心与无框套框一体化文本输入舱，顶栏保证模型选择器完整可读，分集筛选收拢为单行胶片槽，总览指标与参数合并为 `1px` 细线账本，剧本空梗概自动折叠为单行摘要、对白采用 `1px` 竖线场记排版，资产库提供单行复合工具条与空态快捷入口、分集资产核查收敛为 `1240px` 居中段落卡片，导演台、流水线、配音间与成片初始台统一为中性深墨选中态与充足呼吸内边距；发布与编辑灵感作品弹窗（`@web/src/pages/inspirations/inspiration-editor-modal.tsx`）采用 `840px` 双栏紧凑工作舱——`48px` 顶栏内联标题与三态作品类型分段胶囊（图片作品 / 视频短片 / 画布模板），左栏承载单层虚线边框大画幅上传/画布快照舞台（`0.94fr`，去除套娃外框，视频封面采用 `96×60px` `16:10` 预览框与 `2×2` 等宽操作网格），右栏承载统一 `8px` 圆角 `1px` 中性细边的标题、分类标签、创作提示词表单与内聚参考素材卡（类型下拉框与移除按钮置于卡片顶栏，不与 `62×62px` 缩略图重叠，滚动区采用纤细主题滚动条，`<= 720px` 自动单列折行）。
- **全局 Agent 创作助手实色浮窗、内聚技能商店与情境输入舱（`@web/src/components/canvas/canvas-cloud-agent-panel.tsx`、`@web/src/components/canvas/canvas-agent-skill-library-modal.tsx`）**：浮动面板（`data-agent-placement="floating"`）、空画布胶囊入口与右下角角色名牌胶囊统一采用 `100%` 不透明实色表面（`--agent-material-solid`，彻底禁用 `backdrop-filter` 毛玻璃，杜绝底层深色按钮或上传框透出模糊伪影），浮动圆角收敛为 `18px` 建筑尺度配 `1px` 细边（停靠态保持 `0px` 圆角与 `1px` 垂直分割线）；移除左上双 L 角标与右下斜向箭头装饰图标，改为四边/四角隐形缩放热区（保留 `:focus-visible` 焦点环），顶栏统一为 `44px`（停靠态 `42px`）带 `1px` 底部分割线的左对齐头部；非画布工作区与短剧页采用紧凑角色徽章、当前工序能力说明与 `1px` 细边图标动作卡构成的情境欢迎台；底部输入舱将高度拖拽条收敛为悬停/聚焦显现的静默细线，工具栏统一为 `28px` 高、`8px` 圆角的单色控件（去除权限触发器彩色底纹）并以 `1px` 顶线独立承托底部连接器托盘，状态摘要卡与操作确认卡全面收敛为单色细边与墨色主行动钮。技能商店弹窗采用 `18px` 圆角、`1px` 实色细边建筑外壳与 `50px` 内聚底线顶栏，将「已固定计数胶囊」与 `affectUI` 风格 `1px` 实体键帽关闭钮（`<kbd>ESC</kbd> + ×`）同排收纳于弹窗头部右侧（彻底消除漂浮在遮罩外左上角的外部关闭钮），配 `204px` 浅灰侧栏、`34px` `1px` 搜索框与单色 `1px` 细边推荐组合胶囊。
- **全站分段式思考强度滑块（`@web/src/components/thinking-level-slider.tsx`）**：彻底移除旧版 `<canvas>` 星空粒子动画与蓝紫渐变胶囊条，借鉴 `affectUI` 分段托盘（`SegmentedControl`）重构为 `32px` 高、`9px` 外圆角、`3px` 内嵌边距的单色凹槽轨道与 `6.5px` 圆角平滑滑动浮起滑块（保留原生 `<input type="range" step="any">` 无级拖拽、单点直达与键盘方向键/首尾键无障碍契约，仅在激活「极限」档位时点缀一枚 `4px` 克制暖琥珀圆点 `#D97706` / `#F59E0B`），统一复用于 Agent 输入栏结构化推理强度浮层（含标题、当前档位微签与单行说明）、Agent 设置面板与创作台 `TextSettingsMenu` 文本参数菜单。

```yaml
components:
  workspace-stage:
    backgroundColor: "{colors.background}"
    textColor: "{colors.on-background}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
  hero-headline:
    backgroundColor: "{colors.surface-container-low}"
    textColor: "{colors.on-surface}"
    typography: "{typography.headline-display}"
    rounded: "{rounded.none}"
  page-header-title:
    backgroundColor: "{colors.background}"
    textColor: "{colors.on-background}"
    typography: "{typography.headline-lg}"
    rounded: "{rounded.none}"
  sidebar-nav-active:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    height: 34px
    padding: 10px
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    height: 36px
    padding: 14px
  button-primary-dark:
    backgroundColor: "{colors.inverse-on-surface}"
    textColor: "{colors.inverse-surface}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    height: 36px
    padding: 14px
  composer-desk:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-lg}"
    rounded: "{rounded.xl}"
    padding: 18px
  showcase-tool-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.showcase-title}"
    rounded: "{rounded.showcase}"
    padding: 12px
  showcase-tool-subtitle:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.secondary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
  skill-pill:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    rounded: "{rounded.full}"
    height: 32px
    padding: 12px
  gallery-filter-tab:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.secondary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 28px
    padding: 10px
  status-micro-badge:
    backgroundColor: "{colors.tertiary}"
    textColor: "{colors.on-tertiary}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
    height: 20px
    padding: 6px
  alert-danger:
    backgroundColor: "{colors.error}"
    textColor: "{colors.on-error}"
    typography: "{typography.label-md}"
    rounded: "{rounded.md}"
    padding: 12px
```

## Do's and Don'ts

### Do's（必须遵循）

- **让真实作品画面说话**：优先使用真实剧照、影视分镜、商品摄影与用户作品封面建立视觉张力，UI 框架始终保持安静克制的中性灰白与深曜石黑。
- **去除多余包裹框（De-box Everything）**：目录页头、视频封面与筛选栏优先直接落在页面基底上；工作台分栏优先使用 `1px` 细分割线（`--user-border`）而非大卡片套小卡片。
- **保持明暗双主题与键盘焦点完整**：每一处表面、边框、悬停态与文字对比度必须在 Light 与 Dark 下同步成立，所有可交互元素保留清晰的 `:focus-visible` 焦点环。
- **严守版心对齐与首屏折叠预算**：同页相邻主模块必须共享明确的左右对齐边线（如首页 `840px` 启动台 + `1240px` 精选工作流），禁止出现三个以上递增宽度的金字塔错位；1080p 首屏必须保持紧凑呼吸感，不让空洞容器占满视口。
- **严守浮动挂件安全边界**：右下角浮动助手在非画布工作区必须保持紧凑尺寸（`<= 108px`）并退守视口边角，绝不遮挡主版心卡片与交互按钮。

### Don'ts（严格禁止）

- **禁止 AI 模板套路色与光污染**：严禁蓝紫荧光渐变（`#6366F1 -> #A855F7`）、严禁标题渐变裁切字、严禁左蓝右粉背景光球（`studioAurora`）、严禁无意义的背景磁吸点阵干扰核心创作区。
- **控制卡片底色与角标** 创作台、侧栏和常规工具区的并排卡片统一保持纯净中性实色基底。套餐卡仅允许克制的四档主题色带与实色/微梯度卡面，禁止径向发光光斑、流光描边和跟随指针的聚光效果。顶部运营公告横幅沿用后台活动配色。
- **禁止拟物小把戏与歪斜装饰**：严禁 `-4deg` 歪斜旋转的拍立得虚线叠卡、漂浮贴纸、循环流光扫光或无业务意义的眉标大写英文装饰。
- **禁止控件拉伸断裂与满屏碎橙色噪点**：自适应下拉触发器的文字与箭头必须紧凑贴合（`4px-6px`），禁止固定宽 `space-between` 造成大段空白断裂；禁止给常规工具下拉或未选中的技能胶囊图标常驻涂抹琥珀/橙色。
