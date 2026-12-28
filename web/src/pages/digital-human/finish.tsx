import { useEffect, useRef, useState } from "react";
import { App, Button, Checkbox, Collapse, Input, Select, Slider } from "antd";
import { Film } from "lucide-react";
import { cutSrt } from "@/lib/drama/cut-captions";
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
    const [captions, setCaptions] = useState(() => data.segments.map((v) => (data.format === "speak" || data.format === "drive" ? v.text : "")));
    const [inserts, setInserts] = useState<Record<number, string>>({});
    const [insetIndex, setInsetIndex] = useState(0);
    const [bgmLevel, setBgmLevel] = useState(12);
    const [pip, setPip] = useState("");
    const [corner, setCorner] = useState<CutOverlay["corner"]>("br");
    const [extra, setExtra] = useState("");
    const [music, setMusic] = useState("");
    const [voice, setVoice] = useState("");
    const [level, setLevel] = useState(data.format === "silent" ? 0 : 100);
    const [progress, setProgress] = useState("");
    const [warnings, setWarnings] = useState<string[]>([]);
    const [checks, setChecks] = useState<string[]>([]);
    const controller = useRef<AbortController | null>(null);
    // 修改任一影响导出画面的选项后，立即撤下旧成片的续拍入口并释放本机对象。
    const signature = JSON.stringify([record.id, record.version, captions, inserts, pip, insetIndex, corner, extra, music, bgmLevel, voice, level]);
    const [rendered, setRendered] = useState<{ signature: string; movie: LocalMovie }>();
    useEffect(() => {
        setRendered((current) => (current?.signature === signature ? current : undefined));
    }, [signature]);
    const { message } = App.useApp();
    useEffect(() => () => controller.current?.abort(), []);
    async function compose(subtitlesOnly = false) {
        if (controller.current) return;
        const abort = (controller.current = new AbortController());
        const signal = AbortSignal.any([abort.signal, captureUserSession().signal]);
        if (!subtitlesOnly) setRendered(undefined);
        setProgress("核对媒体时长…");
        setWarnings([]);
        try {
            const clips = data.segments.map((s, i) => ({ id: String(i), name: "第 " + (i + 1) + " 段", resourceId: s.resourceId! }));
            if (extra) clips.push({ id: "extra", name: "补充画面", resourceId: extra });
            const prepared = await prepareMix({ clips, narration: voice ? { storageKey: resourceStorageKey(voice), name: "后期配音" } : undefined }, signal);
            const cues = cutLayout(prepared.clips).flatMap(({ clip, start, end }) => {
                const text = captions[Number(clip.id)]?.trim();
                return text ? [{ id: clip.id, startMs: start, endMs: end, text }] : [];
            });
            signal.throwIfAborted();
            if (subtitlesOnly) {
                if (!cues.length) throw new Error("请至少填写一条字幕");
                return download(new Blob([cutSrt(cues, prepared.durationMs)], { type: "text/plain;charset=utf-8" }), record.name + ".srt");
            }
            const cut = await mixTimeline(prepared, { music: music ? { storageKey: resourceStorageKey(music), name: "背景音乐" } : undefined, original: level / 100, voice: 1, bgm: bgmLevel / 100, duck: true, fade: true }, signal);
            cut.captions = cues;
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
        <Collapse
            items={[
                {
                    key: "cut",
                    label: (
                        <span className="dh-line">
                            <Film size={16} />
                            字幕、混剪与成片检查
                        </span>
                    ),
                    children: (
                        <div className="dh-stack">
                            <p>字幕按每段实际视频的起止时间显示。可留空，也可以导出 SRT 后精调。</p>
                            {captions.map((v, i) => (
                                <Input key={i} addonBefore={"第 " + (i + 1) + " 段"} aria-label={"第 " + (i + 1) + " 段字幕"} value={v} disabled={!!progress} onChange={(e) => setCaptions((prev) => prev.map((c, n) => (n === i ? e.target.value : c)))} />
                            ))}
                            <details>
                                <summary>替换画面并沿用原声</summary>
                                <p>适合演示、环境或产品特写。替换视频须覆盖整段，超出时从开头截取。原片没有音轨时请将原声调为零或另选配音。</p>
                                {data.segments.map((_, i) => (
                                    <MediaInput key={i} disabled={!!progress} label={"第 " + (i + 1) + " 段画面"} kind="video" value={inserts[i]} onChange={(id) => setInserts((prev) => ({ ...prev, [i]: id }))} />
                                ))}
                            </details>
                            <MediaInput disabled={!!progress} label="追加尾片" value={extra} kind="video" onChange={setExtra} />
                            <MediaInput disabled={!!progress} label="画中画" value={pip} kind="video" onChange={setPip} />
                            {pip && data.segments.length > 1 && (
                                <Select<number> disabled={!!progress} aria-label="画中画起点" value={insetIndex} onChange={setInsetIndex} options={data.segments.map((_, index) => ({ value: index, label: "从第 " + (index + 1) + " 段开始" }))} />
                            )}
                            {pip && (
                                <Select<CutOverlay["corner"]>
                                    aria-label="画中画位置"
                                    disabled={!!progress}
                                    value={corner}
                                    onChange={setCorner}
                                    options={[
                                        { value: "tl", label: "左上" },
                                        { value: "tr", label: "右上" },
                                        { value: "bl", label: "左下" },
                                        { value: "br", label: "右下" },
                                    ]}
                                />
                            )}
                            <MediaInput disabled={!!progress} label="配音替换原声" value={voice} kind="audio" onChange={setVoice} />
                            {!voice && (
                                <div className="dh-line">
                                    <span>原声 {level}%</span>
                                    <Slider className="dh-grow" disabled={!!progress} value={level} onChange={setLevel} />
                                </div>
                            )}
                            <MediaInput disabled={!!progress} label="背景音乐" value={music} kind="audio" onChange={setMusic} />
                            {music && (
                                <div className="dh-line">
                                    <span>背景音乐 {bgmLevel}%</span>
                                    <Slider aria-label="背景音乐音量" className="dh-grow" disabled={!!progress} value={bgmLevel} onChange={setBgmLevel} />
                                </div>
                            )}
                            <p>仅使用已授权的素材。配音超过画面会截断，背景音乐循环播放。本机合成时请保持页面打开。</p>
                            {warnings.map((v) => (
                                <p key={v} role="status">
                                    {v}
                                </p>
                            ))}
                            <div className="dh-line">
                                <Button disabled={!!progress} onClick={() => void compose(true)}>
                                    导出 SRT
                                </Button>
                                <Button type="primary" disabled={!!progress} onClick={() => void compose()}>
                                    导出 MP4
                                </Button>
                                {progress && (
                                    <>
                                        <span role="status">{progress}</span>
                                        <Button onClick={() => controller.current?.abort()}>停止合成</Button>
                                    </>
                                )}
                            </div>
                            {rendered && rendered.signature === signature && (
                                <div className="dh-stack">
                                    <p>继续生成时上传本次导出的成片，用它的结尾续拍。修改合成设置后请重新导出。</p>
                                    <ContinueVideo key={rendered.movie.uploadKey} data={data} source={rendered.movie} disabled={disabled || !!progress} />
                                </div>
                            )}
                            <strong>
                                人工复核 · {checks.length} / {criteria.length}
                            </strong>
                            <Checkbox.Group options={criteria} value={checks} onChange={(values) => setChecks(values.map(String))} />
                        </div>
                    ),
                },
            ]}
        />
    );
}
