import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "antd";
import { Minus, Plus, Scan } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { resourceStorageKey } from "@/services/api/resources";
import "./remake-evidence.css";

type View = { zoom: number; native: boolean; x: number; y: number };
export const fit: View = { zoom: 1, native: false, x: 0.5, y: 0.5 };
const clamp = (value: number, lower: number, upper: number) => Math.min(upper, Math.max(lower, value));

export function locateRegion(box?: { x: number; y: number; w: number; h: number }) {
    return box ? { ...fit, x: box.x + box.w / 2, y: box.y + box.h / 2, zoom: clamp(0.72 / Math.max(box.w, box.h), 1, 8) } : fit;
}

type ViewControls = { view: View; move: (view: View) => void };
export function EvidenceZoom({ view, move, label }: ViewControls & { label: string }) {
    const minimum = view.native ? 0.25 : 1;
    const zoom = (factor: number) => move({ ...view, zoom: clamp(view.zoom * factor, minimum, 8) });
    return (
        <div className="evidence-image-zoom">
            <Button size="small" icon={<Minus size={14} />} aria-label={"缩小" + label} disabled={view.zoom <= minimum} onClick={() => zoom(0.5)} />
            <output aria-label={label + "放大倍数"}>{Number(view.zoom.toFixed(2))}×</output>
            <Button size="small" icon={<Plus size={14} />} aria-label={"放大" + label} disabled={view.zoom >= 8} onClick={() => zoom(2)} />
            <Button size="small" aria-pressed={view.native && view.zoom === 1} onClick={() => move({ ...view, zoom: 1, native: true })}>
                原尺寸
            </Button>
            <Button size="small" icon={<Scan size={14} />} onClick={() => move(fit)}>
                适应
            </Button>
        </div>
    );
}

export function EvidenceImage({ resourceId, title, view, move, className, children }: ViewControls & { resourceId?: string; title: string; className: string; children: ReactNode }) {
    const panel = useRef<HTMLDivElement>(null);
    const moved = useRef(false);
    const drag = useRef<{ id: number; x: number; y: number; origin: View } | null>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });
    const [image, setImage] = useState({ width: 0, height: 0 });
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        const node = panel.current;
        if (!node) return;
        const measure = () => setSize({ width: node.clientWidth, height: node.clientHeight });
        measure();
        if (typeof ResizeObserver === "undefined") {
            window.addEventListener("resize", measure);
            return () => window.removeEventListener("resize", measure);
        }
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    const ready = image.width && image.height && size.width && size.height;
    const scale = ready ? view.zoom * (view.native ? 1 : Math.min(size.width / image.width, size.height / image.height)) : 0;
    const width = image.width * scale,
        height = image.height * scale;
    // The box and the pixels share the same content rectangle. Exclude letterboxing.
    const offset = (frame: number, content: number, center: number) => (content <= frame ? (frame - content) / 2 : clamp(frame / 2 - center * content, frame - content, 0));
    const rect = { width, height, left: offset(size.width, width, view.x), top: offset(size.height, height, view.y) };
    const canMove = width > size.width + 0.01 || height > size.height + 0.01;
    const pan = (from: View, dx: number, dy: number) => {
        const shift = (old: number, delta: number, frame: number, content: number) => {
            if (content <= frame || !delta) return old;
            const min = frame / (content * 2);
            return clamp(clamp(old, min, 1 - min) + delta / content, min, 1 - min);
        };
        move({ ...from, x: shift(from.x, dx, size.width, width), y: shift(from.y, dy, size.height, height) });
    };
    return (
        <div
            ref={panel}
            className={"evidence-image-frame " + className}
            role="group"
            aria-label={title + (canMove ? "，方向键平移，Home 复位" : "")}
            tabIndex={canMove ? 0 : -1}
            data-pan={canMove}
            onKeyDown={(event) => {
                if (!canMove) return;
                const step = event.shiftKey ? 100 : 32;
                switch (event.key) {
                    case "ArrowLeft":
                        pan(view, -step, 0);
                        break;
                    case "ArrowRight":
                        pan(view, step, 0);
                        break;
                    case "ArrowUp":
                        pan(view, 0, -step);
                        break;
                    case "ArrowDown":
                        pan(view, 0, step);
                        break;
                    case "Home":
                        move(fit);
                        break;
                    default:
                        return;
                }
                event.preventDefault();
                event.stopPropagation();
            }}
            onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                moved.current = false;
                if (!canMove) return;
                const target = event.target instanceof HTMLButtonElement ? event.target : event.currentTarget;
                target.setPointerCapture(event.pointerId);
                drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: view };
            }}
            onPointerMove={(event) => {
                const start = drag.current;
                if (start?.id !== event.pointerId) return;
                const dx = start.x - event.clientX,
                    dy = start.y - event.clientY;
                if (!moved.current && Math.hypot(dx, dy) < 4) return;
                moved.current = true;
                pan(start.origin, dx, dy);
            }}
            onClickCapture={(event) => {
                if (event.detail && moved.current) event.stopPropagation();
            }}
            onLostPointerCapture={() => {
                drag.current = null;
            }}
        >
            {resourceId?.trim() ? (
                <CachedResourceImage
                    eager
                    key={retry}
                    variant="original"
                    storageKey={resourceStorageKey(resourceId)}
                    draggable={false}
                    alt={title}
                    style={rect}
                    loadingFallback={<span role="status">正在加载原图…</span>}
                    fallback={
                        <Button size="small" onClick={() => setRetry((value) => value + 1)}>
                            加载失败，重试
                        </Button>
                    }
                    onLoad={({ currentTarget }) => setImage({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
                    onError={() => setImage({ width: 0, height: 0 })}
                />
            ) : (
                <span>未找到图片资源</span>
            )}
            {!!ready && (
                <div className="evidence-image-areas" style={rect}>
                    {children}
                </div>
            )}
        </div>
    );
}
