import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Input, Select, Segmented, Spin } from "antd";
import { Film, Image as Picture, LetterText, ScanLine, ArrowRight, ChevronRight, Clock3 } from "lucide-react";
import { analysisModels, prepareAnalysis } from "@/lib/remake/analyze";
import type { AnalysisOptions, RemakeDraft, RemakeKind, RemakePlan, RemakeSource } from "@/lib/remake/types";
import { analyzeRemakeMedia, type RemakeMediaAnalysis } from "@/services/api/remake-media";
import { refreshResource, resourceFileUrl } from "@/services/api/resources";
import { modelDisplayName, useEffectiveConfig } from "@/stores/use-config-store";
import { AssetInput } from "./asset-input";

const visual = ["提示词反推", "构图与光影", "色彩风格", "角色提取", "场景提取", "道具提取", "字幕识别", "文案拆解", "爆款结构分析"];
const modules = {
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
const description = {
    smart: "根据素材和你的目标选择分析内容。",
    full: "逐项分析可获取的信息，保留不确定项。",
    custom: "只分析勾选的内容。视频可单独提取关键帧。",
};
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

export function AnalysisPanel({ initial, onResult, onLock, active }: { active: boolean; initial?: RemakeSource; onResult: (draft: RemakeDraft) => void; onLock: (locked: boolean) => void }) {
    const base = useEffectiveConfig();
    const [source, setSource] = useState<RemakeSource>(initial || { kind: "video", name: "" });
    const [goal, setGoal] = useState("");
    const [mode, setMode] = useState<Mode>("smart");
    const [chosen, setChosen] = useState(() => modules[source.kind].slice(0, source.kind === "video" ? 5 : 3));
    const [partial, setPartial] = useState<{ draft: RemakeDraft; completed: number; total: number; ids: string[] }>();
    const [selected, setSelected] = useState("");
    const [evidence, setEvidence] = useState<RemakeMediaAnalysis>();
    const [quote, setQuote] = useState<Quote>();
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const [uploading, setUploading] = useState(false);
    const [executing, setExecuting] = useState(false);
    const action = useRef<AbortController | null>(null);
    const kind = source.kind;
    const available = analysisModels(base, kind);
    const model = available.includes(selected) ? selected : available.includes(base.textModel) ? base.textModel : available[0] || "";
    const framesOnly = kind === "video" && mode === "custom" && chosen.length === 1 && chosen[0] === "关键帧提取";
    const ready = kind === "text" ? !!source.text?.trim() : !!source.resourceId;
    const busy = !!progress;
    const locked = busy || uploading;
    const options: AnalysisOptions = { mode, modules: mode === "custom" ? chosen : mode === "full" ? modules[kind] : [], goal, model };
    useEffect(() => {
        onLock(locked);
        return () => onLock(false);
    }, [onLock, locked]);
    useEffect(
        () => () => {
            action.current?.abort();
            action.current = null;
        },
        [],
    );
    useEffect(() => {
        setQuote(undefined);
    }, [model]);
    useEffect(() => {
        if (!initial?.resourceId) return;
        let stale = false;
        refreshResource(initial.resourceId)
            .then((item) => {
                if (!stale && (item.status !== "ready" || item.kind !== initial.kind)) setError("画布素材未就绪，请重新选择");
            })
            .catch(() => {
                if (!stale) setError("画布素材无法读取，请重新选择");
            });
        return () => {
            stale = true;
        };
    }, [initial]);
    function invalidate() {
        setError("");
        setQuote(undefined);
    }
    function change(next: RemakeSource) {
        invalidate();
        setEvidence(undefined);
        setPartial(undefined);
        if (next.kind !== source.kind) {
            setChosen(modules[next.kind].slice(0, next.kind === "video" ? 5 : 3));
            setGoal("");
            setSelected("");
        }
        setSource(next);
    }
    async function start(run?: Quote) {
        if (action.current || uploading) return;
        const controller = new AbortController();
        const { signal } = controller;
        action.current = controller;
        invalidate();
        setPartial(undefined);
        setExecuting(!!run);
        setProgress(run ? "开始分析…" : "正在准备素材…");
        try {
            let media = evidence;
            if (kind === "video" && !media) {
                setProgress("后台识别切点并提取首、中、尾帧…");
                media = await analyzeRemakeMedia(source.resourceId!, { signal, extractAudio: mode === "full" || (mode === "custom" && chosen.includes("声音分析")), onProgress: setProgress });
                signal.throwIfAborted();
                setEvidence(media);
            }
            let result: RemakePlan;
            if (framesOnly && media) result = timestamps(media);
            else if (!run) {
                setProgress("正在核对模型能力与分析费用…");
                const prepared = await prepareAnalysis(base, source, media, options, signal);
                signal.throwIfAborted();
                setQuote(prepared);
                return;
            } else
                result = await run.run(signal, setProgress, (part, completed, total, ids) => {
                    if (completed < total && action.current === controller) {
                        const saved = { ...part, uncertainty: [part.uncertainty, `只完成了 ${completed}/${total} 批分析，以下结论未覆盖整段视频`].filter(Boolean).join(" · ") };
                        setPartial({ draft: { source, evidence: media, original: saved, plan: structuredClone(saved), options }, completed, total, ids });
                    }
                });
            signal.throwIfAborted();
            onResult({ source, evidence: media, original: result, plan: structuredClone(result), options });
        } catch (e) {
            if (action.current === controller) setError(signal.aborted ? (run ? "已停止等待及后续批次。已提交的分析可在任务中心查看。" : "已停止本次准备。") : e instanceof Error ? e.message : "分析未完成，请检查模型或素材。");
        } finally {
            if (action.current === controller) {
                action.current = null;
                setProgress("");
                setExecuting(false);
            }
        }
    }
    const all = modules[kind];
    return (
        <div className="rm-start">
            <section className="rm-panel rm-input">
                <div className="rm-heading">
                    <h2>参考素材</h2>
                    <Segmented
                        aria-label="参考类型"
                        disabled={locked}
                        options={[
                            { value: "video", icon: <Film size={15} />, label: "视频" },
                            { value: "image", icon: <Picture size={15} />, label: "图片" },
                            { value: "text", icon: <LetterText size={15} />, label: "文案" },
                        ]}
                        value={kind}
                        onChange={(value) => change({ kind: value as RemakeKind, name: "" })}
                    />
                </div>
                {kind === "text" ? (
                    <Input.TextArea
                        className="rm-copy"
                        disabled={locked}
                        aria-label="参考文案"
                        placeholder="粘贴一段文案，提取结构、节奏和创作提示词"
                        value={source.text}
                        maxLength={30000}
                        showCount
                        onChange={(e) => change({ kind, name: e.target.value.trim().slice(0, 30), text: e.target.value })}
                    />
                ) : (
                    <AssetInput
                        key={kind}
                        kind={kind}
                        disabled={busy || !active}
                        value={source.resourceId ? { resourceId: source.resourceId, name: source.name } : undefined}
                        onChange={(asset) => change({ kind, name: asset?.name || "", resourceId: asset?.resourceId })}
                        onBusyChange={setUploading}
                    />
                )}
                {evidence ? (
                    <EvidenceStrip media={evidence} />
                ) : (
                    <p className="rm-hint">
                        {kind === "video" ? "先在后台提取关键帧，再按需要分析镜头。仅提取关键帧无需调用模型。" : kind === "image" ? "可以只分析构图与光影，也可以提取完整的画面提示词。" : "分析结果保留原文。你可以编辑改写要求，再决定是否生成。"}
                    </p>
                )}
            </section>
            <section className="rm-panel rm-config">
                <h2>你想学到什么？</h2>
                <Input.TextArea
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
                <div className="rm-examples">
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
                            {x}
                        </button>
                    ))}
                </div>
                <div className="rm-field">
                    <label>分析方式</label>
                    <Segmented
                        block
                        disabled={locked}
                        value={mode}
                        aria-label="分析方式"
                        options={[
                            { value: "smart", label: "智能分析" },
                            { value: "full", label: "全面分析" },
                            { value: "custom", label: "自定义" },
                        ]}
                        onChange={(v) => {
                            invalidate();
                            setMode(v as Mode);
                            setEvidence(undefined);
                        }}
                    />
                    <p className="rm-hint">{description[mode]}</p>
                </div>
                {mode === "custom" && (
                    <div className="rm-modules">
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
                        <label htmlFor="rm-analysis-model">分析模型</label>
                        <Select
                            id="rm-analysis-model"
                            disabled={locked}
                            value={model || undefined}
                            onChange={(v) => {
                                invalidate();
                                setSelected(v);
                            }}
                            options={available.map((value) => ({ value, label: modelDisplayName(base, value) }))}
                            placeholder="暂无适用的系统模型"
                        />
                        {!model && <p className="rm-hint">{kind === "video" ? "请选择支持视频或图片理解的系统模型，或自定义只提取关键帧。" : "请检查可用的系统模型。"}</p>}
                    </div>
                )}
                <div className="rm-quote" aria-live="polite">
                    {error && <Alert type="warning" showIcon title={error} />}
                    {partial && !busy && (
                        <Alert
                            type="info"
                            title={`已完成 ${partial.completed}/${partial.total} 批。重新分析会从头计费。`}
                            description={
                                <>
                                    <details>
                                        <summary>查看已完成任务编号</summary>
                                        {partial.ids.join("、")}
                                    </details>
                                    <Button onClick={() => onResult(partial.draft)}>保留已完成的分析</Button>
                                </>
                            }
                        />
                    )}

                    {busy ? (
                        <>
                            <div className="rm-progress">
                                <Spin size="small" />
                                {progress}
                            </div>
                            {executing && <p className="rm-hint">停止后不再提交后续批次，已提交任务仍可能产生费用。</p>}
                            <Button onClick={() => action.current?.abort()}>停止</Button>
                        </>
                    ) : quote ? (
                        <>
                            <strong>本次分析 · {quote.count} 批</strong>
                            <div>{quote.price}</div>
                            <Button type="primary" size="large" icon={<ScanLine size={16} />} onClick={() => void start(quote)}>
                                确认分析
                            </Button>
                            <Button type="text" onClick={invalidate}>
                                返回调整
                            </Button>
                        </>
                    ) : (
                        <Button
                            block
                            size="large"
                            type="primary"
                            disabled={!ready || uploading || (!framesOnly && !model) || (mode === "custom" && !chosen.length)}
                            icon={framesOnly ? <Film size={17} /> : <ArrowRight size={17} />}
                            onClick={() => void start()}
                        >
                            {framesOnly ? "提取关键帧" : kind === "video" && !evidence ? "拆镜并查看分析费用" : "查看分析费用"}
                        </Button>
                    )}
                    {!busy && <p className="rm-hint">{framesOnly ? "仅生成镜头时间表和采样帧。" : "分析与作品生成分别计费。分析完成后可以直接导出。"}</p>}
                    {evidence && !busy && !framesOnly && (
                        <Button
                            type="text"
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
    );
}
