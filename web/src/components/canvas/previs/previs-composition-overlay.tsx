import { useEffect, useMemo, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { Vector3, type Object3D } from "three";
import { resolvePrevisRenderLens } from "@/lib/canvas/previs/previs-camera-focus";
import { previsAspectOption, previsAspectValue, resolvePrevisSafeFrame } from "@/lib/canvas/previs/previs-optics";
import { resolvePrevisActiveShot, resolvePrevisViewFraming, type PrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisCamera, PrevisScene } from "@/types/previs";

/** 所有标记都在成片画幅中定位。使用独立 DOM 图层，截图和控制图不带辅助线。 */
export function PrevisCompositionOverlay({ scene, camera, playhead, readScene }: { scene: PrevisScene; camera: PrevisCamera; playhead: number; readScene?: () => Object3D | null }) {
    const ref = useRef<HTMLDivElement>(null);
    const [box, setBox] = useState({ width: 0, height: 0 });
    useEffect(() => {
        const element = ref.current;
        if (!element || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(([entry]) => setBox({ width: entry.contentRect.width, height: entry.contentRect.height }));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    const shot = resolvePrevisActiveShot(scene);
    const viewportAspect = box.width / Math.max(box.height, 1);
    const aspect = previsAspectValue(shot?.aspectRatio, viewportAspect);
    const frame = resolvePrevisSafeFrame(box, aspect);
    const framing = useMemo(() => resolvePrevisViewFraming({ scene, cameraId: camera.id, mode: "camera", playhead, viewportAspect }), [scene, camera.id, playhead, viewportAspect]);
    const [sample, setSample] = useState<{ frame: PrevisViewFraming; lens: PrevisViewFraming["lens"] }>();
    useEffect(() => {
        if (!framing?.lens?.tracking || !readScene) return;
        // 先等同一帧的 R3F 姿态求值完成，扫动时间线时取消上一个读数。
        const id = requestAnimationFrame(() => {
            const lens = resolvePrevisRenderLens(framing, scene, readScene(), aspect);
            if (lens !== framing.lens) setSample({ frame: framing, lens });
        });
        return () => cancelAnimationFrame(id);
    }, [aspect, framing, readScene, scene]);
    const lens = sample?.frame === framing ? sample?.lens : framing?.lens;
    const mark = lens?.projection;
    const visible = mark && mark.x >= 0 && mark.x <= 1 && mark.y >= 0 && mark.y <= 1;
    const helper = Boolean(camera.guides && lens && frame.width > 0);
    const frameX = mark ? mark.x * frame.width : 0;
    const frameY = mark ? mark.y * frame.height : 0;
    const { width, height } = frame;
    const horizon = helper && framing ? horizonPath(framing, width, height) : null;
    return (
        <>
            <div ref={ref} className="absolute inset-0 pointer-events-none" aria-hidden="true">
                {helper && (
                    <svg className="absolute overflow-hidden" style={frame} width={width} height={height} stroke="var(--pd-s1)" fill="none" strokeWidth={1}>
                        {horizon && <path d={horizon} stroke="var(--pd-a0)" strokeDasharray="8 4" />}
                        <g opacity={0.5}>
                            {[1 / 3, 2 / 3].map((p) => (
                                <path key={p} d={`M${width * p},0V${height}M0,${height * p}H${width}`} />
                            ))}
                            <rect x="5%" y="5%" width="90%" height="90%" strokeDasharray="6 4" />
                            <rect x="10%" y="10%" width="80%" height="80%" strokeDasharray="2 4" />
                        </g>
                        <g transform={`translate(${width / 2} ${height / 2})`}>
                            <path d="M-10 0H10M0 -10V10" />
                            {[0.382, 0.618].flatMap((x) => [0.382, 0.618].map((y) => <circle key={x + ":" + y} cx={(x - 0.5) * width} cy={(y - 0.5) * height} r={2} />))}
                        </g>
                        {visible && (
                            <g transform={`translate(${frameX},${frameY})`} stroke="var(--pd-a0)" strokeWidth={2}>
                                <path d="M-12 -4V-12H-4M4 -12H12V-4M12 4V12H4M-4 12H-12V4" />
                                <path d={`M0 -14V${-frameY}M${frameX < width / 2 ? 14 : -14} 0H${frameX < width / 2 ? width - frameX : -frameX}`} opacity={0.65} strokeDasharray="4 4" strokeWidth={1} />
                            </g>
                        )}
                    </svg>
                )}
            </div>
            <div className="pv-cam-hud max-w-full overflow-hidden whitespace-nowrap" role="status" aria-live="off">
                <Camera className="size-3 shrink-0" />
                <span className="truncate">
                    {camera.id === shot?.cameraId ? "" : "试看 · "}
                    {camera.name}
                </span>
                {lens && (
                    <>
                        <span className="pv-cam-hud__meta">
                            {Number(lens.focalLength.toFixed(1))}mm · f/{Number(lens.aperture.toFixed(1))}
                        </span>
                        <span className="pv-cam-hud__meta">
                            {camera.focusSubjectId && !lens.tracking ? "失焦 · 手动" : lens.tracking ? "追焦" : "焦面"} {lens.focusDistance.toFixed(2)}m
                        </span>
                        {mark && (
                            <span className="pv-cam-hud__meta">
                                {visible ? "主体" : "画外"} {Math.round(mark.heightRatio * 100)}%{mark.limited ? " · 焦段受限" : ""}
                            </span>
                        )}
                    </>
                )}
                <span className="pv-cam-hud__meta">{previsAspectOption(shot?.aspectRatio).label}</span>
            </div>
        </>
    );
}

/** 世界水平面的消失线。俯仰影响高度，横滚影响方向，垂直俯拍时不绘制。 */
function horizonPath(frame: PrevisViewFraming, width: number, height: number) {
    const direction = new Vector3(...frame.target).sub(new Vector3(...frame.position)).normalize();
    const right = direction
        .clone()
        .cross(new Vector3(...frame.up))
        .normalize();
    const vertical = right.clone().cross(direction);
    const n = Math.hypot(right.y, vertical.y);
    if (n < 1e-6) return null;
    const focalPixels = height / (2 * Math.tan((frame.fov * Math.PI) / 360));
    const delta = (direction.y * focalPixels) / n;
    const length = Math.hypot(width, height);
    if (Math.abs(delta) > length / 2) return null;
    const x = width / 2 - (right.y * delta) / n;
    const y = height / 2 + (vertical.y * delta) / n;
    const dx = (vertical.y * length) / n;
    const dy = (right.y * length) / n;
    return `M${x - dx} ${y - dy}L${x + dx} ${y + dy}`;
}
