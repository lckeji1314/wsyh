import { App, Button, Input, Popconfirm, Select, Switch } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Film, History, ImageIcon, Layers, Pause, RefreshCw, RotateCcw, ScrollText, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ModelPicker } from "@/components/model-picker";
import { TextThinkingControl } from "@/components/text-thinking-control";
import { CreditStar } from "@/components/ui/credit-star";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { manualSyncRows, useCreativeRecord } from "@/hooks/use-creative-record";
import { configuredModelDisplayName } from "@/lib/model-selection";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { remakeModelOptions, remakeModels, type RemakeJob } from "@/lib/remake/generation-adapter";
import {
    adoptVersion,
    buildProduction,
    durationIssue,
    isProductionRecord,
    productionKind,
    quoteProduction,
    resolveComposite,
    reviseJob,
    runProduction,
    type ProductBatch,
    type ProductionData,
    type ProductionQuote,
    type ProductionRecord,
    type ProductionRow,
    type ProductionSettings,
    type ReferenceMode,
} from "@/lib/remake/production";
import type { RemakeDraft, RemakeKind } from "@/lib/remake/types";
import { getActiveUserScope } from "@/lib/user-scope";
import { deleteCreativeRecord, listCreativeRecords, saveCreativeRecord } from "@/services/api/creative-library";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { RemakeResults } from "./results";
import { ShotReferenceControls, QuotedVideoReference } from "./shot-reference";
import { RegionRepairEditor, RegionRepairPreview, type RegionRepairInput } from "./region-repair";
import { useProductionReviews } from "./use-production-reviews";
import "./production.css";

type Props = { draft: RemakeDraft; shotId?: string; batch?: ProductBatch; resumeId?: string; originalModel?: string; onHistoryChange?: () => void };
type Preview = { data: ProductionData; quote: ProductionQuote; label: string; record?: ProductionRecord };
const stateName = { ready: "待生成", pending: "已提交或待核对", done: "已完成", failed: "可重试" };
const formatName = { image: "图片", video: "视频", text: "文案" };
const credit = (price: number) => (price / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 }) + " 积分";
const labelOptions = (values: string[]) => values.map((value) => ({ label: value, value }));
const readable = (e: unknown) => (e instanceof Error ? e.message : "暂时无法完成操作，请稍后再试");
const suggestions = (kind: RemakeKind): Record<ReferenceMode, string> => ({
    prompt: kind === "text" ? "根据方案改写" : kind === "image" ? "文生图" : "文生视频",
    source: "带入原参考",
    references: "使用替换素材",
    first: "图生视频",
    pair: "首尾帧生成",
});

function settingsChoices(draft: RemakeDraft, kind: RemakeKind, batch?: ProductBatch, shotId?: string) {
    if (kind === "text") return [{ value: "prompt" as const, label: "按方案改写文案" }];
    const shots = shotId ? draft.plan.shots.filter((shot) => shot.id === shotId) : draft.plan.shots;
    const imageCount = Number(!!draft.persona?.imageResourceId) + (batch ? 1 : Object.values(draft.replacements ?? {}).filter(Boolean).length);
    const hasMotion = kind === "video" && !!draft.persona?.motionResourceId;
    const labels = suggestions(kind);
    const options: { value: ReferenceMode; label: string }[] = [];
    if (imageCount || hasMotion) options.push({ value: "references", label: kind === "image" ? "按替换素材生图" : "多素材参考" });
    if (batch && kind === "video" && imageCount === 1) options.push({ value: "first", label: "商品图作首帧" });
    if (!batch) {
        if (kind === "video") {
            if (imageCount <= 1 && (imageCount === 1 || shots.some((shot) => !!shot.firstResourceId) || (draft.source.kind === "image" && draft.source.resourceId))) options.push({ value: "first", label: labels.first });
            if (!imageCount && shots.some((s) => s.firstResourceId) && shots.some((s) => s.lastResourceId)) options.push({ value: "pair", label: labels.pair });
        }
        if (draft.source.kind === "image" && draft.source.resourceId) options.push({ value: "source", label: "参考原图" + (imageCount ? "和替换图" : "") });
        else if (draft.source.kind === "video" && (kind === "video" ? draft.source.resourceId : shots.some((s) => s.middleResourceId || s.firstResourceId))) options.push({ value: "source", label: kind === "video" ? "直接参考原片" : "以关键帧为参考" });
    }
    if (!batch) options.push({ value: "prompt", label: labels.prompt });
    return options;
}

function timing(job: RemakeJob, targetMs?: number) {
    if (job.kind !== "video") return "";
    return [targetMs && "目标 " + targetMs / 1000 + " 秒", Number(job.seconds) > 0 ? "模型档位 " + job.seconds + " 秒" : "时长由模型决定"].filter(Boolean).join(" · ");
}

function params(job: RemakeJob, targetMs?: number) {
    const images = (job.imageResourceIds?.length ?? 0) + Number(!!job.firstResourceId) + Number(!!job.lastResourceId);
    return [job.ratio, job.resolution, timing(job, targetMs), images > 0 && images + " 张参考图", job.videoResourceId && "1 段参考视频"].filter(Boolean).join(" · ");
}

export function RemakeProduction(props: Props) {
    // 输入变更时丢弃旧会话内的报价，已提交的项目仍可在生成记录中找回。
    const sessionKey = JSON.stringify([getActiveUserScope(), props.resumeId, props.originalModel, props.shotId, props.batch, props.draft.source, props.draft.plan, props.draft.persona, props.draft.replacements]);
    return <ProductionPanel key={sessionKey} {...props} />;
}

function ProductionPanel({ draft, shotId, batch, resumeId, originalModel, onHistoryChange }: Props) {
    const base = useEffectiveConfig();
    const { message, modal } = App.useApp();
    const client = useQueryClient();
    const historyKey = ["remake-productions", getActiveUserScope()];
    const history = useQuery({ queryKey: historyKey, queryFn: async ({ signal }) => (await listCreativeRecords<unknown>("remake", signal)).filter(isProductionRecord), staleTime: 0 });
    const [selected, setSelected] = useState(resumeId);
    const [record, setRecord] = useState<ProductionRecord>();
    const [prefs, setPrefs] = useState<Partial<ProductionSettings>>({});
    const [edits, setEdits] = useState<Record<string, string>>({});
    const [expanded, setExpanded] = useState("1");
    const [busy, setBusy] = useState<"quote" | "run" | "sync" | "save">();
    const [progress, setProgress] = useState("");
    const [textDraft, setTextDraft] = useState<{ operationId: string; text: string }>();
    const [notice, setNotice] = useState("");
    const [preview, setPreview] = useState<Preview>();
    const [region, setRegion] = useState<{ id: string; resourceId: string; version: number; mode: "edit" | "preview" }>();
    const [pausing, setPausing] = useState(false);
    const pause = useRef(false);
    const lock = useRef<AbortController | null>(null);
    useEffect(
        () => () => {
            lock.current?.abort();
        },
        [],
    );

    const detail = useCreativeRecord<ProductionData>(selected, (item) => item.kind === "remake" && isProductionRecord(item) && item.data.rows.some((row) => row.state === "pending"));
    const listed = history.data?.find((item) => item.id === selected);
    const latest = detail.data?.kind === "remake" && isProductionRecord(detail.data) && detail.data.version > (listed?.version ?? 0) ? detail.data : listed;
    const active = record ?? latest;
    const { dirty: reviewDirty, ...reviewProps } = useProductionReviews(active, (saved) => {
        remember(saved, true);
        onHistoryChange?.();
    });
    const outdated = !!latest && !!record && latest.version > record.version;
    const hasEdits = Object.keys(edits).length > 0;
    useEffect(() => {
        if (!busy && !preview && !region && !reviewDirty && !hasEdits && latest && (!record || outdated)) setRecord(latest);
    }, [busy, preview, region, reviewDirty, hasEdits, latest, record, outdated]);
    const kind = active?.data.draft.plan.kind ?? productionKind(draft, batch);
    const Icon = kind === "image" ? ImageIcon : kind === "video" ? Film : ScrollText;
    const models = useMemo(() => remakeModels(base, kind), [base, kind]);
    const allowedModels = useMemo(() => new Set(models), [models]);
    const unavailable = !!active && !models.includes(active.data.settings.model);
    const preferred = kind === "image" ? base.imageModel : kind === "video" ? base.videoModel : base.textModel;
    const choices = settingsChoices(draft, kind, batch, shotId);
    const hasShots = batch ? batch.templates.some((t) => t.data.plan.shots.length > 0) : draft.plan.shots.length > 0;
    const initialModel = originalModel ?? (models.includes(preferred) ? preferred : (models[0] ?? ""));
    const model = prefs.model ?? (models.includes(initialModel) ? initialModel : "");
    const mode = prefs.mode ?? choices[0]?.value ?? "prompt";
    const range = prefs.range ?? (hasShots && (kind === "video" || batch || (kind === "image" && draft.plan.shots.length > 1)) ? "shots" : "full");
    const useMotion = prefs.useMotion ?? !!draft.persona?.motionResourceId;
    const settings = useMemo<ProductionSettings>(() => ({ ...prefs, model, mode, range, useMotion }), [prefs, model, mode, range, useMotion]);
    const source = useMemo(() => {
        if (active) return { data: active.data };
        if (selected) return { issue: history.isLoading ? "正在加载生成记录…" : "未能读取此记录，请重新选择" };
        if (!settings.model) return { issue: models.length ? "请选择生成模型并重新核价，原有记录将保留。" : "尚无可用的" + formatName[kind] + "模型，请先配置系统模型" };
        try {
            return { data: buildProduction(base, draft, settings, batch, shotId) };
        } catch (error) {
            return { issue: readable(error) };
        }
    }, [active, selected, history.isLoading, settings, base, draft, batch, shotId, kind, models.length]);
    const data = useMemo(() => {
        const original = source.data;
        if (!original || !Object.keys(edits).length) return original;
        return { ...original, rows: original.rows.map((row) => (Object.hasOwn(edits, row.id) && (row.state === "ready" || row.state === "failed") ? { ...row, job: { ...row.job, prompt: edits[row.id], renderHints: undefined } } : row)) };
    }, [source.data, edits]);
    const rows = data?.rows ?? [];
    const ready = rows.filter((r) => r.state === "ready");
    const failed = rows.filter((r) => r.state === "failed");
    const timingError = [...ready, ...failed].map(durationIssue).find(Boolean);
    const differs = !timingError && rows.some((row) => row.job.kind === "video" && row.expectedDurationMs && Number(row.job.seconds) > 0 && Number(row.job.seconds) * 1000 !== row.expectedDurationMs);
    const complete = rows.filter((r) => r.state === "done").length;
    const pending = rows.some((r) => r.state === "pending");
    const disabled = !!busy || !!preview || reviewDirty;
    const editing = region && rows.find((r) => r.id === region.id && r.resourceId === region.resourceId && r.state === "done" && active?.version === region.version);
    const regionRefs = editing && modelCapabilityConfigFor(base, editing.job.model).image?.references;
    const composite = editing?.pendingComposite;
    const modelOptions = remakeModelOptions(base, kind, unavailable ? "" : (active?.data.settings.model ?? model), rows[0]?.job);
    const results = useMemo(() => data?.rows.map((r) => ({ ...r, kind: r.job.kind, prompt: r.job.prompt })) ?? [], [data]);

    function openRecord(id?: string) {
        if (lock.current || reviewDirty) return;
        setRegion(undefined);
        if (!id && unavailable) setPrefs({ model: "" });
        setSelected(id);
        setRecord(undefined);
        setNotice("");
        setEdits({});
        setPreview(undefined);
        setExpanded("1");
    }
    function remember(value: ProductionRecord, preserveEdits = false) {
        setRecord(value);
        setSelected(value.id);
        if (!preserveEdits) setEdits({});
        client.setQueryData<ProductionRecord[]>(historyKey, (previous) => [value, ...(previous ?? []).filter((item) => item.id !== value.id)]);
    }
    function configure(patch: Partial<ProductionSettings>) {
        setPrefs((old) => ({ ...old, ...patch }));
        setNotice("");
        if (patch.mode || patch.range || "useMotion" in patch || "videoReference" in patch) setEdits({});
    }
    async function guarded(action: NonNullable<typeof busy>, fn: (signal: AbortSignal) => Promise<void>) {
        if (lock.current) return;
        const ctrl = new AbortController();
        lock.current = ctrl;
        setBusy(action);
        setNotice("");
        setProgress("");
        pause.current = false;
        setPausing(false);
        try {
            await fn(ctrl.signal);
        } catch (error) {
            if (!ctrl.signal.aborted) {
                setNotice(readable(error));
                if (region) void message.error(readable(error));
            }
        } finally {
            if (!ctrl.signal.aborted) {
                setBusy(undefined);
                setProgress("");
                setTextDraft(undefined);
                if (action !== "quote") {
                    void history.refetch();
                    onHistoryChange?.();
                }
            }
            lock.current = null;
        }
    }
    function checkPrice(items: ProductionRow[], label: string, repair?: string | RemakeJob) {
        if (disabled || !data || pending || unavailable) return;
        if (items.some((item) => item.pendingComposite)) {
            message.info("请先核对本项的局部返修预览");
            return;
        }
        return guarded("quote", async (signal) => {
            const job = typeof repair === "string" ? reviseJob(base, items[0], repair) : repair;
            const quote = await quoteProduction(
                base,
                data,
                items.map((item) => item.id),
                signal,
                (current) => setProgress("正在核价 " + current + " / " + items.length),
                job,
            );
            signal.throwIfAborted();
            setPreview({ data, quote, label, record: active });
        });
    }
    function editRegion(id: string, mode: "edit" | "preview" = "edit") {
        const row = rows.find((r) => r.id === id);
        if (!row?.resourceId || !active || disabled || pending || row.job.kind !== "image" || row.state !== "done") return;
        if (outdated) return void message.warning("请先载入最新生成进度");
        setRegion({ id, resourceId: row.resourceId, version: active.version, mode: row.pendingComposite ? "preview" : mode });
    }
    async function quoteRegion(input: RegionRepairInput) {
        if (!editing?.resourceId || outdated || !regionRefs) throw new Error("当前版本已变化，请重新打开本次返修");
        const { model, ratio, resolution } = editing.job;
        const images = [editing.resourceId];
        if (input.annotationResourceId) images.push(input.annotationResourceId);
        await checkPrice([editing], "局部返修", {
            kind: "image",
            model,
            ratio,
            resolution,
            prompt: input.prompt,
            imageResourceIds: images,
            revisionImageId: editing.resourceId,
            regionRepair: { maskResourceId: input.maskResourceId, protection: input.protection },
        });
    }
    async function finishComposite(row: ProductionRow, resourceId?: string) {
        if (!active || disabled || pending || outdated) throw new Error("请先同步制作记录再核对预览");
        const next = resolveComposite(row, resourceId);
        await guarded("save", async (signal) => {
            const saved = await saveCreativeRecord({ ...active, data: { ...active.data, rows: active.data.rows.map((item) => (item.id === row.id ? next : item)) } });
            signal.throwIfAborted();
            remember(saved, true);
            setRegion(undefined);
            void message.success(resourceId ? "已另存并采用合成版本" : "已保留原版本");
        });
    }
    function execute(value?: Preview) {
        if (!data || lock.current) return;
        setRegion(undefined);
        setPreview(undefined);
        if (value && !models.includes(value.data.settings.model)) {
            setNotice("原模型在网页中不可用，请重新选择并核价");
            return;
        }
        if (outdated || (value && (value.record?.id !== active?.id || value.record?.version !== active?.version))) {
            setNotice("生成进度已变化，请同步后重新核价");
            return;
        }
        void guarded(value ? "run" : "sync", async (signal) => {
            let input = value?.data ?? data;
            if (!value) {
                if (!active) return;
                const rows = await manualSyncRows(active, input.rows, detail.refetch, signal);
                if (!rows) {
                    message.info("已刷新工作单和生成进度");
                    return;
                }
                input = { ...input, rows };
            }
            await runProduction({
                data: input,
                current: active,
                signal,
                quote: value?.quote,
                shouldPause: () => pause.current,
                onSaved: remember,
                progress: setProgress,
                onTextDelta: (operationId, text) => setTextDraft({ operationId, text }),
            });
            if (!signal.aborted && pause.current) void message.success("已暂停后续任务，剩余项目需重新确认费用");
        });
    }
    function adoptRow(row: ProductionRow, taskId: string) {
        if (!active || !data) return;
        void guarded("save", async (signal) => {
            const next = adoptVersion(row, taskId);
            const saved = await saveCreativeRecord({ ...active, data: { ...data, rows: rows.map((item) => (item.id === row.id ? next : item)) } });
            signal.throwIfAborted();
            remember(saved);
        });
    }
    const firstReady = ready[0];
    const remaining = ready.length === rows.length ? "全部生成" : "生成剩余";
    const templateCount = batch?.templates.length ?? 0;
    const title = active?.name ?? (batch ? templateCount + " 个模板 × " + batch.products.length + " 件商品" : shotId ? "单镜试做" : formatName[kind] + "生成");
    const generationLabel = kind === "image" ? "逐张制作" : "逐镜制作";

    return (
        <section className="rm-produce-panel" aria-label="生成成品">
            <div className="rm-produce-stage">
                <div className="rm-produce-head">
                    <div className="rm-produce-heading">
                        <Icon size={17} aria-hidden />
                        <strong>{title}</strong>
                    </div>
                    <div className="rm-produce-actions">
                        {selected && (
                            <Button size="small" disabled={disabled} onClick={() => openRecord()}>
                                回到当前方案
                            </Button>
                        )}
                        <Select
                            aria-label="生成记录"
                            className="rm-produce-history"
                            prefix={<History size={14} />}
                            disabled={disabled}
                            value={selected}
                            placeholder="生成记录"
                            loading={history.isLoading}
                            onOpenChange={(open) => {
                                if (open) void history.refetch();
                            }}
                            onChange={openRecord}
                            options={(history.data ?? []).map((item) => ({ value: item.id, label: item.name + " · " + new Date(item.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) }))}
                            notFoundContent="暂无生成记录"
                        />
                        {active && (
                            <Popconfirm
                                title="删除这份生成记录？"
                                description="保留已入库的素材，删除后将无法在这里恢复本轮。"
                                okText="删除"
                                cancelText="取消"
                                onConfirm={() =>
                                    void guarded("save", async (signal) => {
                                        await deleteCreativeRecord(active.id, active.version);
                                        signal.throwIfAborted();
                                        setSelected(undefined);
                                        setRecord(undefined);
                                        setEdits({});
                                    })
                                }
                            >
                                <Button type="text" danger icon={<Trash2 size={15} />} aria-label="删除生成记录" disabled={disabled || pending} />
                            </Popconfirm>
                        )}
                    </div>
                </div>
                <div className="rm-produce-config">
                    {(history.isError || detail.isError) && (
                        <div className="rm-produce-warning" role="alert">
                            生成记录加载失败{" "}
                            <Button type="link" size="small" disabled={disabled} onClick={() => (detail.isError ? void detail.refetch() : void history.refetch())}>
                                重试
                            </Button>
                        </div>
                    )}
                    {active ? (
                        <div className="rm-produce-summary">
                            <Layers size={15} />
                            <strong>已保存的生成方案</strong>
                            <span>{unavailable ? active.data.settings.model : configuredModelDisplayName(base, active.data.settings.model)}</span>
                            <span>
                                已完成 {complete} / {rows.length}
                            </span>
                            {outdated && (
                                <Button
                                    type="link"
                                    size="small"
                                    disabled={disabled}
                                    onClick={() => {
                                        const reload = () => openRecord(active.id);
                                        if (hasEdits) modal.confirm({ title: "载入最新进度？", content: "本轮未保存的提示词将被替换。", okText: "载入", cancelText: "继续编辑", onOk: reload });
                                        else reload();
                                    }}
                                >
                                    载入最新进度
                                </Button>
                            )}
                        </div>
                    ) : (
                        !selected && (
                            <>
                                <div className="rm-produce-settings">
                                    <div className="rm-produce-field">
                                        <span>生成模型</span>
                                        <ModelPicker
                                            ariaLabel="生成模型"
                                            capability={kind}
                                            className="creation-model-picker rm-model-picker"
                                            config={base}
                                            disabled={disabled}
                                            fullWidth
                                            modelFilter={(candidate) => allowedModels.has(candidate)}
                                            placeholder="请选择模型"
                                            preferGroupListOnMobile
                                            showConfiguredModelName
                                            showOptionPrices
                                            showSelectedPrice={false}
                                            value={model || undefined}
                                            variant="creation"
                                            onChange={(value) => {
                                                if (!disabled && value !== model && allowedModels.has(value)) {
                                                    configure({ model: value, thinkingLevel: undefined, ratio: undefined, seconds: undefined, resolution: undefined });
                                                }
                                            }}
                                        />
                                        {kind === "text" && <TextThinkingControl config={base} model={model} disabled={disabled} value={settings.thinkingLevel} onChange={(thinkingLevel) => configure({ thinkingLevel })} />}
                                    </div>
                                    {kind !== "text" && (
                                        <label>
                                            <span>输入方式</span>
                                            <Select<ReferenceMode>
                                                aria-label="输入方式"
                                                value={mode}
                                                disabled={disabled || choices.length === 1}
                                                options={choices}
                                                onChange={(value) => configure({ mode: value, ratio: undefined, seconds: undefined, resolution: undefined })}
                                            />
                                        </label>
                                    )}
                                    {!shotId && hasShots && !batch && kind !== "text" && (
                                        <label>
                                            <span>生成范围</span>
                                            <Select<ProductionSettings["range"]>
                                                aria-label="生成范围"
                                                value={range}
                                                disabled={disabled}
                                                options={[
                                                    { value: "shots", label: generationLabel },
                                                    { value: "full", label: kind === "image" ? "生成整张" : "生成整段" },
                                                ]}
                                                onChange={(value) => configure({ range: value })}
                                            />
                                        </label>
                                    )}
                                    {modelOptions.ratios.length > 0 && (
                                        <label>
                                            <span>画幅</span>
                                            <Select aria-label="生成画幅" value={settings.ratio ?? modelOptions.ratios[0]} disabled={disabled} options={labelOptions(modelOptions.ratios)} onChange={(value) => configure({ ratio: value })} />
                                        </label>
                                    )}
                                    {modelOptions.resolutions.length > 0 && (
                                        <label>
                                            <span>分辨率</span>
                                            <Select
                                                aria-label="生成分辨率"
                                                value={settings.resolution ?? modelOptions.resolutions[0]}
                                                disabled={disabled}
                                                options={labelOptions(modelOptions.resolutions)}
                                                onChange={(value) => configure({ resolution: value })}
                                            />
                                        </label>
                                    )}
                                    {modelOptions.seconds.length > 0 && (
                                        <label>
                                            <span>生成时长</span>
                                            <Select
                                                aria-label="生成时长"
                                                value={settings.seconds ?? "match"}
                                                disabled={disabled}
                                                options={[{ value: "match", label: range === "full" && !shotId ? "按整段目标匹配" : "匹配最近时长" }, ...modelOptions.seconds.map((value) => ({ value, label: value + " 秒" }))]}
                                                onChange={(value) => configure({ seconds: value === "match" ? undefined : value })}
                                            />
                                        </label>
                                    )}
                                    {mode === "references" && kind === "video" && draft.persona?.motionResourceId && (
                                        <label>
                                            <span>数字人动作参考</span>
                                            <Switch aria-label="带入数字人动作视频" checked={useMotion} disabled={disabled} onChange={(value) => configure({ useMotion: value, ratio: undefined, seconds: undefined, resolution: undefined })} />
                                        </label>
                                    )}
                                </div>
                                {kind !== "text" && mode === "prompt" && <p className="rm-produce-hint">仅使用下方文字，原片、图片和数字人参考素材不会随任务发送。</p>}
                                {kind === "video" && mode === "source" && draft.source.kind === "video" && <ShotReferenceControls draft={draft} shotId={shotId} settings={settings} disabled={disabled} onChange={configure} />}
                                {mode === "first" && <p className="rm-produce-hint">使用单张替换图或对应镜头的起始帧作为首帧。</p>}
                                {Object.keys(edits).length > 0 && <p className="rm-produce-hint">已编辑本轮提示词。更换输入方式、参考素材或范围后将按方案重新组装。</p>}
                            </>
                        )
                    )}
                    {unavailable && (
                        <div role="status" className="rm-produce-warning">
                            网页中找不到原模型。已生成的作品可继续查看。使用原模型可从 MCP 继续，改用网页模型请点击「回到当前方案」，重新选择并核价。
                        </div>
                    )}
                    {timingError && (
                        <div role="alert" className="rm-produce-warning">
                            {timingError}
                        </div>
                    )}
                    {differs && <p className="rm-produce-hint">部分模型档位与目标时长不同。请核对清单，必要时返回改编调整时长或拆镜。质检仍采用原目标。</p>}
                    {(notice || source.issue) && (
                        <div role="alert" className="rm-produce-warning">
                            {notice || source.issue}
                        </div>
                    )}
                </div>
                {data && (
                    <>
                        <div className="rm-produce-row-head">
                            <strong>制作清单 · {rows.length} 项</strong>
                            <span>展开可校对各项提示词</span>
                        </div>
                        <div className="rm-produce-list">
                            {rows.map((row) => {
                                const open = expanded === row.id;
                                const editable = !unavailable && (row.state === "ready" || row.state === "failed");
                                return (
                                    <div key={row.id} className="rm-produce-row" data-state={row.state}>
                                        <div className="rm-produce-line">
                                            <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? "" : row.id)}>
                                                <span className="rm-produce-index">{row.id.padStart(2, "0")}</span>
                                                <span className="rm-produce-title">
                                                    <strong>{row.title}</strong>
                                                    {params(row.job, row.expectedDurationMs) && <small>{params(row.job, row.expectedDurationMs)}</small>}
                                                </span>
                                                <span className="rm-produce-state">
                                                    {row.state === "done" && <Check size={13} />}
                                                    {stateName[row.state]}
                                                </span>
                                                <ChevronDown size={15} aria-hidden />
                                            </button>
                                            {row.price !== undefined && <small>上次报价 {credit(row.price)}</small>}
                                            {editable && rows.length > 1 && (
                                                <Button size="small" disabled={disabled || pending} onClick={() => checkPrice([row], row.state === "failed" ? "重试此项" : "试做此项")}>
                                                    {row.state === "failed" ? "重试" : "试做"}
                                                </Button>
                                            )}
                                        </div>
                                        {row.error && <div className="rm-produce-error">{row.error}</div>}
                                        {row.pendingComposite && (
                                            <div className="rm-produce-versions">
                                                <span>局部返修已生成，确认前仍使用原版本</span>
                                                <Button size="small" disabled={disabled || pending} onClick={() => editRegion(row.id, "preview")}>
                                                    核对合成预览
                                                </Button>
                                                <Popconfirm title="放弃本次合成，保留原版本？" onConfirm={() => finishComposite(row).catch((e) => message.error(readable(e)))}>
                                                    <Button size="small" disabled={disabled || pending || outdated}>
                                                        保留原版本
                                                    </Button>
                                                </Popconfirm>
                                            </div>
                                        )}
                                        {row.state === "pending" && textDraft && textDraft.operationId === row.operationId && (
                                            <div className="rm-produce-edit">
                                                <span className="rm-produce-hint">改写草稿 · 已接收 {textDraft.text.length} 个字符</span>
                                                <Input.TextArea aria-label={"第 " + row.id + " 项改写草稿"} readOnly value={textDraft.text} autoSize={{ minRows: 2, maxRows: 8 }} />
                                            </div>
                                        )}
                                        {open && (
                                            <div className="rm-produce-edit">
                                                <Input.TextArea
                                                    aria-label={"第 " + row.id + " 项提示词"}
                                                    readOnly={!editable || disabled || pending}
                                                    value={row.job.prompt}
                                                    autoSize={{ minRows: 2, maxRows: 7 }}
                                                    onChange={(event) => setEdits((prev) => ({ ...prev, [row.id]: event.target.value }))}
                                                />
                                                {(row.versions?.length ?? 0) > 0 && (
                                                    <div className="rm-produce-versions">
                                                        <span>之前的成品</span>
                                                        {row.versions?.map((version, i) => (
                                                            <Button size="small" key={version.taskId} disabled={disabled || pending} onClick={() => adoptRow(row, version.taskId)}>
                                                                采用版本 {i + 1}
                                                            </Button>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                        <div className="rm-produce-footer">
                            <span className="rm-produce-hint" aria-live="polite">
                                {progress || (pending ? "请同步任务，避免重复提交。" : complete === rows.length ? "本轮已完成，可在下方检查作品。" : unavailable ? "原方案和生成进度已保留。" : "先查看费用，确认后才开始生成。")}
                            </span>
                            <div className="rm-produce-actions">
                                {busy === "run" && (
                                    <Button
                                        disabled={pausing}
                                        icon={<Pause size={14} />}
                                        onClick={() => {
                                            pause.current = true;
                                            setPausing(true);
                                        }}
                                    >
                                        {pausing ? "将暂停后续" : "暂停后续"}
                                    </Button>
                                )}
                                {busy === "quote" && (
                                    <Button
                                        onClick={() => {
                                            lock.current?.abort();
                                            setBusy(undefined);
                                            setProgress("");
                                        }}
                                    >
                                        取消核价
                                    </Button>
                                )}
                                {!busy && pending && (
                                    <Button type="primary" icon={<RefreshCw size={15} />} onClick={() => execute()}>
                                        同步进度
                                    </Button>
                                )}
                                {!busy && !pending && !unavailable && (
                                    <>
                                        {failed.length > 0 && (
                                            <Button disabled={!!timingError} icon={<RotateCcw size={14} />} onClick={() => checkPrice(failed, "仅重试失败项")}>
                                                仅重试失败项 · {failed.length}
                                            </Button>
                                        )}
                                        {ready.length > 1 && !complete && <Button onClick={() => checkPrice([firstReady], "先试做一项")}>先试做一项</Button>}
                                        {ready.length > 0 && (
                                            <Button disabled={!!timingError} type="primary" onClick={() => checkPrice(ready, remaining)}>
                                                查看{ready.length === rows.length ? "" : "剩余"}报价 · {ready.length} 项
                                            </Button>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                    </>
                )}
            </div>
            {data && active && (
                <RemakeResults
                    key={active.id}
                    {...reviewProps}
                    reviewDisabled={!!busy || !!preview || pending || !!region}
                    onAdoptVersion={(id, taskId) => {
                        const row = rows.find((r) => r.id === id);
                        if (row) adoptRow(row, taskId);
                    }}
                    onLocalRepair={(id) => editRegion(id)}
                    draft={active.data.draft}
                    items={results}
                    disabled={disabled || pending || unavailable}
                    onRepair={(id, note) => {
                        const row = rows.find((item) => item.id === id);
                        if (row) checkPrice([row], "仅返修此项", note);
                    }}
                />
            )}
            {editing?.resourceId && region?.mode === "edit" && (
                <RegionRepairEditor resourceId={editing.resourceId} maxImages={regionRefs?.maxImages ?? 0} maskSupported={!!regionRefs?.maskSupported} busy={disabled} onClose={() => setRegion(undefined)} onQuote={quoteRegion} />
            )}
            {editing && region?.mode === "preview" && composite?.job.regionRepair?.protection && composite.resourceId && (
                <RegionRepairPreview protection={composite.job.regionRepair.protection} generatedResourceId={composite.resourceId} busy={disabled} onClose={() => setRegion(undefined)} onSave={(id) => finishComposite(editing, id)} />
            )}
            <AppModal title={preview?.label} open={!!preview} okText="确认费用并生成" cancelText="返回编辑" onCancel={() => setPreview(undefined)} onOk={() => execute(preview)} okButtonProps={{ disabled: !!busy || !preview }}>
                {preview && (
                    <div className="rm-produce-quote">
                        <p>
                            {configuredModelDisplayName(base, preview.data.settings.model)} · 此次只提交以下 {preview.quote.entries.length} 项
                        </p>
                        <div className="rm-produce-quote-list">
                            {preview.quote.entries.map((entry) => (
                                <div key={entry.id}>
                                    <span>
                                        {entry.id}. {preview.data.rows.find((row) => row.id === entry.id)?.title}
                                        {entry.job.kind === "video" && (
                                            <>
                                                <br />
                                                <small>{timing(entry.job, preview.data.rows.find((row) => row.id === entry.id)?.expectedDurationMs)}</small>
                                            </>
                                        )}
                                    </span>
                                    <strong>{credit(entry.price)}</strong>
                                    {entry.job.kind === "video" && entry.job.videoResourceId && <QuotedVideoReference resourceId={entry.job.videoResourceId} />}
                                    {entry.repair && <p>{entry.job.prompt}</p>}
                                </div>
                            ))}
                        </div>
                        <div className="rm-produce-total">
                            <span>本次预计</span>
                            <strong className="rm-produce-total-value">
                                <CreditStar className="size-4" />
                                <span>{credit(preview.quote.total)}</span>
                            </strong>
                        </div>
                        <small>任务按顺序提交，按实际用量结算。报价变化会暂停，已提交的任务将继续执行。</small>
                    </div>
                )}
            </AppModal>
        </section>
    );
}
