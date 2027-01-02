import { useEffect, useRef, useState } from "react";
import { App, Button, Checkbox, Input, Select, Slider } from "antd";
import { ChevronDown } from "lucide-react";
import { cutSrt, editedCueTrack } from "@/lib/drama/cut-captions";
import type { NarrationCaptionTrack } from "@/lib/digital-human/narration-cues";
import { NarrationCaptionEditor } from "./narration-cues";
import { cutLayout, type CutOverlay } from "@/lib/drama/episode-cut";
import { captureUserSession } from "@/lib/user-scope";
import { createClientUUID } from "@/lib/client-id";
import { ContinueVideo, type LocalMovie } from "./continue-video";
import { mixTimeline, prepareMix } from "@/pages/ecommerce/video-mix";
import { resourceStorageKey } from "@/services/api/resources";
import { MediaInput } from "./media";
import { type Production } from "./production";

function download(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.download = name;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function Finish({ record, disabled }: { record: Production; disabled: boolean }) {
    const { data } = record;
    const [open, setOpen] = useState(true);
    const [captions, setCaptions] = useState(() => data.segments.map((v) => (data.format === "speak" || data.format === "drive" ? v.text : "")));
    const [timed, setTimed] = useState<{ durationMs: number; ratio: string; track: NarrationCaptionTrack }>();
    const [inserts, setInserts] = useState<Record<number, string>>({});
    const [insetIndex, setInsetIndex] = useState(0);
    const [bgmLevel, setBgmLevel] = useState(12);
    const [pip, setPip] = useState("");
    const [corner, setCorner] = useState<CutOverlay["corner"]>("br");
    const [extra, setExtra] = useState("");
    const [music, setMusic] = useState("");
    const [voice, setVoice] = useState("");
    const [voiceConsent, setVoiceConsent] = useState(false);
    const [musicConsent, setMusicConsent] = useState(false);
    const [level, setLevel] = useState(data.format === "silent" ? 0 : 100);
    const [progress, setProgress] = useState("");
    const [warnings, setWarnings] = useState<string[]>([]);
    const [checks, setChecks] = useState<string[]>([]);
    const controller = useRef<AbortController | null>(null);
    // 保存复核也会推进作品版本，只有参与合成的素材和参数变化才让本机成片失效。
    const signature = JSON.stringify([record.id, data.segments.map((s) => s.resourceId), timed?.track.cues ?? captions, inserts, pip, insetIndex, corner, extra, music, musicConsent, bgmLevel, voice, voiceConsent, level]);
    const [rendered, setRendered] = useState<{ signature: string; movie: LocalMovie }>();

    useEffect(() => {
        setRendered((current) => (current?.signature === signature ? current : undefined));
    }, [signature]);

    const { message } = App.useApp();
    useEffect(() => () => controller.current?.abort(), []);

    async function compose(action: "render" | "export" | "edit" = "render") {
        if (controller.current || disabled) return;
        const render = action === "render";
        if (render && voice && !voiceConsent) return message.warning("请确认后期配音的使用授权");
        if (render && music && !musicConsent) return message.warning("请确认背景音乐的使用授权");
        const abort = (controller.current = new AbortController());
        const signal = AbortSignal.any([abort.signal, captureUserSession().signal]);
        if (render) setRendered(undefined);
        setProgress("核对媒体时长…");
        setWarnings([]);
        try {
            const clips = data.segments.map((s, i) => ({ id: String(i), name: "第 " + (i + 1) + " 段", resourceId: s.resourceId! }));
            if (extra) clips.push({ id: "extra", name: "补充画面", resourceId: extra });
            const prepared = await prepareMix({ clips, narration: render && voice ? { storageKey: resourceStorageKey(voice), name: "后期配音" } : undefined }, signal);
            signal.throwIfAborted();
            if (prepared.narration && prepared.narration.durationMs > prepared.durationMs) {
                throw new Error("配音超出画面 " + ((prepared.narration.durationMs - prepared.durationMs) / 1000).toFixed(3) + " 秒，请追加视频或缩短配音后再导出。");
            }
            const cues = timed
                ? timed.track.cues.map(({ startSample, endSample, text }, i) => ({ id: "timed-" + i, startMs: startSample, endMs: endSample, text }))
                : cutLayout(prepared.clips).flatMap(({ clip, start, end }) => {
                      const text = captions[Number(clip.id)]?.trim();
                      return text ? [{ id: clip.id, startMs: start, endMs: end, text }] : [];
                  });
            if (action === "edit") {
                // 本机混剪以毫秒计时，时间轴组件每个单位对应一毫秒。
                setTimed({ durationMs: prepared.durationMs, ratio: prepared.ratio, track: { cues: cues.map((cue) => ({ startSample: cue.startMs, endSample: cue.endMs, text: cue.text, source: "estimated" })) } });
                return;
            }
            if (cues.some((c) => c.endMs > prepared.durationMs)) throw new Error("字幕超出当前画面长度，请校正字幕或追加片尾");
            if (action === "export") {
                if (!cues.length) throw new Error("请至少填写一条字幕");
                return download(new Blob([cutSrt(cues, prepared.durationMs)], { type: "text/plain;charset=utf-8" }), record.name + ".srt");
            }
            const cut = await mixTimeline(prepared, { music: music ? { storageKey: resourceStorageKey(music), name: "背景音乐" } : undefined, original: voice ? 0 : level / 100, voice: 1, bgm: bgmLevel / 100, duck: true, fade: true }, signal);
            cut.captions = editedCueTrack([], cues, prepared.durationMs);
            // 只换指定段的画面，原片音轨按同一时间窗铺在其下，字幕与后续片段保持原时长。
            const windows = cutLayout(cut.clips);
            for (const [index, { clip, start, end }] of windows.entries()) {
                const insert = inserts[index];
                if (!insert) continue;
                const replacement = await prepareMix({ clips: [{ id: clip.id, name: "第 " + (index + 1) + " 段补充画面", resourceId: insert }] }, signal);
                if (replacement.durationMs < end - start) throw new Error("第 " + (index + 1) + " 段补充画面太短，请换用至少 " + ((end - start) / 1000).toFixed(2) + " 秒的视频");
                if (clip.volume > 0) {
                    (cut.audioLayers ??= []).push({ id: "original-" + clip.id, role: "voice", asset: clip.asset, startMs: start, playMs: end - start, volume: clip.volume });
                }
                cut.clips[index] = { ...replacement.clips[0], outMs: end - start, volume: 0 };
            }
            if (pip) {
                const inset = await prepareMix({ clips: [{ id: "pip", name: "画中画", resourceId: pip }] }, signal);
                const startMs = windows[insetIndex].start;
                cut.overlay = { asset: inset.clips[0].asset, startMs, durationMs: Math.min(prepared.durationMs - startMs, inset.durationMs), corner, scale: 0.3 };
                if (inset.durationMs > prepared.durationMs - startMs) prepared.warnings.push("画中画超出主视频的部分不会保留。");
            }
            setWarnings(prepared.warnings);
            const { renderEpisodeCut } = await import("@/services/drama-cut-render");
            const { blob, durationMs } = await renderEpisodeCut(cut, prepared.session.scope, prepared.ratio, signal, (p) => setProgress(p.label + (p.kind === "determinate" ? " " + Math.round(p.percent) + "%" : "")));
            signal.throwIfAborted();
            const fileName = record.name + ".mp4";
            download(blob, fileName);
            setRendered({ signature, movie: { blob, durationMs, session: prepared.session, fileName, uploadKey: createClientUUID() } });
            message.success("已导出成片，请在本机查看");
        } catch (error) {
            if (!signal.aborted) message.error(error instanceof Error ? error.message : "合成失败");
        } finally {
            controller.current = null;
            setProgress("");
        }
    }

    const criteria = ["五官、造型与场景连续", "动作自然，手部与道具无穿帮", "声音、口型与节奏合适", "字幕、画幅和首尾完整"];

    return (
        <section className="dh-finish" aria-label="字幕、混剪与成片检查">
            <button type="button" className="dh-finish-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
                <div className="dh-grow">
                    <strong>后期字幕、混剪与本机导出</strong>
                    <span>校正字幕、替换特写空镜、叠加画中画与背景混音，导出 MP4</span>
                </div>
                <ChevronDown size={16} className={open ? "is-open" : ""} />
            </button>

            {open && (
                <div className="dh-finish-body">
                    <div className="dh-finish-columns">
                        <div className="dh-form-stack">
                            <div className="dh-field-head">
                                <span className="dh-field-label">分段字幕与画面编排</span>
                                <span className="dh-hint">{timed ? "使用校正后的时间轴" : "默认按镜头时长估算"}</span>
                            </div>
                            {timed ? (
                                <>
                                    <NarrationCaptionEditor
                                        sampleRate={1000}
                                        totalSamples={timed.durationMs}
                                        ratio={timed.ratio}
                                        track={timed.track}
                                        onCuesChange={(track) => setTimed({ ...timed, track })}
                                        selectedSample={0}
                                        disabled={disabled || !!progress}
                                    />
                                    <Button size="small" disabled={!!progress} onClick={() => setTimed(undefined)}>
                                        放弃时间校正，恢复分段字幕
                                    </Button>
                                </>
                            ) : (
                                <>
                                    <div className="dh-caption-list">
                                        {captions.map((v, i) => (
                                            <div key={i} className="dh-caption-row">
                                                <span className="dh-caption-idx">{String(i + 1).padStart(2, "0")}</span>
                                                <Input
                                                    aria-label={"第 " + (i + 1) + " 段字幕"}
                                                    placeholder="留空则本段不显示字幕"
                                                    value={v}
                                                    disabled={!!progress}
                                                    onChange={(e) => setCaptions((prev) => prev.map((c, n) => (n === i ? e.target.value : c)))}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                    <Button size="small" disabled={disabled || !!progress} onClick={() => void compose("edit")}>
                                        导入时间戳或逐句校正
                                    </Button>
                                </>
                            )}

                            <details className="dh-fold">
                                <summary>替换指定段画面（保留原片人声）</summary>
                                <div className="dh-form-stack">
                                    <p className="dh-hint">适合插入产品特写或演示空镜；替换视频时长须不短于该段原片。</p>
                                    {data.segments.map((_, i) => (
                                        <MediaInput key={i} disabled={!!progress} label={"第 " + (i + 1) + " 段画面"} kind="video" value={inserts[i]} onChange={(id) => setInserts((prev) => ({ ...prev, [i]: id }))} />
                                    ))}
                                </div>
                            </details>

                            <MediaInput disabled={!!progress || !!timed} label="追加片尾视频" description={timed ? "如需更换片尾，请先导出字幕并恢复分段模式" : "拼接在整支成片末尾"} value={extra} kind="video" onChange={setExtra} />
                            <MediaInput disabled={!!progress} label="画中画浮窗" description="30% 比例叠加在画面角落" value={pip} kind="video" onChange={setPip} />
                            {pip && (
                                <div className="dh-pip-grid">
                                    {data.segments.length > 1 && (
                                        <Select<number> disabled={!!progress} aria-label="画中画起点" value={insetIndex} onChange={setInsetIndex} options={data.segments.map((_, index) => ({ value: index, label: "从第 " + (index + 1) + " 段开始" }))} />
                                    )}
                                    <Select<CutOverlay["corner"]>
                                        aria-label="画中画位置"
                                        disabled={!!progress}
                                        value={corner}
                                        onChange={setCorner}
                                        options={[
                                            { value: "tl", label: "左上角" },
                                            { value: "tr", label: "右上角" },
                                            { value: "bl", label: "左下角" },
                                            { value: "br", label: "右下角" },
                                        ]}
                                    />
                                </div>
                            )}
                        </div>

                        <div className="dh-form-stack">
                            <span className="dh-field-label">音轨混音与成片核对</span>
                            <MediaInput
                                disabled={!!progress}
                                label="配音替换原声"
                                description="整条旁白替换视频原声，保留原画面口型"
                                value={voice}
                                kind="audio"
                                onChange={(id) => {
                                    setVoice(id);
                                    setVoiceConsent(false);
                                }}
                            />
                            {voice && (
                                <Checkbox disabled={!!progress} checked={voiceConsent} onChange={(e) => setVoiceConsent(e.target.checked)}>
                                    已获得此配音的使用授权
                                </Checkbox>
                            )}
                            {!voice && (
                                <div className="dh-field">
                                    <div className="dh-field-head">
                                        <span className="dh-field-label">视频原声音量</span>
                                        <span className="dh-field-counter">{level}%</span>
                                    </div>
                                    <Slider disabled={!!progress} value={level} onChange={setLevel} />
                                </div>
                            )}
                            <MediaInput
                                disabled={!!progress}
                                label="背景音乐"
                                description="自动人声闪避与首尾淡入淡出"
                                value={music}
                                kind="audio"
                                onChange={(id) => {
                                    setMusic(id);
                                    setMusicConsent(false);
                                }}
                            />
                            {music && (
                                <Checkbox disabled={!!progress} checked={musicConsent} onChange={(e) => setMusicConsent(e.target.checked)}>
                                    已获得此背景音乐的使用授权
                                </Checkbox>
                            )}
                            {music && (
                                <div className="dh-field">
                                    <div className="dh-field-head">
                                        <span className="dh-field-label">背景音乐音量</span>
                                        <span className="dh-field-counter">{bgmLevel}%</span>
                                    </div>
                                    <Slider aria-label="背景音乐音量" disabled={!!progress} value={bgmLevel} onChange={setBgmLevel} />
                                </div>
                            )}

                            <div className="dh-qa-block">
                                <div className="dh-field-head">
                                    <span className="dh-field-label">出片复核清单</span>
                                    <span className="dh-field-counter">
                                        {checks.length} / {criteria.length}
                                    </span>
                                </div>
                                <Checkbox.Group className="dh-qa-checks" options={criteria} value={checks} onChange={(values) => setChecks(values.map(String))} />
                            </div>

                            <p className="dh-hint">后期配音必须完整放入画面，背景音乐循环铺底。本机合成期间请勿关闭当前标签页。</p>
                        </div>
                    </div>

                    {warnings.map((v) => (
                        <p key={v} role="status" className="dh-inline-alert is-warning">
                            {v}
                        </p>
                    ))}

                    <footer className="dh-finish-footer">
                        <div className="dh-line">
                            <Button type="primary" disabled={disabled || !!progress || (!!voice && !voiceConsent) || (!!music && !musicConsent)} onClick={() => void compose()}>
                                合成并导出 MP4
                            </Button>
                            <Button disabled={disabled || !!progress} onClick={() => void compose("export")}>
                                导出 SRT 字幕
                            </Button>
                            {progress && (
                                <>
                                    <span role="status" className="dh-progress-text">
                                        {progress}
                                    </span>
                                    <Button size="small" onClick={() => controller.current?.abort()}>
                                        停止合成
                                    </Button>
                                </>
                            )}
                        </div>
                        {rendered && rendered.signature === signature && (
                            <div className="dh-rendered-continue">
                                <span>成片已导出，可基于结尾继续续拍：</span>
                                <ContinueVideo key={rendered.movie.uploadKey} data={data} source={rendered.movie} disabled={disabled || !!progress} />
                            </div>
                        )}
                    </footer>
                </div>
            )}
        </section>
    );
}
