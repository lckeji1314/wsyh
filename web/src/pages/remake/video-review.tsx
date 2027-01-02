import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Select } from "antd";
import { Pause, Play, Repeat, StepBack, StepForward } from "lucide-react";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { formatVideoFrameTime as clock } from "@/lib/canvas/canvas-video-frame";
import { createClientUUID } from "@/lib/client-id";
import { playRange } from "@/lib/media-play-range";
import type { ReviewAnnotation } from "@/lib/remake/results";
import type { RemakeShot } from "@/lib/remake/types";
import { extractRemakeFrames } from "@/services/api/remake-media";
import { resourceStorageKey, resolveResourceVariantUrl } from "@/services/api/resources";
import { AnnotationRegion, ReviewAnnotations } from "./review-annotations";

type Props = {
    source?: string;
    shot?: RemakeShot;
    rendered: string;
    reference: ReactNode;
    annotations: ReviewAnnotation[];
    onChange: (items: ReviewAnnotation[]) => void;
    selected: ReadonlySet<string>;
    onSelect: (ids: Set<string>) => void;
    options: string[];
    disabled?: boolean;
};

type Sync = "real" | "scaled";
const url = (id: string) => resolveResourceVariantUrl(resourceStorageKey(id), "playback");
const ms = (seconds: number) => Math.round(seconds * 1000);
const clamp = (n: number, length: number) => Math.max(0, Math.min(Math.round(n), length - 1));

export function VideoReview({ source, shot, rendered, reference, annotations, onChange, selected, onSelect, options, disabled }: Props) {
    const left = useRef<HTMLVideoElement>(null);
    const right = useRef<HTMLVideoElement>(null);
    const cancel = useRef<(() => void) | null>(null);
    const stepRequest = useRef<AbortController | null>(null);
    const [start, end] = [shot?.startMs ?? 0, shot?.endMs ?? 0];
    const [sourceLength, setSourceLength] = useState(0);
    const [resultLength, setResultLength] = useState(0);
    const [aspect, setAspect] = useState(1);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [mode, setMode] = useState<Sync>("real");
    const [rate, setRate] = useState(1);
    const [sound, setSound] = useState<"source" | "result" | "none">("result");
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [stepping, setStepping] = useState(false);
    const [loop, setLoop] = useState(false);
    const loopRef = useRef(false);
    const [draft, setDraft] = useState<ReviewAnnotation>();
    const [focused, setFocused] = useState<string>();
    const focus = annotations.find((mark) => mark.id === focused);
    const paired = !!source && start >= 0 && end > start && sourceLength >= 0 && (!sourceLength || end <= sourceLength);
    const ready = resultLength > 0 && (!paired || sourceLength > 0) && !error;
    const span = end - start;
    const ratio = resultLength ? span / resultLength : 1;
    // 原速按较长的一侧驱动，短的一侧停在自身尾帧。等比始终以成片为时钟。
    const duration = (sync: Sync) => (sync === "real" && paired ? Math.max(span, resultLength) : resultLength);
    const sourceTime = (time: number, sync: Sync) => start + clamp(time * (sync === "scaled" ? ratio : 1), span);
    const total = duration(mode);
    const locked = !ready || !!draft || stepping;

    useEffect(() => {
        const pauseHidden = () => {
            if (document.hidden && cancel.current) {
                setPosition(currentTime());
                cancel.current();
                setPlaying(false);
            }
        };
        document.addEventListener("visibilitychange", pauseHidden);
        return () => {
            document.removeEventListener("visibilitychange", pauseHidden);
            cancel.current?.();
            stepRequest.current?.abort();
        };
    }, [sourceLength, resultLength, mode]);

    function pause() {
        cancel.current?.();
        left.current?.pause();
        right.current?.pause();
        setPlaying(false);
    }
    function seek(time: number, sync = mode) {
        pause();
        setNotice("");
        setFocused(undefined);
        const next = clamp(time, duration(sync));
        setPosition(next);
        if (right.current) right.current.currentTime = clamp(next, resultLength) / 1000;
        if (left.current && paired) left.current.currentTime = sourceTime(next, sync) / 1000;
    }
    function play(from: number) {
        const a = left.current;
        const b = right.current;
        if (!paired || !ready || !a || !b) return;
        const at = from >= total - 1 ? 0 : from;
        seek(at);
        const leftRate = mode === "scaled" ? rate * ratio : rate;
        const sourceClock = mode === "real" && span > resultLength;
        const follower = sourceClock ? b : a;
        const stop: Array<() => void> = [];
        cancel.current = () => {
            cancel.current = null;
            stop.forEach((fn) => fn());
            a.pause();
            b.pause();
        };
        const fail = () => {
            pause();
            setNotice("双片未能同步播放，请检查素材或切换同步方式与倍速");
        };
        const onEnd = () => {
            if (loopRef.current) play(0);
            else seek(total - 1);
        };
        let last = -Infinity;
        const onTick = (current: number) => {
            const time = clamp(current - (sourceClock ? start : 0), total);
            if (time - last >= 40) {
                last = time;
                setPosition(time);
            }
            const expected = sourceClock ? clamp(time, resultLength) : sourceTime(time, mode);
            if (!follower.seeking && Math.abs(ms(follower.currentTime) - expected) > 80) {
                follower.currentTime = expected / 1000;
            }
        };
        const monitor = { onTick, onEnd };
        setPlaying(true);
        const leftFrom = sourceTime(at, mode);
        if (mode === "scaled" || at < span) {
            const off = playRange(a, leftFrom, end, a.muted, fail, {
                rate: leftRate,
                ...(sourceClock
                    ? monitor
                    : {
                          onEnd: () => {
                              a.currentTime = (end - 1) / 1000;
                          },
                      }),
            });
            if (off) stop.push(off);
        }
        if (cancel.current !== null && at < resultLength) {
            const off = playRange(b, at, resultLength, b.muted, fail, { rate, ...(sourceClock ? {} : monitor) });
            if (off) stop.push(off);
        }
    }
    function currentTime() {
        if (paired && left.current && mode === "real" && span > resultLength) return clamp(ms(left.current.currentTime) - start, span);
        return clamp(ms(right.current?.currentTime ?? 0), resultLength);
    }
    async function step(direction: -1 | 1) {
        if (stepRequest.current || locked) return;
        pause();
        const controller = new AbortController();
        stepRequest.current = controller;
        setStepping(true);
        setNotice("");
        try {
            const bySource = !!source && paired && mode === "real" && span > resultLength;
            const inPoint = bySource ? start : 0;
            const result = await extractRemakeFrames(
                {
                    resourceId: bySource ? source : rendered,
                    startMs: inPoint,
                    endMs: bySource ? end : resultLength,
                    cutMs: inPoint + currentTime(),
                    step: direction,
                    previewOnly: true,
                },
                controller.signal,
            );
            if (result.cutMs != null && !controller.signal.aborted) seek(result.cutMs - inPoint);
        } catch (err) {
            if (!controller.signal.aborted) setNotice(err instanceof Error ? err.message : "未找到相邻帧");
        } finally {
            stepRequest.current = null;
            if (!controller.signal.aborted) setStepping(false);
        }
    }
    function locate(mark: ReviewAnnotation) {
        const sync = mark.sync === "scaled" ? "scaled" : "real";
        setMode(sync);
        seek(paired && sync === "real" && mark.sourceMs != null && span > resultLength ? mark.sourceMs - start : mark.timeMs, sync);
        setFocused(mark.id);
    }
    function begin() {
        const at = currentTime();
        seek(at);
        setDraft({ id: createClientUUID(), timeMs: clamp(at, resultLength), ...(paired ? { sourceMs: sourceTime(at, mode), sync: mode } : {}), concern: "", note: "", resolved: false });
    }
    return (
        <>
            <div className="rm-result-pair">
                {source && paired ? (
                    <figure className="rm-result-preview">
                        <figcaption>
                            原始参考 · {clock(start)} – {clock(end)}
                        </figcaption>
                        <video
                            ref={left}
                            aria-label="原始参考"
                            playsInline
                            preload="metadata"
                            src={url(source)}
                            muted={sound !== "source"}
                            onLoadedMetadata={(e) => {
                                const length = ms(e.currentTarget.duration);
                                setSourceLength(Number.isSafeInteger(length) && length > 0 ? length : -1);
                                e.currentTarget.currentTime = start / 1000;
                            }}
                            onError={() => {
                                pause();
                                setSourceLength(-1);
                            }}
                        />
                    </figure>
                ) : (
                    reference
                )}
                <figure className="rm-result-preview">
                    <figcaption>本轮作品{resultLength > 0 && " · " + clock(resultLength)}</figcaption>
                    <div className="rm-video-review-frame" style={{ width: `min(100%, calc(min(44dvh, 24rem) * ${aspect}))` }}>
                        <video
                            ref={right}
                            controls={!paired && !draft}
                            aria-label="本轮作品"
                            playsInline
                            preload="metadata"
                            muted={paired && sound !== "result"}
                            src={url(rendered)}
                            onLoadedMetadata={(e) => {
                                const v = e.currentTarget;
                                const length = ms(v.duration);
                                if (!Number.isSafeInteger(length) || length <= 0) setError("无法读取作品时长");
                                else {
                                    setAspect(v.videoWidth / v.videoHeight || 1);
                                    setResultLength(length);
                                }
                            }}
                            onPlay={() => {
                                if (!paired) setFocused(undefined);
                            }}
                            onTimeUpdate={(e) => {
                                if (!paired && focus && Math.abs(ms(e.currentTarget.currentTime) - focus.timeMs) > 5) setFocused(undefined);
                            }}
                            onError={() => {
                                pause();
                                setError("无法播放本轮作品，请核对文件格式");
                            }}
                        />
                        {draft ? <AnnotationRegion box={draft.box} onChange={(box) => setDraft({ ...draft, box })} /> : focus?.box && <AnnotationRegion box={focus.box} />}
                    </div>
                </figure>
            </div>
            {paired && (
                <div className="rm-video-review-controls">
                    <div className="rm-video-review-track">
                        <input type="range" min={0} max={Math.max(0, total - 1)} step={1} value={position} disabled={locked} aria-label="双片播放位置" aria-valuetext={clock(position)} onChange={(e) => seek(e.currentTarget.valueAsNumber)} />
                        {ready &&
                            annotations.map((mark) => {
                                const time = mode === "real" && mark.sync === "real" && mark.sourceMs != null && span > resultLength ? mark.sourceMs - start : mark.timeMs;
                                return (
                                    <button
                                        key={mark.id}
                                        type="button"
                                        aria-label={"定位批注 " + clock(mark.timeMs)}
                                        title={clock(mark.timeMs) + " " + (mark.concern || mark.note)}
                                        disabled={locked}
                                        style={{ left: (clamp(time, total) / total) * 100 + "%" }}
                                        data-resolved={mark.resolved}
                                        onClick={() => locate(mark)}
                                    />
                                );
                            })}
                    </div>
                    <div className="rm-result-line">
                        <Button size="small" disabled={locked || position <= 0} title="上一帧" aria-label="上一帧" icon={<StepBack size={14} />} onClick={() => void step(-1)} />
                        <Button size="small" disabled={locked} icon={playing ? <Pause size={14} /> : <Play size={14} />} onClick={() => (playing ? seek(currentTime()) : play(position))}>
                            {playing ? "暂停" : "同步播放"}
                        </Button>
                        <Button size="small" disabled={locked || position >= total - 1} title="下一帧" aria-label="下一帧" icon={<StepForward size={14} />} onClick={() => void step(1)} />
                        <Button
                            size="small"
                            aria-pressed={loop}
                            icon={<Repeat size={14} />}
                            onClick={() => {
                                loopRef.current = !loop;
                                setLoop(!loop);
                            }}
                        >
                            循环
                        </Button>
                        <span>{ready ? clock(position) + " / " + clock(total) : "等待视频就绪"}</span>
                        <Select
                            aria-label="播放倍速"
                            size="small"
                            value={rate}
                            disabled={locked}
                            options={[0.25, 0.5, 1, 1.5, 2].map((value) => ({ value, label: value + "×" }))}
                            onChange={(v) => {
                                seek(currentTime());
                                setRate(v);
                            }}
                        />
                    </div>
                    <div className="rm-result-line">
                        <SegmentedControl<Sync>
                            size="sm"
                            ariaLabel="对照方式"
                            disabled={locked}
                            value={mode}
                            options={[
                                { value: "real", label: "原速同步", title: "较短的一侧停在末帧" },
                                { value: "scaled", label: "等比同步", title: "按成片播放进度对齐原片" },
                            ]}
                            onChange={(next) => {
                                seek(ms(right.current?.currentTime ?? 0), next);
                                setMode(next);
                            }}
                        />
                        <Select
                            size="small"
                            aria-label="播放声音"
                            value={sound}
                            options={[
                                { value: "source", label: "原片声音" },
                                { value: "result", label: "成片声音" },
                                { value: "none", label: "静音" },
                            ]}
                            onChange={setSound}
                        />
                        {!locked && (
                            <span>
                                原片 {clock(sourceTime(position, mode))} · 成片 {clock(clamp(position, resultLength))}
                            </span>
                        )}
                    </div>
                </div>
            )}
            {(error || notice || stepping) && (
                <span className="rm-result-caution" role="status">
                    {error || notice || "正在定位相邻帧…"}
                </span>
            )}
            {!error && (
                <ReviewAnnotations
                    marks={annotations}
                    selected={selected}
                    onSelect={onSelect}
                    disabled={disabled}
                    ready={ready && !stepping}
                    focused={focused}
                    options={options}
                    draft={draft}
                    onDraft={setDraft}
                    onBegin={begin}
                    onLocate={locate}
                    onChange={(marks) => {
                        if (draft) setFocused(draft.id);
                        onChange(marks);
                    }}
                />
            )}
        </>
    );
}
