import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import { getPrevisCardPreview, subscribePrevisCardPreview } from "@/lib/canvas/previs/previs-preview";
import { resolvePrevisPropSize } from "@/lib/canvas/previs/previs-prop-catalog";
import type { PrevisObject, PrevisScene } from "@/types/previs";

export function PrevisMiniViewport({ scene }: { scene: PrevisScene }) {
    const activeShot = scene.shots.find((shot) => shot.id === scene.activeShotId) || scene.shots[0];
    const subscribe = useCallback((notify: () => void) => subscribePrevisCardPreview(scene.id, notify), [scene.id]);
    const image = useSyncExternalStore(
        subscribe,
        () => activeShot && getPrevisCardPreview(scene, activeShot.id),
        () => undefined,
    );
    const imageRef = useRef<HTMLImageElement>(null);
    useEffect(() => {
        if (!image || !imageRef.current) return;
        const url = URL.createObjectURL(image);
        imageRef.current.src = url;
        return () => URL.revokeObjectURL(url);
    }, [image]);
    if (image) return <img ref={imageRef} className="h-full w-full object-contain" alt={activeShot?.name || scene.title} draggable={false} />;
    return <TopView scene={scene} />;
}

/** 未拍过的场景使用静态平面图，保留演员朝向与布景占地，不为每个节点创建渲染循环。 */
function TopView({ scene }: { scene: PrevisScene }) {
    const { t } = useTranslation();
    const activeShot = scene.shots.find((shot) => shot.id === scene.activeShotId) || scene.shots[0];
    const canvas = useRef<HTMLCanvasElement>(null);
    const visibleObjects = scene.objects.filter((object) => object.visible !== false);
    useEffect(() => {
        const ctx = canvas.current?.getContext("2d");
        if (ctx) drawTopView(ctx, scene.objects);
    }, [scene.objects]);

    return (
        <div className="relative h-full w-full overflow-hidden rounded-[inherit] bg-[radial-gradient(circle_at_50%_35%,#2e3949_0%,#151b25_58%,#0d1118_100%)]">
            <canvas ref={canvas} className="previs-mini-viewport-canvas object-contain" width={640} height={256} aria-hidden />
            <div className="pointer-events-none absolute inset-x-3 top-3 flex items-center justify-between text-[var(--fs-label)] font-semibold uppercase tracking-[0.16em] text-white/55">
                <span>Top view</span>
                <span>{activeShot?.name || t("canvasC.previsMini.noShot")}</span>
            </div>
            <div className="pointer-events-none absolute inset-x-3 bottom-3 flex items-center justify-between gap-2 rounded-lg border border-white/12 bg-[#0d1118cc] px-3 py-2 text-[var(--fs-label)] font-medium text-white/80 backdrop-blur-md">
                <Stat value={visibleObjects.length} label={t("canvasC.previsMini.objects")} />
                <Stat value={scene.cameras.length} label={t("canvasC.previsMini.cameras")} />
                <Stat value={`${activeShot?.duration ?? 0}s`} label={t("canvasC.previsMini.duration")} />
            </div>
        </div>
    );
}

function drawTopView(ctx: CanvasRenderingContext2D, objects: PrevisObject[]) {
    const { width, height } = ctx.canvas;
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.beginPath();
    for (let x = 0; x <= width; x += 32) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
    }
    for (let y = 0; y <= height; y += 32) {
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
    }
    ctx.stroke();

    let left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity;
    const figures = objects
        .filter((object) => object.visible !== false)
        .map((object) => {
            const { position, scale, rotation } = object.transform;
            const [x, , z] = position;
            const prop = object.kind === "prop" ? resolvePrevisPropSize(object.propId, object.params) : undefined;
            const w = (object.layout?.size ?? prop?.[0] ?? 1) * Math.abs(scale[0]);
            const d = (object.layout?.size ?? prop?.[2] ?? 1) * Math.abs(scale[2]);
            const cos = Math.abs(Math.cos(rotation[1])),
                sin = Math.abs(Math.sin(rotation[1]));
            const rx = (w * cos + d * sin) / 2,
                rz = (d * cos + w * sin) / 2;
            left = Math.min(left, x - rx);
            right = Math.max(right, x + rx);
            top = Math.min(top, z - rz);
            bottom = Math.max(bottom, z + rz);
            return { object, w, d, x, z, actor: object.kind === "actor" || object.primitive === "character" };
        });
    // 先铺布景，再画道具，最后标出演员。即使在大尺度场景中也保留可读的方向标。
    const unit = Math.min(62, (width - 50) / Math.max(1, right - left), (height - 104) / Math.max(1, bottom - top));
    figures.sort((a, b) => Number(Boolean(b.object.layout)) - Number(Boolean(a.object.layout)) || Number(a.actor) - Number(b.actor));
    for (const { object, w, d, x, z, actor } of figures) {
        ctx.save();
        ctx.translate(width / 2 + (x - (left + right) / 2) * unit, height / 2 - 7 + (z - (top + bottom) / 2) * unit);
        ctx.rotate(-object.transform.rotation[1]);
        ctx.fillStyle = object.color || "#d6d9dd";
        ctx.strokeStyle = "rgba(255,255,255,0.6)";
        ctx.beginPath();
        const radius = Math.max(actor ? 8 : 2, (w * unit) / 2);
        if (actor) {
            ctx.arc(0, 0, radius * 0.68, 0, Math.PI * 2);
            ctx.moveTo(0, -radius * 1.3);
            ctx.lineTo(-radius * 0.42, -radius * 0.72);
            ctx.lineTo(radius * 0.42, -radius * 0.72);
            ctx.closePath();
        } else if (object.primitive === "sphere" || object.primitive === "cylinder") {
            ctx.ellipse(0, 0, radius, Math.max(2, (d * unit) / 2), 0, 0, Math.PI * 2);
        } else {
            ctx.globalAlpha = object.layout ? 0.35 : 0.8;
            ctx.rect(-radius, -Math.max(2, (d * unit) / 2), radius * 2, Math.max(4, d * unit));
        }
        ctx.fill();
        ctx.stroke();
        ctx.restore();
    }
}

function Stat({ value, label }: { value: number | string; label: string }) {
    return (
        <span className="inline-flex min-w-0 items-center gap-1">
            <b className="text-white">{value}</b>
            <span>{label}</span>
        </span>
    );
}
