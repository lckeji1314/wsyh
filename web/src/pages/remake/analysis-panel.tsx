import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { Alert, Button, Checkbox, Input, Spin } from "antd";
import { ArrowLeft, Film, Images, Image as Picture, LetterText, Link2, ScanLine, ArrowRight, ChevronRight, Clock3 } from "lucide-react";
import { AnalysisOutcome, SourceEvidence } from "@/components/remake/analysis-controls";
import { ModelPicker } from "@/components/model-picker";
import { TextThinkingControl } from "@/components/text-thinking-control";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { CreditStar } from "@/components/ui/credit-star";
import { analysisModels, isFramesOnlyVideoAnalysis, mergeAnalysisResults, prepareAnalysis, validateSource } from "@/lib/remake/analyze";
import { analysisArchive, type AnalysisRecord, type AnalysisRecovery } from "@/lib/remake/analysis-recovery";
import type { AnalysisOptions, RemakeDraft, RemakeKind, RemakePlan, RemakeSource } from "@/lib/remake/types";
import { analyzeRemakeMedia, type RemakeMediaAnalysis } from "@/services/api/remake-media";
import { refreshResource, resourceFileUrl } from "@/services/api/resources";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { mediaParseQuery } from "@/services/api/media-parse";
import { useUserStore } from "@/stores/use-user-store";
import { workspaceTeamId } from "@/lib/workspace-routes";
import type { LinkSession } from "../workbench/media-parse-page";
import { AssetInput } from "./asset-input";
import "./remake.css";

const LinkSource = lazy(() => import("../workbench/media-parse-page"));
type Origin = "link" | "media" | "text";
type SourceView = Origin | "parsed";

const visual = ["提示词反推", "构图与光影", "色彩风格", "角色提取", "场景提取", "道具提取", "字幕识别", "文案拆解", "爆款结构分析"];
export const modules = {
    image: visual,
    video: ["视频分镜", "关键帧提取", "运镜分析", "动作分析", "剪辑节奏", "声音分析", "首尾帧提示词", ...visual],
    text: ["文案拆解", "爆款结构分析", "提示词反推"],
};
const examples = {
    video: ["还原镜头与运镜", "提取分镜和文案", "学习转场与节奏"],
    image: ["保留构图换主体", "提取风格和布光", "还原海报排版"],
    text: ["拆解开头和转折", "反推创作提示词", "分析叙事节奏"],
};
export const sourceLabel = { video: "视频", image: "图片", text: "文案" };
type Quote = Awaited<ReturnType<typeof prepareAnalysis>>;
type Mode = AnalysisOptions["mode"];

function timestamps(media: RemakeMediaAnalysis): RemakePlan {
    return {
        kind: "video",
        prompt: "",
        summary: `已提取 ${media.shots.length} 个镜头的时间范围和关键帧，未调用分析模型。`,
        shots: media.shots.map(({ index, startMs, endMs, first, middle, last }) => ({
            id: "cut-" + index,
            title: "镜头 " + index,
            startMs,
            endMs,
            prompt: "",
            firstResourceId: first.resourceId,
            middleResourceId: middle.resourceId,
            lastResourceId: last.resourceId,
        })),
    };
}

function EvidenceStrip({ media }: { media: RemakeMediaAnalysis }) {
    return (
        <div className="rm-evidence">
            <div>
                <Clock3 size={15} />
                {(media.durationMs / 1000).toFixed(2)} 秒 · {media.shots.length} 个镜头 · {media.hasAudio ? "含音轨" : "无音轨"}
            </div>
            <div className="rm-strip" tabIndex={0} aria-label="各镜头中间帧">
                {media.shots.map((s) => (
                    <figure key={s.index}>
                        <img src={resourceFileUrl(s.middle.resourceId)} alt={"第" + s.index + "镜中间帧"} loading="lazy" />
                        <figcaption>{(s.startMs / 1000).toFixed(2)}s</figcaption>
                    </figure>
                ))}
            </div>
            {media.audioResourceId && <audio controls preload="none" src={resourceFileUrl(media.audioResourceId)} aria-label="参考原声" />}
            {!!media.silences?.length && (
                <details>
                    <summary>检测到 {media.silences.length} 段静音</summary>
                    {media.silences.map((x) => [(x.startMs / 1000).toFixed(2), (x.endMs / 1000).toFixed(2)].join("–") + " 秒").join("、")}
                </details>
            )}
        </div>
    );
}

export type SourceAnalysisPanelProps = {
    initial: RemakeSource;
    active: boolean;
    canvasId?: string;
    onResult: (draft: RemakeDraft, analysis?: AnalysisRecord) => void;
    onLock: (locked: boolean) => void;
    verifySource?: () => Promise<void>;
};

// 更换素材时卸载旧面板，停止轮询并丢弃旧报价。
export function SourceAnalysisPanel(props: SourceAnalysisPanelProps) {
    return <AnalysisPanel key={JSON.stringify([props.canvasId, props.initial.kind, props.initial.resourceId, props.initial.text])} {...props} fixedSource onLinkResult={() => {}} />;
}

export function AnalysisPanel({
    initial,
    resume,
    onArchiveChange,
    fixedSource = false,
    verifySource,
    canvasId,
    onResult,
    onLock,
    active,
    linkResult,
    onLinkResult,
}: LinkSession & Omit<SourceAnalysisPanelProps, "initial"> & { initial?: RemakeSource; resume?: AnalysisRecord; onArchiveChange?: (record?: AnalysisRecord) => void; fixedSource?: boolean }) {
    const goalId = useId();
    const base = useEffectiveConfig();
    const userID = useUserStore((state) => state.user?.id);
    const legacyLink = useLocation().pathname === "/toolbox/media-parse";
    const parser = useQuery({ ...mediaParseQuery, enabled: !fixedSource && !!userID && !workspaceTeamId && active });
    const canParse = !fixedSource && !!userID && !workspaceTeamId && parser.data?.enabled === true;
    const [source, setSource] = useState<RemakeSource>(initial || { kind: "video", name: "" });
    const [selectedView, setView] = useState<SourceView | undefined>(initial ? (initial.kind === "text" ? "text" : "media") : undefined);
    const [linkBusy, setLinkBusy] = useState(false);
    const [visited, setVisited] = useState(false);
    const previous = useRef<Partial<Record<RemakeKind, { source: RemakeSource; goal: string }>>>({});
    const mediaKind = useRef<"image" | "video">(initial?.kind === "image" ? "image" : "video");
    const view = selectedView ?? (canParse ? "link" : "media");
    const showLink = canParse && view === "link";
    const parsed = view === "parsed";
    const returning = parsed && canParse;
    const root = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (showLink) setVisited(true);
        if (selectedView === "link" && !canParse && !parser.isLoading) setView(source.kind === "text" ? "text" : "media");
    }, [showLink, selectedView, canParse, parser.isLoading, source.kind]);
    const restored = resume?.data.draft;
    const archive = useRef(resume);
    const [checkpoint, setCheckpoint] = useState<AnalysisRecovery | undefined>(resume?.data.recovery);
    const [goal, setGoal] = useState(restored?.options.goal || "");
    const [mode, setMode] = useState<Mode>(restored?.options.mode ?? "smart");
    const [chosen, setChosen] = useState(() => (restored?.options.mode === "custom" ? restored.options.modules : modules[source.kind].slice(0, source.kind === "video" ? 5 : 3)));
    const [selected, setSelected] = useState(restored?.options.model || "");
    const [thinkingLevel, setThinkingLevel] = useState<AnalysisOptions["thinkingLevel"]>(restored?.options.thinkingLevel);
    const [evidence, setEvidence] = useState<RemakeMediaAnalysis | undefined>(restored?.evidence);
    const [quote, setQuote] = useState<Quote>();
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const [uploading, setUploading] = useState(false);
    const [executing, setExecuting] = useState(false);
    const action = useRef<AbortController | null>(null);
    const kind = source.kind;
    const available = analysisModels(base, kind);
    const allowedModels = new Set(available);
    const model = checkpoint && archive.current ? archive.current.data.draft.options.model : available.includes(selected) ? selected : available.includes(base.textModel) ? base.textModel : available[0] || "";
    const ready = kind === "text" ? !!source.text?.trim() : !!source.resourceId;
    const busy = !!progress;
    const working = busy || uploading || linkBusy;
    const locked = working || !!checkpoint;
    const sourceCanvas = source === initial ? canvasId : undefined;
    const extractAudio = mode === "full" || (mode === "custom" && chosen.includes("声音分析"));
    const options: AnalysisOptions = { mode, modules: mode === "custom" ? chosen : mode === "full" ? modules[kind] : [], goal, model, thinkingLevel };
    const framesOnly = kind === "video" && isFramesOnlyVideoAnalysis(options);
    useEffect(() => {
        onLock(working);
        return () => onLock(false);
    }, [onLock, working]);
    useEffect(
        () => () => {
            action.current?.abort();
            action.current = null;
        },
        [],
    );
    useEffect(() => {
        setQuote(undefined);
        if (!archive.current) setThinkingLevel(undefined);
    }, [model]);
    useEffect(() => {
        if (!initial?.resourceId || source.resourceId !== initial.resourceId) return;
        let stale = false;
        refreshResource(initial.resourceId)
            .then((item) => {
                if (!stale && (item.id !== initial.resourceId || item.userId !== userID || item.status !== "ready" || item.kind !== initial.kind)) setError("参考素材未就绪，请重新选择");
            })
            .catch(() => {
                if (!stale) setError("参考素材无法读取，请重新选择");
            });
        return () => {
            stale = true;
        };
    }, [initial, source.resourceId, userID]);
    function invalidate() {
        setError("");
        setQuote(undefined);
    }
    function resetAnalysis() {
        invalidate();
        setEvidence(undefined);
        archive.current = undefined;
        onArchiveChange?.();
        setCheckpoint(undefined);
    }
    function change(next: RemakeSource) {
        resetAnalysis();
        if (next.kind !== source.kind) {
            setChosen(modules[next.kind].slice(0, next.kind === "video" ? 5 : 3));
            setGoal("");
            setSelected("");
        }
        setSource(next);
    }
    function selectOrigin(origin: Origin) {
        if (locked) return;
        if (view !== "link" && !parsed) previous.current[kind] = { source, goal };
        setView(origin);
        if (origin === "link") return;
        const nextKind = origin === "text" ? "text" : mediaKind.current;
        const saved = previous.current[nextKind];
        change(saved?.source ?? { kind: nextKind, name: "" });
        setGoal(saved?.goal ?? "");
    }

    function acceptParsedSource(next: RemakeSource) {
        change(next);
        setView("parsed");
        // 解析结果可能很长，尤其是图集。选中后回到参考区核对素材和费用。
        window.requestAnimationFrame(() => root.current?.closest("main")?.scrollTo(0, 0));
    }

    function openPartial(recovery: AnalysisRecovery) {
        const part = mergeAnalysisResults(recovery.completed.map((c) => c.plan));
        const saved = { ...part, uncertainty: [part.uncertainty, `只完成了 ${recovery.completed.length}/${recovery.total} 批分析，以下结论未覆盖整段视频`].filter(Boolean).join(" · ") };
        onResult({ source, evidence, original: saved, plan: structuredClone(saved), options });
    }

    async function start(run?: Quote, retry = false) {
        if (!active || action.current || uploading) return;
        const controller = new AbortController();
        const { signal } = controller;
        action.current = controller;
        invalidate();
        setExecuting(!!run);
        setProgress(run ? "开始分析…" : checkpoint ? "核对原任务并读取已完成的分析…" : "正在准备素材…");
        try {
            if (verifySource) await verifySource();
            signal.throwIfAborted();
            let media = retry ? undefined : evidence;
            if (retry) setEvidence(undefined);
            if (kind === "video" && !media) {
                setProgress("后台识别切点并提取首、中、尾帧…");
                // 同源分析任务可由多个页面复用，离开页面仅停止本页等待。
                media = await analyzeRemakeMedia(source.resourceId!, {
                    signal,
                    cancelOnAbort: false,
                    extractAudio,
                    onProgress: setProgress,
                });
                signal.throwIfAborted();
                validateSource(source, media);
                setEvidence(media);
            }
            let result: RemakePlan;
            if (framesOnly && media) result = timestamps(media);
            else {
                if (!run) {
                    if (!checkpoint) setProgress("正在核对模型能力与分析费用…");
                    const empty: RemakePlan = { kind: "video", shots: [], prompt: "", summary: "" };
                    // 画布来源须由原节点核实，只在当前抽屉保留进度，不另建个人档案。
                    const persist =
                        media && !fixedSource
                            ? analysisArchive({ source, evidence: media, original: empty, plan: empty, options }, archive.current, (saved) => {
                                  archive.current = saved;
                                  onArchiveChange?.(saved);
                                  setCheckpoint(saved.data.recovery);
                              })
                            : undefined;
                    const prepared = await prepareAnalysis(base, source, media, options, signal, {
                        recovery: checkpoint,
                        onCheckpoint: media ? (persist ?? (async (state) => setCheckpoint(state))) : undefined,
                    });
                    signal.throwIfAborted();
                    if (prepared.count) {
                        setQuote(prepared);
                        return;
                    }
                    run = prepared;
                }
                result = await run.run(signal, setProgress, undefined, verifySource);
            }
            signal.throwIfAborted();
            onResult({ source, evidence: media, original: result, plan: structuredClone(result), options }, archive.current);
        } catch (e) {
            if (action.current === controller)
                setError(
                    signal.aborted ? (run ? "已停止等待及后续批次。已提交的分析可在任务中心查看。" : kind === "video" ? "已停止本页等待。已提交的拆镜可在后台继续。" : "已停止本次准备。") : e instanceof Error ? e.message : "分析未完成，请检查模型或素材。",
                );
        } finally {
            if (action.current === controller) {
                action.current = null;
                setProgress("");
                setExecuting(false);
            }
        }
    }
    const all = modules[kind];
    const origins = [
        ...(canParse ? [{ value: "link" as const, icon: <Link2 size={15} />, label: "分享链接" }] : []),
        { value: "media" as const, icon: <Images size={15} />, label: "图片与视频" },
        { value: "text" as const, icon: <LetterText size={15} />, label: "文案" },
    ];
    if (!selectedView && parser.isLoading)
        return (
            <div className="rm-quiet">
                <Spin />
            </div>
        );
    return (
        <div ref={root} className={`rm-sources${showLink ? " is-link-stage" : " is-studio-stage"}`}>
            {!fixedSource && (
                <div className="rm-source-bar">
                    <SegmentedControl<Origin> className="rm-origins" ariaLabel="素材来源" options={origins} value={showLink || returning ? "link" : kind === "text" ? "text" : "media"} onChange={selectOrigin} disabled={locked || !active} />
                    <div className="rm-source-meta">
                        {returning ? (
                            <Button type="text" size="small" icon={<ArrowLeft size={14} />} disabled={locked} onClick={() => selectOrigin("link")}>
                                返回解析结果
                            </Button>
                        ) : (
                            <span className="rm-source-tip">{showLink ? "粘贴分享口令提取无水印原片、图集或文案，按需转入复刻" : kind === "text" ? "拆解爆款开头、叙事节奏与可直接复用的提示词" : "自动识别镜头切点、关键采样帧与画面构图光影"}</span>
                        )}
                    </div>
                </div>
            )}
            {!fixedSource && legacyLink && !canParse && !parser.isLoading && view !== "parsed" && (
                <Alert
                    showIcon
                    type="info"
                    title={parser.isError ? "暂时无法读取解析设置" : "分享链接解析暂未开放"}
                    action={
                        <Button type="text" size="small" loading={parser.isFetching} onClick={() => void parser.refetch()}>
                            刷新
                        </Button>
                    }
                />
            )}
            {canParse && parser.data && userID && (visited || showLink) && (
                <div hidden={!showLink}>
                    <Suspense
                        fallback={
                            <div className="rm-quiet">
                                <Spin />
                            </div>
                        }
                    >
                        <LinkSource
                            key={userID}
                            linkResult={linkResult}
                            onLinkResult={onLinkResult}
                            config={parser.data}
                            userID={userID}
                            visible={active && showLink}
                            refresh={() => void parser.refetch()}
                            onBusyChange={setLinkBusy}
                            onUse={acceptParsedSource}
                        />
                    </Suspense>
                </div>
            )}
            {!showLink && (
                <div className="rm-start">
                    <section className="rm-panel rm-input">
                        <div className="rm-panel-head">
                            <div className="rm-panel-title">
                                <h2>{kind === "text" ? "参考文案" : "参考素材"}</h2>
                                <span className="rm-hint">{returning ? "已选定解析作品素材" : kind === "text" ? "支持最长 30,000 字脚本或笔记正文" : kind === "video" ? "提取首中尾关键帧与镜头时间码" : "保留构图、布光与排版特征"}</span>
                            </div>
                            {!fixedSource && !parsed && kind !== "text" && (
                                <SegmentedControl<"image" | "video">
                                    size="sm"
                                    ariaLabel="参考类型"
                                    disabled={locked}
                                    options={[
                                        { value: "video", icon: <Film size={14} />, label: "视频" },
                                        { value: "image", icon: <Picture size={14} />, label: "图片" },
                                    ]}
                                    value={kind}
                                    onChange={(value) => {
                                        mediaKind.current = value;
                                        selectOrigin("media");
                                    }}
                                />
                            )}
                        </div>
                        {kind === "text" ? (
                            <Input.TextArea
                                className="rm-copy"
                                disabled={fixedSource || locked}
                                aria-label="参考文案"
                                placeholder="粘贴一段文案，提取结构、节奏和创作提示词"
                                value={source.text}
                                maxLength={30000}
                                showCount
                                onChange={(e) => change({ kind, name: e.target.value.trim().slice(0, 30), text: e.target.value })}
                            />
                        ) : (
                            <AssetInput
                                key={view + kind}
                                fromLink={returning}
                                kind={kind}
                                disabled={fixedSource || busy || !!checkpoint || !active}
                                value={source.resourceId ? { resourceId: source.resourceId, name: source.name } : undefined}
                                onChange={(asset) => {
                                    if (!asset && returning) selectOrigin("link");
                                    else change({ kind, name: asset?.name || "", resourceId: asset?.resourceId });
                                }}
                                onBusyChange={setUploading}
                            />
                        )}
                        {evidence && (
                            <>
                                <EvidenceStrip media={evidence} />
                                <AnalysisOutcome media={evidence} />
                                {evidence.enhancement?.status === "fallback" && !locked && (
                                    <Button size="small" onClick={() => void start(undefined, true)}>
                                        重新分析
                                    </Button>
                                )}
                            </>
                        )}
                        {active && source.resourceId && kind !== "text" && (kind === "image" || evidence) && (
                            <SourceEvidence resourceId={source.resourceId} kind={kind} context={sourceCanvas ? "canvas" : "remake"} canvasId={sourceCanvas} media={evidence} verifySource={verifySource} />
                        )}
                    </section>
                    <section className="rm-panel rm-config">
                        <div className="rm-panel-head">
                            <div className="rm-panel-title">
                                <h2>分析与拆解配置</h2>
                                <span className="rm-hint">指定本轮关注重点、拆解深度与理解模型</span>
                            </div>
                        </div>
                        <div className="rm-field">
                            <label htmlFor={goalId}>学习重点（选填）</label>
                            <Input.TextArea
                                id={goalId}
                                disabled={locked}
                                aria-label="分析要求"
                                value={goal}
                                placeholder={kind === "video" ? "例如，提取开头三秒的镜头和运镜，稍后换成我的主角" : "可选，写下希望保留或替换的细节"}
                                autoSize={{ minRows: 3, maxRows: 6 }}
                                maxLength={1200}
                                onChange={(e) => {
                                    invalidate();
                                    setGoal(e.target.value);
                                }}
                            />
                            <div className="rm-examples" role="group" aria-label="快捷分析目标">
                                {examples[kind].map((x) => (
                                    <button
                                        type="button"
                                        key={x}
                                        disabled={locked}
                                        aria-pressed={x === goal}
                                        onClick={() => {
                                            invalidate();
                                            setGoal(goal === x ? "" : x);
                                        }}
                                    >
                                        <span>{x}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className="rm-field">
                            <label>分析方式</label>
                            <SegmentedControl<Mode>
                                disabled={locked}
                                value={mode}
                                ariaLabel="分析方式"
                                options={[
                                    { value: "smart", label: "智能分析" },
                                    { value: "full", label: "全面分析" },
                                    { value: "custom", label: "自定义" },
                                ]}
                                onChange={(v) => {
                                    if (v === mode) return;
                                    invalidate();
                                    setMode(v);
                                    if (extractAudio !== (v === "full" || (v === "custom" && chosen.includes("声音分析")))) setEvidence(undefined);
                                }}
                            />
                        </div>
                        {mode === "custom" && (
                            <div className="rm-modules">
                                <div className="rm-modules-head">
                                    <span>
                                        自定义拆解维度（已选 {chosen.length} / {all.length}）
                                    </span>
                                    <Checkbox
                                        disabled={locked}
                                        checked={chosen.length === all.length}
                                        indeterminate={chosen.length > 0 && chosen.length < all.length}
                                        onChange={(e) => {
                                            invalidate();
                                            setEvidence(undefined);
                                            setChosen(e.target.checked ? all : []);
                                        }}
                                    >
                                        全选
                                    </Checkbox>
                                </div>
                                <Checkbox.Group
                                    disabled={locked}
                                    options={all}
                                    value={chosen}
                                    onChange={(v) => {
                                        invalidate();
                                        if (chosen.includes("声音分析") !== v.includes("声音分析")) setEvidence(undefined);
                                        setChosen(v.map(String));
                                    }}
                                />
                            </div>
                        )}
                        {!framesOnly && (
                            <div className="rm-field">
                                <span className="rm-field-label">分析模型</span>
                                <div className="rm-model-row">
                                    <ModelPicker
                                        ariaLabel="分析模型"
                                        capability="text"
                                        className="creation-model-picker rm-model-picker"
                                        config={base}
                                        disabled={locked}
                                        fullWidth
                                        modelFilter={(candidate) => allowedModels.has(candidate)}
                                        placeholder="暂无适用的系统模型"
                                        preferGroupListOnMobile
                                        showConfiguredModelName
                                        showOptionPrices
                                        showSelectedPrice={false}
                                        value={model || undefined}
                                        variant="creation"
                                        onChange={(v) => {
                                            if (!locked && v !== model && allowedModels.has(v)) {
                                                invalidate();
                                                setSelected(v);
                                            }
                                        }}
                                    />
                                    <TextThinkingControl
                                        compact
                                        config={base}
                                        model={model}
                                        disabled={locked}
                                        value={thinkingLevel}
                                        onChange={(level) => {
                                            invalidate();
                                            setThinkingLevel(level);
                                        }}
                                    />
                                </div>
                                {!model && <p className="rm-hint">{kind === "video" ? "请选择支持视频或图片理解的系统模型，或自定义只提取关键帧。" : "请检查可用的系统模型。"}</p>}
                            </div>
                        )}
                        <div className="rm-quote" aria-live="polite">
                            {error && <Alert type="warning" showIcon title={error} />}
                            {checkpoint && !busy && (
                                <Alert
                                    type="info"
                                    title={`已完成 ${checkpoint.completed.length}/${checkpoint.total} 批 · ${fixedSource ? "关闭抽屉将丢失续跑进度" : "进度已保存至创作记录"}`}
                                    description={
                                        <div className="rm-partial-desc">
                                            <details>
                                                <summary>查看各批进度和任务编号</summary>
                                                {Array.from({ length: checkpoint.total }, (_, index) => {
                                                    const done = checkpoint.completed[index];
                                                    const current = index === checkpoint.completed.length && checkpoint.current;
                                                    const phase = current && current.issue === "failed" ? "分析失败" : current && current.issue === "cancelled" ? "已取消" : current && current.issue === "invalid" ? "结果待校验" : "待核对";
                                                    return (
                                                        <div key={index}>
                                                            第 {index + 1} 批 · {done ? "已完成 " + done.taskId : current ? phase + " " + (current.taskId || current.operationId) : "未开始"}
                                                        </div>
                                                    );
                                                })}
                                            </details>
                                            {!fixedSource && checkpoint.completed.length > 0 && checkpoint.completed.length < checkpoint.total && (
                                                <Button size="small" onClick={() => openPartial(checkpoint)}>
                                                    另存已完成的分析
                                                </Button>
                                            )}
                                            <Button
                                                type="text"
                                                size="small"
                                                onClick={() => {
                                                    invalidate();
                                                    archive.current = undefined;
                                                    onArchiveChange?.();
                                                    setCheckpoint(undefined);
                                                }}
                                            >
                                                {fixedSource ? "放弃进度并调整" : "保留进度，另建分析"}
                                            </Button>
                                        </div>
                                    }
                                />
                            )}

                            {busy ? (
                                <div className="rm-quote-busy">
                                    <div className="rm-progress">
                                        <Spin size="small" />
                                        <span>{progress}</span>
                                    </div>
                                    {executing && <p className="rm-hint">停止后不再提交后续批次，已提交任务仍可能产生费用。</p>}
                                    <Button onClick={() => action.current?.abort()}>停止</Button>
                                </div>
                            ) : quote ? (
                                <div className="rm-quote-card">
                                    {quote.notice && <Alert type="warning" showIcon title={quote.notice} />}
                                    <div className="rm-quote-meta">
                                        <strong>
                                            {checkpoint ? "剩余分析" : "本次分析"} · {quote.count} 批
                                        </strong>
                                        {evidence?.enhancement?.actualMode === "professional" && (
                                            <span className="rm-hint">{quote.measurementBatches ? "其中 " + quote.measurementBatches + " 批附逐镜测量摘要" : "本次仅使用拆镜与原有附件，未附加测量摘要"}</span>
                                        )}
                                        <span className="rm-quote-price">
                                            <CreditStar className="size-3.5" />
                                            <span>{quote.price}</span>
                                        </span>
                                    </div>
                                    <div className="rm-quote-actions">
                                        <Button type="text" onClick={invalidate}>
                                            返回调整
                                        </Button>
                                        <Button type="primary" size="large" icon={<ScanLine size={16} />} onClick={() => void start(quote)}>
                                            {checkpoint ? "确认继续" : "确认分析"}
                                        </Button>
                                    </div>
                                </div>
                            ) : (
                                <Button
                                    block
                                    size="large"
                                    type="primary"
                                    disabled={!ready || uploading || (!framesOnly && !model) || (mode === "custom" && !chosen.length)}
                                    icon={framesOnly ? <Film size={17} /> : <ArrowRight size={17} />}
                                    onClick={() => void start()}
                                >
                                    {checkpoint ? "核对进度并继续分析" : framesOnly ? "提取关键帧" : kind === "video" && !evidence ? "拆镜并查看分析费用" : "查看分析费用"}
                                </Button>
                            )}
                            {evidence && !busy && !framesOnly && (
                                <Button
                                    type="text"
                                    className="rm-frames-only-btn"
                                    disabled={uploading}
                                    onClick={() => {
                                        const plan = timestamps(evidence);
                                        onResult({ source, evidence, original: plan, plan: structuredClone(plan) });
                                    }}
                                >
                                    仅使用已提取的镜头和帧 <ChevronRight size={14} />
                                </Button>
                            )}
                        </div>
                    </section>
                </div>
            )}
        </div>
    );
}
