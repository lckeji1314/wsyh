import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Alert, Button, Input, Spin } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { ModelPicker } from "@/components/model-picker";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AnalysisOutcome } from "@/components/remake/analysis-controls";
import { RemakeEvidencePanel } from "@/components/remake/RemakeEvidencePanel";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { analysisModels } from "@/lib/remake/analyze";
import { remakeModels } from "@/lib/remake/generation-adapter";
import { buildProduction, durationIssue } from "@/lib/remake/production";
import type { RemakeDraft } from "@/lib/remake/types";
import { resourceStorageKey } from "@/services/api/resources";
import { modelDisplayName, useEffectiveConfig } from "@/stores/use-config-store";
import { RegionEditor, type RegionEditHandle, type RegionSelection } from "./region-editor";
import { buildCanvasTextEditPrompt, parseDetectedLines, textDetectionPrompt, TextEditFields, type CanvasImageTextLine } from "./text-edit";
import type { MediaResult, ToolProps } from "./media-tools";
import { useMediaOrder, verifyMedia } from "./use-media-order";

const SourceAnalysis = lazy(() => import("./source-analysis"));
type Props = ToolProps & { onClose: () => void };
type Mode = "offline" | "region" | "text" | "image" | "analysis";
const labels: Record<Mode, string> = { offline: "离线识字与改价", region: "局部修改", text: "AI 文字编辑", image: "原图生图", analysis: "反推与复刻" };

export default function MediaDialog(props: Props) {
    const [ready, setReady] = useState(false);
    const [failure, setFailure] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            if (props.page === "ecommerce") await props.verify();
            await verifyMedia(props.resourceId, props.kind, controller.signal);
            if (!controller.signal.aborted) setReady(true);
        }
        void load().catch((e) => {
            if (!controller.signal.aborted) setFailure(e instanceof Error ? e.message : "无法读取当前作品");
        });
        return () => controller.abort();
    }, [props.resourceId, props.kind]);
    const title = props.kind === "video" ? "视频分析与复刻" : "图片工具";
    return (
        <AppModal open centered title={title} footer={null} width="min(1080px, calc(100vw - 24px))" onCancel={props.onClose} mask={{ closable: false }}>
            <div className="thin-scrollbar flex max-h-[74dvh] min-w-0 flex-col gap-3 overflow-auto" data-canvas-no-zoom data-canvas-wheel-scroll>
                {failure ? <Alert type="error" title={failure} /> : !ready ? <Spin /> : <Editor {...props} />}
            </div>
        </AppModal>
    );
}

function Editor(props: Props) {
    const { kind, resourceId, onClose } = props;
    const base = useEffectiveConfig();
    const region = useRef<RegionEditHandle>(null);
    const [selection, setSelection] = useState<RegionSelection>({ count: 0, hasBrush: false });
    const [lines, setLines] = useState<CanvasImageTextLine[]>([]);
    const [prompt, setPrompt] = useState("");
    const [selected, setSelected] = useState("");
    const [analysis, setAnalysis] = useState<RemakeDraft>();
    const [analyzing, setAnalyzing] = useState(false);
    const [result, setResult] = useState<MediaResult>();
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState("");
    const publish = useRef<AbortController | null>(null);
    useEffect(() => () => publish.current?.abort(), []);
    const commerce = props.page === "ecommerce";
    const video = kind === "video";
    const outputs = remakeModels(base, kind).filter((model) => (video ? (modelCapabilityConfigFor(base, model).video?.references.maxVideos ?? 0) > 0 : (modelCapabilityConfigFor(base, model).image?.references.maxImages ?? 0) > 0));
    const readers = analysisModels(base, kind);
    const modes: Mode[] = [];
    if (video) modes.push("analysis");
    else {
        if (!commerce || props.offlineOnly) modes.push("offline");
        if (!commerce && outputs.length) modes.push("region", "image");
        if (readers.length && (commerce ? !!props.onPrompt && !!props.allowText : outputs.length > 0)) modes.push("text");
        if (readers.length && (props.page === "create" || (commerce && props.onPrompt))) modes.push("analysis");
    }
    const [choice, setChoice] = useState<Mode>();
    const mode = choice ?? modes[0];
    const detecting = mode === "text" && !lines.length;
    const models = detecting ? readers : outputs;
    const preferred = detecting ? base.textModel : video ? base.videoModel : base.imageModel;
    const model = models.includes(selected) ? selected : models.includes(preferred) ? preferred : models[0];
    const refs = model && kind === "image" ? modelCapabilityConfigFor(base, model).image?.references : undefined;
    const annotated = (refs?.maxImages ?? 0) > 1;
    const editingText = mode === "text" && !!lines.length;
    const textChanged = lines.some((line) => line.text.trim() && line.text !== line.original);
    const request = editingText ? buildCanvasTextEditPrompt(lines) : prompt.trim();

    async function add(next: MediaResult) {
        if (props.page !== "create" || publish.current) return;
        const controller = new AbortController();
        publish.current = controller;
        setSaving(true);
        setSaveError("");
        try {
            await props.onAppend(next, controller.signal);
            if (!controller.signal.aborted) onClose();
        } catch (e) {
            if (!controller.signal.aborted) setSaveError(e instanceof Error ? e.message : "作品未写入会话，请重试");
        } finally {
            publish.current = null;
            setSaving(false);
        }
    }
    const { order, locked, busy, error, run, cancel } = useMediaOrder(props, base, async (job, receipt, signal) => {
        if (job.kind === "text") {
            const values = parseDetectedLines(receipt.text);
            setSelected("");
            setLines(values);
            return;
        }
        if (!receipt.resourceId) throw new Error("尚未收到作品");
        signal.throwIfAborted();
        const next = { resourceId: receipt.resourceId, taskId: receipt.taskId, kind: job.kind, prompt: job.prompt, model: job.model };
        setResult(next);
        await add(next);
    });
    function change(next: Mode) {
        if (locked || analyzing || next === mode) return;
        setChoice(next);
        setSelected("");
        setSelection({ count: 0, hasBrush: false });
        setAnalysis(undefined);
        setPrompt("");
        setLines([]);
        cancel();
    }
    function analyzed(draft: RemakeDraft) {
        const plan = draft.plan;
        setAnalysis(draft);
        setPrompt(
            plan.prompt?.trim() ||
                plan.shots
                    .map((s) => s.prompt)
                    .filter(Boolean)
                    .join("\n") ||
                (draft.options ? plan.summary : ""),
        );
    }
    async function build(signal: AbortSignal) {
        if (detecting) return { job: { kind: "text" as const, model, prompt: textDetectionPrompt, imageResourceIds: [resourceId] } };
        if (!request || (editingText && !textChanged)) throw new Error("请填写修改要求");
        if (video) {
            if (!analysis || analysis.evidence?.resourceId !== resourceId) throw new Error("请先分析原片");
            const row = buildProduction(base, { ...analysis, plan: { ...analysis.plan, prompt: request } }, { model, range: "full", mode: "source" }).rows[0];
            const issue = durationIssue(row);
            if (issue) throw new Error(issue);
            return { job: row.job };
        }
        const local = mode === "region";
        if (local && !region.current) throw new Error("请先标注要修改的位置");
        const marks = local ? await region.current!.prepare(request, signal, refs?.maskSupported) : undefined;
        const imageResourceIds = [resourceId];
        if (marks?.annotationResourceId) imageResourceIds.push(marks.annotationResourceId);
        return { job: { kind: "image" as const, model, prompt: marks ? marks.hint + "\n" + request : request, imageResourceIds }, maskDataUrl: marks?.maskDataUrl };
    }
    if (result) {
        return (
            <div className="flex flex-col items-start gap-3">
                {result.kind === "image" && <CachedResourceImage storageKey={resourceStorageKey(result.resourceId)} className="max-h-[44dvh] max-w-full object-contain" alt="另存的新图" />}
                {props.page === "remake" && (
                    <>
                        <p>新图已保存，原参考保持不变。</p>
                        <div className="flex flex-wrap gap-2">
                            <Button onClick={onClose}>保留原参考</Button>
                            <Button
                                type="primary"
                                onClick={() => {
                                    props.onReference(result.resourceId);
                                    onClose();
                                }}
                            >
                                用作新参考
                            </Button>
                        </div>
                    </>
                )}
                {props.page === "create" && (
                    <>
                        {saveError && <Alert type="error" title={saveError} />}
                        <Button loading={saving} onClick={() => void add(result)}>
                            添加到原会话
                        </Button>
                    </>
                )}
            </div>
        );
    }
    if (!modes.includes(mode)) return <Alert type="info" title="当前账号没有适用的模型或编辑权限。" />;
    const showAnalysis = mode === "analysis" && !analysis;
    const returnPrompt = commerce && !detecting;
    return (
        <>
            {modes.length > 1 && (
                <div role="group" aria-label="图片工具" className="flex flex-wrap gap-2">
                    {modes.map((m) => (
                        <Button key={m} aria-pressed={mode === m} disabled={locked || analyzing} onClick={() => change(m)}>
                            {labels[m]}
                        </Button>
                    ))}
                </div>
            )}
            {mode === "offline" ? (
                <>
                    <p>仅使用服务器离线识字。核对价格、规格和位置，预览回读一致后再另存。原图保留。</p>
                    <RemakeEvidencePanel
                        kind="image"
                        resourceId={resourceId}
                        context={commerce ? "ecommerce" : props.page === "remake" && props.canvasId ? "canvas" : "remake"}
                        canvasId={props.page === "remake" ? props.canvasId : undefined}
                        projectId={commerce ? props.projectId : undefined}
                        skuId={commerce ? props.skuId : undefined}
                        verifySource={commerce ? props.verify : undefined}
                        onSaved={
                            commerce
                                ? undefined
                                : (asset) => {
                                      const next = { ...asset, kind: "image" as const, prompt: "离线改字" };
                                      setResult(next);
                                      void add(next);
                                  }
                        }
                    />
                </>
            ) : showAnalysis ? (
                <Suspense fallback={<Spin />}>
                    <SourceAnalysis
                        verifySource={async () => {
                            if (commerce) await props.verify();
                            await verifyMedia(resourceId, kind, AbortSignal.timeout(30000));
                        }}
                        resourceId={resourceId}
                        kind={kind}
                        onLock={setAnalyzing}
                        onResult={analyzed}
                    />
                </Suspense>
            ) : (
                <div className="flex flex-none flex-col gap-3">
                    {mode === "region" ? (
                        <RegionEditor ref={region} resourceId={resourceId} annotated={annotated} busy={locked} onSelection={setSelection} onPromptChange={setPrompt} />
                    ) : (
                        !video && <CachedResourceImage storageKey={resourceStorageKey(resourceId)} alt="原图" className="max-h-[30dvh] max-w-full self-center object-contain" />
                    )}
                    {analysis?.evidence && (
                        <>
                            <AnalysisOutcome media={analysis.evidence} />
                            <details>
                                <summary>核对原片分镜 · {analysis.plan.shots.length} 镜</summary>
                                {analysis.plan.shots.map((shot) => (
                                    <p key={shot.id}>
                                        {shot.startMs / 1000}–{shot.endMs / 1000} 秒 · {shot.prompt || shot.title}
                                    </p>
                                ))}
                            </details>
                        </>
                    )}
                    {analysis && (
                        <p>
                            {analysis.plan.summary} {analysis.plan.uncertainty}
                        </p>
                    )}
                    {editingText ? (
                        <TextEditFields lines={lines} setLines={setLines} disabled={locked} />
                    ) : detecting ? (
                        <p>将原图交给文字模型识别。识别和后续图片生成分别报价，需逐次确认。</p>
                    ) : (
                        <Input.TextArea
                            aria-label="创作提示词"
                            autoSize={{ minRows: 3, maxRows: 8 }}
                            placeholder={mode === "region" ? "在 @区域编号 后填写修改要求" : "输入提示词，生成时会附上原素材"}
                            value={prompt}
                            disabled={locked}
                            onChange={(e) => setPrompt(e.target.value)}
                        />
                    )}
                    {returnPrompt ? (
                        <Button
                            type="primary"
                            disabled={!request || (editingText && !textChanged)}
                            onClick={() => {
                                props.onPrompt?.(request);
                                onClose();
                            }}
                        >
                            带原图和提示词回到改稿
                        </Button>
                    ) : (
                        <>
                            <ModelPicker
                                ariaLabel={detecting ? "识别模型" : "生成模型"}
                                capability={detecting ? "text" : kind}
                                config={base}
                                disabled={locked}
                                modelFilter={(candidate) => models.includes(candidate)}
                                value={model}
                                onChange={setSelected}
                                variant="creation"
                                showConfiguredModelName
                                showOptionPrices
                                fullWidth
                            />
                            {!model && <Alert type="warning" title="没有可用的系统模型" />}
                            {error && <Alert type="error" title={error} />}
                            <div className="flex flex-wrap items-center gap-2">
                                {order && (
                                    <span>
                                        {modelDisplayName(base, order.job.model)} · {video ? "附原片" : (order.job.imageResourceIds?.length || 0) + " 张参考图"}
                                        {order.job.seconds ? " · " + order.job.seconds + " 秒" : ""} · 预计 {(order.prepared.price / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分，按实际用量结算
                                    </span>
                                )}
                                {busy ? (
                                    <>
                                        <span role="status">{busy}</span>
                                        <Button onClick={cancel}>{order?.submitted ? "停止等待" : "取消"}</Button>
                                    </>
                                ) : order ? (
                                    <>
                                        {!order.submitted && <Button onClick={cancel}>返回修改</Button>}
                                        <Button type="primary" onClick={() => void run()}>
                                            {order.submitted ? "同步原任务" : detecting ? "确认识别" : "确认生成"}
                                        </Button>
                                    </>
                                ) : (
                                    <Button type="primary" disabled={!model || (!detecting && !request) || (editingText && !textChanged) || (mode === "region" && !selection.count)} onClick={() => void run(build)}>
                                        {detecting ? "查看识别报价" : "查看生成报价"}
                                    </Button>
                                )}
                            </div>
                            {order?.submitted && <small>关闭只停止本页等待。可在任务中心核对进度，请勿重复提交。</small>}
                        </>
                    )}
                </div>
            )}
        </>
    );
}
