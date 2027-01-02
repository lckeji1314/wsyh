import { App, Button } from "antd";
import { Camera, Check, Minus, Plus, Undo2, X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { IconButton } from "@/components/ui/base/buttons";
import { createPrevisPilotCamera, initialPrevisPilotCamera, movePrevisPilot, type PrevisPilotPose } from "@/lib/canvas/previs/previs-pilot";
import type { PrevisCamera, PrevisScene, PrevisShot } from "@/types/previs";
import "./previs-pilot.css";

type PrevisPilotProps = {
    scene: PrevisScene;
    shot: PrevisShot;
    camera: PrevisCamera;
    playhead: number;
    onPreview: (camera: PrevisCamera) => void;
    onSave: (camera: PrevisCamera) => void;
    onCancel: () => void;
};
const controls = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

export function PrevisPilot({ scene, shot, camera, playhead, onPreview, onSave, onCancel }: PrevisPilotProps) {
    const { message } = App.useApp();
    const [poses, setPoses] = useState<PrevisPilotPose[]>([]);
    const [speed, setSpeed] = useState(2);
    const [smooth, setSmooth] = useState(false);
    const [simplify, setSimplify] = useState(false);
    const surface = useRef<HTMLDivElement>(null);
    const current = useRef<PrevisCamera | null>(null);
    const controlsRef = useRef({ keys: new Set<string>(), dx: 0, dy: 0, speed, frame: 0, last: 0 });
    const gesture = useRef<{ id: number; x: number; y: number } | null>(null);
    const preview = useRef(onPreview);
    preview.current = onPreview;
    const adjustSpeed = (step: number) => {
        const next = Math.min(16, Math.max(0.1, controlsRef.current.speed * Math.exp(step)));
        controlsRef.current.speed = next;
        setSpeed(next);
    };
    const stop = () => {
        const state = controlsRef.current;
        state.keys.clear();
        state.dx = state.dy = state.last = 0;
        gesture.current = null;
        cancelAnimationFrame(state.frame);
        state.frame = 0;
    };
    const tick = (now: number) => {
        const state = controlsRef.current;
        state.frame = 0;
        if (!current.current) return;
        const seconds = (now - state.last) / 1000;
        current.current = movePrevisPilot(current.current, { keys: state.keys, turnX: state.dx * 0.003, turnY: state.dy * 0.003, speed: state.speed, seconds });
        state.dx = state.dy = 0;
        state.last = now;
        preview.current(current.current);
        if (state.keys.size) state.frame = requestAnimationFrame(tick);
    };
    const schedule = () => {
        const state = controlsRef.current;
        if (state.frame) return;
        state.last = performance.now();
        state.frame = requestAnimationFrame(tick);
    };
    const flush = () => {
        const state = controlsRef.current;
        if (!state.frame) return;
        cancelAnimationFrame(state.frame);
        tick(performance.now());
    };

    useEffect(() => {
        const element = surface.current!;
        try {
            current.current ??= initialPrevisPilotCamera(scene, camera, playhead);
        } catch {
            message.error("当前摄影机无法取景，请先调整机位");
            onCancel();
            return;
        }
        preview.current(current.current);
        element.focus({ preventScroll: true });
        const wheel = (event: WheelEvent) => {
            event.preventDefault();
            event.stopPropagation();
            const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
            adjustSpeed(Math.max(-0.4, Math.min(0.4, -event.deltaY * unit * 0.002)));
        };
        element.addEventListener("wheel", wheel, { passive: false });
        window.addEventListener("blur", stop);
        document.addEventListener("visibilitychange", stop);
        return () => {
            stop();
            element.removeEventListener("wheel", wheel);
            window.removeEventListener("blur", stop);
            document.removeEventListener("visibilitychange", stop);
        };
    }, []);

    const maxPoints = Math.ceil(shot.duration * shot.fps - 1e-8);
    const record = () => {
        flush();
        const pose = current.current;
        if (!pose) return;
        if (poses.length >= maxPoints) {
            message.info("当前镜头的每一帧都已记录机位");
            return;
        }
        setPoses((points) => [...points, { transform: pose.transform, target: pose.target }]);
        surface.current?.focus({ preventScroll: true });
    };
    const save = () => {
        if (!current.current || !poses.length) return;
        const result = createPrevisPilotCamera(current.current, shot, poses, { smooth, simplify });
        stop();
        onSave(result);
    };
    const cancel = () => {
        stop();
        onCancel();
    };
    const look = (event: PointerEvent<HTMLDivElement>) => {
        const last = gesture.current;
        if (last?.id !== event.pointerId) return;
        controlsRef.current.dx += event.clientX - last.x;
        controlsRef.current.dy += event.clientY - last.y;
        last.x = event.clientX;
        last.y = event.clientY;
        schedule();
    };

    return (
        <section
            className="pv-pilot"
            aria-label="自由掌镜"
            data-canvas-no-zoom
            onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    cancel();
                }
            }}
        >
            <div
                className="pv-pilot-surface"
                role="application"
                aria-label="掌镜取景区，WASD 移动，Q 下降，E 上升，拖动或方向键转向，滚轮调速度，回车记点，Esc 取消"
                ref={surface}
                tabIndex={0}
                onKeyDown={(event) => {
                    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") {
                        event.preventDefault();
                        if (!event.repeat) record();
                    } else if (controls.has(event.code)) {
                        event.preventDefault();
                        controlsRef.current.keys.add(event.code);
                        schedule();
                    }
                }}
                onKeyUp={(event) => {
                    const keys = controlsRef.current.keys;
                    if (!keys.has(event.code)) return;
                    event.preventDefault();
                    flush();
                    keys.delete(event.code);
                    if (!keys.size) {
                        cancelAnimationFrame(controlsRef.current.frame);
                        controlsRef.current.frame = 0;
                    }
                }}
                onBlur={stop}
                onPointerDown={(event) => {
                    if (!event.isPrimary || event.button !== 0) return;
                    event.currentTarget.focus({ preventScroll: true });
                    event.currentTarget.setPointerCapture(event.pointerId);
                    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
                }}
                onPointerMove={look}
                onPointerUp={(event) => {
                    if (gesture.current?.id !== event.pointerId) return;
                    look(event);
                    gesture.current = null;
                    flush();
                }}
                onLostPointerCapture={() => {
                    gesture.current = null;
                }}
            />
            <div className="pv-pilot-tools">
                <div className="pv-pilot-actions">
                    <strong>自由掌镜</strong>
                    <span aria-live="polite">已记 {poses.length} 点</span>
                    <IconButton icon={Minus} aria-label="降低掌镜速度" onClick={() => adjustSpeed(-0.3)} />
                    <span className="pv-pilot-speed">{speed.toFixed(1)} m/s</span>
                    <IconButton icon={Plus} aria-label="提高掌镜速度" onClick={() => adjustSpeed(0.3)} />
                    <IconButton icon={Undo2} aria-label="撤销上个机位点" title="撤销上个机位点" disabled={!poses.length} onClick={() => setPoses((points) => points.slice(0, -1))} />
                    <Button icon={<Camera className="size-4" />} onClick={record}>
                        记点
                    </Button>
                    <Button type="primary" icon={<Check className="size-4" />} disabled={!poses.length} onClick={save}>
                        保存机位
                    </Button>
                    <IconButton icon={X} aria-label="取消掌镜" title="取消掌镜（Esc）" onClick={cancel} />
                </div>
                <span className="pv-pilot-guide">WASD 移动 · Q 降 E 升 · 拖动或方向键转向 · 滚轮调速 · 回车记点 · Esc 取消</span>
                <div className="pv-pilot-actions">
                    <button type="button" className={`pv-world__chip ${smooth ? "is-active" : ""}`} aria-pressed={smooth} onClick={() => setSmooth((v) => !v)}>
                        平滑掌镜
                    </button>
                    <button type="button" className={`pv-world__chip ${simplify ? "is-active" : ""}`} aria-pressed={simplify} onClick={() => setSimplify((v) => !v)}>
                        精简关键帧
                    </button>
                </div>
                <span className="pv-pilot-guide">仅保存已记录的点。单点为静态机位，多点均匀分布在 {shot.duration} 秒镜头内。</span>
                {smooth || simplify ? (
                    <span className="pv-pilot-guide">
                        保存时保留首尾构图，点间匀速过渡。{smooth ? "平滑中间机位与朝向。" : ""}
                        {simplify ? "按 2 厘米、0.25° 误差精简记录点。" : ""}
                    </span>
                ) : null}
            </div>
        </section>
    );
}
