import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Checkbox, Input, Select } from "antd";
import { NarrationRecordDialog } from "@/components/video-series";
import { captureUserSession } from "@/lib/user-scope";
import { confirmedPersonaImages, personaIssue } from "@/lib/digital-human/profile";
import { checkNarrationCuts, planNarration, narrationUseMs, type NarrationAnalysis, type NarrationCut } from "@/lib/digital-human/narration-plan";
import { checkedNarrationCues, narrationCutWords, type NarrationCaptionTrack, type NarrationCue, type NarrationMarker } from "@/lib/digital-human/narration-cues";
import { mixNarrationTracks } from "@/lib/digital-human/narration-mix";
import { modelCapabilityConfigFor, videoDurationOptions, videoProfileForOperation, videoResolutionRequest } from "@/lib/model-capabilities";
import { inferVideoOperation } from "@/lib/model-selection";
import { quoteNarration } from "@/services/api/digital-human-narration";
import type { VideoSeriesMode, VideoSeriesPlan, VideoSeriesReference, VideoSeriesView } from "@/services/api/video-series";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, useEffectiveConfig } from "@/stores/use-config-store";
import { brief, models, previewNarrationAudio, videoInput, type PerformanceData } from "./production";
import { NarrationTimeline } from "./narration-timeline";
import { NarrationCues } from "./narration-cues";
import { MediaInput } from "./media";
import "./narration-editor.css";

type Props = { data: PerformanceData; disabled: boolean; getBase?: () => Promise<string> };
type Usage = "reference" | "overlay";
const explain = (e: unknown) => (e instanceof Error ? e.message : "配音处理失败，请重试");
const clock = (ms: number) => (ms / 1000).toFixed(3).replace(/\.?0+$/, "") + " 秒";

export function NarrationEditor(props: Props) {
    const { data } = props;
    const tracks = data.segments.map((s) => s.audioResourceId || data.audioResourceId);
    const key = JSON.stringify([tracks, data.segments.map((s) => s.pauseMs)]);
    if (!tracks.length || tracks.some((t) => !t)) return null;
    return <NarrationSource key={key} {...props} />;
}

function NarrationSource(props: Props) {
    const { data, disabled } = props;
    const tracks = data.segments.map((s) => ({ ...s, audioResourceId: (s.audioResourceId || data.audioResourceId)! }));
    const needsMix = tracks.length > 1 || !!tracks[0]?.pauseMs;
    const [mixed, setMixed] = useState<Awaited<ReturnType<typeof mixNarrationTracks>>>();
    const id = needsMix ? mixed?.resourceId : tracks[0]?.audioResourceId;
    const [analysis, setAnalysis] = useState<NarrationAnalysis>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [attempt, retry] = useState(0);
    const mixing = useRef<AbortController | null>(null);
    useEffect(() => () => mixing.current?.abort(), []);
    useEffect(() => {
        if (!id) return;
        const ctrl = new AbortController();
        const signal = AbortSignal.any([ctrl.signal, captureUserSession().signal]);
        setBusy(true);
        setError("");
        const timer = window.setTimeout(() => {
            void previewNarrationAudio(id, signal)
                .then((a) => {
                    if (!signal.aborted) setAnalysis(a);
                })
                .catch((e) => {
                    if (!signal.aborted) setError(explain(e));
                })
                .finally(() => {
                    if (!signal.aborted) setBusy(false);
                });
        }, 180);
        return () => {
            window.clearTimeout(timer);
            ctrl.abort();
        };
    }, [id, attempt]);
    async function mix() {
        if (!data.audioConsent || mixing.current) return;
        const ctrl = new AbortController();
        mixing.current = ctrl;
        const signal = AbortSignal.any([ctrl.signal, captureUserSession().signal]);
        setBusy(true);
        setError("");
        try {
            const result = await mixNarrationTracks(tracks, signal);
            signal.throwIfAborted();
            setMixed(result);
        } catch (e) {
            if (!signal.aborted) setError(explain(e));
        } finally {
            mixing.current = null;
            if (!signal.aborted) setBusy(false);
        }
    }
    return (
        <section className="dh-narration" aria-label="长配音与连续制作">
            <header>
                <strong>配音时间轴</strong>
                {analysis && (
                    <span>
                        {clock(Math.ceil((analysis.totalSamples * 1000) / analysis.sampleRate))} · {analysis.sampleRate / 1000} kHz · {analysis.pauses.length} 处停顿
                    </span>
                )}
            </header>
            {!id && (
                <>
                    <p>按原顺序合并 {tracks.length} 段已授权声音和指定停顿，生成可复用的配音素材。单独制作各角色镜头可直接使用原分段。</p>
                    <Button disabled={disabled || busy || !data.audioConsent} onClick={() => void mix()}>
                        合并配音并分析
                    </Button>
                </>
            )}
            {busy && <p role="status">{!id ? "正在合并配音…" : "正在解码并分析原始音轨…"}</p>}
            {error && (
                <div role="alert">
                    {error}{" "}
                    {id && (
                        <Button size="small" onClick={() => retry((v) => v + 1)}>
                            重新分析
                        </Button>
                    )}
                </div>
            )}
            {analysis && (
                <Editor
                    key={analysis.fingerprint}
                    {...props}
                    analysis={analysis}
                    initialCues={mixed?.cues ?? (tracks[0]?.text.trim() ? [{ startSample: 0, endSample: analysis.totalSamples, text: tracks[0].text.trim(), source: "tts", speaker: tracks[0].person?.name }] : [])}
                />
            )}
        </section>
    );
}

function Editor({ data, disabled, getBase, analysis, initialCues }: Props & { analysis: NarrationAnalysis; initialCues: NarrationCue[] }) {
    const config = useEffectiveConfig();
    const { person, model, useMotion } = data;
    const images = confirmedPersonaImages(person);
    const video = modelCapabilityConfigFor(config, model).video;
    const supportsInput = !!video && video.references.maxAudios > 0 && (video.operations.includes("reference_to_video") || (!images.length && !useMotion && video.operations.includes("audio_to_video")));
    const [usageChoice, setUsage] = useState<Usage>(supportsInput ? "reference" : "overlay");
    const usage = supportsInput ? usageChoice : "overlay";
    const inferred = inferVideoOperation(videoInput(config, model, images.length, useMotion, usage === "reference"));
    const profile = video ? videoProfileForOperation(video, inferred) : undefined;
    const maxAudio = usage === "reference" ? profile?.references.maxTotalAudioDurationSeconds : undefined;
    const options = profile && !profile.processing && profile.durationSupported !== false ? videoDurationOptions(profile) : [];
    const tierKey = options.join(",");
    const tiers = useMemo(() => (tierKey ? tierKey.split(",").map(Number) : []), [tierKey]);
    const [mode, setMode] = useState<VideoSeriesMode>("smart");
    const [original, setOriginal] = useState("");
    const [expiry, setExpiry] = useState("");
    const [locked, setLocked] = useState<number[]>([]);
    const [selected, select] = useState(0);
    const [captions, setCaptions] = useState<NarrationCaptionTrack>({ cues: initialCues });
    const { cues } = captions;
    const [markers, setMarkers] = useState<NarrationMarker[]>([]);
    const [cuts, setCuts] = useState<NarrationCut[]>([]);
    const [issue, setIssue] = useState("");
    const [working, setWorking] = useState(false);
    const [approved, setApproved] = useState("");
    const [record, setRecord] = useState<VideoSeriesView>();
    const op = useRef<AbortController | null>(null);
    const { totalSamples, sampleRate: rate } = analysis;
    const multi = data.segments.some((s) => s.person || s.productResourceId);
    const risk = cuts.filter((c) => c.reviewRequired).length;
    const signature = JSON.stringify([model, data.resolution, data.ratio, person, data.useMotion, data.direction, data.audioConsent, usage, mode, original, expiry, analysis.fingerprint, cuts.map((c) => [c.endSample, c.seconds])]);
    useEffect(() => setApproved(""), [signature]);
    const hasConsent = !!data.audioConsent && approved === signature;
    const latest = useRef(signature);
    latest.current = signature;
    const editable = !disabled && !working;
    const selectedCut = cuts[Math.min(selected, cuts.length - 1)];
    const generated = cuts.reduce((acc, c) => acc + c.seconds, 0);
    function replan(keepLocks = true) {
        try {
            const valid = narrationCutWords({ ...captions, cues: checkedNarrationCues(cues, totalSamples) });
            setCuts(planNarration(analysis, tiers, maxAudio, keepLocks ? locked : [], valid));
            if (!keepLocks) setLocked([]);
            select(0);
            setIssue("");
            setApproved("");
        } catch (e) {
            setIssue(explain(e));
            setCuts([]);
        }
    }
    useEffect(() => {
        replan();
    }, [analysis, tiers, maxAudio, model, usage]);
    useEffect(() => () => op.current?.abort(), []);
    function change(points: number[]) {
        try {
            if (locked.some((p) => !points.includes(p))) throw new Error("请先解锁需要调整的切点");
            const next = checkNarrationCuts(analysis, tiers, maxAudio, points);
            const old = new Map(cuts.map((c) => [c.endSample, c]));
            setCuts(
                next.map((c) => {
                    const prev = old.get(c.endSample);
                    return prev ? { ...c, reviewRequired: prev.reviewRequired, boundarySource: prev.boundarySource } : c;
                }),
            );
            select((i) => Math.min(i, next.length - 1));
            setIssue("");
            setApproved("");
        } catch (e) {
            setIssue(explain(e));
        }
    }
    async function submit() {
        if (op.current || !editable || !hasConsent || !cuts.length) return;
        const controller = new AbortController();
        op.current = controller;
        const signal = AbortSignal.any([controller.signal, captureUserSession().signal]);
        setWorking(true);
        setIssue("");
        try {
            const problem = personaIssue(person);
            if (problem) throw new Error(problem);
            if (expiry && !(Date.parse(expiry) > Date.now())) throw new Error("授权截止时间必须晚于当前时间");
            const channel = resolveModelChannel(config, model);
            if (!channel.id || channel.scope !== "system" || !models(config, "video").includes(model) || !profile) throw new Error("请选择支持分段生成的系统视频模型");
            const logicalModelId = logicalModelIDForConfig({ ...config, model });
            const ratio = data.ratio || profile.defaultRatio;
            if (!ratio) throw new Error("请设置有效画幅");
            const resolution = data.resolution && data.resolution !== "auto" ? videoResolutionRequest(profile, data.resolution) : profile.defaultResolution || undefined;
            if (data.resolution && data.resolution !== "auto" && !resolution) throw new Error("请重新选择清晰度");
            const refs: VideoSeriesReference[] = images.map((resourceId) => ({ resourceId, kind: "image", role: "reference_image" }));
            if (useMotion) {
                if (!person.motionResourceId) throw new Error("请重新选择动作参考视频");
                refs.push({ resourceId: person.motionResourceId, kind: "video", role: "reference_video" });
            }
            const boundaries = [0, ...cuts.map((c) => c.endSample)];
            const verified = checkNarrationCuts(analysis, tiers, maxAudio, boundaries);
            const subtitles = checkedNarrationCues(cues, totalSamples);
            if (subtitles.some((c) => Math.round((c.endSample * 1000) / rate) <= Math.round((c.startSample * 1000) / rate))) throw new Error("字幕不足一毫秒，请先合并或调整时间");
            const baseResourceId = getBase ? await getBase() : original || undefined;
            signal.throwIfAborted();
            if (getBase && !baseResourceId) throw new Error("续拍原片尚未就绪");
            if (latest.current !== signature) throw new Error("参数已变化，请重新确认");
            const prefix = brief({ ...data, format: usage === "reference" ? "drive" : "silent" }, "", true, false);
            const plan: VideoSeriesPlan = {
                source: "digital-human",
                title: person.name.trim() + (baseResourceId ? " · 配音续拍" : " · 连续配音"),
                model: modelOptionName(model),
                ...(logicalModelId ? { logicalModelId } : { channelId: channel.id }),
                mode,
                ratio,
                resolution,
                ...(person.id && person.version > 0 ? { personaId: person.id, personaVersion: person.version } : {}),
                baseResourceId,
                merge: true,
                totalSeconds: Math.ceil(totalSamples / rate),
                performance: { format: "drive", prompt: brief({ ...data, format: "act", useMotion: false }, "", true, false) },
                narration: {
                    resourceId: analysis.resourceId,
                    fingerprint: analysis.fingerprint,
                    sampleRate: rate,
                    totalSamples,
                    boundaries,
                    mode: usage,
                    consent: true,
                    validUntil: expiry ? new Date(expiry).toISOString() : undefined,
                    cues: subtitles,
                    markers,
                },
                parts: verified.map((c, i) => {
                    const actions = markers
                        .filter((m) => m.sample >= c.startSample && m.sample < c.endSample)
                        .sort((a, b) => a.sample - b.sample)
                        .map((m) => "约 " + clock(Math.round(((m.sample - c.startSample) * 1000) / rate)) + " · " + m.kind + "：" + m.label);
                    const cutHere = markers.some((m) => m.kind === "镜头" && m.sample === c.startSample);
                    return {
                        prompt: [prefix, ...actions].join("\n"),
                        seconds: c.seconds,
                        useMs: narrationUseMs(c, rate),
                        references: refs,
                        link: mode !== "independent" && (i > 0 || !!baseResourceId) && !(mode === "smart" && cutHere && i > 0),
                        autoLinkPrompt: false,
                    };
                }),
            };
            const result = await quoteNarration(plan, signal);
            signal.throwIfAborted();
            if (latest.current !== signature) throw new Error("参数已变化，原报价未启动，请重新核价");
            setRecord(result);
        } catch (e) {
            if (!signal.aborted) setIssue(explain(e));
        } finally {
            op.current = null;
            if (!signal.aborted) setWorking(false);
        }
    }
    const controlDisabled = !editable || !cuts.length;
    return (
        <>
            <div className="dh-narration-controls">
                <Select
                    aria-label="配音用途"
                    value={usage}
                    disabled={!editable}
                    onChange={(v) => {
                        setUsage(v);
                        setApproved("");
                    }}
                    options={[
                        { label: "音频参考", value: "reference", disabled: !supportsInput },
                        { label: "后期配音", value: "overlay" },
                    ]}
                />
                <Select
                    aria-label="镜头衔接"
                    value={mode}
                    disabled={!editable}
                    onChange={setMode}
                    options={[
                        { label: "智能衔接", value: "smart" },
                        { label: "连续续拍", value: "continuous" },
                        { label: "独立分镜", value: "independent" },
                    ]}
                />
                <Button size="small" disabled={!editable} onClick={() => replan()}>
                    自动拆分
                </Button>
                {locked.length > 0 && (
                    <Button size="small" disabled={!editable} onClick={() => replan(false)}>
                        清除锁定重拆
                    </Button>
                )}
            </div>
            <p>
                {usage === "reference"
                    ? "将各段配音交给所选视频渠道参考，不能保证口型同步。" + (maxAudio ? "参考音频每段最多 " + maxAudio + " 秒。" : "渠道未声明音频时长上限，按视频档位预排，提交时复核。")
                    : "仅发送画面素材及表演要求，生成后铺原始配音，声音不会随视频请求发出。"}
            </p>
            {!getBase && (
                <details open={original ? true : undefined}>
                    <summary>续拍已有视频{original ? " · 已选择原片" : ""}</summary>
                    <MediaInput label="续拍原片" kind="video" value={original} description="原片及新配音合计最多 5 分钟。保留原片声音，请选择未使用过的新配音。" disabled={!editable} onChange={(id) => setOriginal(id || "")} />
                </details>
            )}
            {cuts.length > 0 && (
                <>
                    <NarrationTimeline analysis={analysis} cuts={cuts} selected={selected} onSelect={select} locked={locked} onLocksChange={setLocked} onChange={change} disabled={!editable} cues={cues} markers={markers} />
                    <div className="dh-narration-segments" aria-label="片段取用与计费档位">
                        {cuts.map((c, i) => (
                            <button key={c.endSample} type="button" disabled={!editable} aria-pressed={i === selected} onClick={() => select(i)}>
                                <b>{String(i + 1).padStart(2, "0")}</b> {clock(narrationUseMs(c, rate))} / {c.seconds} 秒档{" "}
                                <span>
                                    {c.boundarySource}
                                    {c.reviewRequired ? " · 需试听" : ""}
                                </span>
                            </button>
                        ))}
                    </div>
                </>
            )}
            {!analysis.silent && (
                <NarrationCues
                    sampleRate={rate}
                    totalSamples={totalSamples}
                    ratio={data.ratio || profile?.defaultRatio}
                    track={captions}
                    markers={markers}
                    onCuesChange={(v) => {
                        setCaptions(v);
                        setApproved("");
                    }}
                    onMarkersChange={(v) => {
                        setMarkers(v);
                        setApproved("");
                    }}
                    selectedSample={selectedCut?.startSample ?? 0}
                    disabled={!editable}
                />
            )}
            {cuts.length > 0 && (
                <>
                    <p>
                        {cuts.length} 段 · 共生成 {generated} 秒 · 成片取用 {clock(Math.ceil((totalSamples * 1000) / rate))}
                        {risk > 0 ? " · " + risk + " 处需试听复核" : ""}
                    </p>
                    {multi && <p>此计划固定当前数字人形象，保留各句声音，不带入分句商品图。需要不同出镜角色或商品图时，请使用原分段制作。</p>}
                    <label className="dh-narration-controls">
                        <span>本计划授权截止时间（可选，按本地时间）</span>
                        <Input type="datetime-local" style={{ maxWidth: "16em" }} value={expiry} disabled={controlDisabled} onChange={(e) => setExpiry(e.target.value)} />
                    </label>
                    <Checkbox checked={hasConsent} disabled={controlDisabled || !data.audioConsent} onChange={(e) => setApproved(e.target.checked ? signature : "")}>
                        已试听并确认切点、当前形象及{original || getBase ? "续拍原片和新配音等" : ""}素材授权，同意按上述用途交给所选渠道制作
                    </Checkbox>
                    <div className="dh-narration-controls">
                        <Button disabled={controlDisabled || !hasConsent} loading={working} onClick={() => void submit()}>
                            准备分段并核价
                        </Button>
                        <span>{usage === "reference" ? "准备时按需保存配音切片并占用素材空间。" : ""}核价后可查看每段费用，确认后开始生成。</span>
                    </div>
                </>
            )}
            {issue && <div role="alert">{issue}</div>}
            {record && <NarrationRecordDialog key={record.id} record={record} onClose={() => setRecord(undefined)} />}
        </>
    );
}
