import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "antd";
import { ChevronLeft, ChevronRight, Headphones, Lock, LockOpen, Magnet, Pause, Play, Scissors, Undo2, ZoomIn, ZoomOut } from "lucide-react";
import { snapCutTime, useCutTrackDrag, type CutDragPoint } from "@/components/cut/cut-track-drag";
import type { NarrationAnalysis, NarrationCut } from "@/lib/digital-human/narration-plan";
import { captureUserSession } from "@/lib/user-scope";
import { resourceFileUrl } from "@/services/api/resources";
import "./narration-timeline.css";

type TimelineProps = {
    analysis: NarrationAnalysis;
    cuts: NarrationCut[];
    locked: number[];
    onChange: (boundaries: number[]) => void;
    onLocksChange: (locked: number[]) => void;
    selected: number;
    onSelect: (index: number) => void;
    disabled?: boolean;
    cues?: { startSample: number; endSample: number; text: string }[];
    markers?: { sample: number; label: string }[];
};

function clock(samples: number, rate: number) {
    const ms = Math.round((samples * 1000) / rate);
    return [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60].map((n) => String(n).padStart(2, "0")).join(":") + "." + String(ms % 1000).padStart(3, "0");
}

// 缩小时对可见宽度分桶保留峰值。无声位置留空，播放头更新无需重新绘制波形。
const Peaks = memo(function Peaks({ peaks, width }: { peaks: number[]; width: number }) {
    const bars = Math.min(peaks.length, Math.max(1, Math.floor(width / 2)));
    if (!bars) return null;
    let path = "";
    for (let i = 0; i < bars; i++) {
        const end = Math.floor(((i + 1) * peaks.length) / bars);
        let peak = 0;
        for (let j = Math.floor((i * peaks.length) / bars); j < end; j++) peak = Math.max(peak, peaks[j]);
        if (peak > 0) {
            const h = Math.min(48, Math.ceil(Math.sqrt(peak) * 48));
            path += "M" + (i + 0.5) + " " + (50 - h) + "v" + h * 2;
        }
    }
    return (
        <svg aria-hidden="true" viewBox={"0 0 " + bars + " 100"} preserveAspectRatio="none">
            <path d={path} fill="none" stroke="currentColor" strokeWidth={0.8} />
        </svg>
    );
});

export function NarrationTimeline(props: TimelineProps) {
    const { resourceId, fingerprint, sampleRate, totalSamples } = props.analysis;
    if (!resourceId || !(sampleRate > 0 && totalSamples > 0)) return null;
    return <Timeline key={resourceId + "/" + fingerprint} {...props} />;
}

function Timeline({ analysis, cuts, locked, onChange, onLocksChange, selected, onSelect, disabled, cues = [], markers = [] }: TimelineProps) {
    const { sampleRate: rate, totalSamples: total, peaks, pauses } = analysis;
    const pct = (sample: number) => (100 * sample) / total + "%";
    const label = (sample: number) => clock(sample, rate);
    const audio = useRef<HTMLAudioElement>(null);
    const viewport = useRef<HTMLDivElement>(null);
    const rail = useRef<HTMLDivElement>(null);
    const head = useRef<HTMLDivElement>(null);
    const stopSample = useRef(total);
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [error, setError] = useState("");
    const [width, setWidth] = useState(480);
    const [zoom, setZoom] = useState(1);
    const [snap, setSnap] = useState(true);
    const [preview, setPreview] = useState<{ index: number; sample: number } | null>(null);
    const drag = useCutTrackDrag(!!disabled);
    const bounds = useMemo(() => [0, ...cuts.map((c) => c.endSample)], [cuts]);
    const [history, setHistory] = useState<number[][]>([bounds]);
    const undo = history.at(-2);
    const index = Math.max(0, Math.min(selected, cuts.length - 1));
    const current = cuts[index];
    const joint = Math.min(index + 1, cuts.length - 1);
    const seam = bounds[joint];
    const fixed = locked.includes(seam);
    const anchors = useMemo(() => pauses.map((p) => Math.round((p.startSample + p.endSample) / 2)), [pauses]);
    const railWidth = width * zoom;
    const duration = total / rate;
    const tick = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 180, 300].find((seconds) => (railWidth * seconds) / duration >= 72) ?? 300;
    const activeCaption = cues.find((cue) => cue.startSample <= position && position < cue.endSample);

    // 父级核验通过才记录边界。校验失败的拖动不进入撤销栈。
    useEffect(() => {
        setHistory((stack) => {
            if (stack.at(-1)?.join() === bounds.join()) return stack;
            if (stack.at(-2)?.join() === bounds.join()) return stack.slice(0, -1);
            return [...stack.slice(-19), bounds];
        });
    }, [bounds]);

    useLayoutEffect(() => {
        const view = viewport.current!;
        const measure = () => setWidth(Math.max(1, view.clientWidth));
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(view);
        return () => observer.disconnect();
    }, []);

    useLayoutEffect(() => {
        const view = viewport.current!;
        const x = (position / total) * railWidth;
        view.scrollLeft = Math.max(0, x - view.clientWidth / 2);
    }, [railWidth]);

    useEffect(() => {
        const source = audio.current!;
        const { signal } = captureUserSession();
        const clear = () => {
            source.pause();
            source.removeAttribute("src");
            source.load();
        };
        const hide = () => {
            if (document.hidden && stopSample.current < total) source.pause();
        };
        signal.addEventListener("abort", clear);
        document.addEventListener("visibilitychange", hide);
        return () => {
            signal.removeEventListener("abort", clear);
            document.removeEventListener("visibilitychange", hide);
            source.pause();
        };
    }, [total]);

    // 播放只读取本人原音轨。区间试听不需要上传临时切片，也不依赖浏览器整轨解码。
    useEffect(() => {
        if (!playing) return;
        const source = audio.current!;
        const view = viewport.current!;
        let frame: number;
        const update = () => {
            if (source.paused) return;
            const now = Math.round(source.currentTime * rate);
            if (now >= stopSample.current) {
                source.pause();
                source.currentTime = stopSample.current / rate;
                setPosition(stopSample.current);
                return;
            }
            if (head.current) head.current.style.left = (100 * now) / total + "%";
            const x = (now / total) * railWidth;
            if (x < view.scrollLeft || x > view.scrollLeft + view.clientWidth - 2) view.scrollLeft = x - view.clientWidth / 4;
            frame = requestAnimationFrame(update);
        };
        frame = requestAnimationFrame(update);
        return () => cancelAnimationFrame(frame);
    }, [playing, railWidth, rate, total]);

    function seek(sample: number) {
        const source = audio.current!;
        source.pause();
        const next = Math.round(Math.max(0, Math.min(sample, total)));
        source.currentTime = next / rate;
        setPosition(next);
        if (head.current) head.current.style.left = pct(next);
    }

    function locate(sample: number) {
        seek(sample);
        const row = cuts.findIndex((c) => sample < c.endSample);
        if (cuts.length) onSelect(row < 0 ? cuts.length - 1 : row);
    }

    function play(start: number, end = total) {
        const source = audio.current!;
        setError("");
        seek(start >= total ? 0 : start);
        stopSample.current = end;
        void source.play().catch((reason) => {
            if (reason?.name !== "AbortError") setError("无法播放原音频，请检查音频格式和访问权限");
        });
    }

    function split() {
        const sample = Math.round(audio.current!.currentTime * rate);
        if (disabled || sample <= 0 || sample >= total || bounds.includes(sample)) return;
        seek(sample);
        onChange([...bounds, sample].sort((a, b) => a - b));
    }

    function merge(i: number) {
        if (disabled || i <= 0 || i >= cuts.length || locked.includes(bounds[i])) return;
        audio.current?.pause();
        onChange(bounds.filter((_, n) => n !== i));
    }

    function move(i: number, sample: number) {
        if (disabled || locked.includes(bounds[i]) || sample === bounds[i]) return;
        seek(sample);
        onChange(bounds.map((old, n) => (n === i ? sample : old)));
    }

    function dragSample(i: number, point: CutDragPoint) {
        const raw = bounds[i] + (point.delta * total) / point.width;
        const radius = snap && !point.alt ? Math.min(rate * 0.2, (total * 8) / point.width) : 0;
        return snapCutTime(raw, bounds[i - 1] + 1, bounds[i + 1] - 1, anchors, radius);
    }

    function nudge(event: KeyboardEvent, sample: number, i?: number) {
        const step = (event.altKey ? 0.001 : event.shiftKey ? 0.1 : 0.01) * rate;
        const min = i ? bounds[i - 1] + 1 : 0;
        const max = i ? bounds[i + 1] - 1 : total;
        if (event.key === "Delete" && i) {
            event.preventDefault();
            merge(i);
            return;
        }
        let next = sample;
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") next -= step;
        else if (event.key === "ArrowRight" || event.key === "ArrowUp") next += step;
        else if (event.key === "Home") next = min;
        else if (event.key === "End") next = max;
        else return;
        event.preventDefault();
        next = Math.round(Math.max(min, Math.min(max, next)));
        if (i) move(i, next);
        else locate(next);
    }

    const focus = preview?.sample ?? seam;
    return (
        <section className="dh-nt" aria-label="配音时间轴">
            <audio
                hidden
                ref={audio}
                preload="metadata"
                src={resourceFileUrl(analysis.resourceId)}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onTimeUpdate={(e) => setPosition(Math.min(total, Math.round(e.currentTarget.currentTime * rate)))}
                onError={() => setError("原音频不可用，请检查资源或重新上传")}
            />
            <div className="dh-nt-tools">
                <Button size="small" type="text" aria-label={playing ? "暂停" : "从播放头播放"} icon={playing ? <Pause size={16} /> : <Play size={16} />} onClick={() => (playing ? audio.current?.pause() : play(position))} />
                <span className="dh-nt-clock">
                    {label(position)} <span>/ {label(total)}</span>
                </span>
                <Button size="small" type="text" icon={<Headphones size={14} />} disabled={!current} onClick={() => play(current.startSample, current.endSample)}>
                    试听本段
                </Button>
                <Button size="small" type="text" disabled={!seam} title="连续试听切点前后各 1.5 秒" onClick={() => play(Math.max(0, seam - rate * 1.5), Math.min(total, seam + rate * 1.5))}>
                    听接缝
                </Button>
                <div className="dh-nt-zoom">
                    <Button size="small" type="text" icon={<ZoomOut size={15} />} aria-label="缩小波形" disabled={zoom === 1} onClick={() => setZoom(zoom / 2)} />
                    <button type="button" aria-label="显示完整配音" title="显示完整配音" onClick={() => setZoom(1)}>
                        {zoom}×
                    </button>
                    <Button size="small" type="text" icon={<ZoomIn size={15} />} aria-label="放大波形" disabled={zoom >= 128 || railWidth >= duration * 240} onClick={() => setZoom(zoom * 2)} />
                </div>
            </div>
            <div className="cut-track-scroll" ref={viewport} data-canvas-wheel-scroll>
                <div className="dh-nt-rail" ref={rail} style={{ width: zoom * 100 + "%" }}>
                    <div
                        className="dh-nt-wave"
                        role="slider"
                        aria-label="定位播放头"
                        aria-valuemin={0}
                        aria-valuemax={total}
                        aria-valuenow={position}
                        aria-valuetext={label(position)}
                        tabIndex={0}
                        onKeyDown={(e) => nudge(e, position)}
                        onClick={(e) => {
                            const box = e.currentTarget.getBoundingClientRect();
                            locate(Math.round(((e.clientX - box.left) * total) / box.width));
                        }}
                    >
                        {Array.from({ length: Math.ceil(duration / tick) }, (_, i) => (
                            <span key={i} className="dh-nt-tick" style={{ left: pct(i * tick * rate) }}>
                                {label(i * tick * rate).slice(0, tick < 1 ? 7 : 5)}
                            </span>
                        ))}
                        {current && <span className="dh-nt-selection" style={{ left: pct(current.startSample), width: pct(current.endSample - current.startSample) }} />}
                        {pauses.map((p, i) => (
                            <span key={i} className="dh-nt-silence" style={{ left: pct(p.startSample), width: pct(p.endSample - p.startSample) }} />
                        ))}
                        <Peaks peaks={peaks} width={railWidth} />
                    </div>
                    <div className="dh-nt-track" aria-label="生成分段">
                        {cuts.map((cut, i) => (
                            <button
                                key={i}
                                type="button"
                                style={{ left: pct(cut.startSample), width: pct(cut.endSample - cut.startSample) }}
                                aria-pressed={i === index}
                                aria-label={"第 " + (i + 1) + " 段" + (cut.reviewRequired ? "，建议复核" : "")}
                                title={label(cut.startSample) + " – " + label(cut.endSample) + " · " + cut.boundarySource}
                                onClick={() => locate(cut.startSample)}
                            >
                                {cut.reviewRequired && <i aria-hidden="true" />}
                                {String(i + 1).padStart(2, "0")}
                            </button>
                        ))}
                    </div>
                    {cues.length > 0 && (
                        <div className="dh-nt-track dh-nt-cues" aria-label="台词字幕">
                            {cues.map((cue, i) => (
                                <button key={i} type="button" title={cue.text} style={{ left: pct(cue.startSample), width: pct(cue.endSample - cue.startSample) }} onClick={() => locate(cue.startSample)}>
                                    {cue.text}
                                </button>
                            ))}
                        </div>
                    )}
                    {markers.length > 0 && (
                        <div className="dh-nt-track dh-nt-marks" aria-label="表演标记">
                            {markers.map((m, i) => (
                                <button key={i} type="button" title={label(m.sample) + " · " + m.label} style={{ left: pct(m.sample) }} onClick={() => locate(m.sample)}>
                                    ◆ {m.label}
                                </button>
                            ))}
                        </div>
                    )}
                    <div ref={head} className="dh-nt-head" aria-hidden="true" style={{ left: pct(position) }} />
                    {bounds.slice(1, -1).map((sample, n) => {
                        const i = n + 1;
                        const isLocked = locked.includes(sample);
                        const value = preview?.index === i ? preview.sample : sample;
                        return (
                            <div
                                key={i}
                                className="dh-nt-cut"
                                role="slider"
                                tabIndex={0}
                                data-active={i === joint}
                                aria-label={"第 " + i + " 段结束切点"}
                                aria-valuemin={bounds[i - 1] + 1}
                                aria-valuemax={bounds[i + 1] - 1}
                                aria-valuenow={value}
                                aria-valuetext={label(value)}
                                aria-disabled={disabled || isLocked}
                                title={label(value) + (isLocked ? " · 已锁定" : " · 拖动或用方向键微调")}
                                style={{ left: pct(value) }}
                                onFocus={() => onSelect(n)}
                                onKeyDown={(e) => nudge(e, sample, i)}
                                onPointerDown={(event) => {
                                    if (event.button !== 0 || !event.isPrimary) return;
                                    onSelect(n);
                                    if (disabled || isLocked || !rail.current) return;
                                    audio.current?.pause();
                                    drag.begin(event, rail.current, {
                                        preview: (point) => setPreview({ index: i, sample: dragSample(i, point) }),
                                        commit: (point) => move(i, dragSample(i, point)),
                                        clear: () => setPreview(null),
                                    });
                                }}
                            >
                                {isLocked ? <Lock size={11} /> : <span />}
                            </div>
                        );
                    })}
                </div>
            </div>
            {cues.length > 0 && <div className="dh-nt-caption">{activeCaption?.text}</div>}
            <div className="dh-nt-tools">
                <Button type="text" size="small" icon={<ChevronLeft size={14} />} aria-label="上一段" disabled={!current || index === 0} onClick={() => locate(bounds[index - 1])} />
                <span className="dh-nt-clock">
                    {current ? index + 1 : 0} / {cuts.length}
                </span>
                <Button type="text" size="small" icon={<ChevronRight size={14} />} aria-label="下一段" disabled={!current || index >= cuts.length - 1} onClick={() => locate(bounds[index + 1])} />
                <Button type="text" size="small" icon={<Scissors size={14} />} disabled={disabled || !current || bounds.includes(position)} onClick={split}>
                    在此拆分
                </Button>
                <Button type="text" size="small" disabled={disabled || !seam || fixed} onClick={() => merge(joint)}>
                    {index + 1 === cuts.length ? "合并前段" : "合并后段"}
                </Button>
                <Button
                    type="text"
                    size="small"
                    icon={fixed ? <Lock size={14} /> : <LockOpen size={14} />}
                    disabled={disabled || !seam}
                    aria-pressed={fixed}
                    onClick={() => onLocksChange(fixed ? locked.filter((s) => s !== seam) : [...locked, seam].sort((a, b) => a - b))}
                >
                    {fixed ? "解锁切点" : "锁定切点"}
                </Button>
                <Button size="small" type="text" aria-pressed={snap} icon={<Magnet size={14} />} onClick={() => setSnap(!snap)} title="拖动时吸附到停顿中心，按住 Alt 可临时关闭">
                    吸附
                </Button>
                <Button size="small" type="text" disabled={disabled || !undo || locked.some((s) => !undo.includes(s))} icon={<Undo2 size={14} />} onClick={() => undo && onChange(undo)}>
                    撤销切点
                </Button>
            </div>
            <div className="dh-hint">{seam ? "切点 " + label(focus) + " · 拖动滑块或用方向键微调，按住 Alt 可精调至毫秒" : "点击波形定位播放头，再拆分配音"}</div>
            {error && (
                <div role="alert" className="dh-error">
                    {error}
                </div>
            )}
        </section>
    );
}
