import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Plus, Users } from "lucide-react";
import type { PrevisScene, PrevisShot } from "@/types/previs";
import { getPrevisCardPreview, setPrevisCardPreview } from "@/lib/canvas/previs/previs-preview";
import type { PrevisViewportHandle } from "./previs-viewport";
import { measurePrevis, previsOptimizationEnabled } from "@/lib/canvas/previs/previs-performance";

type Props = {
    scene: PrevisScene;
    active: PrevisShot;
    viewport: RefObject<PrevisViewportHandle | null>;
    ready: number;
    paused: boolean;
    busy: boolean;
    onSeek: (id: string, time: number) => void;
    onAdd: () => void;
    onNew?: (mode: "blank" | "duplicate" | "continue") => void;
    onDialogue: (first: string, second: string) => void;
};

const frameLabels = ["起始", "中间", "末帧"];
function frameTime(shot: PrevisShot, index: number) {
    const fps = shot.fps || 24;
    const last = Math.max(0, Math.ceil(shot.duration * fps - 1e-8) - 1);
    return (index === 2 ? last : index === 1 ? Math.ceil(last / 2) : 0) / fps;
}

function useShotFrames({ scene, active, viewport, ready, paused }: Props) {
    const [frames, setFrames] = useState<Record<string, string>>({});
    const cache = useRef(new Map<string, { version: symbol; shot: PrevisShot; blob: Blob; url: string }>());
    const version = useMemo(() => Symbol(), [scene.objects, scene.cameras, scene.lights, scene.world, scene.environment, scene.environmentIntensity, scene.background, ready]);
    const list = useRef<HTMLDivElement>(null);
    const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
    useEffect(() => {
        if (!list.current || typeof IntersectionObserver === "undefined") return;
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
        observer.observe(list.current);
        return () => observer.disconnect();
    }, []);
    useEffect(() => {
        const entries = cache.current;
        return () => {
            for (const entry of entries.values()) URL.revokeObjectURL(entry.url);
            entries.clear();
        };
    }, []);
    useEffect(() => {
        if (paused || !ready || !viewport.current || !previsOptimizationEnabled("previews")) return;
        const shots = new Set(scene.shots);
        const entries = cache.current;
        for (const [key, entry] of entries) {
            if (shots.has(entry.shot) && (entry.shot === active || key.endsWith("-0"))) continue;
            entries.delete(key);
            URL.revokeObjectURL(entry.url);
        }
        const tasks = [{ shot: active, index: 0 }];
        if (visible) {
            tasks.push({ shot: active, index: 1 }, { shot: active, index: 2 });
            for (const shot of scene.shots) if (shot.id !== active.id) tasks.push({ shot, index: 0 });
        }
        // 切换镜头只改变 activeShotId 与更新时间，可以沿用原构图。模型异步就绪会改变 ready。
        const cover = entries.get(active.id + "-0");
        if (cover?.version === version && !getPrevisCardPreview(scene, active.id)) setPrevisCardPreview(scene, active.id, cover.blob);
        const queue = tasks.filter(({ shot, index }) => entries.get(shot.id + "-" + index)?.version !== version);
        if (!queue.length) return;
        let cancelled = false,
            idle = 0,
            timer = 0;
        let surface: ReturnType<PrevisViewportHandle["createShotSurface"]> | undefined;
        const schedule = () => {
            if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(next, { timeout: 550 });
            else timer = window.setTimeout(next, 48);
        };
        const next = () => {
            if (cancelled || !viewport.current) return;
            // 拖动时不给 GPU 排入同步读回。显式截帧、录制和监视器不走这条后台队列。
            if (viewport.current.deferThumbnail?.()) {
                timer = window.setTimeout(schedule, 180);
                return;
            }
            const item = queue.shift();
            if (!item) return;
            const { shot, index } = item;
            const finish = () => {
                if (cancelled) return;
                if (queue.length) schedule();
                else {
                    surface?.dispose();
                    surface = undefined;
                }
            };
            try {
                surface ??= viewport.current.createShotSurface({ longEdge: 384 });
                const target = surface;
                const canvas = measurePrevis("preview", () => target.render("beauty", frameTime(shot, index), shot.id));
                canvas.toBlob(
                    (blob) => {
                        if (cancelled) return;
                        if (blob?.size) {
                            const key = shot.id + "-" + index;
                            const previous = entries.get(key);
                            if (previous) URL.revokeObjectURL(previous.url);
                            const url = URL.createObjectURL(blob);
                            entries.set(key, { version, shot, blob, url });
                            setFrames(Object.fromEntries(Array.from(entries, ([key, value]) => [key, value.url])));
                            if (index === 0 && shot === active) setPrevisCardPreview(scene, shot.id, blob);
                        }
                        finish();
                    },
                    "image/webp",
                    0.86,
                );
            } catch {
                // 上下文重建后由 ready 重新调度，勿用空帧覆盖已有缩略图。
                finish();
            }
        };
        timer = window.setTimeout(schedule, 320);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
            if (idle) window.cancelIdleCallback(idle);
            surface?.dispose();
        };
    }, [scene, active, paused, visible, ready, version, viewport]);
    return { frames, list };
}

export function PrevisShotStrip(props: Props) {
    const { scene, active, onAdd, onSeek, onNew, onDialogue, busy } = props;
    const { frames, list } = useShotFrames(props);
    const actors = scene.objects.filter((object) => object.visible && (object.kind === "actor" || object.primitive === "character"));
    const [pair, setPair] = useState(["", ""]);
    const first = actors.find((actor) => actor.id === pair[0]) ?? actors[0];
    const second = actors.find((actor) => actor.id === pair[1] && actor !== first) ?? actors.find((actor) => actor !== first);
    const image = (shot: PrevisShot, index: number) => {
        const url = frames[shot.id + "-" + index];
        return url ? <img src={url} alt="" draggable={false} /> : <span className="pv-frame-empty" aria-hidden />;
    };
    return (
        <div ref={list} className="pv-shot-strip" data-canvas-no-zoom>
            <div className="pv-shot-heading">
                <strong>镜头列表 · {scene.shots.length}</strong>
                <button type="button" onClick={onAdd} aria-label="新增镜头" title="在同一场景新增镜头" disabled={busy}>
                    <Plus className="size-3.5" />
                    新增镜头
                </button>
            </div>
            <div className="pv-shot-list thin-scrollbar" aria-label="镜头列表" data-canvas-wheel-scroll>
                {scene.shots.map((shot, index) => (
                    <button key={shot.id} type="button" className={`pv-shot-list__item ${shot.id === active.id ? "is-active" : ""}`} aria-pressed={shot.id === active.id} title={shot.name} onClick={() => onSeek(shot.id, 0)} disabled={busy}>
                        {image(shot, 0)}
                        <span>{String(index + 1).padStart(2, "0")}</span>
                        <strong>{shot.name}</strong>
                        <small>{shot.duration}s</small>
                    </button>
                ))}
            </div>
            <div className="pv-shot-frames" aria-label="镜头关键画面">
                {frameLabels.map((label, index) => {
                    const time = frameTime(active, index);
                    return (
                        <button key={label} type="button" title={`${label} · ${time.toFixed(2)}s`} disabled={busy} onClick={() => onSeek(active.id, time)}>
                            {image(active, index)}
                            {label}
                        </button>
                    );
                })}
            </div>
            {onNew && (
                <div className="pv-shot-commands" aria-label="在画布新建独立镜头">
                    <button type="button" disabled={busy} onClick={() => onNew("blank")}>
                        空白镜头
                    </button>
                    <button type="button" disabled={busy} onClick={() => onNew("duplicate")}>
                        复制当前镜头
                    </button>
                    <button type="button" disabled={busy} title="从当前镜头末帧接拍，另建独立场景" onClick={() => onNew("continue")}>
                        末帧接拍
                    </button>
                </div>
            )}
            <div className="pv-shot-dialogue">
                {first && second ? (
                    <>
                        {[first, second].map((actor, index) => (
                            <select key={index} aria-label={index ? "对话角色乙" : "对话角色甲"} value={actor.id} disabled={busy} onChange={(event) => setPair(index ? [first.id, event.target.value] : [event.target.value, second.id])}>
                                {actors.map((item) => (
                                    <option key={item.id} value={item.id} disabled={index === 1 && item === first}>
                                        {item.name}
                                    </option>
                                ))}
                            </select>
                        ))}
                        <button type="button" disabled={busy} title="按当前站位生成双人全景和两组过肩镜头" onClick={() => onDialogue(first.id, second.id)}>
                            <Users className="size-3.5" />
                            生成对话机位
                        </button>
                    </>
                ) : (
                    <small>添加两名可见角色后，可生成对话机位。</small>
                )}
            </div>
        </div>
    );
}
