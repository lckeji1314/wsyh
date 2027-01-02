import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, InputNumber, Select } from "antd";
import { ArrowUpRight, BookmarkPlus, Clapperboard, Images, LayoutTemplate, PackageOpen } from "lucide-react";
import { Link } from "react-router";
import { AppModal } from "@/components/ui/product/app-modal";
import { EmptyState } from "@/components/ui/product/empty-state";
import { createClientUUID } from "@/lib/client-id";
import { fillTemplatePlan, isTemplate, reusableTemplate, templateIssue } from "@/lib/remake/templates";
import type { RemakePlan, RemakeShot, RemakeTemplate } from "@/lib/remake/types";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { getCreativeRecord, listCreativeRecords, saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import type { EcommerceDraft, EcommercePlan } from "@/services/api/ecommerce";
import { assertHandoffProject, assertHandoffReference, handoffIdentity, handoffShotIssue, skuForHandoff, templateProduct, type CommerceHandoff } from "./handoff-identity";
import { commerceAllowsText } from "./creative-controls";
import { assertCommerceClaimsGrounded, parsePlannerOutput } from "./planner";
import { CommerceRemakeBatch } from "./remake-batch";
import { readScriptShots, type VideoScriptDraft } from "./video-script-plan";
import "./remake.css";

type SaveInput = { kind: "image"; draft: EcommerceDraft; plan: EcommercePlan } | { kind: "video"; draft: EcommerceDraft; script: VideoScriptDraft };
type BridgeProps = CommerceHandoff & {
    kind: "image" | "video";
    plan: EcommercePlan | null;
    uploader: ReactNode;
    disabled: boolean;
    onAdoptImage: (draft: EcommerceDraft, plan: EcommercePlan) => Promise<void>;
    onAdoptScript: (draft: VideoScriptDraft) => void;
};
type SavedTemplate = CreativeRecord<RemakeTemplate>;

const libraryKey = () => ["creative-library", getActiveUserScope(), "template"];
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : "操作失败，请重试");

// 套用的依据是演示结构、节奏和摄影语言。只提取可复用的词组，不把原商品资料、原图、承诺、字幕、任务或渠道信息写入通用模板。
const framing =
    /大特写|局部特写|特写|微距|近景|中近景|中景|全景|远景|平视|低机位|高机位|俯拍|俯视|仰拍|仰视|顶拍|正面|侧面|斜侧|居中|偏左|偏右|对称|对角线|三分法|留白|分栏|横排|竖排|平铺|悬浮|浅景深|背景虚化|纯色背景|白底|局部放大|双栏对照|步骤编号|细节放大窗|场景注释|侧栏目录|规格卡|图标组|留白收束|无文字陈列|标题导语|卖点总览|左侧留白|右侧留白|双手托举|斜俯视|四十五度|俯角|侧拍|顶视|倒影|前景遮挡|框式构图|左文右图|左图右文|上图下文|上文下图|close[- ]?up|medium shot|wide shot|macro/gi;
const lighting = /左侧光|右侧光|柔光|硬光|自然光|漫射光|侧逆光|逆光|顶光|轮廓光|侧光|冷色调|暖色调|低饱和|高饱和|明暗对比|高对比|soft light|backlight/gi;
const camera =
    /固定机位|固定镜头|静止镜头|定机位|(?:镜头)?(?:缓慢|快速|平稳|向左|向右|向前|向后|轻微|水平|垂直)?(?:推进|推近|拉远|后拉|横移|平移|摇摄|平摇|跟随|跟拍|环绕|升降|上摇|下摇|转焦|变焦)|慢推|快切|硬切|叠化|淡入|淡出|手持拍摄|dolly (?:in|out)|pan (?:left|right)|zoom (?:in|out)|tracking shot/gi;
const action = /开箱|拆封|拿起|放下|拿出|放入|摆放|旋转|翻转|按压|抽出|打开|合上|折叠|展开|穿戴|佩戴|试穿|涂抹|倒入|倾倒|滑动|擦拭|转身|递出|手持展示|转动|操作演示|使用演示|定格/g;

function cues(text: string, pattern: RegExp) {
    const terms = text
        .split(/[。；，,;\n]/)
        .filter((part) => !/(禁止|避免|不得|不要|不使用|无需|不可)/.test(part))
        .flatMap((part) => part.match(pattern) || []);
    return [...new Set(terms)].join("、");
}

function commerceTemplate(source: SaveInput): RemakeTemplate {
    const { kind } = source;
    let cursor = 0;
    const steps =
        source.kind === "image"
            ? source.plan.images.map((item) => ({ visual: [item.composition, item.mainVisual, item.displayAssignment, item.lighting, item.informationComponent].join(" "), movement: "", seconds: 0 }))
            : source.script.shots.map((item) => ({ visual: item.description, movement: item.camera, seconds: item.seconds }));
    const shots: RemakeShot[] = steps.map(({ visual, movement, seconds }) => {
        const view = cues(visual + " " + movement, framing);
        const light = cues(visual, lighting);
        const motion = kind === "video" ? cues(movement + " " + visual, camera) : "";
        const gesture = kind === "video" ? cues(visual, action) : "";
        cursor += seconds * 1000;
        const title = view || gesture || motion || "商品展示";
        const prompt = ["按主图还原{{商品}}的外观与包装", view, gesture, light, motion].filter(Boolean).join("。");
        return { id: createClientUUID(), title, prompt, startMs: 0, endMs: 0, ...(seconds ? { durationMs: seconds * 1000 } : {}), motion, action: gesture, light };
    });
    const summary = kind === "image" ? shots.length + " 张商品构图" : shots.length + " 镜 · " + cursor / 1000 + " 秒";
    const prompt = shots.map((shot, i) => (kind === "image" ? "第" + (i + 1) + "张" : "第" + (i + 1) + "镜 · " + (shot.durationMs || 0) / 1000 + " 秒") + " " + shot.prompt).join("\n");
    return { kind, origin: "commerce", slots: ["商品"], plan: { kind, summary, prompt, shots, continuity: "各画面中的{{商品}}须与当前主图一致，保持轮廓、颜色、材质和包装。" } };
}

export function SaveCommerceTemplate(props: SaveInput & { disabled?: boolean }) {
    const { message } = App.useApp();
    const cache = useQueryClient();
    const [template, setTemplate] = useState<RemakeTemplate>();
    const [name, setName] = useState("");
    const [saving, setSaving] = useState(false);
    const locked = useRef(false);
    const open = () => {
        const data = reusableTemplate(commerceTemplate(props));
        if (!data.plan.shots.length) return;
        setName(data.plan.summary);
        setTemplate(data);
    };
    const save = async () => {
        if (!template || !name.trim() || locked.current || props.disabled) return;
        const issue = templateIssue(name, template);
        if (issue) {
            message.warning(issue);
            return;
        }
        locked.current = true;
        setSaving(true);
        try {
            await saveCreativeRecord({ kind: "template", name: name.trim(), data: template });
            setTemplate(undefined);
            void cache.invalidateQueries({ queryKey: libraryKey() });
            message.success("已保存，可在电商影棚和智能复刻中使用");
        } catch (err) {
            message.error(errorMessage(err));
        } finally {
            locked.current = false;
            setSaving(false);
        }
    };
    if (workspaceTeamId) return null;
    return (
        <>
            <Button size="small" icon={<BookmarkPlus size={14} />} disabled={props.disabled || !(props.kind === "image" ? props.plan.images.length : props.script.shots.length)} onClick={open}>
                保存为模板
            </Button>
            {template && (
                <AppModal
                    title="保存复刻模板"
                    centered
                    open
                    onCancel={() => !saving && setTemplate(undefined)}
                    onOk={() => void save()}
                    okText="保存模板"
                    cancelText="取消"
                    confirmLoading={saving}
                    okButtonProps={{ disabled: !name.trim() || props.disabled }}
                >
                    <div className="ecs-remake-section">
                        <Input aria-label="模板名称" placeholder="给模板起个名字" value={name} maxLength={120} showCount disabled={saving} onChange={(e) => setName(e.target.value)} />
                        <p>仅提取画面顺序、构图、光线和镜头动作。商品使用 {"{{商品}}"} 占位，原素材、文案与价格均不带入。</p>
                        <div style={{ whiteSpace: "pre-wrap", maxHeight: "36dvh", overflow: "auto", color: "var(--user-ink-muted)" }}>{template.plan.prompt}</div>
                    </div>
                </AppModal>
            )}
        </>
    );
}

type PreviewRow = { prompt: string; copy: string; camera: string; seconds: number };
function previewRows(plan: RemakePlan, includeGlobal: boolean): PreviewRow[] {
    const list: Partial<RemakeShot>[] = plan.shots.length ? plan.shots : [{ prompt: plan.prompt, startMs: 0, endMs: 0 }];
    return list.map((s) => ({
        prompt: [includeGlobal && s.prompt && s.prompt !== plan.prompt ? plan.prompt : "", s.prompt || plan.prompt, ...[s.action, s.light, s.rhythm].filter((value) => value && !s.prompt?.includes(value)), plan.style, plan.continuity]
            .filter(Boolean)
            .join("\n"),
        copy: s.copy || "",
        camera: s.motion || "",
        seconds: plan.kind === "video" ? Math.max(1, Math.round((s.durationMs ?? (s.endMs ?? 0) - (s.startMs ?? 0)) / 1000)) : 0,
    }));
}

function imageProposal(draft: EcommerceDraft, rows: PreviewRow[], skuId?: string) {
    if (!draft.imageModel) throw new Error("请先为当前商品选择图片模型");
    if (!rows.length || rows.length > 30) throw new Error("商品图片每轮支持 1 到 30 张，请在智能复刻中调整模板");
    const subject = draft.productName.trim() || "主图中的商品";
    const next: EcommerceDraft = {
        ...draft,
        ...templateProduct(draft, rows.length, skuId),
        productionGroups: undefined,
        typeOptions: undefined,
        referenceMode: "product",
        layoutReferences: [],
        layoutReferenceId: undefined,
        cloneOptions: undefined,
        creativeDirectionId: undefined,
        creativeRecommendationId: undefined,
        directionsTaskId: undefined,
        planningTaskId: undefined,
        noText: draft.noText || draft.cloneOptions?.copyMode === "none" || !rows.some((r) => r.copy.trim()),
    };
    const images = rows.map((row, index) => {
        const imageType = skuId ? "sku" : index === 0 ? "main" : "secondary";
        return {
            id: createClientUUID(),
            imageType,
            ...(skuId ? { skuId } : {}),
            platform: next.platform,
            language: next.language,
            imageModel: next.imageModel,
            ratio: next.ratio,
            resolution: next.resolution,
            goal: "商品展示",
            theme: "当前商品展示",
            composition: row.prompt,
            mainVisual: subject,
            verifiedClaims: "",
            lighting: "",
            negativePrompt: "",
            copy: commerceAllowsText(next, imageType) ? row.copy.trim() : "",
            prompt: row.prompt.trim(),
            fidelity: skuId ? "以所选 SKU 专图为准，保持该款的真实颜色、规格与包装" : "保持当前商品主图的真实外观、材质与包装",
        };
    });
    const candidate = { productSummary: subject, confirmedFacts: [], uncertainFacts: [], visualStrategy: "依据模板的构图与光线展示当前商品", qualityChecks: ["核对商品外观与已确认信息"], images };
    assertCommerceClaimsGrounded(candidate, next);
    return { draft: next, plan: parsePlannerOutput(JSON.stringify(candidate), next) };
}

function videoProposal(draft: EcommerceDraft, plan: EcommercePlan | null, rows: PreviewRow[], primary: string): VideoScriptDraft {
    if (!rows.length || rows.length > 12) throw new Error("电商编辑器支持 1 至 12 镜。更多镜头请在智能复刻中继续编辑");
    const shots = readScriptShots(JSON.stringify({ shots: rows.map((row) => ({ goal: "商品展示", description: row.prompt, camera: row.camera, seconds: row.seconds, voiceover: row.copy, source: 1 })) }), [primary]);
    for (const [index, shot] of shots.entries()) {
        const issue = handoffShotIssue(shot, draft, plan);
        if (issue) throw new Error("第" + (index + 1) + "镜" + issue);
    }
    return { shots, activeShotId: shots[0].id, duration: shots.reduce((sum, shot) => sum + shot.seconds, 0), platform: draft.platform, brief: draft.instruction };
}

function TemplateReview({ props, template, templates, toolbar }: { props: BridgeProps; template: SavedTemplate; templates: SavedTemplate[]; toolbar: ReactNode }) {
    const { kind, draft, projectId, plan, disabled, uploader } = props;
    const [skuId, setSkuId] = useState("");
    const [fields, setFields] = useState<Record<string, string>>({});
    const [changes, setChanges] = useState<Record<number, Partial<PreviewRow>>>({});
    const [confirm, setConfirm] = useState(false);
    const [applying, setApplying] = useState(false);
    const [error, setError] = useState("");
    const locking = useRef(false);
    const latest = useRef(props);
    latest.current = props;
    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const sku = skuId ? draft.skus.find((item) => item.id === skuId) : undefined;
    const primary = skuId ? sku?.resourceId : draft.references.find((ref) => ref.role === "primary")?.resourceId;
    const product = [draft.productName.trim() || "主图中的商品", sku?.name, sku?.color, sku?.spec].filter(Boolean).join(" · ");
    const modified = Object.keys(changes).length > 0;
    const slots = template.data.slots.filter((k) => k !== "商品" && k !== "主体");
    const filled = useMemo(() => fillTemplatePlan(template.data.plan, { ...fields, 商品: product, 主体: product }), [template, fields, product]);
    const rows = previewRows(filled, template.data.origin !== "commerce").map((row, index) => ({ ...row, ...changes[index] }));
    const isVideo = kind === "video";
    const busy = disabled || applying;
    const edit = (index: number, patch: Partial<PreviewRow>) => {
        setChanges((prev) => ({ ...prev, [index]: { ...prev[index], ...patch } }));
        setError("");
    };
    const invalid = !primary
        ? skuId
            ? "请先为所选 SKU 绑定专属商品图。"
            : "先上传当前商品主图，再采用模板。"
        : isVideo && rows.some((row) => !Number.isSafeInteger(row.seconds) || row.seconds < 1 || row.seconds > 60)
          ? "请将每个镜头调整为 1 到 60 秒。"
          : rows.length > (isVideo ? 12 : 30)
            ? "此模板超出电商编辑器容量，请在智能复刻中继续，所有内容均已保留。"
            : rows.some((r) => !r.prompt.trim())
              ? "请填写每项画面说明。"
              : rows.some((r) => [r.prompt, r.camera, r.copy].some((field) => /\{\{[^{}]+\}\}/.test(field)))
                ? "请先补全模板中的占位内容。"
                : "";
    const adopt = async () => {
        if (!primary || locking.current || busy || invalid) return;
        locking.current = true;
        setApplying(true);
        setError("");
        setConfirm(false);
        try {
            const session = captureUserSession();
            skuForHandoff(draft, skuId);
            // Image adoption saves the current local edit with the same project revision.
            // Video adoption only updates a script, so its facts must already be persisted.
            const [fresh] = await Promise.all([getCreativeRecord<RemakeTemplate>(template.id, session.signal), assertHandoffReference(primary, session.signal)]);
            if (fresh.kind !== "template" || fresh.id !== template.id || fresh.version !== template.version) throw new Error("模板已更新，请重新选择最新版本");
            await assertHandoffProject(props, session.signal, { allowLocalDraft: !isVideo });
            assertCurrentUserSession(session);
            if (!mounted.current) return;
            if (latest.current.disabled || latest.current.draft !== draft || latest.current.plan?.visualStrategy !== plan?.visualStrategy) throw new Error("商品或设置已改变，请重新核对后采用");
            if (isVideo) props.onAdoptScript(videoProposal(draft, plan, rows, primary));
            else {
                const next = imageProposal(draft, rows, skuId || undefined);
                await props.onAdoptImage(next.draft, next.plan);
            }
        } catch (err) {
            setError(errorMessage(err));
        } finally {
            locking.current = false;
            setApplying(false);
        }
    };
    return (
        <section className="ecs-body ecs-remake" data-canvas-wheel-scroll>
            <div className="ecs-main" data-canvas-wheel-scroll>
                {toolbar}
                <section className="ecs-remake-section ecs-remake-summary" inert={busy}>
                    <header className="ecs-remake-head">
                        <div className="ecs-remake-head-copy">
                            <LayoutTemplate size={17} aria-hidden />
                            <h3>{template.name}</h3>
                            <span className="ecs-remake-count-pill">
                                v{template.version} · {rows.length} {isVideo ? "镜" : "张"}
                            </span>
                        </div>
                    </header>
                    <p>{isVideo ? (skuId ? "使用所选 SKU 专图作为首帧。" : "使用当前商品主图作为首帧。") + "镜头时长按电商规则取整，采用后可调整。" : "沿用当前商品的画幅、模型和平台要求。留空全部配文可制作无字图片。"}</p>
                    <ol className="ecs-template-shots">
                        {rows.map((r, index) => {
                            const printable = isVideo || commerceAllowsText({ ...draft, typeOptions: undefined }, skuId ? "sku" : index === 0 ? "main" : "secondary");
                            const label = "第" + (index + 1) + (isVideo ? "镜" : "张");
                            return (
                                <li key={index} className="ecs-remake-section ecs-template-shot-card">
                                    <div className="ecs-template-shot-head">
                                        <strong>{label}</strong>
                                        {isVideo && <InputNumber aria-label={label + "时长"} min={1} max={60} precision={0} value={r.seconds} onChange={(n) => edit(index, { seconds: n ?? 1 })} suffix="秒" />}
                                    </div>
                                    <Input.TextArea aria-label={label + "画面说明"} value={r.prompt} autoSize={{ minRows: 2, maxRows: 6 }} onChange={(e) => edit(index, { prompt: e.target.value })} />
                                    {isVideo && <Input aria-label={label + "运镜"} placeholder="运镜（可选）" value={r.camera} onChange={(e) => edit(index, { camera: e.target.value })} />}
                                    {printable && (
                                        <Input aria-label={label + (isVideo ? "旁白" : "配文")} placeholder={isVideo ? "旁白（可选）" : "配文（仅填写当前商品的已核实信息）"} value={r.copy} onChange={(e) => edit(index, { copy: e.target.value })} />
                                    )}
                                </li>
                            );
                        })}
                    </ol>
                </section>
            </div>
            <aside className="ecs-composer" aria-label="模板设置">
                <div className="ecs-composer-scroll" inert={busy} data-canvas-wheel-scroll>
                    <section className="ecs-block">
                        <header>
                            <h3>使用当前商品</h3>
                        </header>
                        <div className="ecs-template-product-chip">
                            <PackageOpen size={15} aria-hidden />
                            <span>{product}</span>
                        </div>
                        {uploader}
                        {!!draft.skus.length && (
                            <label className="ecs-field">
                                <span>套用款式</span>
                                <Select
                                    aria-label="套用款式"
                                    value={skuId}
                                    disabled={busy || modified}
                                    onChange={(id) => {
                                        setSkuId(id);
                                        setFields({});
                                        setConfirm(false);
                                        setError("");
                                    }}
                                    options={[
                                        { value: "", label: "通用方案 · 使用商品主图" },
                                        ...draft.skus.filter((item) => !!item.id).map((item) => ({ value: item.id, label: [item.name, item.color, item.spec, !item.resourceId && "缺专图"].filter(Boolean).join(" · "), disabled: !item.resourceId })),
                                    ]}
                                />
                                <small>{modified ? "切换款式前请先撤销本次编辑。" : skuId ? "仅为所选款式生成方案，其他款式资料仍保留。" : "通用方案不绑定 SKU。请选择款式以使用对应专图。"}</small>
                            </label>
                        )}
                        {slots.map((key) => (
                            <label key={key} className="ecs-field">
                                <span>{key}</span>
                                <Input value={Object.hasOwn(fields, key) ? fields[key] : ""} onChange={(e) => setFields({ ...fields, [key]: e.target.value })} disabled={Object.keys(changes).length > 0} />
                            </label>
                        ))}
                        {(!!slots.length || !!draft.skus.length) && modified && <Button onClick={() => setChanges({})}>撤销本次编辑，重新填入变量</Button>}
                        <p className="ecs-note">模板只提供创作结构。请核对商品名称、画面与文案，移除未核实的卖点。</p>
                    </section>
                </div>
                <div className="ecs-remake-footer">
                    {invalid && <p role="status">{invalid}</p>}
                    {error && <p role="alert">{error}</p>}
                    <div className="ecs-remake-footer-actions">
                        <Button type="primary" loading={applying} disabled={busy || !!invalid} onClick={() => setConfirm(true)}>
                            {isVideo ? "采用并编辑分镜" : "采用并编辑图片方案"}
                        </Button>
                        <CommerceRemakeBatch
                            key={skuId}
                            disabled={busy}
                            projectId={projectId}
                            projectRevision={props.projectRevision}
                            activeRoundId={props.activeRoundId}
                            skuId={skuId || undefined}
                            draft={draft}
                            templates={templates}
                            selected={template}
                        />
                    </div>
                    <p className="ecs-note">{template.data.slots.some((slot) => slot === "商品" || slot === "主体") ? "批量使用已保存的模板，不包含本次临时编辑。" : "批量套用需要模板包含商品或主体变量。"}</p>
                </div>
            </aside>
            <AppModal open={confirm} title="采用当前预览？" centered onCancel={() => setConfirm(false)} onOk={() => void adopt()} okButtonProps={{ disabled: busy || !!invalid }} okText="确认采用" cancelText="保留原稿">
                {!!draft.skus.length && <p>{sku ? "仅套用 " + product : "通用方案，仅使用商品主图。"}</p>}
                采用后将替换当前{isVideo ? "分镜" : "图片方案"}及未生成的编辑。已生成作品保留，本次不会提交生成任务。
            </AppModal>
        </section>
    );
}

export function CommerceTemplateBridge(props: BridgeProps) {
    const [selectedId, setSelectedId] = useState<string>();
    const library = useQuery({
        queryKey: libraryKey(),
        queryFn: ({ signal }) => listCreativeRecords<RemakeTemplate>("template", signal),
        enabled: !workspaceTeamId,
    });
    const templates = (library.data || []).filter(({ data }) => isTemplate(data) && data.kind === props.kind);
    const selected = templates.find((t) => t.id === selectedId) || templates[0];
    if (workspaceTeamId)
        return (
            <div className="ecs-template-state">
                <div className="ecs-template-state-card">
                    <p role="status">请在个人空间使用复刻模板。</p>
                </div>
            </div>
        );
    if (library.isPending)
        return (
            <div className="ecs-template-state">
                <div className="ecs-template-state-card">
                    <p role="status">正在读取复刻模板…</p>
                </div>
            </div>
        );
    if (library.isError)
        return (
            <div className="ecs-template-state">
                <div className="ecs-template-state-card ecs-template-state-error" role="alert">
                    <span>{errorMessage(library.error)}</span>
                    <Button size="small" onClick={() => void library.refetch()}>
                        重试
                    </Button>
                </div>
            </div>
        );
    if (!templates.length) {
        const isVideo = props.kind === "video";
        return (
            <div className="ecs-template-state">
                <div className="ecs-template-state-card">
                    <EmptyState role="status" size="compact" icon={isVideo ? Clapperboard : Images} title={isVideo ? "暂无视频模板" : "暂无图片模板"} description="在参考案例分析、方案审阅或视频分镜中点击「保存为模板」，即可在此复用到任意商品。" />
                </div>
            </div>
        );
    }
    const toolbar = (
        <div className="ecs-template-toolbar">
            <div className="ecs-template-toolbar-select">
                <span className="ecs-template-toolbar-label">当前模板</span>
                <Select
                    aria-label="选择复刻模板"
                    showSearch={{ optionFilterProp: "label" }}
                    disabled={props.disabled}
                    placeholder="选择模板"
                    options={templates.map((item) => ({ label: item.name + " · v" + item.version, value: item.id }))}
                    value={selected?.id}
                    onChange={setSelectedId}
                />
            </div>
            <Link className="ecs-remake-link-pill" to={selected ? "/remake?templateId=" + encodeURIComponent(selected.id) : "/remake"}>
                在智能复刻中打开
                <ArrowUpRight size={13} aria-hidden />
            </Link>
        </div>
    );
    return <TemplateReview key={JSON.stringify([props.projectId, props.projectRevision, props.activeRoundId, selected.id, selected.version, handoffIdentity(props.draft)])} props={props} template={selected} templates={templates} toolbar={toolbar} />;
}
