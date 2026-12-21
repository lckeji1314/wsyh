import { App } from "antd";
import { Eye, EyeOff, FileImage, Image as ImageIcon, Lock, LockOpen, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { IconButton } from "@/components/ui/base/buttons";
import { Select } from "@/components/ui/base/select";
import { previsAspectValue, resolvePrevisSafeFrame } from "@/lib/canvas/previs/previs-optics";
import { prepareCanvasImage } from "@/services/canvas-image-loader";
import { resolveImageUrl } from "@/services/image-storage";
import type { CanvasNodeData } from "@/types/canvas";
import type { PrevisAspectRatio } from "@/types/previs";
import "./previs-reference-overlay.css";

type Reference = { url: string; nodeId?: string; name: string; width: number; height: number };
type OverlayProps = { imageNodes: CanvasNodeData[]; open: boolean; onOpenChange: (open: boolean) => void; aspectRatio?: PrevisAspectRatio };
type Position = { x: number; y: number };
const center: Position = { x: 0, y: 0 };
const clampOffset = (offset: number) => Math.min(0.5, Math.max(-0.5, offset));

function ReferenceImage({ image, aspectRatio, opacity, zoom, editable }: { image: Reference; aspectRatio: PrevisAspectRatio; opacity: number; zoom: number; editable: boolean }) {
    const layer = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });
    const [offset, setOffset] = useState(center);
    const drag = useRef<{ id: number; x: number; y: number; start: Position } | null>(null);
    useEffect(() => {
        const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
        observer.observe(layer.current!);
        return () => observer.disconnect();
    }, []);

    // 位移相对于安全框保存，改画幅、开关侧栏或改变窗口尺寸时，参考图跟随构图。
    const frame = resolvePrevisSafeFrame(size, previsAspectValue(aspectRatio, size.width / Math.max(size.height, 1)));
    const fit = Math.min(frame.width / image.width, frame.height / image.height);
    const move = (event: PointerEvent<HTMLImageElement>) => {
        const gesture = drag.current;
        if (!editable || gesture?.id !== event.pointerId) return;
        setOffset({ x: clampOffset(gesture.start.x + (event.clientX - gesture.x) / frame.width), y: clampOffset(gesture.start.y + (event.clientY - gesture.y) / frame.height) });
    };
    const keyMove = (event: KeyboardEvent<HTMLImageElement>) => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const dx = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
        const dy = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        if (!dx && !dy) return;
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        setOffset((current) => ({ x: clampOffset(current.x + (dx * step) / frame.width), y: clampOffset(current.y + (dy * step) / frame.height) }));
    };

    return (
        <div ref={layer} className="pv-reference-layer" data-canvas-no-zoom>
            <div className="pv-reference-frame" style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}>
                <img
                    src={image.url}
                    alt={`构图参考 · ${image.name}`}
                    draggable={false}
                    tabIndex={editable ? 0 : undefined}
                    aria-description={editable ? "拖动或用方向键移动，按住 Shift 每次移动 10 像素" : undefined}
                    data-editable={editable}
                    style={{
                        width: image.width * fit,
                        height: image.height * fit,
                        opacity: opacity / 100,
                        transform: `translate(-50%, -50%) translate(${offset.x * frame.width}px, ${offset.y * frame.height}px) scale(${zoom / 100})`,
                    }}
                    onKeyDown={editable ? keyMove : undefined}
                    onPointerDown={(event) => {
                        if (!editable || !event.isPrimary || event.button !== 0) return;
                        event.stopPropagation();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: offset };
                    }}
                    onPointerMove={move}
                    onPointerUp={(event) => {
                        move(event);
                        if (drag.current?.id === event.pointerId) drag.current = null;
                    }}
                    onPointerCancel={(event) => {
                        if (drag.current?.id !== event.pointerId) return;
                        setOffset(drag.current.start);
                        drag.current = null;
                    }}
                    onLostPointerCapture={() => {
                        drag.current = null;
                    }}
                />
            </div>
        </div>
    );
}

/** 只挂在工作台 DOM，既不写入工程也不进入 WebGL 捕捉、监看和导出。 */
export function PrevisReferenceOverlay({ imageNodes, open, onOpenChange, aspectRatio = "auto" }: OverlayProps) {
    const { message } = App.useApp();
    const fileInput = useRef<HTMLInputElement>(null);
    const closeButton = useRef<HTMLButtonElement>(null);
    const request = useRef<AbortController | null>(null);
    const [image, setImage] = useState<Reference | null>(null);
    const [loading, setLoading] = useState(false);
    const [opacity, setOpacity] = useState(45);
    const [zoom, setZoom] = useState(100);
    const [locked, setLocked] = useState(false);
    const [visible, setVisible] = useState(true);
    const [revision, setRevision] = useState(0);
    const options = useMemo(() => (open ? imageNodes.map((node, index) => ({ value: node.id, label: `${index + 1} · ${node.title || "画布图片"}`, preview: node.metadata?.previewContent })) : []), [imageNodes, open]);

    useEffect(() => () => request.current?.abort(), []);
    useEffect(
        () => () => {
            if (image && !image.nodeId) URL.revokeObjectURL(image.url);
        },
        [image],
    );
    useEffect(() => {
        if (!open) return;
        const trigger = document.activeElement;
        closeButton.current?.focus({ preventScroll: true });
        return () => {
            if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
        };
    }, [open]);

    const reset = () => {
        setZoom(100);
        setRevision((value) => value + 1);
    };
    const choose = async (source: File | CanvasNodeData) => {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setLoading(true);
        let localUrl: string | undefined;
        try {
            if (source instanceof File) localUrl = URL.createObjectURL(source);
            const url = source instanceof File ? localUrl : await resolveImageUrl(source.metadata?.storageKey, source.metadata?.content);
            if (!url) throw new Error("图片内容为空");
            if (controller.signal.aborted) return;
            const prepared = await prepareCanvasImage(url, controller.signal);
            if (controller.signal.aborted) return;
            const details = source instanceof File ? { name: source.name } : { name: source.title || "画布图片", nodeId: source.id };
            setImage({ ...details, url, width: prepared.naturalWidth, height: prepared.naturalHeight });
            localUrl = undefined;
            setVisible(true);
            setLocked(false);
            reset();
        } catch {
            if (!controller.signal.aborted) message.error("参考图加载失败，请检查图片后重试");
        } finally {
            if (localUrl) URL.revokeObjectURL(localUrl);
            if (!controller.signal.aborted) setLoading(false);
        }
    };
    const hidePanel = () => onOpenChange(false);

    return (
        <div
            className="pv-reference-overlay"
            onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    hidePanel();
                }
            }}
        >
            {image ? (
                <div style={{ display: visible ? "contents" : "none" }}>
                    <ReferenceImage key={revision} image={image} aspectRatio={aspectRatio} opacity={opacity} zoom={zoom} editable={open && !locked && visible} />
                </div>
            ) : null}
            {open ? (
                <aside id="previs-reference-settings" className="pv-reference-panel" aria-label="构图参考" data-canvas-wheel-scroll data-canvas-no-zoom onPointerDown={(event) => event.stopPropagation()} onWheel={(event) => event.stopPropagation()}>
                    <header>
                        <strong>构图参考</strong>
                        <span>仅预览，不导出</span>
                        <button type="button" className="pv-icon-btn" ref={closeButton} aria-label="关闭构图参考设置" onClick={hidePanel}>
                            <X className="size-4" />
                        </button>
                    </header>
                    <div className="pv-reference-sources">
                        <Select<string>
                            ariaLabel="选择画布参考图"
                            className="min-w-0 flex-1"
                            size="middle"
                            appearance="field"
                            showSearch={{ optionFilterProp: "label" }}
                            placeholder={options.length ? "选择画布图片" : "暂无画布图片"}
                            disabled={!options.length}
                            value={image?.nodeId}
                            options={options}
                            optionRender={({ data }) => (
                                <span className="flex min-w-0 items-center gap-2">
                                    {data.preview ? <img src={data.preview} alt="" className="size-6 shrink-0 object-contain" loading="lazy" /> : <ImageIcon className="size-4 shrink-0" />}
                                    <span className="truncate">{data.label}</span>
                                </span>
                            )}
                            onSelect={(id) => {
                                const node = imageNodes.find((item) => item.id === id);
                                if (node) void choose(node);
                            }}
                        />
                        <input
                            type="file"
                            ref={fileInput}
                            hidden
                            accept="image/*"
                            onChange={(event) => {
                                const file = event.target.files?.[0];
                                event.target.value = "";
                                if (file) void choose(file);
                            }}
                        />
                        <button type="button" className="pv-reference-local" onClick={() => fileInput.current?.click()}>
                            <FileImage className="size-4" />
                            本地图片
                        </button>
                    </div>
                    {loading ? <span role="status">正在加载参考图…</span> : null}
                    {image ? (
                        <>
                            <div className="pv-reference-actions">
                                <span title={image.name}>{image.name}</span>
                                <IconButton icon={visible ? Eye : EyeOff} aria-label="显示参考图" aria-pressed={visible} active={visible} title={visible ? "隐藏参考图" : "显示参考图"} onClick={() => setVisible((value) => !value)} />
                                <IconButton icon={locked ? Lock : LockOpen} aria-label="锁定参考图" aria-pressed={locked} active={locked} title={locked ? "解锁位置与缩放" : "锁定位置与缩放"} onClick={() => setLocked((value) => !value)} />
                                <IconButton icon={RotateCcw} aria-label="重置参考图位置和缩放" title="重置位置和缩放" disabled={locked} onClick={reset} />
                                <IconButton
                                    icon={Trash2}
                                    aria-label="移除参考图"
                                    title="移除参考图"
                                    onClick={() => {
                                        request.current?.abort();
                                        setLoading(false);
                                        setImage(null);
                                        closeButton.current?.focus();
                                    }}
                                />
                            </div>
                            <label>
                                透明度
                                <input type="range" aria-label="参考图透明度" min={5} max={100} value={opacity} onChange={(event) => setOpacity(event.target.valueAsNumber)} />
                                <span>{opacity}%</span>
                            </label>
                            <label>
                                缩放
                                <input type="range" aria-label="参考图缩放" min={25} max={300} value={zoom} disabled={locked} onChange={(event) => setZoom(event.target.valueAsNumber)} />
                                <span>{zoom}%</span>
                            </label>
                            <small>{!visible ? "参考图已隐藏" : locked ? "位置已锁定，可直接调整场景" : "拖动图片或用方向键微调，收起后可操作场景"}</small>
                        </>
                    ) : null}
                </aside>
            ) : null}
        </div>
    );
}
