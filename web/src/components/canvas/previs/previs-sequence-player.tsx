import { useEffect, useRef, useState } from "react";
import { Button } from "antd";
import { resolvePrevisSequenceFrame, type PrevisShotSequence } from "@/lib/canvas/previs/previs-shot-sequence";
import type { PrevisViewportHandle } from "./previs-viewport";

export type PrevisPlayback = {
    sequence: PrevisShotSequence;
    surface: ReturnType<PrevisViewportHandle["createShotSurface"]>;
    stop: (error?: unknown) => void;
};

/** 复用离屏镜头输出，镜头切换只操作本地时间，不写入草稿、历史或主播放头。 */
export function PrevisSequencePlayer({ playback }: { playback: PrevisPlayback }) {
    const { sequence, surface, stop } = playback;
    const container = useRef<HTMLDivElement>(null);
    const clock = useRef(0);
    const [playing, setPlaying] = useState(true);
    const [frame, setFrame] = useState(() => resolvePrevisSequenceFrame(sequence, 0));
    const seek = (seconds: number) => {
        const next = resolvePrevisSequenceFrame(sequence, seconds);
        clock.current = next.time;
        setFrame(next);
    };
    useEffect(() => {
        container.current?.append(surface.canvas);
        return () => surface.canvas.remove();
    }, [surface]);
    useEffect(() => {
        try {
            surface.render("beauty", frame.localTime, frame.shot.id);
        } catch (error) {
            stop(error);
        }
    }, [surface, frame.localTime, frame.shot.id, stop]);
    useEffect(() => {
        if (!playing) return;
        let last = performance.now();
        let request = 0;
        const pauseOnHidden = () => {
            if (document.hidden) setPlaying(false);
        };
        const tick = (now: number) => {
            const next = resolvePrevisSequenceFrame(sequence, clock.current + Math.max(0, now - last) / 1000);
            last = now;
            clock.current = next.time;
            const ended = next.time >= sequence.duration;
            setFrame((previous) => (!ended && previous.index === next.index && previous.frame === next.frame ? previous : next));
            if (ended) setPlaying(false);
            else request = requestAnimationFrame(tick);
        };
        document.addEventListener("visibilitychange", pauseOnHidden);
        request = requestAnimationFrame(tick);
        return () => {
            document.removeEventListener("visibilitychange", pauseOnHidden);
            cancelAnimationFrame(request);
        };
    }, [playing, sequence]);
    const ended = frame.time >= sequence.duration;
    return (
        <section className="pv-sequence-player" aria-label="多镜头连续预演">
            <div className="pv-sequence-image" ref={container} />
            <div className="pv-contact-bar">
                <strong>
                    {frame.index + 1} / {sequence.clips.length} · {frame.shot.name}
                </strong>
                <span>
                    镜内 {frame.localTime.toFixed(2)} 秒 · {frame.shot.fps} fps
                </span>
            </div>
            <input
                type="range"
                aria-label="连播进度"
                min={0}
                max={sequence.duration}
                step={0.001}
                value={frame.time}
                onChange={(event) => {
                    setPlaying(false);
                    seek(event.target.valueAsNumber);
                }}
            />
            <div className="pv-contact-bar">
                <Button disabled={frame.index === 0} onClick={() => seek(sequence.clips[frame.index - 1].start)}>
                    上镜
                </Button>
                <Button
                    onClick={() => {
                        if (ended) seek(0);
                        setPlaying(!playing);
                    }}
                >
                    {playing ? "暂停" : ended ? "重播" : "继续"}
                </Button>
                <Button disabled={frame.index + 1 === sequence.clips.length} onClick={() => seek(sequence.clips[frame.index + 1].start)}>
                    下镜
                </Button>
                <span>
                    {frame.time.toFixed(2)} / {sequence.duration.toFixed(2)} 秒
                </span>
                <Button onClick={() => stop()}>退出连播</Button>
            </div>
        </section>
    );
}
