import { useSkillLibraryAccess } from "@/lib/skill-access";
import { Activity, ArrowUpRight, Clapperboard, Compass, HardDrive, Layers3, Orbit, SlidersHorizontal, Sparkles, WandSparkles, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import lumiAvatarUrl from "@/assets/lumi-avatar.webp?no-inline";
import { agentCopy, type CanvasAppearance } from "@/lib/canvas/agent-appearance";
import { dramaAgentShortcuts } from "@/lib/agent-page-context";

/** 已安装技能少于这个数时，欢迎页主动提示按行业安装推荐技能。 */
const RECOMMEND_SKILLS_BELOW = 3;

type AgentWelcomeShortcut = {
    icon: LucideIcon;
    label: string;
    hint: string;
    prompt: string;
};

const DRAMA_SHORTCUT_ICONS: readonly LucideIcon[] = [Activity, SlidersHorizontal, Sparkles, HardDrive];

function resolveWorkspaceWelcome(pageLabel: string): { description: string; shortcuts: AgentWelcomeShortcut[] } {
    if (pageLabel === "解析与复刻") {
        return {
            description: "从「专业来源」加入已保存的档案，再打开「专业制作」确认目标和预算。未保存的页面内容不会随对话发送。",
            shortcuts: [
                { icon: Clapperboard, label: "核对原片分镜", hint: "查看镜号、切点和关键帧", prompt: "请核对本轮已选复刻档案的时间轴和分析模式。缺少证据时告诉我需要准备什么，先不要新建任务。" },
                { icon: Layers3, label: "对照两段视频", hint: "仅对照镜头数和时长", prompt: "按加入顺序把两个完整视频档案作为原片和成片。先核对两份来源，再准备双片分析，等我批准。只报告实际测得的镜头数和时长差异。" },
                { icon: WandSparkles, label: "识别图片文字", hint: "离线读取，改价前先核对预览", prompt: "请对本轮所选图片档案做离线文字识别，列出可编辑行。修改前先问我新文字，给我看预览回读，等我确认再另存。" },
            ],
        };
    }
    if (pageLabel === "电商创作" || pageLabel === "商品图片工具" || pageLabel === "商品视频") {
        return {
            description: "围绕当前商品策划主图场景、推敲光影卖点，或转入自由画布继续多节点延展。",
            shortcuts: [
                {
                    icon: WandSparkles,
                    label: "策划商品视觉方案",
                    hint: "按品类梳理场景、光线与构图方向",
                    prompt: `我在${pageLabel}。请先询问我的商品品类与投放平台，帮我梳理主图与视觉呈现方案，先不要直接生成。`,
                },
                {
                    icon: Compass,
                    label: "了解当前影棚工序",
                    hint: "素材上传、方案审阅与批量出片路径",
                    prompt: `我在${pageLabel}。请解释这个页面能做什么，我的账号可以从这里继续做什么？`,
                },
                {
                    icon: Layers3,
                    label: "创建并进入自由画布",
                    hint: "在无限画布中组合多节点精修",
                    prompt: "帮我创建一个新的个人画布并进入，先和我确认名称。",
                },
            ],
        };
    }
    if (pageLabel === "短剧作品" || pageLabel === "新建短剧") {
        return {
            description: "协助导入小说或分镜表、核对各集制作卡点，或调优模型与审阅参数。",
            shortcuts: [
                {
                    icon: Clapperboard,
                    label: "梳理短剧分集构想",
                    hint: "讨论题材、单集节奏与角色设定",
                    prompt: `我在${pageLabel}。请先询问我的短剧题材与单集时长，帮我梳理开篇钩子与分集结构。`,
                },
                {
                    icon: Compass,
                    label: "了解短剧制作流程",
                    hint: "从剧本拆镜、定妆到配音成片",
                    prompt: `我在${pageLabel}。请解释这个页面能做什么，我的账号可以从这里继续做什么？`,
                },
                {
                    icon: Layers3,
                    label: "创建并进入自由画布",
                    hint: "在个人工作区推演概念视觉",
                    prompt: "帮我创建一个新的个人画布并进入，先和我确认名称。",
                },
            ],
        };
    }
    if (pageLabel === "模型渠道") {
        return {
            description: "查看系统供应商与密钥分组，检查渠道并发上限、启停状态与模型路由。",
            shortcuts: [
                {
                    icon: SlidersHorizontal,
                    label: "配置模型渠道",
                    hint: "查看渠道并发和启停状态",
                    prompt: "查一下当前的系统渠道和并发设置，我想调整一个分组。",
                },
                {
                    icon: Compass,
                    label: "了解渠道分组规则",
                    hint: "解读供应商接入与优先级配置",
                    prompt: `我在${pageLabel}。请解释这个页面能做什么，我的账号可以从这里继续做什么？`,
                },
            ],
        };
    }
    if (pageLabel === "存储设置") {
        return {
            description: "核对站点资源访问地址与对象存储配置，排查参考图与生成产物的可达性。",
            shortcuts: [
                {
                    icon: HardDrive,
                    label: "检查素材访问地址",
                    hint: "区分本机配置与公网可达性",
                    prompt: "帮我排查参考素材的访问地址配置。",
                },
                {
                    icon: Compass,
                    label: "了解存储配置项",
                    hint: "本地存储与对象存储字段说明",
                    prompt: `我在${pageLabel}。请解释这个页面能做什么，我的账号可以从这里继续做什么？`,
                },
            ],
        };
    }
    return {
        description: "可解读当前页面操作路径、协助梳理创作方案，或随时新建自由画布展开推演。",
        shortcuts: [
            {
                icon: Compass,
                label: "了解当前页面用法",
                hint: "查看核心操作路径与可用能力",
                prompt: `我在${pageLabel}。请解释这个页面能做什么，我的账号可以从这里继续做什么？`,
            },
            {
                icon: WandSparkles,
                label: "梳理下一步创作方向",
                hint: "先对齐画面风格与执行步骤",
                prompt: "我想开始一项新的视觉创作，请先询问我的题材、画幅与风格偏好，不要直接生成。",
            },
            {
                icon: Layers3,
                label: "创建并进入画布",
                hint: "使用个人工作区展开节点协作",
                prompt: "帮我创建一个新的个人画布并进入，先和我确认名称。",
            },
        ],
    };
}

type AgentWelcomeProps = {
    appearance: CanvasAppearance;
    dramaPageLabel?: string;
    workspacePageLabel?: string;
    /** null 表示当前不在画布中。 */
    nodeCount: number | null;
    /** null 表示技能库还没读到。 */
    installedSkillCount?: number | null;
    onChooseSkill: () => void;
    onOpenSkillRecommendations?: () => void;
    onDraftPrompt: (prompt: string) => void;
};

export function AgentWelcome({ appearance, dramaPageLabel, workspacePageLabel, nodeCount, installedSkillCount = null, onChooseSkill, onOpenSkillRecommendations, onDraftPrompt }: AgentWelcomeProps) {
    const { t } = useTranslation();
    const canUseSkills = useSkillLibraryAccess();
    const suggestRecommendations = canUseSkills && Boolean(onOpenSkillRecommendations) && installedSkillCount !== null && installedSkillCount < RECOMMEND_SKILLS_BELOW;
    if (dramaPageLabel || workspacePageLabel) {
        const workspaceWelcome = workspacePageLabel ? resolveWorkspaceWelcome(workspacePageLabel) : null;
        const shortcuts: AgentWelcomeShortcut[] = dramaPageLabel
            ? dramaAgentShortcuts.map((shortcut, index) => ({
                  ...shortcut,
                  icon: DRAMA_SHORTCUT_ICONS[index % DRAMA_SHORTCUT_ICONS.length],
              }))
            : workspaceWelcome!.shortcuts;
        return (
            <section className="agent-welcome is-contextual" aria-label={dramaPageLabel ? "短剧制作助手" : "页面助手"}>
                <div className="agent-welcome-intro">
                    <span className="agent-welcome-badge" aria-hidden="true">
                        <img className="agent-welcome-avatar" src={lumiAvatarUrl} width={36} height={36} alt="" decoding="async" draggable={false} />
                    </span>
                    <h2>{dramaPageLabel || workspacePageLabel}</h2>
                    <p>{dramaPageLabel ? "可以直接说「打开第 2 集剧本」或「把同时生成数改成 2」。" : workspaceWelcome?.description}</p>
                </div>
                <div className="agent-welcome-actions">
                    {shortcuts.map((shortcut) => {
                        const Icon = shortcut.icon;
                        return (
                            <button type="button" key={shortcut.label} onClick={() => onDraftPrompt(shortcut.prompt)}>
                                <span className="agent-welcome-action-icon" aria-hidden="true">
                                    <Icon />
                                </span>
                                <span>
                                    <strong>{shortcut.label}</strong>
                                    <small>{shortcut.hint}</small>
                                </span>
                                <ArrowUpRight className="agent-welcome-arrow" aria-hidden="true" />
                            </button>
                        );
                    })}
                </div>
            </section>
        );
    }
    return (
        <section className="agent-welcome" aria-label={t("canvasA.welcome.label")}>
            <div className="agent-welcome-intro">
                <span className="agent-welcome-badge" aria-hidden="true">
                    <img className="agent-welcome-avatar" src={lumiAvatarUrl} width={38} height={38} alt="" aria-hidden="true" decoding="async" draggable={false} />
                </span>
                <h2>{agentCopy(appearance.welcomeTitle, appearance.agentName)}</h2>
                <p>{agentCopy(appearance.welcomeDescription, appearance.agentName)}</p>
            </div>
            <div className="agent-welcome-actions">
                {suggestRecommendations ? (
                    <button type="button" onClick={onOpenSkillRecommendations}>
                        <span className="agent-welcome-action-icon" aria-hidden="true">
                            <Sparkles aria-hidden="true" />
                        </span>
                        <span>
                            <strong>{t("canvasA.welcome.recommendTitle")}</strong>
                            <small>{installedSkillCount ? t("canvasA.welcome.recommendInstalled", { count: installedSkillCount }) : t("canvasA.welcome.recommendHint")}</small>
                        </span>
                        <ArrowUpRight className="agent-welcome-arrow" aria-hidden="true" />
                    </button>
                ) : null}
                {canUseSkills && (
                    <button type="button" onClick={onChooseSkill}>
                        <span className="agent-welcome-action-icon" aria-hidden="true">
                            <Orbit aria-hidden="true" />
                        </span>
                        <span>
                            <strong>{t("canvasA.welcome.chooseSkillTitle")}</strong>
                            <small>{t("canvasA.welcome.chooseSkillHint")}</small>
                        </span>
                        <ArrowUpRight className="agent-welcome-arrow" aria-hidden="true" />
                    </button>
                )}
                <button type="button" onClick={() => onDraftPrompt("我想创作一段短片，请先和我一起梳理故事方向。先询问我的想法，不要直接生成。")}>
                    <span className="agent-welcome-action-icon" aria-hidden="true">
                        <Clapperboard aria-hidden="true" />
                    </span>
                    <span>
                        <strong>{t("canvasA.welcome.storyTitle")}</strong>
                        <small>{t("canvasA.welcome.storyHint")}</small>
                    </span>
                    <ArrowUpRight className="agent-welcome-arrow" aria-hidden="true" />
                </button>
                <button type="button" disabled={!nodeCount} onClick={() => onDraftPrompt("请先阅读当前画布，梳理素材与节点之间的关系，给出接下来的创作建议。先不要修改节点或提交生成任务。")}>
                    <span className="agent-welcome-action-icon" aria-hidden="true">
                        <Layers3 aria-hidden="true" />
                    </span>
                    <span>
                        <strong>{t("canvasA.welcome.reviewTitle")}</strong>
                        <small>{nodeCount === null ? t("canvasA.welcome.reviewNoCanvas") : nodeCount > 0 ? t("canvasA.welcome.reviewNodes", { count: nodeCount }) : t("canvasA.welcome.reviewEmpty")}</small>
                    </span>
                    <ArrowUpRight className="agent-welcome-arrow" aria-hidden="true" />
                </button>
            </div>
            <p className="agent-welcome-footnote">{t("canvasA.welcome.footnote")}</p>
        </section>
    );
}
