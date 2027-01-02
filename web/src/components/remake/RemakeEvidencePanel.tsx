import type { SavedTextImage } from "@/components/creative-tools/text-edit";
import { Button, Input, Select } from "antd";
import { useEffect, useRef, useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { inspectRemakeEvidence, type EvidenceResult, type EvidenceSource } from "@/services/api/remake-product-evidence";
import type { RemakeMediaAnalysis } from "@/services/api/remake-media";
import { resourceStorageKey } from "@/services/api/resources";
import { EvidenceImage, EvidenceZoom, fit, locateRegion } from "./evidence-image";

type SaveOptions = { onSaved?: (image: SavedTextImage) => void; verifySource?: () => Promise<void> };
export type RemakeEvidencePanelProps = Omit<EvidenceSource, "frame"> & SaveOptions & { media?: RemakeMediaAnalysis };

export function RemakeEvidencePanel({ media, onSaved, verifySource, ...input }: RemakeEvidencePanelProps) {
    if (workspaceTeamId || !input.resourceId.trim()) return null;
    const { resourceId, kind, context, canvasId, projectId, skuId, product } = input;
    const source = { resourceId, kind, context, canvasId, projectId, skuId, product };
    const frames =
        kind === "video" && media?.resourceId === resourceId
            ? media.shots.flatMap((shot) =>
                  [shot.first, shot.middle, ...(shot.samples || []), shot.last]
                      .filter((v, i, list) => list.findIndex((f) => f.timeMs === v.timeMs && f.resourceId === v.resourceId) === i)
                      .map(({ resourceId, timeMs }) => ({ resourceId, timeMs, shotIndex: shot.index, analysisMode: media.enhancement?.requestedMode, renderedResourceId: media.enhancement?.comparison?.resourceId })),
              )
            : [];
    if (kind === "video" && !frames.length) return <small>请在商品视频检查中选择已保存的成片和取证帧，才能核对款式。</small>;
    return <EvidenceSelection key={JSON.stringify([getActiveUserScope(), source, frames])} source={source} frames={frames} onSaved={onSaved} verifySource={verifySource} />;
}

function EvidenceSelection({ source, frames, ...options }: SaveOptions & { source: EvidenceSource; frames: NonNullable<EvidenceSource["frame"]>[] }) {
    const [index, setIndex] = useState<number>();
    const frame = index === undefined ? undefined : frames[index];
    return (
        <div className="remake-evidence" data-canvas-no-zoom data-canvas-wheel-scroll>
            {!!frames.length && (
                <Select
                    aria-label="离线复核画面"
                    placeholder="选择要复核的取证帧"
                    showSearch={{ optionFilterProp: "label" }}
                    value={index}
                    onChange={setIndex}
                    options={frames.map((f, i) => ({ value: i, label: "镜头 " + f.shotIndex + " · " + f.timeMs / 1000 + " 秒" }))}
                />
            )}
            {(!frames.length || frame) && <EvidenceReview {...options} key={index} source={{ ...source, frame }} />}
        </div>
    );
}
const identityText = { unknown: "无法判断款式", consistent: "单帧外观相符，款式待确认", wrong_variant: "疑似近款", wrong_color: "疑似错色" };
const boxText = (box: number[]) => "(" + box.slice(0, 2).join(", ") + ") 至 (" + box.slice(2).join(", ") + ")";

type EvidenceLine = NonNullable<EvidenceResult["lines"]>[number];
function lineRegion({ box: [left, top, right, bottom] }: EvidenceLine, { width, height }: EvidenceResult) {
    return { x: left / width, y: top / height, w: (right - left) / width, h: (bottom - top) / height };
}

function EvidenceReview({ source, onSaved, verifySource }: SaveOptions & { source: EvidenceSource }) {
    const [data, setData] = useState<EvidenceResult>();
    const [view, setView] = useState(fit);
    const [layer, setLayer] = useState<string>();
    const [text, setText] = useState("");
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [saved, setSaved] = useState("");
    const running = useRef<AbortController | null>(null);
    const sessionRef = useRef<ReturnType<typeof captureUserSession> | null>(null);
    useEffect(() => () => running.current?.abort(), []);
    const line = data?.lines?.find((l) => l.layerId === layer);
    const product = data?.product;
    const preview = data?.preview;
    const original = source.frame?.resourceId || source.resourceId;
    const hasRegions = !!data?.lines?.length && data.width > 0 && data.height > 0;
    const editable = (item: EvidenceLine) => source.kind === "image" && !source.frame && data?.status === "review" && !!data.revision && item.editable;
    function selectLine(id: string, locate: boolean) {
        if (!data || running.current) return;
        const selected = data.lines?.find((item) => item.layerId === id);
        if (!selected) return;
        if (locate && hasRegions) setView(locateRegion(lineRegion(selected, data)));
        if (layer === id) return;
        invalidatePreview();
        setLayer(id);
        setText(selected.text);
    }
    function invalidatePreview() {
        setSaved("");
        setError("");
        setData((prev) => (prev ? { ...prev, preview: undefined } : prev));
    }
    async function perform(action: "read" | "preview" | "save") {
        if (running.current) return;
        const controller = new AbortController();
        running.current = controller;
        const signal = controller.signal;
        setError("");
        setBusy(action === "save" ? "正在另存" : action === "read" ? "正在离线复核" : "正在预览并回读");
        try {
            const session = sessionRef.current ?? captureUserSession();
            assertCurrentUserSession(session);
            sessionRef.current = session;
            await verifySource?.();
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if (action === "save") {
                if (source.kind !== "image" || source.frame || !preview || !data?.revision || data.status !== "review" || !line?.editable || !text.trim() || text === line.text || text !== preview.readback || !(data.width > 0 && data.height > 0))
                    throw new Error("请先核对预览");
                const { layoutPngDigest, uploadLayoutAsset } = await import("@/pages/ecommerce/layout-asset");
                const blob = new Blob([Uint8Array.from(atob(preview.png), (c) => c.charCodeAt(0))], { type: "image/png" });
                if ((await layoutPngDigest(blob)) !== preview.sha256) throw new Error("预览校验失败，请重新识别");
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                const asset = await uploadLayoutAsset(blob, {
                    scope: session.scope,
                    signal: AbortSignal.any([session.signal, signal]),
                    width: data.width,
                    height: data.height,
                    idempotencyKey: "ocr-" + preview.sha256,
                    onUploaded: async () => signal.throwIfAborted(),
                });
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                if (asset.resourceId === original) throw new Error("预览未产生新版本");
                setSaved(asset.resourceId);
                onSaved?.({ ...asset, width: data.width, height: data.height });
                return;
            }
            const edit = action === "preview" && line && data?.revision ? { revision: data.revision, layerId: line.layerId, text } : undefined;
            const result = await inspectRemakeEvidence(source, signal, edit);
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if (edit && (!result.preview || result.status !== "review" || result.width !== data?.width || result.height !== data?.height || !result.lines?.some((l) => l.layerId === edit.layerId && l.editable && l.text === line?.text)))
                throw new Error(result.reason || "无法安全替换该区域，请保留原图");
            setData(result);
        } catch (cause) {
            if (!signal.aborted) setError(cause instanceof Error ? cause.message : "复核未完成，请稍后再试");
        } finally {
            running.current = null;
            setBusy("");
        }
    }
    return (
        <>
            {source.frame && !data && (
                <figure>
                    <CachedResourceImage storageKey={resourceStorageKey(original)} alt="选中的取证帧" />
                </figure>
            )}
            <div className="evidence-actions">
                {!data && (
                    <Button size="small" disabled={!!busy} onClick={() => void perform("read")}>
                        {source.product ? "离线核对商品和文字" : "识别版式和文字"}
                    </Button>
                )}
                {busy && (
                    <>
                        <span role="status">{busy}</span>
                        <Button size="small" onClick={() => running.current?.abort()}>
                            取消
                        </Button>
                    </>
                )}
                {data && !busy && (
                    <Button
                        size="small"
                        type="text"
                        onClick={() => {
                            setView(fit);
                            setData(undefined);
                            setLayer(undefined);
                            setText("");
                            setSaved("");
                            setError("");
                        }}
                    >
                        收起复核
                    </Button>
                )}
            </div>
            {!data && <small>仅在服务器本地处理。文字识别需主机启用，结果仅供人工核对。</small>}
            {error && <div role="alert">{error}</div>}
            {data && (
                <>
                    {hasRegions && (
                        <div className="evidence-actions">
                            <small>点选原图文字{view.native || view.zoom > 1 ? " · 拖动或用方向键平移" : " · 放大可查看小字"}</small>
                            <EvidenceZoom view={view} move={setView} label="复核原图" />
                        </div>
                    )}
                    <div className="evidence-pictures">
                        {product && (
                            <figure>
                                <CachedResourceImage storageKey={resourceStorageKey(product.referenceId)} alt="所选款式专图" />
                                <figcaption>所选款式专图</figcaption>
                            </figure>
                        )}
                        <figure className={hasRegions ? "evidence-ocr" : undefined}>
                            {hasRegions ? (
                                <EvidenceImage title="复核原图" className="evidence-ocr-frame" resourceId={original} view={view} move={setView}>
                                    {data.lines?.map((item, i) => {
                                        const { x, y, w, h } = lineRegion(item, data);
                                        const label = item.text + (editable(item) ? " · 可编辑" : " · 只读");
                                        return (
                                            <button
                                                key={item.layerId}
                                                type="button"
                                                title={label}
                                                disabled={!!busy}
                                                aria-pressed={item.layerId === layer}
                                                aria-label={`第 ${i + 1} 行 · ${label}`}
                                                data-readonly={!editable(item)}
                                                style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` }}
                                                tabIndex={(layer ? layer === item.layerId : i === 0) ? 0 : -1}
                                                onFocus={(event) => {
                                                    if (event.currentTarget.matches(":focus-visible")) setView(locateRegion({ x, y, w, h }));
                                                }}
                                                onKeyDown={(event) => {
                                                    const dir = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                                                    if (!dir) return;
                                                    event.stopPropagation();
                                                    event.preventDefault();
                                                    const next = data.lines?.[i + dir];
                                                    if (!next) return;
                                                    selectLine(next.layerId, true);
                                                    event.currentTarget.parentElement?.querySelectorAll("button")[i + dir]?.focus({ preventScroll: true });
                                                }}
                                                onClick={() => selectLine(item.layerId, false)}
                                            />
                                        );
                                    })}
                                </EvidenceImage>
                            ) : (
                                <CachedResourceImage storageKey={resourceStorageKey(original)} alt="复核原图" />
                            )}
                            <figcaption>
                                {source.frame ? "取证帧" : "原图"}
                                {data.width > 0 && " · " + data.width + " × " + data.height}
                            </figcaption>
                        </figure>
                        {preview && (
                            <figure>
                                <img alt="修改后预览" src={"data:image/png;base64," + preview.png} />
                                <figcaption>预览回读 · {preview.readback}</figcaption>
                            </figure>
                        )}
                    </div>
                    {product && (
                        <>
                            <strong>{identityText[product.identity]}</strong>
                            <span>{product.reason}</span>
                            <small>
                                {product.frameIndex == null ? "原片帧号未知" : "原片帧号 " + product.frameIndex + "（从 0 起）"} · 侧面 {product.sides} 张 · 近款 {product.alternatives} 张{product.roi && " · 商品区域 " + boxText(product.roi)}
                            </small>
                            {product.differences?.map((d) => (
                                <div key={d.field}>
                                    {d.field}读数有差异，需人工校对。专图「{d.before}」{boxText(d.referenceBox)}，画面「{d.after}」{boxText(d.box)}。
                                </div>
                            ))}
                            <small>仅核对所选画面，脚本只作目标。文字差异不改变款式判断或质检决定。</small>
                        </>
                    )}
                    {data.reason && <span role="status">{data.reason}</span>}
                    {data.layout && (
                        <details>
                            <summary>版式候选区域 · {data.layout.length}</summary>
                            {data.layout.map((box, i) => (
                                <div key={i}>{boxText(box)}</div>
                            ))}
                        </details>
                    )}
                    {!!data.lines?.length && (
                        <>
                            <Select
                                aria-label="文字候选"
                                placeholder="选择文字，核对规格或价格"
                                disabled={!!busy}
                                value={layer}
                                onChange={(id) => selectLine(id, true)}
                                options={data.lines.map((l) => ({ value: l.layerId, label: l.text + " · " + boxText(l.box) + (editable(l) ? "" : " · 只读") }))}
                            />
                            {line && (
                                <span>
                                    原读数「{line.text}」 · {boxText(line.box)} · {editable(line) ? "可编辑" : "只读"}
                                </span>
                            )}
                            {line && editable(line) && (
                                <>
                                    <Input
                                        aria-label="修改后的文字"
                                        disabled={!!busy}
                                        value={text}
                                        maxLength={80}
                                        onChange={(e) => {
                                            invalidatePreview();
                                            setText(e.target.value);
                                        }}
                                    />
                                    <div className="evidence-actions">
                                        {!preview && (
                                            <Button disabled={!!busy || !text.trim() || text === line.text} onClick={() => void perform("preview")}>
                                                预览并回读
                                            </Button>
                                        )}
                                        {preview && !saved && (
                                            <Button disabled={!!busy} onClick={() => void perform("save")}>
                                                确认另存到个人素材库
                                            </Button>
                                        )}
                                        {saved && <span role="status">新版本已存入个人素材库，原图保留。</span>}
                                    </div>
                                </>
                            )}
                            <small>{source.frame ? "视频帧仅供核对，不改写成片。" : "仅支持背景均匀、边界清楚且字形受支持的横排文字。回读不一致时无法另存，原图和已采用版本保持不变。"}</small>
                        </>
                    )}
                </>
            )}
        </>
    );
}
