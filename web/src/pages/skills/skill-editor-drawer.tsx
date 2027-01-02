import { App, Button, Form, Input, InputNumber } from "antd";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Select } from "@/components/ui/base/select";
import { Switch } from "@/components/ui/base/switch";
import { CreditStar } from "@/components/ui/credit-star";
import { TextThinkingControl } from "@/components/text-thinking-control";
import { Lock, Minus, Plus, Save, PenLine } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { fallbackSkillCategories } from "@/pages/skills/skill-catalog";
import { generateSkillDraft, skillDraftConfig, skillDraftPreview } from "@/lib/canvas/skill-drafting";
import type { ThinkingRequest } from "@/lib/text-thinking";
import { navigateToSettings } from "@/lib/settings-navigation";
import { useSkillAdministrationAccess } from "@/lib/skill-access";
import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import type { AdminSkillInfoInput, AdminSkillPresentation } from "@/services/api/admin-skills";
import { createSkill, isSkillPaid, skillPriceMicrocredits, updateSkill, type Skill, type SkillMutationInput, type SkillShowcaseMedia } from "@/services/api/skills";

type SkillPricingMode = "free" | "paid";

type SkillFormValues = Omit<SkillMutationInput, "isPrivate" | "isPaid" | "priceMicrocredits"> &
    AdminSkillPresentation & {
        is_public: boolean;
        pricingMode: SkillPricingMode;
        priceCredits?: number;
    };

const QUICK_PRICE_PRESETS = [99, 199, 299, 599] as const;
const MICROCREDITS_PER_CREDIT = 1_000_000;

export type SkillInfoInput = AdminSkillInfoInput;

const initialCountFields = [
    { name: "initialAddedCount", label: "初始加入人数" },
    { name: "initialLikeCount", label: "初始收藏人数" },
    { name: "initialPurchaseCount", label: "初始购买人数" },
] as const;

const HTTP_URL_PATTERN = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;

/**
 * 后台模式通过管理员接口保存基本信息、展示设置、公开状态和定价。
 * 正文与附属文件统一在技能工作台修改。
 */
export function SkillEditorDrawer({
    open,
    skill,
    onClose,
    onSaved,
    admin,
}: {
    open: boolean;
    skill: (Skill & AdminSkillPresentation) | null;
    onClose: () => void;
    onSaved: (skill: Skill) => void;
    admin?: { save: (skillId: string, input: SkillInfoInput) => Promise<{ skill: Skill }> };
}) {
    const { message, modal } = App.useApp();
    const [form] = Form.useForm<SkillFormValues>();
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [draftIdea, setDraftIdea] = useState("");
    const [drafting, setDrafting] = useState(false);
    const [draftPreview, setDraftPreview] = useState("");
    const [thinkingLevel, setThinkingLevel] = useState<ThinkingRequest>();
    const draftController = useRef<AbortController | null>(null);
    const effectiveConfig = useEffectiveConfig();
    const draftConfig = useMemo(() => skillDraftConfig(effectiveConfig), [effectiveConfig]);
    const canAdminister = useSkillAdministrationAccess();
    const canEditPricing = Boolean(admin) || canAdminister;
    const pricingMode = Form.useWatch("pricingMode", form) ?? "free";
    const isPackageSkill = Boolean(skill && skill.sourceType !== "markdown" && skill.sourceType !== "builtin" && skill.sourceType !== "");
    const infoOnly = Boolean(admin);
    const initialMarkdownUrl = skill?.markdownUrl || skill?.sourceUrl || "";
    // 内置技能的 markdownUrl 是包内相对路径；后台未改动时原样保留，不按外链校验。
    const markdownUrlRules = admin
        ? [{ validator: (_: unknown, value?: string) => (!value || value === initialMarkdownUrl || HTTP_URL_PATTERN.test(value) ? Promise.resolve() : Promise.reject(new Error("请输入有效的 HTTP(S) 链接"))) }]
        : [{ type: "url" as const, message: "请输入有效的 HTTP(S) 链接" }];

    useEffect(() => setThinkingLevel(undefined), [draftConfig.model]);
    useEffect(() => {
        setDrafting(false);
        setDraftPreview("");
        return () => draftController.current?.abort();
    }, [open, skill?.skillId]);

    useEffect(() => {
        if (!open) return;
        const paid = isSkillPaid(skill);
        const initialPriceCredits = paid ? Number((skillPriceMicrocredits(skill) / MICROCREDITS_PER_CREDIT).toFixed(2)) : 299;
        form.setFieldsValue({
            skillName: skill?.skillName || "",
            description: skill?.description || "",
            instruction: skill?.instruction || "",
            tag: skill?.tag || "creative",
            is_public: skill ? !skill.isPrivate : false,
            customAuthorName: skill?.customAuthorName ?? "",
            initialAddedCount: skill?.initialAddedCount ?? 0,
            initialLikeCount: skill?.initialLikeCount ?? 0,
            initialPurchaseCount: skill?.initialPurchaseCount ?? 0,
            pricingMode: paid ? "paid" : "free",
            priceCredits: initialPriceCredits > 0 ? initialPriceCredits : 299,
            markdownUrl: skill?.markdownUrl || skill?.sourceUrl || "",
            showcaseMedia: skill?.showcaseMedia || [],
            extraInfo: skill?.extraInfo || "",
        });
        setDirty(false);
    }, [form, open, skill]);

    const requestClose = () => {
        if (!dirty) {
            onClose();
            return;
        }
        modal.confirm({ title: "放弃未保存的修改？", content: "当前填写内容不会保留。", okText: "放弃修改", okButtonProps: { danger: true }, cancelText: "继续编辑", onOk: onClose });
    };

    const submit = async (values: SkillFormValues) => {
        if (admin && skill && !skill.isPrivate && !values.is_public) {
            const confirmed = await modal.confirm({
                title: "将技能改为私有？",
                content: "技能将从广场隐藏，仅作者能在前台使用。已购买或获赠的用户也将暂时无法使用，恢复公开后原有权益继续有效。",
                okText: "确认改为私有",
                cancelText: "取消",
            });
            if (!confirmed) return;
        }
        setSaving(true);
        try {
            const paid = canEditPricing && values.pricingMode === "paid";
            const priceMicrocredits = paid ? Math.max(MICROCREDITS_PER_CREDIT, Math.round((Number(values.priceCredits) || 0) * MICROCREDITS_PER_CREDIT)) : 0;
            const input: SkillMutationInput = {
                skillName: values.skillName,
                description: values.description,
                instruction: values.instruction || "",
                tag: values.tag,
                isPrivate: !values.is_public,
                markdownUrl: values.markdownUrl || "",
                showcaseMedia: (values.showcaseMedia || []).map((item) => ({ ...item, showcaseUri: item.showcaseUri || "" })),
                extraInfo: values.extraInfo || "",
                ...(canEditPricing ? { isPaid: paid, priceMicrocredits } : {}),
            };
            const result =
                admin && skill
                    ? await admin.save(skill.skillId, {
                          skillName: input.skillName,
                          description: input.description,
                          tag: input.tag,
                          markdownUrl: input.markdownUrl,
                          showcaseMedia: input.showcaseMedia,
                          extraInfo: input.extraInfo,
                          isPrivate: input.isPrivate,
                          customAuthorName: values.customAuthorName?.trim() ?? "",
                          initialAddedCount: values.initialAddedCount,
                          initialLikeCount: values.initialLikeCount,
                          initialPurchaseCount: values.initialPurchaseCount,
                          isPaid: paid,
                          priceMicrocredits,
                      })
                    : skill
                      ? await updateSkill(skill.skillId, input)
                      : await createSkill(input);
            setDirty(false);
            message.success(skill ? "技能已更新" : "技能已创建");
            onSaved(result.skill);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "技能保存失败");
        } finally {
            setSaving(false);
        }
    };

    const draftFromIdea = async () => {
        const idea = draftIdea.trim();
        if (!idea) {
            message.warning("请先描述你想沉淀的技能");
            return;
        }
        if (!useConfigStore.getState().isAiConfigReady(draftConfig, draftConfig.model)) {
            message.info("尚未配置可用的文本模型，请先到设置页配置");
            navigateToSettings({ section: "models", continueCreation: true });
            return;
        }
        const controller = new AbortController();
        draftController.current = controller;
        setDrafting(true);
        try {
            const draft = await generateSkillDraft(idea, effectiveConfig, controller.signal, {
                thinkingLevel,
                onTextDelta: (text) => {
                    if (!controller.signal.aborted) setDraftPreview(skillDraftPreview(text));
                },
            });
            if (controller.signal.aborted) return;
            form.setFieldsValue({
                skillName: draft.skillName || "",
                description: draft.description || "",
                instruction: draft.instruction || "",
                ...(draft.tag ? { tag: draft.tag } : {}),
            });
            setDirty(true);
            message.success("草稿已生成，请检查并调整后保存");
        } catch (error) {
            if (!controller.signal.aborted) message.error(error instanceof Error ? `起草失败：${error.message}` : "起草失败");
        } finally {
            if (!controller.signal.aborted) {
                draftController.current = null;
                setDrafting(false);
                setDraftPreview("");
            }
        }
    };

    return (
        <AppDrawer
            className={admin ? "library-drawer admin-drawer-panel" : "library-drawer"}
            rootClassName={admin ? "admin-drawer" : undefined}
            open={open}
            size={720}
            mask={{ closable: !dirty }}
            title={admin ? "编辑技能信息" : skill ? "编辑技能" : "创建技能"}
            onClose={requestClose}
            extra={
                <Button type="primary" loading={saving} disabled={drafting} icon={<Save className="size-4" />} onClick={() => form.submit()}>
                    保存技能
                </Button>
            }
        >
            {infoOnly ? (
                <div className="mb-4 rounded-xl border bg-foreground/[.02] p-3 text-sm leading-6 text-foreground/58">{adminInfoNotice(skill)}</div>
            ) : !isPackageSkill ? (
                <div className="mb-4 rounded-xl border bg-foreground/[.02] p-3">
                    <div className="mb-2 flex items-center gap-2 text-sm font-medium">
                        <PenLine className="size-4" />
                        AI 起草
                        <span className="font-normal text-foreground/45">描述想法，一键生成名称、简介与指令草稿（可再编辑）</span>
                    </div>
                    <Input.TextArea
                        value={draftIdea}
                        onChange={(event) => setDraftIdea(event.target.value)}
                        autoSize={{ minRows: 3, maxRows: 6 }}
                        maxLength={2000}
                        showCount
                        disabled={drafting}
                        placeholder="例如：我要一个竖屏短剧分镜技能——输入剧本段落，输出按景别排列的分镜表，每个镜头包含画面、台词、时长与转场…"
                    />
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className="mr-auto text-xs text-foreground/45">将使用你的文本模型生成一次草稿</span>
                        <TextThinkingControl config={draftConfig} model={draftConfig.model} value={thinkingLevel} onChange={setThinkingLevel} disabled={drafting || saving} compact />
                        <Button type="primary" loading={drafting} disabled={!draftIdea.trim() || saving} icon={<PenLine className="size-4" />} onClick={() => void draftFromIdea()}>
                            生成草稿
                        </Button>
                    </div>
                    {drafting && draftPreview ? (
                        <div role="region" aria-label="技能草稿预览" className="mt-3 max-h-40 overflow-y-auto text-sm whitespace-pre-wrap break-words">
                            {draftPreview}
                        </div>
                    ) : null}
                </div>
            ) : (
                <div className="mb-4 rounded-xl border bg-foreground/[.02] p-3 text-sm leading-6 text-foreground/58">
                    这是多文件技能包。这里仅编辑名称、简介、分类和展示信息；正文与附属文件请在技能卡片的“编辑”工作台中修改，GitHub 技能请在仓库修改后执行同步。
                </div>
            )}
            <Form form={form} layout="vertical" requiredMark="optional" onFinish={submit} onValuesChange={() => setDirty(true)}>
                <div className="grid gap-x-4 sm:grid-cols-2">
                    <Form.Item
                        name="skillName"
                        label="技能名称"
                        rules={[
                            { required: true, message: "请填写技能名称" },
                            { max: 80, message: "最多 80 个字符" },
                        ]}
                    >
                        <Input maxLength={80} showCount placeholder="例如：短剧导演分镜" autoComplete="off" />
                    </Form.Item>
                    <Form.Item name="tag" label="技能分类" rules={[{ required: true, message: "请选择技能分类" }]}>
                        <Select options={fallbackSkillCategories.map(({ value, label }) => ({ value, label }))} />
                    </Form.Item>
                </div>

                <Form.Item
                    name="description"
                    label="技能简介"
                    rules={[
                        { required: true, message: "请填写技能简介" },
                        { max: 500, message: "最多 500 个字符" },
                    ]}
                >
                    <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} maxLength={500} showCount placeholder="说明适用场景、输入条件和最终产出" />
                </Form.Item>

                {!isPackageSkill && !infoOnly ? (
                    <Form.Item
                        name="instruction"
                        label="技能指令"
                        rules={[
                            { required: true, message: "请填写技能指令" },
                            { max: 100000, message: "最多 100000 个字符" },
                        ]}
                        extra="单文件技能会作为 SKILL.md 安装，Agent 按任务需要读取。"
                    >
                        <Input.TextArea className="font-mono text-xs leading-5" autoSize={{ minRows: 14, maxRows: 28 }} maxLength={100000} showCount placeholder="使用 Markdown 编写角色、约束、流程、检查清单和输出格式" />
                    </Form.Item>
                ) : null}

                <div className={infoOnly ? "grid gap-x-4" : "grid gap-x-4 sm:grid-cols-[minmax(0,1fr)_180px]"}>
                    <Form.Item name="markdownUrl" label={isPackageSkill ? "来源地址" : "Markdown 地址"} rules={markdownUrlRules}>
                        <Input type="url" inputMode="url" spellCheck={false} placeholder="https://example.com/SKILL.md" />
                    </Form.Item>
                    {!infoOnly ? (
                        <Form.Item name="is_public" label="公开状态" valuePropName="checked" extra="公开后其他用户可以加入使用。">
                            <Switch checkedChildren="公开" unCheckedChildren="私有" />
                        </Form.Item>
                    ) : null}
                </div>

                {infoOnly ? (
                    <section aria-labelledby="skill-presentation-title" className="mb-5 rounded-xl border p-3.5">
                        <h3 id="skill-presentation-title" className="m-0 mb-3 text-sm font-medium">
                            展示设置
                        </h3>
                        <div className="grid gap-x-4 sm:grid-cols-[minmax(0,1fr)_180px]">
                            <Form.Item name="customAuthorName" label="自定义作者名称" rules={[{ max: 120, message: "最多 120 个字符" }]}>
                                <Input allowClear maxLength={120} autoComplete="off" placeholder="留空使用原作者名称" />
                            </Form.Item>
                            <Form.Item name="is_public" label="公开状态" valuePropName="checked">
                                <Switch aria-label="公开状态" checkedChildren="公开" unCheckedChildren="私有" />
                            </Form.Item>
                        </div>
                        <div className="grid gap-3 sm:grid-cols-3">
                            {initialCountFields.map(({ name, label }) => (
                                <Form.Item key={name} name={name} label={label} className="mb-0" rules={[{ type: "integer", required: true, min: 0, max: 2147483647, message: "请输入 0 到 2147483647 之间的整数" }]}>
                                    <InputNumber aria-label={label} className="w-full tabular-nums" step={1} inputMode="numeric" />
                                </Form.Item>
                            ))}
                        </div>
                        <p className="mt-2 mb-0 text-xs leading-5 text-foreground/60">展示人数为初始人数与实际人数之和。初始购买人数仅用于后台展示，不计入实付人数和收入，也不会发放权益。</p>
                    </section>
                ) : null}

                {canEditPricing ? (
                    <section aria-labelledby="skill-pricing-title" className="mb-5 rounded-xl border p-3.5">
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                            <div>
                                <h3 id="skill-pricing-title" className="m-0 flex items-center gap-1.5 text-sm font-medium">
                                    <Lock className="size-3.5 text-foreground/60" aria-hidden="true" />
                                    收费设置
                                </h3>
                                <p className="mt-1 mb-0 text-xs text-foreground/50">精品付费技能采用一次购买永久解锁，仅支持用户使用实付充值积分购买。</p>
                            </div>
                            <Form.Item name="pricingMode" className="mb-0">
                                <SegmentedControl<SkillPricingMode>
                                    size="sm"
                                    ariaLabel="收费方式"
                                    options={[
                                        { value: "free", label: "免费技能" },
                                        { value: "paid", label: "付费买断" },
                                    ]}
                                />
                            </Form.Item>
                        </div>
                        {pricingMode === "paid" ? (
                            <div className="flex flex-col gap-2.5 border-t pt-3 sm:flex-row sm:items-end sm:justify-between">
                                <Form.Item
                                    name="priceCredits"
                                    label="解锁价格（积分）"
                                    className="mb-0 sm:w-56"
                                    rules={[
                                        { required: true, message: "请填写解锁价格" },
                                        {
                                            validator: async (_, value?: number) => {
                                                if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
                                                    throw new Error("解锁价格至少为 1 积分");
                                                }
                                                if (value > 999999) {
                                                    throw new Error("解锁价格不能超过 999,999 积分");
                                                }
                                            },
                                        },
                                    ]}
                                >
                                    <InputNumber className="w-full tabular-nums" min={1} max={999999} precision={2} step={10} prefix={<CreditStar className="size-3.5 text-[var(--user-studio-accent)]" aria-hidden="true" />} placeholder="例如 299" />
                                </Form.Item>
                                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="常用定价档位">
                                    <span className="mr-1 text-xs text-foreground/45">快捷定价</span>
                                    {QUICK_PRICE_PRESETS.map((preset) => (
                                        <Button
                                            key={preset}
                                            size="small"
                                            className="tabular-nums"
                                            onClick={() => {
                                                form.setFieldValue("priceCredits", preset);
                                                setDirty(true);
                                            }}
                                        >
                                            {preset} 积分
                                        </Button>
                                    ))}
                                </div>
                            </div>
                        ) : null}
                    </section>
                ) : null}

                <Form.List name="showcaseMedia">
                    {(fields, { add, remove }) => (
                        <section aria-labelledby="skill-media-title">
                            <div className="mb-3 flex items-center justify-between">
                                <div>
                                    <h3 id="skill-media-title" className="text-sm font-medium">
                                        展示媒体
                                    </h3>
                                    <p className="mt-1 text-xs text-foreground/50">可选，最多 8 个公开图片或视频链接。</p>
                                </div>
                                <Button disabled={fields.length >= 8} icon={<Plus className="size-4" />} onClick={() => add(emptyMedia())}>
                                    添加媒体
                                </Button>
                            </div>
                            <div className="space-y-2">
                                {fields.map(({ key, name, ...field }) => (
                                    <div key={key} className="grid grid-cols-[112px_minmax(0,1fr)_36px] gap-2">
                                        <Form.Item {...field} name={[name, "type"]} className="mb-0" rules={[{ required: true, message: "选择类型" }]}>
                                            <Select
                                                options={[
                                                    { value: "image", label: "图片" },
                                                    { value: "video", label: "视频" },
                                                ]}
                                            />
                                        </Form.Item>
                                        <Form.Item
                                            {...field}
                                            name={[name, "showcaseUrl"]}
                                            className="mb-0"
                                            dependencies={[["showcaseMedia", name, "type"]]}
                                            rules={[
                                                { required: true, message: "请填写媒体链接" },
                                                ({ getFieldValue }) => ({
                                                    async validator(_, value?: string) {
                                                        if (!value) return;
                                                        const isImage = getFieldValue(["showcaseMedia", name, "type"]) === "image";
                                                        if (isImage && /^\/(?!\/)/.test(value) && skill?.showcaseMedia.some((item) => item.type === "image" && item.showcaseUrl === value)) return;
                                                        if (!/^https?:\/\/[^/\s\\][^\s\\]*$/i.test(value) || !URL.canParse(value)) throw new Error("请输入有效的 HTTP(S) 媒体链接");
                                                    },
                                                }),
                                            ]}
                                        >
                                            <Input inputMode="url" spellCheck={false} placeholder="https://example.com/media" />
                                        </Form.Item>
                                        <Button aria-label="移除媒体" title="移除媒体" icon={<Minus className="size-4" />} onClick={() => remove(name)} />
                                        <Form.Item {...field} name={[name, "showcaseUri"]} hidden>
                                            <Input />
                                        </Form.Item>
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}
                </Form.List>

                <Form.Item name="extraInfo" label="补充信息" className="mt-5" rules={[{ max: 2000, message: "最多 2000 个字符" }]}>
                    <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} maxLength={2000} showCount placeholder="版本说明、依赖工具或使用注意事项" />
                </Form.Item>
            </Form>
        </AppDrawer>
    );
}

function adminInfoNotice(skill: Skill | null) {
    const base = "这里可修改基本信息、公开状态、展示人数和定价。正文与附属文件请在技能工作台中编辑。";
    if (skill?.sourceType === "builtin") return `${base}保存后，系统升级时不再用内置版本覆盖这些信息。`;
    if (skill?.sourceType === "github") return `${base}保存后，GitHub 同步不再覆盖名称和简介，文件内容仍以仓库为准。`;
    return base;
}

function emptyMedia(): SkillShowcaseMedia {
    return { type: "image", showcaseUri: "", showcaseUrl: "" };
}
