import { useQuery } from "@tanstack/react-query";
import { Alert, AutoComplete, Button, Form, Input, InputNumber, Segmented, Select, Spin, Tag } from "antd";
import { ArrowLeft, BookMarked, ChevronRight, Library, Plus, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { AppModal } from "@/components/ui/product/app-modal";
import { EmptyState } from "@/components/ui/product/empty-state";
import { createClientId } from "@/lib/client-id";
import type { PersonaData } from "@/lib/digital-human/profile";
import { formatAbsoluteDateTime } from "@/lib/relative-time";
import type { ProductionRow } from "@/lib/remake/production";
import type { RemakeDraft } from "@/lib/remake/types";
import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, isUserSessionInvalidated, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import {
    agentCommerceOutputs,
    changeAgentProjectMemory,
    commerceOutputResourceID,
    inspectionIdentity,
    listAgentProjectMemories,
    listAgentProjectMemoryRevisions,
    type AgentMemoryChange,
    type AgentMemoryFacet,
    type AgentMemoryItem,
    type AgentMemoryProposal,
    type AgentMemoryRevision,
    type AgentMemoryScope,
    type AgentMemorySource,
    type AgentMemorySubject,
    type AgentVisionTarget,
} from "@/services/api/agent-project-memories";
import { listCreativeRecords } from "@/services/api/creative-library";
import { resourceStorageKey } from "@/services/api/resources";
import { listProjectAssetsPage } from "@/services/api/projects";
import { ApiError } from "@/services/api/request";
import { delay } from "@/services/api/video-response";
import { useGlobalAgentStore } from "@/stores/use-global-agent-store";
import { useUserStore } from "@/stores/use-user-store";

type Props = {
    open: boolean;
    onClose: () => void;
    runId: string;
    canvasId: string;
    userId?: string;
    projectId?: string;
    branch?: boolean;
    drama?: boolean;
    onBudgetRefresh?: () => void;
};

type SourceType = AgentMemorySource["type"];
type Level = AgentMemoryScope["level"];
type Decision = { action: "confirm" | "inspect"; target: AgentMemoryRevision } | { action: "undo" | "delete" };
type Context = Pick<Props, "canvasId" | "projectId" | "drama"> & { userId: string; scope: AgentMemoryScope };
const subjects: Record<AgentMemorySubject, string> = { project: "项目", character: "角色", product: "商品", scene: "场景", shot: "镜头" };
const facets: Record<AgentMemoryFacet, string> = { description: "描述", appearance: "外观", clothing: "服装", hair: "发型", voice: "声音", packaging: "包装", material: "材质", layout: "布局", continuity: "连续性", reference: "参考素材" };
const sources: Record<SourceType, string> = { manual: "手动记录", asset: "项目资产", shot: "项目镜头", canvas: "画布节点", drama: "自动化短剧", previs: "世界引擎", persona: "数字人档案", ecommerce: "电商项目", remake: "复刻档案" };
const evidenceLabels = { user: "用户记录", metadata: "素材资料 · 未查看画面", observed: "模型观察", inferred: "模型推断" };
const actions: Record<string, string> = { propose: "候选", inspect: "视觉候选", confirm: "采纳", undo: "撤销采纳", invalidate: "关联失效", delete: "删除" };
const fields: Record<AgentMemorySubject, AgentMemoryFacet[]> = {
    project: ["description", "reference"],
    character: ["description", "appearance", "clothing", "hair", "voice", "reference"],
    product: ["description", "appearance", "packaging", "material", "reference"],
    scene: ["description", "appearance", "layout", "reference"],
    shot: ["description", "continuity", "reference"],
};
const targetKinds: Partial<Record<SourceType, AgentMemorySubject[]>> = {
    persona: ["character"],
    ecommerce: ["product"],
    remake: ["project", "scene", "shot"],
    drama: ["character", "scene", "shot"],
    previs: ["scene", "shot", "character", "product"],
    asset: ["project", "character", "product", "scene"],
    shot: ["shot"],
};
function supportedFields(type: SourceType, kind: AgentMemorySubject): AgentMemoryFacet[] {
    if (type === "remake") return ["description", "appearance", "layout", "continuity", "reference"];
    if (type === "previs") return kind === "shot" ? ["description", "layout", "continuity", "reference"] : ["description", "layout"];
    if (type === "drama") return fields[kind].filter((f) => f !== "hair" && !(kind === "shot" && f === "reference"));
    if (type === "canvas" && kind !== "character" && kind !== "shot") return ["description", "reference"];
    return fields[kind];
}

function sourceFields(type: SourceType, kind: AgentMemorySubject, facet: AgentMemoryFacet): string[] {
    switch (type) {
        case "asset":
            return ["项目资产 ID", "已确认版本 ID", "表示项 ID"];
        case "shot":
            return ["镜头 ID", "当前分镜修订 ID", "已选产物 ID"];
        case "canvas":
            return kind === "shot" ? ["画布节点 ID", "分镜行 ID"] : ["画布节点 ID"];
        case "drama":
            return kind === "shot" ? ["分集 ID", "镜头 ID", ...(facet === "continuity" ? ["已确认事实 ID"] : [])] : kind === "character" ? ["角色 ID", "造型 ID"] : ["场景 ID"];
        case "previs":
            return ["场景 ID", "镜头 ID", ...(["character", "product"].includes(kind) ? ["对象 ID"] : [])];
        case "persona":
            return facet === "voice" ? ["数字人档案 ID"] : ["数字人档案 ID", "造型 ID", "参考角度"];
        case "ecommerce":
            return ["电商项目 ID", "款式 SKU ID", "当前轮图位 ID"];
        case "remake":
            return ["复刻档案 ID", "镜头 ID", "关键帧或制作行 ID"];
        default:
            return [];
    }
}

type Choice = { value: string; label: string; children?: Choice[]; version?: number; variants?: Choice[] };
const option = (value: string, name?: string): Choice => ({ value, label: name ? `${name} · ${value}` : value });
const filterOption = (text: string, entry?: Choice) => Boolean(entry?.label.toLowerCase().includes(text.toLowerCase()));
const angles = [option("front", "正面"), option("side", "侧面"), option("back", "背面")];
const frames = [option("first", "首帧"), option("middle", "中帧"), option("last", "尾帧")];

// Read only the source explicitly selected in the editor. Suggestions identify a
// record; the backend reopens it, checks the binding and chooses the official version.
async function sourceChoices(type: SourceType, projectId: string | undefined, signal: AbortSignal): Promise<Choice[]> {
    if (type === "asset" && projectId) {
        const { assets } = await listProjectAssetsPage(projectId, { pageSize: 40 }, signal);
        return assets.map((asset) => option(asset.id, asset.title));
    }
    if (type === "persona") {
        const records = await listCreativeRecords<PersonaData>("persona", signal);
        return records.map((record) => ({
            ...option(record.id, record.name),
            version: record.version,
            children: record.data?.outfits?.map((item) => {
                const ids: Record<string, string | undefined> = { front: item.frontResourceId, side: item.sideResourceId, back: item.backResourceId };
                return { ...option(item.id, item.name), variants: item.useAngles ? angles.filter((angle) => !!ids[angle.value]) : [] };
            }),
        }));
    }
    if (type === "remake") {
        const records = await listCreativeRecords<{ draft?: RemakeDraft; type?: string; rows?: ProductionRow[]; pendingAnalysis?: { version?: number } }>("remake", signal);
        return records
            .filter((record) => record.data?.draft?.plan && record.data.pendingAnalysis?.version !== record.version)
            .map((record) => {
                const data = record.data;
                const outputs = data.type === "production" ? (data.rows?.filter((row) => row.state === "done" && row.taskId && row.resourceId && row.job?.kind === "image") ?? []) : [];
                const results = (shotId?: string) => outputs.filter((row) => row.shotId === shotId).map((row) => option(row.id, `已完成 · ${row.title}`));
                return {
                    ...option(record.id, [record.name, `v${record.version}`, data.draft?.source?.resourceId && `原始素材 ${data.draft.source.resourceId}`].filter(Boolean).join(" · ")),
                    version: record.version,
                    variants: results(),
                    children: data.draft?.plan?.shots?.map((item) => ({ ...option(item.id, item.title), variants: [...(data.draft?.source?.kind === "video" ? frames : []), ...results(item.id)] })),
                };
            });
    }
    return [];
}

async function readCommerceProject(id: string, signal: AbortSignal) {
    const api = await import("@/services/api/ecommerce");
    signal.throwIfAborted();
    const project = await api.getEcommerceProject(id, { history: "active" });
    signal.throwIfAborted();
    if (project.id !== id || !Number.isSafeInteger(project.revision)) throw new Error("项目发生变化，请重新选择。");
    const draft = api.projectDraft(project);
    const images = (api.projectPlan(project, "restore")?.images ?? []).filter((entry) => entry.taskId && (!entry.roundId || entry.roundId === project.activeRoundId));
    const skus = new Map(draft.skus.map((sku) => [sku.id, sku]));
    // Reused images can refer to a version of a SKU that only exists in the original draft.
    for (const image of images) {
        if (!image.skuId || skus.has(image.skuId) || !image.reused) continue;
        const sku = image.sourceDraft?.skus?.find((row) => row.id === image.skuId);
        if (sku) skus.set(sku.id, sku);
    }
    return { project, images, skus: [...skus.values()], activeIds: draft.skus.map((row) => row.id) };
}

async function readCommerceOutputs(slot: Parameters<typeof agentCommerceOutputs>[0], signal: AbortSignal) {
    const [{ queryGenerationTask }, { parseBackendGenerationResult }, { listEcommerceDeliverables, verifyEcommerceDeliverySelection }] = await Promise.all([
        import("@/services/api/task-center"),
        import("@/services/api/generation-task"),
        import("@/services/api/ecommerce-delivery"),
    ]);
    signal.throwIfAborted();
    const [task, records] = await Promise.all([queryGenerationTask(slot.taskId, { signal }), listEcommerceDeliverables(slot.projectId, signal)]);
    if (task.id !== slot.taskId || task.type !== "canvas_image" || task.status !== "succeeded") throw new Error("这张商品图尚无已完成的图片任务。");
    const images = parseBackendGenerationResult(task).images ?? [];
    const rows = agentCommerceOutputs(slot, images.map(commerceOutputResourceID), records);
    if (!rows.length) throw new Error("此任务尚无可用原图。");
    await verifyEcommerceDeliverySelection(
        slot.projectId,
        rows.map((image) => ({
            imageId: slot.imageId,
            roundId: slot.roundId,
            taskId: slot.taskId,
            outputIndex: image.outputIndex,
            deliverableId: image.deliverableId,
            sourceResourceId: image.sourceResourceId,
            expectedSelectionRevision: image.selectionRevision,
        })),
        signal,
    );
    return rows;
}

type SourceEditorProps = { userId: string; onSelect: (source: AgentMemorySource) => void; disabled?: boolean; binding?: boolean };

function CommerceSourceFields({ userId, onSelect, disabled, binding }: SourceEditorProps) {
    const [page, setPage] = useState(1);
    const [projectId, setProjectId] = useState("");
    const [skuId, setSkuId] = useState<string>();
    const [imageId, setImageId] = useState<string>();
    const [index, setIndex] = useState<number>();
    const type = "ecommerce";
    const common = { gcTime: 0, staleTime: Infinity, retry: false, refetchOnWindowFocus: false };
    const list = useQuery({
        ...common,
        queryKey: ["agent-commerce-list", userId, page],
        queryFn: async ({ signal }) => {
            const { listEcommerceProjectPage } = await import("@/services/api/ecommerce");
            signal.throwIfAborted();
            const data = await listEcommerceProjectPage(page, 20);
            signal.throwIfAborted();
            return data;
        },
    });
    const detail = useQuery({
        ...common,
        queryKey: ["agent-commerce-project", userId, projectId],
        queryFn: ({ signal }) => readCommerceProject(projectId, signal),
        enabled: !!projectId,
    });
    const project = detail.data?.project;
    const images = detail.data?.images.filter((row) => (row.skuId || "") === skuId) ?? [];
    const chosen = images.find((row) => row.id === imageId);
    const slot = { projectId, imageId: imageId || "", taskId: chosen?.taskId || "", roundId: project?.activeRoundId || "", skuId };
    const outputs = useQuery({
        ...common,
        queryKey: ["agent-commerce-outputs", userId, project?.revision, slot],
        queryFn: ({ signal }) => readCommerceOutputs(slot, signal),
        enabled: !!chosen && !!slot.taskId,
    });
    const chooseProject = (id: string) => {
        setProjectId(id);
        setSkuId(undefined);
        setImageId(undefined);
        setIndex(undefined);
        onSelect({ type });
    };
    const chooseSKU = (id: string) => {
        setSkuId(id);
        setImageId(undefined);
        setIndex(undefined);
        onSelect({ type });
    };
    const version = binding && project ? String(project.revision) : undefined;
    const currentSKU = !skuId || detail.data?.activeIds.includes(skuId);
    const failure = list.error || detail.error || outputs.error;
    return (
        <>
            <Form.Item label="电商项目">
                <Select
                    aria-label="电商项目"
                    disabled={disabled}
                    value={projectId || undefined}
                    onChange={chooseProject}
                    placeholder="选择已保存的项目"
                    showSearch={{ optionFilterProp: "label" }}
                    loading={list.isFetching}
                    options={list.data?.projects.map((p) => option(p.id, p.name))}
                />
                {list.data && list.data.total > 20 && (
                    <div className="mt-2 flex items-center justify-end gap-2 text-caption">
                        <Button
                            size="small"
                            disabled={disabled || page <= 1}
                            onClick={() => {
                                chooseProject("");
                                setPage(page - 1);
                            }}
                        >
                            上一页
                        </Button>
                        第 {page} 页
                        <Button
                            size="small"
                            disabled={disabled || page * 20 >= list.data.total}
                            onClick={() => {
                                chooseProject("");
                                setPage(page + 1);
                            }}
                        >
                            下一页
                        </Button>
                    </div>
                )}
            </Form.Item>
            {!!projectId && detail.isPending && <Spin aria-label="读取商品方案" />}
            {detail.data && (
                <>
                    <Form.Item label="商品或款式" extra="选择具体款式后，仅显示该款式在当前轮次中的图位。">
                        <Select
                            aria-label="商品或款式"
                            disabled={disabled}
                            value={skuId}
                            onChange={chooseSKU}
                            placeholder="请选择款式"
                            options={[{ value: "", label: "商品公共资料" }, ...detail.data.skus.map((s) => option(s.id, [s.name, s.color, s.spec].filter(Boolean).join(" · ")))]}
                        />
                    </Form.Item>
                    {skuId !== undefined && (
                        <Form.Item label="使用内容">
                            <Select
                                aria-label="使用内容"
                                value={imageId}
                                disabled={disabled}
                                placeholder="选择商品资料或图位"
                                onChange={(id: string) => {
                                    setImageId(id);
                                    setIndex(undefined);
                                    onSelect(id === "" && currentSKU ? { type, id: projectId, subId: skuId || undefined, version } : { type });
                                }}
                                options={[...(currentSKU ? [{ value: "", label: "仅使用商品资料" }] : []), ...images.map((row) => option(row.id, [row.imageType, row.language, row.theme].filter(Boolean).join(" · ")))]}
                            />
                        </Form.Item>
                    )}
                </>
            )}
            {!!chosen && outputs.isPending && <Spin aria-label="核对原图与采用版本" />}
            {outputs.data && (
                <Form.Item label="选择一张实际输出" extra="每个输出分别核对原图和已采用版本。切换款式或图位后需重新选择。">
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {outputs.data.map((row) => (
                            <button
                                key={row.outputIndex}
                                type="button"
                                aria-pressed={index === row.outputIndex}
                                disabled={disabled}
                                className="min-w-0 cursor-pointer rounded-lg border border-border p-2 text-left text-caption hover:bg-secondary/70 focus-visible:outline-2 aria-pressed:bg-secondary aria-pressed:ring-1"
                                onClick={() => {
                                    setIndex(row.outputIndex);
                                    onSelect({ ...row, version });
                                }}
                            >
                                <CachedResourceImage storageKey={resourceStorageKey(row.resourceId)} alt={`输出 ${row.outputIndex + 1}`} variant="thumbnail" className="aspect-square w-full rounded-md object-contain" fallback="缩略图不可用" />
                                <span className="mt-1 block">
                                    第 {row.outputIndex + 1} 张 · {row.deliverableId ? `成品 v${row.deliverableVersion}` : "原图"}
                                </span>
                                <span className="block break-all text-muted-foreground">{row.resourceId}</span>
                            </button>
                        ))}
                    </div>
                </Form.Item>
            )}
            {failure && (
                <Alert
                    type="error"
                    title={failure.message}
                    action={
                        <Button
                            size="small"
                            disabled={disabled}
                            onClick={() => {
                                chooseProject("");
                                void list.refetch();
                            }}
                        >
                            刷新项目
                        </Button>
                    }
                />
            )}
        </>
    );
}

type ProfessionalPickerProps = { initialType?: "remake" | "persona"; userId: string; value: AgentMemorySource[]; onChange: (sources: AgentMemorySource[]) => void; disabled?: boolean };
function ProfessionalRecordFields({ userId, type, onSelect, disabled }: SourceEditorProps & { type: "persona" | "remake" }) {
    const [source, setSource] = useState<AgentMemorySource>({ type });
    const choices = useQuery({
        queryKey: ["agent-turn-sources", userId, type],
        queryFn: ({ signal }) => sourceChoices(type, undefined, signal),
        gcTime: 0,
        staleTime: Infinity,
    });
    const record = choices.data?.find((r) => r.value === source.id);
    const variants = source.subId ? record?.children?.find((item) => item.value === source.subId)?.variants : record?.variants;
    const select = (next: AgentMemorySource) => {
        setSource(next);
        onSelect(next);
    };
    return (
        <>
            <Form.Item label={sources[type]}>
                <Select
                    aria-label={sources[type]}
                    showSearch={{ optionFilterProp: "label" }}
                    loading={choices.isFetching}
                    placeholder="选择本人已保存的档案"
                    disabled={disabled}
                    options={choices.data?.map(({ value, label }) => ({ value, label }))}
                    value={source.id}
                    onChange={(id: string) => {
                        const record = choices.data?.find((r) => r.value === id);
                        if (record?.version) select({ type, id, version: String(record.version) });
                    }}
                />
            </Form.Item>
            {choices.isError && (
                <Alert
                    type="error"
                    title={choices.error.message}
                    action={
                        <Button size="small" onClick={() => void choices.refetch()}>
                            重试
                        </Button>
                    }
                />
            )}
            {record && !!record.children?.length && (
                <Form.Item label={type === "persona" ? "指定造型（可选）" : "指定镜头（可选）"}>
                    <Select
                        aria-label={type === "persona" ? "指定造型" : "指定镜头"}
                        disabled={disabled}
                        allowClear
                        value={source.subId}
                        options={record.children}
                        onChange={(subId?: string) => select({ type, id: source.id, version: source.version, subId })}
                    />
                </Form.Item>
            )}
            {!!variants?.length && (
                <Form.Item label={type === "persona" ? "参考角度（可选）" : "关键帧或制作结果（可选）"}>
                    <Select aria-label={type === "persona" ? "参考角度" : "关键帧"} disabled={disabled} allowClear value={source.variantId} options={variants} onChange={(variantId?: string) => select({ ...source, variantId })} />
                </Form.Item>
            )}
        </>
    );
}

function sourceTitle(s: AgentMemorySource) {
    return [sources[s.type], s.id, s.version && `v${s.version}`, s.subId, s.variantId, s.resourceId, s.outputIndex == null ? "" : `输出 ${s.outputIndex + 1}`, s.deliverableVersion ? `成品 v${s.deliverableVersion}` : ""].filter(Boolean).join(" · ");
}
function TurnSources({ userId, value, onChange, disabled, initialType = "persona" }: ProfessionalPickerProps) {
    const [source, setSource] = useState<AgentMemorySource>({ type: initialType });
    const duplicate = value.some((v) => v.type === source.type && v.id === source.id && v.subId === source.subId && v.variantId === source.variantId && v.outputIndex === source.outputIndex);
    const ready = !!source.id && !duplicate && value.length < 8 && !disabled;
    const live = () => getActiveUserScope() === userId && !isUserSessionInvalidated();
    const [sequence, setSequence] = useState(0);
    return (
        <div data-canvas-no-zoom data-canvas-wheel-scroll className="flex max-h-[70dvh] flex-col gap-3 overflow-y-auto overscroll-contain">
            <p className="text-caption text-muted-foreground">本轮仅提供所选来源的查询权限。查看资料不授权生成或付费质检。{source.type === "remake" && " 双片对照请依次加入原片和成片档案，均不指定单镜或关键帧。"}</p>
            <ul className="divide-y divide-border">
                {value.map((row, i) => (
                    <li key={i} className="flex items-center justify-between gap-2 py-1 text-caption">
                        <span className="break-all">
                            来源 {i} · {sourceTitle(row)}
                        </span>
                        <Button
                            disabled={disabled}
                            size="small"
                            onClick={() => {
                                if (live()) onChange(value.filter((_, index) => index !== i));
                            }}
                        >
                            移除
                        </Button>
                    </li>
                ))}
            </ul>
            <Segmented
                aria-label="专业来源类别"
                value={source.type}
                disabled={disabled}
                options={["persona", "ecommerce", "remake"].map((v) => ({ value: v, label: sources[v as SourceType] }))}
                onChange={(value) => setSource({ type: value as SourceType })}
            />
            <Form layout="vertical" component="div" requiredMark={false} disabled={disabled} key={`${source.type}-${sequence}`}>
                {source.type === "ecommerce" ? (
                    <CommerceSourceFields userId={userId} onSelect={setSource} disabled={disabled} binding />
                ) : (
                    (source.type === "persona" || source.type === "remake") && <ProfessionalRecordFields userId={userId} type={source.type} onSelect={setSource} disabled={disabled} />
                )}
            </Form>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-caption text-muted-foreground">{duplicate ? "该来源已加入本轮。" : `已选择 ${value.length}/8 个来源`}</span>
                <Button
                    type="primary"
                    disabled={!ready}
                    onClick={() => {
                        if (!live() || !ready) return;
                        onChange([...value, source]);
                        setSource({ type: source.type });
                        setSequence(sequence + 1);
                    }}
                >
                    加入本轮
                </Button>
            </div>
        </div>
    );
}

export function AgentProfessionalSourcePicker(props: ProfessionalPickerProps) {
    const [open, setOpen] = useState(false);
    const current = useUserStore((state) => state.user?.id);
    useEffect(() => {
        if (!open) return;
        const unsubscribe = subscribeUserSessionInvalidation(() => setOpen(false));
        return () => {
            unsubscribe();
        };
    }, [open]);
    if (!props.userId || current !== props.userId || getActiveUserScope() !== props.userId || isUserSessionInvalidated()) return null;
    return (
        <>
            <Button disabled={props.disabled} title="绑定本轮专业来源" aria-label="专业来源" size="small" type="text" icon={<Library className="size-4" aria-hidden />} onClick={() => setOpen(true)}>
                {props.value.length ? `来源 ${props.value.length}` : "专业来源"}
            </Button>
            <AppModal open={open} title="本轮专业来源" centered width={560} footer={null} onCancel={() => setOpen(false)}>
                {open && <TurnSources key={props.userId} {...props} />}
            </AppModal>
        </>
    );
}

type EditorProps = Context & { item?: AgentMemoryItem; busy: boolean; onSubmit: (proposal: AgentMemoryProposal) => void };
function MemoryEditor({ scope, userId, projectId, canvasId, drama, item, busy, onSubmit }: EditorProps) {
    const [kind, setKind] = useState<AgentMemorySubject>(item?.subjectKind ?? "project");
    const [facet, setFacet] = useState<AgentMemoryFacet>(item?.facet ?? "description");
    const [subject, setSubject] = useState(item?.subjectId ?? "");
    const [value, setValue] = useState("");
    const [source, setSource] = useState<AgentMemorySource>({ type: "manual" });
    const { type } = source;
    const canvas = useGlobalAgentStore((state) => (state.canvas?.canvasId === canvasId ? state.canvas : null));
    const page = useGlobalAgentStore((state) => state.page?.context);
    const choices = useQuery({
        queryKey: ["agent-memory-sources", userId, scope.runId, scope.level, type, projectId],
        queryFn: ({ signal }) => sourceChoices(type, projectId, signal),
        enabled: ["asset", "persona", "remake"].includes(type),
        gcTime: 0,
    });
    const sourceOptions = (Object.keys(sources) as SourceType[]).filter((key) => {
        if ((key === "asset" || key === "shot") && (!projectId || drama)) return false;
        if ((key === "canvas" || key === "previs") && scope.level !== "canvas") return false;
        if (key === "drama" && !drama) return false;
        return (!targetKinds[key] || targetKinds[key].includes(kind)) && (!item || supportedFields(key, kind).includes(item.facet));
    });
    const selectSource = (key: SourceType) => {
        const labels = supportedFields(key, kind);
        if (!labels.includes(facet)) setFacet(labels[0]);
        if (key === "drama" && page?.kind === "drama" && kind === "shot") setSource({ type: key, id: page.episodeId, subId: page.shotId });
        else setSource({ type: key, id: key === "canvas" && canvas?.selectedNodeIds.length === 1 ? canvas.selectedNodeIds[0] : undefined });
    };
    const labels = sourceFields(type, kind, facet);
    const options = type === "canvas" ? canvas?.canvasNodes?.map((node) => option(node.id, node.title)) : choices.data;
    const record = options?.find((v) => v.value === source.id);
    const variants = source.subId ? record?.children?.find((row) => row.value === source.subId)?.variants : record?.variants;
    const requireSub = kind === "shot" && (type === "drama" || type === "previs");
    const requireVariant = type === "previs" && (kind === "character" || kind === "product");
    const sourceSubject = type === "drama" || type === "previs" || type === "canvas" ? (requireVariant ? source.variantId : kind === "shot" ? source.subId : undefined) || source.id : type === "ecommerce" && source.subId ? source.subId : source.id;
    const bound = type === "drama" || type === "previs" || (type === "canvas" && kind !== "character" && kind !== "project");
    const suggestedSubject = kind === "project" ? "" : sourceSubject?.trim() || "";
    const subjectId = !item && bound ? suggestedSubject : subject.trim() || suggestedSubject;
    const ready = (kind === "project" || subjectId !== "") && (type === "manual" ? Boolean(value.trim()) : Boolean(source.id?.trim()) && (!requireSub || Boolean(source.subId?.trim())) && (!requireVariant || Boolean(source.variantId?.trim())));
    const submit = () => {
        if (!ready || busy) return;
        onSubmit({
            action: "propose",
            id: item?.id,
            subjectKind: kind,
            subjectId,
            facet,
            source:
                type === "manual" ? { type } : type === "ecommerce" ? source : { type, id: source.id?.trim(), subId: source.subId?.trim() || undefined, variantId: source.variantId?.trim() || undefined, resourceId: source.resourceId?.trim() || undefined },
            value: type === "manual" ? value.trim() : undefined,
        });
    };
    return (
        <Form layout="vertical" requiredMark={false} onFinish={submit} disabled={busy}>
            <div className="grid grid-cols-2 gap-x-3">
                <Form.Item label="记忆对象" htmlFor="memory-kind">
                    <Select
                        id="memory-kind"
                        value={kind}
                        disabled={busy || Boolean(item)}
                        options={Object.entries(subjects).map(([value, label]) => ({ value, label }))}
                        onChange={(next: AgentMemorySubject) => {
                            setKind(next);
                            setFacet("description");
                            setSource({ type: "manual" });
                            setSubject("");
                            setValue("");
                        }}
                    />
                </Form.Item>
                <Form.Item label="来源" htmlFor="memory-source">
                    <Select id="memory-source" value={type} options={sourceOptions.map((value) => ({ value, label: sources[value] }))} onChange={selectSource} />
                </Form.Item>
            </div>
            <Form.Item label="记录内容" htmlFor="memory-facet">
                <Select
                    id="memory-facet"
                    value={facet}
                    disabled={busy || Boolean(item)}
                    options={supportedFields(type, kind).map((value) => ({ value, label: facets[value] }))}
                    onChange={(next: AgentMemoryFacet) => {
                        setFacet(next);
                        if (type !== "ecommerce") setSource({ type, id: source.id, subId: type === "persona" && next === "voice" ? undefined : source.subId });
                    }}
                />
            </Form.Item>
            {type === "ecommerce" ? (
                <CommerceSourceFields userId={userId} onSelect={setSource} disabled={busy} />
            ) : (
                type !== "manual" && (
                    <>
                        <Form.Item label={labels[0]} htmlFor="memory-source-id" extra={choices.isError ? "暂时无法读取选项，可以直接填写来源 ID。" : undefined}>
                            <AutoComplete id="memory-source-id" value={source.id ?? ""} options={options} filterOption={filterOption} onChange={(id) => setSource({ type, id })} placeholder={choices.isFetching ? "读取中…" : "选择或输入 ID"} />
                        </Form.Item>
                        <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
                            {labels[1] && (
                                <Form.Item label={labels[1] + (requireSub ? "" : "（可选）")} htmlFor="memory-source-sub">
                                    <AutoComplete
                                        id="memory-source-sub"
                                        value={source.subId ?? ""}
                                        options={options?.find((o) => o.value === source.id)?.children}
                                        filterOption={filterOption}
                                        onChange={(subId) => setSource({ type, id: source.id, subId })}
                                        placeholder="选择或输入 ID"
                                    />
                                </Form.Item>
                            )}
                            {labels[2] && (
                                <Form.Item label={labels[2] + (requireVariant ? "" : "（可选）")} htmlFor="memory-source-variant">
                                    <AutoComplete
                                        id="memory-source-variant"
                                        value={source.variantId ?? ""}
                                        options={variants}
                                        filterOption={filterOption}
                                        onChange={(variantId) => setSource({ ...source, variantId, resourceId: undefined })}
                                        placeholder={variants ? "选择或输入" : "输入 ID"}
                                    />
                                </Form.Item>
                            )}
                            {facet !== "voice" && (
                                <Form.Item label="指定素材 ID（可选）" htmlFor="memory-resource">
                                    <Input id="memory-resource" value={source.resourceId ?? ""} onChange={(event) => setSource({ ...source, resourceId: event.target.value })} placeholder="留空时按来源选择" />
                                </Form.Item>
                            )}
                        </div>
                    </>
                )
            )}
            <Form.Item label={subjects[kind] + "标识"} htmlFor="memory-subject" extra={bound ? "标识需与来源中的对象一致。" : undefined}>
                <Input
                    id="memory-subject"
                    maxLength={256}
                    disabled={busy || Boolean(item) || bound}
                    value={bound ? subjectId : subject}
                    onChange={(event) => setSubject(event.target.value)}
                    placeholder={kind === "project" ? "默认当前项目" : sourceSubject || "输入名称或编号，同一对象请使用同一标识"}
                />
            </Form.Item>
            {type === "manual" ? (
                <Form.Item label="记忆正文" htmlFor="memory-value">
                    <Input.TextArea id="memory-value" value={value} onChange={(event) => setValue(event.target.value)} maxLength={400} showCount autoSize={{ minRows: 3, maxRows: 6 }} placeholder="例如，回忆镜头中角色始终戴左侧银色发夹。" />
                </Form.Item>
            ) : (
                <p className="mb-4 text-caption text-muted-foreground">保存时读取当前来源资料。查看画面需要另行授权。</p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-caption text-muted-foreground">采纳前保留原有正式版本。</span>
                <Button type="primary" htmlType="submit" loading={busy} disabled={!ready || busy}>
                    保存候选
                </Button>
            </div>
        </Form>
    );
}

const revisionIsCandidate = (revision: AgentMemoryRevision) => revision.action === "propose" || revision.action === "inspect";
function Provenance({ revision }: { revision: AgentMemoryRevision }) {
    const src = revision.source;
    const coverage = revision.coverage;
    return (
        <div className="flex min-w-0 flex-col gap-1.5 break-words">
            <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
                <span>{evidenceLabels[revision.evidence] || "未核实"}</span>
                {src && <span>{sources[src.type]}</span>}
                {revision.adopted && <span>来源已采用</span>}
                {!revision.valid && <Tag>关联已失效</Tag>}
            </div>
            {revision.value && <p className="whitespace-pre-wrap text-body text-foreground">{revision.value}</p>}
            {coverage && (
                <section className="flex flex-col gap-1 rounded-md bg-secondary/60 p-2 text-caption">
                    <strong>
                        {coverage.shotIndex ? `镜头 ${coverage.shotIndex} · ` : ""}核验范围 [{coverage.startMs}, {coverage.endMs}) 毫秒 · 全长 {coverage.durationMs} 毫秒
                    </strong>
                    {coverage.anomalyId && <span>用户指定异常 · {coverage.anomalyId}</span>}
                    <span>已检查帧 · {coverage.sampledTimesMs.join("、")} 毫秒</span>
                    <span className="text-muted-foreground">未检查区间 · {coverage.unverifiedRanges.length ? coverage.unverifiedRanges.map((r) => `[${r.startMs}, ${r.endMs})`).join("、") + " 毫秒" : "无其他毫秒时点"}。静帧无法确认完整动作或声音。</span>
                </section>
            )}
            {revision.inference && <p className="whitespace-pre-wrap text-caption text-muted-foreground">模型推断 · {revision.inference}</p>}
            {src && src.type !== "manual" && (
                <details className="text-caption text-muted-foreground">
                    <summary className="cursor-pointer">查看来源与版本</summary>
                    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                        {(
                            [
                                ["来源", src.id],
                                [src.type === "ecommerce" ? "款式 SKU" : "关联项", src.subId],
                                [src.type === "ecommerce" ? "图位" : "版本项", src.variantId],
                                ["轮次", src.roundId],
                                ["任务", src.taskId],
                                ["输出", src.outputIndex == null ? undefined : `第 ${src.outputIndex + 1} 张`],
                                ["原图", src.sourceResourceId],
                                ["成品", src.deliverableId ? `${src.deliverableId} · v${src.deliverableVersion}` : src.outputIndex != null ? "原图" : undefined],
                                ["采用修订", src.selectionRevision?.toString()],
                                ["来源版本", src.version],
                                ["素材", src.resourceId],
                                ["取帧时间", src.timeMs != null ? `${src.timeMs} 毫秒` : undefined],
                            ] as const
                        ).map(([name, value]) =>
                            value ? (
                                <div key={name} className="contents">
                                    <dt>{name}</dt>
                                    <dd className="break-all select-text">{value}</dd>
                                </div>
                            ) : null,
                        )}
                    </dl>
                </details>
            )}
        </div>
    );
}

function itemTitle(item: AgentMemoryItem) {
    return [subjects[item.subjectKind], item.subjectId, facets[item.facet]].join(" · ");
}

function RevisionHistory({ item, ctx, onChoose }: { item: AgentMemoryItem; ctx: Context; onChoose: (decision: Decision) => void }) {
    const history = useQuery({
        queryKey: ["agent-project-memory-versions", ctx.userId, ctx.scope.runId, ctx.scope.level, item.id, item.revision],
        queryFn: ({ signal }) => listAgentProjectMemoryRevisions(ctx.scope, item.id, signal),
        gcTime: 0,
        staleTime: 0,
    });
    const revisions = history.data?.items ?? [];
    const currentVersion = revisions.find((rev) => rev.id === item.confirmedRevisionId);
    if (history.isPending) return <Spin aria-label="正在读取版本" />;
    if (history.isError)
        return (
            <Alert
                type="error"
                title={history.error.message}
                action={
                    <Button size="small" onClick={() => void history.refetch()}>
                        重试
                    </Button>
                }
            />
        );
    return (
        <>
            {revisions.some((revision) => revision.revision > item.revision) && <Alert type="warning" title="记忆已有变更，请返回列表并刷新后继续。" />}
            {currentVersion && (
                <section className="flex flex-col gap-2 rounded-lg bg-secondary/60 p-3">
                    <h4 className="text-body font-medium">
                        {currentVersion.valid ? "当前采用" : "已停用"} · 第 {currentVersion.revision} 版
                    </h4>
                    <Provenance revision={currentVersion} />
                </section>
            )}
            <h4 className="text-body font-medium">版本记录</h4>
            <ol className="divide-y divide-border">
                {revisions.map((rev) => {
                    const active = item.confirmedRevisionId === rev.id;
                    const candidate = revisionIsCandidate(rev);
                    const canInspect = candidate && rev.valid && rev.evidence === "metadata" && rev.source?.resourceId && item.facet !== "voice" && (!rev.mediaKind || ["image", "video"].includes(rev.mediaKind));
                    return (
                        <li key={rev.id} className="flex flex-col gap-2 py-3">
                            <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
                                <span className="font-medium text-foreground">
                                    第 {rev.revision} 版 · {actions[rev.action] || "变更"}
                                </span>
                                <time dateTime={rev.createdAt}>{formatAbsoluteDateTime(rev.createdAt)}</time>
                                {active && <Tag>{rev.valid ? "当前采用" : "已失效"}</Tag>}
                            </div>
                            {candidate && !active && <Provenance revision={rev} />}
                            <div className="flex flex-wrap gap-2">
                                {canInspect && (
                                    <Button size="small" onClick={() => onChoose({ action: "inspect", target: rev })}>
                                        查看画面
                                    </Button>
                                )}
                                {candidate && !active && rev.valid && (
                                    <Button size="small" onClick={() => onChoose({ action: "confirm", target: rev })}>
                                        采纳此版
                                    </Button>
                                )}
                            </div>
                        </li>
                    );
                })}
            </ol>
        </>
    );
}

function Approval({ item, decision, busy, onCancel, onConfirm }: { item: AgentMemoryItem; decision: Decision; busy: boolean; onCancel: () => void; onConfirm: (credits?: number, target?: AgentVisionTarget) => void }) {
    const [credits, setCredits] = useState<number | null>(null);
    const { action } = decision;
    const inspect = action === "inspect";
    const video = decision.action === "inspect" && decision.target.mediaKind === "video" ? decision.target : undefined;
    const [mode, setMode] = useState<"light" | "shot" | "range" | "anomaly">("light");
    const [shot, setShot] = useState<number | null>(null);
    const [start, setStart] = useState<number | null>(null);
    const [end, setEnd] = useState<number | null>(null);
    const [anomaly, setAnomaly] = useState("");
    const maxMs = Math.min(600_000, video?.durationMs || 600_000);
    let target: AgentVisionTarget | undefined;
    if (video && mode === "shot" && shot != null && Number.isSafeInteger(shot) && shot > 0 && shot <= 240) target = { shotIndex: shot };
    if (video && (mode === "range" || mode === "anomaly") && start != null && end != null && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end && end <= maxMs && (mode !== "anomaly" || !!anomaly.trim())) {
        target = { startMs: start, endMs: end, anomalyId: mode === "anomaly" ? anomaly.trim() : undefined };
    }
    const enabled = !inspect || Boolean(credits && credits > 0 && Number.isFinite(credits) && (mode === "light" || target));
    const label = { confirm: "确认采纳", inspect: "授权查看", undo: "撤销采纳", delete: "删除记忆" }[action];
    return (
        <div className="flex flex-col gap-4">
            {"target" in decision && (
                <section className="flex flex-col gap-2">
                    <h4 className="text-body font-medium">第 {decision.target.revision} 版</h4>
                    <Provenance revision={decision.target} />
                </section>
            )}
            {action === "confirm" &&
                (item.confirmed ? (
                    <section className="flex flex-col gap-2 rounded-lg bg-secondary/60 p-3">
                        <h4 className="text-body font-medium">将替换第 {item.confirmed.revision} 版</h4>
                        <Provenance revision={item.confirmed} />
                    </section>
                ) : (
                    <p>采纳后，助手可在当前范围的相关任务中引用此版。</p>
                ))}
            {action === "delete" && <Alert type="warning" showIcon title="将清除所有版本的正文与证据引用，删除后无法撤销。原始素材会保留。" />}
            {action === "undo" && <p>撤销当前采纳并复核上一版来源。没有上一版时，该条记忆将不再被引用。</p>}
            {inspect && (
                <>
                    {video && (
                        <>
                            <div className="flex flex-wrap gap-2">
                                <Segmented<"light" | "shot" | "range" | "anomaly">
                                    disabled={busy}
                                    aria-label="视频核验方式"
                                    value={mode}
                                    onChange={(v) => {
                                        setMode(v);
                                        setCredits(null);
                                    }}
                                    options={[
                                        { value: "light", label: "轻量" },
                                        { value: "shot", label: "按镜头" },
                                        { value: "range", label: "时间段" },
                                        { value: "anomaly", label: "异常区间" },
                                    ]}
                                />
                            </div>
                            {mode === "shot" && (
                                <label className="flex flex-wrap items-center gap-2">
                                    拆镜编号
                                    <InputNumber<number>
                                        min={1}
                                        max={240}
                                        precision={0}
                                        value={shot}
                                        onChange={(v) => {
                                            setShot(v);
                                            setCredits(null);
                                        }}
                                        disabled={busy}
                                        placeholder="从 1 开始"
                                    />
                                </label>
                            )}
                            {(mode === "anomaly" || mode === "range") && (
                                <div className="grid grid-cols-2 gap-3">
                                    {mode === "anomaly" && (
                                        <label className="col-span-2">
                                            异常标识（仅作核验线索）
                                            <Input
                                                value={anomaly}
                                                onChange={(e) => {
                                                    setAnomaly(e.target.value);
                                                    setCredits(null);
                                                }}
                                                maxLength={64}
                                                disabled={busy}
                                            />
                                        </label>
                                    )}
                                    <label>
                                        开始（毫秒）
                                        <InputNumber<number>
                                            className="w-full"
                                            min={0}
                                            max={maxMs - 1}
                                            precision={0}
                                            value={start}
                                            onChange={(v) => {
                                                setStart(v);
                                                setCredits(null);
                                            }}
                                            disabled={busy}
                                        />
                                    </label>
                                    <label>
                                        结束（不含，毫秒）
                                        <InputNumber<number>
                                            className="w-full"
                                            min={1}
                                            max={maxMs}
                                            precision={0}
                                            value={end}
                                            onChange={(v) => {
                                                setEnd(v);
                                                setCredits(null);
                                            }}
                                            disabled={busy}
                                        />
                                    </label>
                                    {!target && (
                                        <p className="col-span-2 text-caption text-muted-foreground">
                                            请指定有效的时间段，结束时间须大于开始时间且不超过 {maxMs} 毫秒。{mode === "anomaly" ? "请同时填写异常标识。" : ""}
                                        </p>
                                    )}
                                </div>
                            )}
                            <p className="text-caption text-muted-foreground">
                                {video.durationMs ? `原片时长 ${video.durationMs} 毫秒。` : "原片时长待核实。"}每轮可轻量核验一次、额外定向核验两次。每次最多发送三张关键帧，同一时间仅可核验一项。未抽样的时段不作结论。
                            </p>
                        </>
                    )}
                    <Alert type="info" showIcon title={target ? "本次定向复核需单独授权" : "本次授权可能产生费用"} description="仅使用本轮原模型渠道进行一次分析，受本次上限及剩余预算共同限制。观察结果保存为候选，模型推断单列。" />
                    <div className="flex flex-wrap items-center gap-3">
                        <label htmlFor="memory-credits">最高积分</label>
                        <InputNumber<number> className="min-w-40" id="memory-credits" value={credits} onChange={setCredits} min={0} precision={6} disabled={busy} placeholder="输入授权上限" />
                    </div>
                </>
            )}
            <div className="flex flex-wrap justify-end gap-2">
                <Button onClick={onCancel} disabled={busy}>
                    返回
                </Button>
                <Button type="primary" danger={action === "delete"} disabled={busy || !enabled} loading={busy} onClick={() => onConfirm(credits ?? undefined, target)}>
                    {label}
                </Button>
            </div>
        </div>
    );
}

function MemoryList({ items, onSelect }: { items: AgentMemoryItem[]; onSelect: (item: AgentMemoryItem) => void }) {
    const [search, setSearch] = useState("");
    const keyword = search.trim().toLowerCase();
    const visible = items.filter((item) => !keyword || [itemTitle(item), item.confirmed?.value, item.latest?.value].join(" ").toLowerCase().includes(keyword));
    if (!items.length) return <EmptyState icon={BookMarked} title="此范围还没有记忆" description="可记录角色外观、商品包装或镜头衔接，也可以关联专业模块中已保存的版本。" />;
    return (
        <>
            <Input allowClear value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索对象、属性或内容" aria-label="搜索记忆" />
            {!visible.length && <EmptyState size="compact" title="没有匹配的记忆" />}
            <ul className="divide-y divide-border">
                {visible.map((item) => {
                    const pending = item.latest && revisionIsCandidate(item.latest) && item.latest.id !== item.confirmedRevisionId;
                    return (
                        <li key={item.id}>
                            <button type="button" className="flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-secondary/60 focus-visible:outline-2" onClick={() => onSelect(item)}>
                                <span className="flex min-w-0 flex-1 flex-col gap-1">
                                    <span className="flex flex-wrap items-center gap-2">
                                        <span className="break-all text-body font-medium text-foreground">{itemTitle(item)}</span>
                                        <Tag>{item.state === "active" ? "已采用" : item.state === "invalid" ? "已失效" : "待采纳"}</Tag>
                                        {pending && item.confirmed && <Tag>有新候选</Tag>}
                                    </span>
                                    <span className="line-clamp-2 break-words text-caption text-muted-foreground">{item.confirmed?.value || item.latest?.value || "查看版本记录"}</span>
                                </span>
                                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                            </button>
                        </li>
                    );
                })}
            </ul>
        </>
    );
}

function MemoryWorkspace({ userId, canvasId, projectId, drama, runId, branch, onBudgetRefresh }: Props & { userId: string }) {
    const [level, setLevel] = useState<Level>(drama ? "project" : "canvas");
    const [selected, setSelected] = useState<AgentMemoryItem>();
    const [editing, setEditing] = useState(false);
    const [decision, setDecision] = useState<Decision>();
    const [busy, setBusy] = useState(false);
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<{ message: string; retry?: AgentMemoryChange }>();
    const [notice, setNotice] = useState("");
    const sending = useRef<AbortController | null>(null);
    const scope = { runId, level };
    const ctx = { canvasId, projectId, drama, userId, scope };
    const memories = useQuery({
        queryKey: ["agent-project-memories", userId, runId, level],
        queryFn: ({ signal }) => listAgentProjectMemories(scope, signal),
        gcTime: 0,
        staleTime: 0,
        refetchOnReconnect: false,
    });
    useEffect(
        () => () => {
            sending.current?.abort();
        },
        [],
    );
    const back = () => {
        setFailure(undefined);
        setNotice("");
        if (decision) setDecision(undefined);
        else if (editing) setEditing(false);
        else setSelected(undefined);
    };
    const refresh = async () => {
        setEditing(false);
        setSelected(undefined);
        setDecision(undefined);
        setFailure(undefined);
        setNotice("");
        await memories.refetch();
    };
    const change = async (input: AgentMemoryChange) => {
        if (sending.current || getActiveUserScope() !== userId || isUserSessionInvalidated()) return;
        const session = captureUserSession();
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        sending.current = controller;
        setBusy(true);
        setFailure(undefined);
        setNotice("");
        try {
            // Only an explicit confirmation starts this path. Polls, manual retries
            // and re-opening the same authorized task must use the same identity.
            const request = input.action === "inspect" ? { ...input, idempotencyKey: await sha256Hex(inspectionIdentity(input)) } : input;
            let refreshedTaskId = "";
            for (let poll = 0; ; poll++) {
                assertCurrentUserSession(session);
                if (signal.aborted) return;
                const result = await changeAgentProjectMemory(request, signal);
                assertCurrentUserSession(session);
                if (signal.aborted) return;
                if (input.action === "inspect" && result.taskId && result.taskId !== refreshedTaskId && result.status === "pending") {
                    refreshedTaskId = result.taskId;
                    onBudgetRefresh?.();
                }
                if (result.status !== "pending") {
                    if (!result.item && input.action !== "delete") throw new Error("未收到记忆版本，请刷新核对。");
                    if (input.action === "inspect" && (result.status !== "observed" || !result.taskId)) throw new Error("尚未收到有效的逐图观察回执，请核对原任务。");
                    setEditing(false);
                    setDecision(undefined);
                    setSelected(input.action === "delete" ? undefined : result.item);
                    setNotice({ propose: "已保存候选，采纳后生效。", confirm: "已采纳。", inspect: "已保存视觉候选，请核对后采纳。", undo: "已撤销采纳。", delete: "已删除记忆。" }[input.action]);
                    await memories.refetch();
                    return;
                }
                setPending(true);
                if (input.action !== "inspect" || poll >= 30) {
                    setFailure({ message: "任务尚未结束。可以稍后用本次授权核对原任务。", retry: request });
                    return;
                }
                await delay(Math.min(4_000 + poll * 1_000, 15_000), signal);
            }
        } catch (error) {
            if (signal.aborted) return;
            const conflict = error instanceof ApiError && error.status === 409;
            setFailure({
                message: conflict ? "版本或来源发生冲突。请刷新核对正式内容和候选版本。" : error instanceof Error ? error.message : "操作失败，请刷新核对。",
                retry: !(error instanceof ApiError) || error.retryable || error.status === undefined ? input : undefined,
            });
        } finally {
            sending.current = null;
            if (!signal.aborted) {
                if (input.action === "inspect") onBudgetRefresh?.();
                setBusy(false);
                setPending(false);
            }
        }
    };
    const propose = (proposal: AgentMemoryProposal) => void change({ ...proposal, ...scope, expectedRevision: selected?.revision ?? 0, idempotencyKey: createClientId() });
    const apply = (credits?: number, target?: AgentVisionTarget) => {
        if (!decision || !selected) return;
        const base = { ...scope, id: selected.id, expectedRevision: selected.revision, idempotencyKey: createClientId() };
        if (decision.action === "inspect") {
            if (credits && credits > 0 && Number.isFinite(credits)) void change({ ...base, action: "inspect", targetRevisionId: decision.target.id, maxCredits: credits, target });
        } else if (decision.action === "confirm") void change({ ...base, action: "confirm", targetRevisionId: decision.target.id });
        else void change({ ...base, action: decision.action });
    };
    const choose = (choice: Decision) => {
        setDecision(choice);
        setNotice("");
    };
    const compose = () => {
        setNotice("");
        setEditing(true);
    };
    const root = !selected && !editing;
    return (
        <div className="flex max-h-[min(72dvh,46rem)] min-h-0 flex-col gap-3" data-canvas-no-zoom data-canvas-wheel-scroll>
            <div className="flex flex-wrap items-center justify-between gap-2">
                {root && !drama ? (
                    <Segmented<Level>
                        value={level}
                        onChange={(next) => {
                            setLevel(next);
                            setNotice("");
                            setFailure(undefined);
                        }}
                        options={[
                            { value: "canvas", label: "仅此画布" },
                            { value: "project", label: "整个项目" },
                        ]}
                        aria-label="记忆范围"
                    />
                ) : root ? (
                    <span>当前短剧作品</span>
                ) : (
                    <Button icon={<ArrowLeft className="size-4" aria-hidden />} disabled={busy} onClick={back}>
                        返回
                    </Button>
                )}
                {root && (
                    <div className="flex items-center gap-2">
                        <Button aria-label="刷新记忆" icon={<RefreshCw className="size-4" aria-hidden />} loading={memories.isFetching} onClick={() => void refresh()} />
                        <Button type="primary" icon={<Plus className="size-4" aria-hidden />} disabled={!memories.isSuccess} onClick={compose}>
                            新增候选
                        </Button>
                    </div>
                )}
                {!root && (
                    <span className="text-caption text-muted-foreground">
                        {level === "project" ? "项目" : "画布"} · {editing ? "新增候选" : decision ? "确认操作" : "记忆详情"}
                    </span>
                )}
            </div>
            {branch && <p className="text-caption text-muted-foreground">当前创作分支的记忆与原会话分开保存。</p>}
            {selected && <h3 className="break-all text-body font-medium">{itemTitle(selected)}</h3>}
            {notice && (
                <div role="status" className="text-caption text-muted-foreground">
                    {notice}
                </div>
            )}
            {pending && <Alert type="info" showIcon title="已提交，正在核对画面分析结果" description="关闭窗口会停止查询，已提交的任务仍可能产生费用。" />}
            {failure && (
                <Alert
                    type="error"
                    showIcon
                    title={failure.message}
                    action={
                        <div className="flex flex-wrap gap-1">
                            {failure.retry && (
                                <Button size="small" onClick={() => failure.retry && void change(failure.retry)}>
                                    {failure.retry.action === "inspect" ? `核对原任务（上限 ${failure.retry.maxCredits} 积分）` : "重试原操作"}
                                </Button>
                            )}
                            <Button size="small" onClick={() => void refresh()}>
                                刷新
                            </Button>
                        </div>
                    }
                />
            )}
            <div key={decision?.action || (editing ? "editing" : (selected?.id ?? level))} className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-1">
                {editing ? (
                    <MemoryEditor {...ctx} item={selected} busy={busy} onSubmit={propose} />
                ) : selected && decision ? (
                    <Approval item={selected} decision={decision} busy={busy} onCancel={back} onConfirm={apply} />
                ) : selected ? (
                    <RevisionHistory item={selected} ctx={ctx} onChoose={choose} />
                ) : memories.isPending ? (
                    <Spin aria-label="正在读取项目记忆" />
                ) : memories.isError ? (
                    <Alert type="error" title={memories.error.message} description={memories.error instanceof ApiError && memories.error.status === 404 ? "请在当前画布或作品中完成一轮已授权读取的对话，再打开项目记忆。" : undefined} />
                ) : (
                    <MemoryList
                        items={memories.data.items ?? []}
                        onSelect={(item) => {
                            setSelected(item);
                            setNotice("");
                        }}
                    />
                )}
            </div>
            {selected && !editing && !decision && (
                <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
                    <Button danger onClick={() => choose({ action: "delete" })}>
                        删除记忆
                    </Button>
                    {selected.state === "active" && <Button onClick={() => choose({ action: "undo" })}>撤销采纳</Button>}
                    <Button type="primary" onClick={compose}>
                        新增版本
                    </Button>
                </div>
            )}
        </div>
    );
}

export function CanvasCloudAgentProjectMemory(props: Props) {
    const { open, onClose, userId, runId, canvasId, drama } = props;
    const current = useUserStore((state) => state.user?.id);
    useEffect(() => {
        if (!open) return;
        const unsubscribe = subscribeUserSessionInvalidation(onClose);
        return () => {
            unsubscribe();
        };
    }, [open, onClose]);
    if (!open || !userId || userId !== current || userId !== getActiveUserScope() || isUserSessionInvalidated() || !runId || (!canvasId && !drama)) return null;
    return (
        <AppModal open title="项目记忆" centered width={640} footer={null} onCancel={onClose}>
            <MemoryWorkspace key={JSON.stringify([userId, runId, canvasId, props.projectId, drama])} {...props} userId={userId} />
        </AppModal>
    );
}
