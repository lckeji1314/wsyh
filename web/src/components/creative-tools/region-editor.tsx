import { Button } from "antd";
import { useEffect, useImperativeHandle, useRef, useState, type PointerEvent, type Ref } from "react";
import {
    clampRegionPoint,
    exportRegionMask,
    describeRegionPosition,
    missingRegionReferences,
    paintRegionBoxes,
    regionMentionToken,
    syncRegionPrompt,
    IMAGE_REGION_COLOR,
    minRegionSide,
    regionFromPoints,
    type ImageEditRegion,
    type RegionPoint,
} from "@/lib/canvas/image-region-edit";
import { exportEditMask, paintMaskStrokes, type MaskStroke } from "@/lib/canvas/image-mask-document";
import { MAX_LAYER_PIXELS } from "@/lib/canvas/canvas-image-layers";
import { dataUrlToFile } from "@/lib/image-utils";
import { createClientUUID } from "@/lib/client-id";
import "./region-editor.css";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { getResourceBlob, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";

type Size = { width: number; height: number };
type Mark = ImageEditRegion | MaskStroke;
export type RegionSelection = { count: number; hasBrush: boolean };
export type RegionEditInput = { hint: string; annotationResourceId?: string; maskDataUrl?: string; maskResourceId?: string };
export type RegionEditHandle = { prepare: (prompt: string, signal?: AbortSignal, allowMask?: boolean, persistMask?: boolean) => Promise<RegionEditInput> };

export function regionEditHint(boxes: ImageEditRegion[], size: Size, hasBrush: boolean, annotated: boolean, nativeMask = false) {
    if (!boxes.length && !hasBrush) throw new Error("请先框选或涂抹需要修改的位置");
    if (hasBrush && !annotated && !nativeMask) throw new Error("涂抹需要额外一张标注图，请更换支持更多参考图的模型");
    return [
        "仅在第一张原图的指定区域内应用本轮要求。其他位置尽量保持原图的构图、文字、商品和光线。",
        nativeMask ? "仅修改蒙版透明区域，保持原图尺寸和画面位置。" : "",
        annotated ? "第二张图是同一原图的位置说明。蓝色框内和蓝色涂抹处是要修改的位置，成图中不要保留标记。" : "",
        ...boxes.map((box) => `区域${box.index}（以原图左上角为原点）：${describeRegionPosition(box, size)}`),
    ]
        .filter(Boolean)
        .join("\n");
}

export function RegionEditor({
    ref,
    resourceId,
    annotated,
    nativeMask = false,
    protectOutside,
    busy,
    onSelection,
    onPromptChange,
}: {
    onPromptChange: (update: (value: string) => string) => void;
    ref: Ref<RegionEditHandle>;
    resourceId: string;
    annotated: boolean;
    nativeMask?: boolean;
    protectOutside?: boolean;
    busy: boolean;
    onSelection: (selection: RegionSelection) => void;
}) {
    const [tool, setTool] = useState<"box" | "brush" | "erase">("box");
    const canBrush = annotated || nativeMask;
    const [diameter, setDiameter] = useState(32);
    const [marks, setMarks] = useState<Mark[]>([]);
    const [source, setSource] = useState<{ url: string; scope: string }>();
    const [size, setSize] = useState<Size>();
    const [error, setError] = useState("");
    const picture = useRef<HTMLImageElement>(null);
    const overlay = useRef<HTMLCanvasElement>(null);
    const active = useRef<{ pointer: number; start: RegionPoint; mark: Mark } | null>(null);
    const upload = useRef<{ key: string; resourceId?: string; maskResourceId?: string } | null>(null);
    useEffect(() => {
        let disposed = false;
        let url = "";
        const scope = getActiveUserScope();
        void getResourceBlob(resourceStorageKey(resourceId), "browser-process")
            .then((blob) => {
                if (disposed) return;
                if (!blob || scope === "guest" || scope !== getActiveUserScope()) throw new Error("原图暂时不可用，请重新打开作品");
                url = URL.createObjectURL(blob);
                setSource({ url, scope });
            })
            .catch((cause) => {
                if (!disposed) setError(cause instanceof Error ? cause.message : "无法读取原图");
            });
        return () => {
            disposed = true;
            if (url) URL.revokeObjectURL(url);
        };
    }, [resourceId]);

    // 标注只辅助模型定位，不改变原始素材。与预览共用同一份笔迹和框选坐标。
    const paint = (next: Mark[]) => {
        if (!overlay.current || !size) return;
        const context = paintMaskStrokes(
            overlay.current,
            next.filter((item): item is MaskStroke => "points" in item),
            IMAGE_REGION_COLOR,
        );
        paintRegionBoxes(context, size, boxes(next));
    };
    const boxes = (list: Mark[]) => list.filter((item): item is ImageEditRegion => "index" in item);
    const commit = (next: Mark[]) => {
        upload.current = null;
        if (tool === "erase" && !next.some((mark) => "points" in mark && !mark.erase)) setTool("brush");
        onPromptChange((value) => syncRegionPrompt(value, boxes(marks), boxes(next)));
        setMarks(next);
        paint(next);
        onSelection({ count: next.length, hasBrush: next.some((item) => "points" in item) });
    };
    const position = (event: PointerEvent<HTMLCanvasElement>, bounds: Size) => {
        const rect = event.currentTarget.getBoundingClientRect();
        return clampRegionPoint({ x: ((event.clientX - rect.left) * bounds.width) / rect.width, y: ((event.clientY - rect.top) * bounds.height) / rect.height }, bounds);
    };
    const move = (event: PointerEvent<HTMLCanvasElement>) => {
        const drag = active.current;
        if (!size || !drag || drag.pointer !== event.pointerId || busy) return;
        const point = position(event, size);
        if ("points" in drag.mark) {
            const previous = drag.mark.points.at(-1);
            if (previous && point.x === previous[0] && point.y === previous[1]) return;
            drag.mark.points.push([point.x, point.y]);
        } else Object.assign(drag.mark, regionFromPoints(drag.start, point, size));
        paint([...marks, drag.mark]);
    };
    useImperativeHandle(ref, () => ({
        async prepare(prompt, signal, allowMask, persistMask) {
            const session = captureUserSession();
            const image = picture.current;
            const layer = overlay.current;
            if (!size || !image || !layer || !source || active.current) throw new Error("请先完成区域标注");
            const check = () => {
                signal?.throwIfAborted();
                assertCurrentUserSession(session);
                if (!image.isConnected || source.scope !== getActiveUserScope()) throw new Error("作品或账号已切换，请重新打开");
            };
            check();
            const boxes = marks.filter((item): item is ImageEditRegion => "index" in item);
            if (!prompt.replace(/@区域\d+/g, "").trim()) throw new Error("请在编号后填写修改要求");
            const missing = missingRegionReferences(prompt, boxes);
            if (missing.length) throw new Error("请检查不存在的区域：" + missing.map(regionMentionToken).join("、"));
            const hint = regionEditHint(boxes, size, boxes.length !== marks.length, annotated, nativeMask && allowMask);
            const strokes = marks.filter((item): item is MaskStroke => "points" in item);
            // 同一标注重试时沿用资源和上传幂等键，避免改稿回执里的参考图发生变化。
            const saved: NonNullable<typeof upload.current> = (upload.current ||= { key: `creative-region:${createClientUUID()}` });
            const width = image.naturalWidth;
            const height = image.naturalHeight;
            const result: RegionEditInput = { hint };
            if (persistMask || (allowMask && width === size.width && height === size.height)) {
                if (!width || !height || width * height > MAX_LAYER_PIXELS) throw new Error("原图超出本地蒙版处理上限，请使用较小的图片");
                const mask = !strokes.length && width === size.width && height === size.height ? exportRegionMask(size, boxes) : exportEditMask(width, height, strokes, boxes, size);
                if (allowMask) result.maskDataUrl = mask;
                if (persistMask && !saved.maskResourceId) {
                    const file = dataUrlToFile({ id: saved.key, name: "返修蒙版.png", type: "image/png", dataUrl: mask });
                    const resource = await uploadResourceFile(file, "image", {
                        width,
                        height,
                        signal: signal ? AbortSignal.any([signal, session.signal]) : session.signal,
                        expectedUserId: session.scope,
                        fileName: file.name,
                        idempotencyKey: saved.key + ":mask",
                    });
                    check();
                    if (!resource.id || resource.userId !== session.userId || resource.kind !== "image" || resource.status !== "ready") throw new Error("返修蒙版上传失败，请重试");
                    saved.maskResourceId = resource.id;
                }
                if (persistMask) result.maskResourceId = saved.maskResourceId;
            }
            if (!annotated) return result;
            if (!saved.resourceId) {
                const canvas = Object.assign(document.createElement("canvas"), size);
                const context = canvas.getContext("2d");
                if (!context) throw new Error("无法创建标注图");
                context.drawImage(image, 0, 0, size.width, size.height);
                context.globalAlpha = 0.65;
                context.drawImage(layer, 0, 0);
                const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("无法生成标注图"))), "image/png"));
                check();
                const resource = await uploadResourceFile(blob, "image", { ...size, signal: signal ? AbortSignal.any([signal, session.signal]) : session.signal, expectedUserId: session.scope, fileName: "修改区域标注.png", idempotencyKey: saved.key });
                check();
                if (!resource.id || resource.userId !== session.userId || resource.kind !== "image" || resource.status !== "ready") throw new Error("标注图上传失败，请重试");
                saved.resourceId = resource.id;
            }
            return { ...result, annotationResourceId: saved.resourceId };
        },
    }));
    return (
        <section className="ecs-region-edit" aria-label="标注修改区域" data-canvas-no-zoom data-canvas-wheel-scroll>
            <div className="region-tools" role="group" aria-label="标注工具">
                <Button size="small" disabled={busy} aria-pressed={tool === "box"} onClick={() => setTool("box")}>
                    框选
                </Button>
                <Button size="small" disabled={busy || !canBrush} aria-pressed={tool === "brush"} onClick={() => setTool("brush")}>
                    涂抹
                </Button>
                {protectOutside !== undefined && canBrush && (
                    <Button size="small" disabled={busy || !marks.some((mark) => "points" in mark && !mark.erase)} aria-pressed={tool === "erase"} onClick={() => setTool("erase")}>
                        擦除笔迹
                    </Button>
                )}
                {tool !== "box" && (
                    <label>
                        笔刷大小 <input type="range" min={4} max={96} value={diameter} disabled={busy} onChange={(event) => setDiameter(Number(event.target.value))} />
                    </label>
                )}
                <Button size="small" disabled={busy || !marks.length} onClick={() => commit(marks.slice(0, -1))}>
                    撤销
                </Button>
                <Button size="small" disabled={busy || !marks.length} onClick={() => commit([])}>
                    清除
                </Button>
            </div>
            {error ? (
                <p role="alert">{error}</p>
            ) : source ? (
                <div className="ecs-region-surface">
                    <img
                        ref={picture}
                        src={source.url}
                        alt="待修改的原图"
                        draggable={false}
                        onError={() => setError("无法显示原图，请重新打开作品")}
                        onLoad={({ currentTarget }) => {
                            const { naturalWidth, naturalHeight } = currentTarget;
                            const scale = Math.min(1, 1600 / Math.max(naturalWidth, naturalHeight));
                            setSize({ width: Math.max(1, Math.round(naturalWidth * scale)), height: Math.max(1, Math.round(naturalHeight * scale)) });
                        }}
                    />
                    {size && (
                        <canvas
                            ref={overlay}
                            {...size}
                            aria-label="在原图上拖动框选或涂抹"
                            onPointerDown={(event) => {
                                if (busy || (tool !== "box" && !canBrush) || active.current || event.button !== 0) return;
                                if (tool === "erase" && !marks.some((mark) => "points" in mark && !mark.erase)) return;
                                event.currentTarget.setPointerCapture(event.pointerId);
                                const start = position(event, size);
                                const mark: Mark =
                                    tool !== "box"
                                        ? { diameter: (diameter * size.width) / event.currentTarget.getBoundingClientRect().width, erase: tool === "erase", points: [[start.x, start.y]] }
                                        : { index: marks.filter((item) => "index" in item).length + 1, ...regionFromPoints(start, start, size) };
                                active.current = { pointer: event.pointerId, start, mark };
                                paint([...marks, mark]);
                            }}
                            onPointerMove={move}
                            onPointerUp={(event) => {
                                if (active.current?.pointer !== event.pointerId) return;
                                const { mark } = active.current;
                                move(event);
                                active.current = null;
                                if ("points" in mark || Math.min(mark.width, mark.height) >= minRegionSide(size)) commit([...marks, mark]);
                                else paint(marks);
                            }}
                            onLostPointerCapture={(event) => {
                                if (active.current?.pointer !== event.pointerId) return;
                                active.current = null;
                                paint(marks);
                            }}
                        />
                    )}
                </div>
            ) : (
                <span>正在读取原图…</span>
            )}
            {!!boxes(marks).length && (
                <div className="region-tools" aria-label="引用区域">
                    {boxes(marks).map(({ index }) => (
                        <Button key={index} size="small" disabled={busy} onClick={() => onPromptChange((value) => value + " " + regionMentionToken(index) + " ")}>
                            {regionMentionToken(index)}
                        </Button>
                    ))}
                </div>
            )}
            <span aria-live="polite">
                {marks.length ? `已标注 ${marks.length} 处。` : "在原图上拖动标记修改位置。"}
                {nativeMask ? "将提交原图和选区蒙版。" : annotated ? "原图和蓝色标注图会一起提交。" : "当前模型没有多余参考图位置，框选将使用相对坐标，涂抹需更换模型。"}
                {protectOutside ? "生成后仅合成选区内的内容。" : "区域外的细节可能变化。"}
            </span>
        </section>
    );
}
