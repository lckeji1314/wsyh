import { useEffect, useRef, useState, type MouseEvent } from "react";
import { App, Button, Checkbox, Input, InputNumber, Select } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { createClientUUID } from "@/lib/client-id";
import { ApiError } from "@/services/api/request";
import { commerceInputSignature } from "./planner";
import { layoutDraftKey, layoutRecoveryState, openLayoutDraft, sameLayoutTarget, type LayoutCheckpoint, type LayoutIdentity, type LayoutSelection } from "./layout-recovery";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import type { EcommerceDraft, EcommercePlanImage } from "@/services/api/ecommerce";
import { listEcommerceDeliverables, saveEcommerceDeliverable, verifyEcommerceDeliverySelection, type EcommerceDeliverable } from "@/services/api/ecommerce-delivery";
import { getResourceBlob, refreshResource, resourceStorageKey } from "@/services/api/resources";
import type { EcommerceExportItem } from "./export";
import { layoutPngDigest, uploadLayoutAsset } from "./layout-asset";
import { drawLayout, layoutEstimateBytes, layoutMinimumSize, type LayoutMetrics, type LayoutOptions } from "./layout-engine";
import { checkLayoutCopy, layoutDefaults } from "./layout-preflight";
import { commerceImageAllowsText } from "./workflow";
import "./detail-layout-editor.css";

type Props = {
    projectId: string;
    projectRevision?: number;
    activeRoundId?: string;
    onVersionsChanged?: () => void;
    draft: EcommerceDraft;
    image: EcommercePlanImage;
    source: EcommerceExportItem;
    deliverable?: EcommerceDeliverable;
    onSaved: (saved: EcommerceDeliverable) => void;
    onClose: () => void;
};

type LayoutBase = {
    bitmap: ImageBitmap;
    selection: LayoutSelection;
    identity: LayoutIdentity;
    storage: Awaited<ReturnType<typeof openLayoutDraft>>;
    session: ReturnType<typeof captureUserSession>;
    signal: AbortSignal;
};
type Preview = { base: LayoutBase; options: LayoutOptions; metrics: LayoutMetrics; canvas: HTMLCanvasElement };

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : "未能完成排版，请重试");

export function DetailLayoutEditor(props: Props) {
    const { projectId, source, image, deliverable, activeRoundId, draft, projectRevision } = props;
    const factsKey = JSON.stringify([commerceInputSignature(draft), image.language, image.skuId, image.productReferenceIds, image.referenceScreen, image.layoutReferenceId, image.layoutMode, image.ratio, image.resolution, image.copy]);
    return (
        <Editor key={JSON.stringify([projectId, projectRevision, image.roundId || activeRoundId, image.id, image.taskId, source.outputIndex, source.resourceId, deliverable?.id, deliverable?.selectionRevision, factsKey])} {...props} factsKey={factsKey} />
    );
}

function Editor({ projectId, projectRevision, activeRoundId, onVersionsChanged, draft, image, source, deliverable, onSaved, onClose, factsKey }: Props & { factsKey: string }) {
    const { message } = App.useApp();
    const [options, setOptions] = useState<LayoutOptions>(() => deliverable?.layout ?? layoutDefaults(image.copy || ""));
    const [base, setBase] = useState<LayoutBase>();
    const [preview, setPreview] = useState<Preview>();
    const [readError, setReadError] = useState("");
    const [error, setError] = useState("");
    const [saveError, setSaveError] = useState("");
    const [reload, setReload] = useState(0);
    const [approved, setApproved] = useState(false);
    const [busy, setBusy] = useState(false);
    const saving = useRef(false);
    const checkpoint = useRef<LayoutCheckpoint | undefined>(undefined);
    const [draftMessage, setDraftMessage] = useState("");
    const [draftError, setDraftError] = useState("");
    const [conflict, setConflict] = useState<LayoutCheckpoint>();
    const [committed, setCommitted] = useState(false);
    const [needsRefresh, setNeedsRefresh] = useState(false);
    const locked = busy || !base || !!conflict || needsRefresh;
    const host = useRef<HTMLDivElement>(null);
    const resourceId = source.resourceId;
    const taskId = image.taskId;
    const adoptedId = deliverable?.id;
    const imageId = image.id;
    const roundId = image.roundId || activeRoundId || "";
    const outputIndex = source.outputIndex ?? 0;
    const current = preview && preview.base === base && preview.options === options ? preview : undefined;

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let bitmap: ImageBitmap | undefined;
        setBase(undefined);
        setReadError("");
        setConflict(undefined);
        setNeedsRefresh(false);
        setCommitted(false);
        setDraftMessage("");
        setDraftError("");
        checkpoint.current = undefined;
        const read = async () => {
            const session = captureUserSession();
            if (
                !projectId ||
                !imageId ||
                !taskId ||
                !resourceId ||
                !Number.isSafeInteger(outputIndex) ||
                outputIndex < 0 ||
                source.deliverableId ||
                source.image.taskId !== taskId ||
                source.image.id !== imageId ||
                !session.userId ||
                session.userId === "guest"
            )
                throw new Error("找不到当前任务的原始底图，请重新打开作品");
            const check = () => {
                signal.throwIfAborted();
                assertCurrentUserSession(session);
            };
            const [resource, list] = await Promise.all([refreshResource(resourceId), listEcommerceDeliverables(projectId, signal)]);
            check();
            const identity = { projectId, roundId, imageId, taskId, outputIndex, sourceResourceId: resourceId };
            const versions = list.filter((item) => sameLayoutTarget(item, identity));
            const adopted = versions.find((item) => item.adopted);
            if (versions.filter((v) => v.adopted).length > 1 || adopted?.id !== adoptedId || (adopted && adopted.selectionRevision !== deliverable?.selectionRevision)) {
                setNeedsRefresh(true);
                throw new Error("采用版本已变化，请刷新作品后核对");
            }
            if (resource.id !== resourceId || resource.userId !== session.userId || resource.kind !== "image" || resource.status !== "ready") throw new Error("底图暂不可用，请稍后重试");
            const selection: LayoutSelection = { projectRevision, expectedVersion: versions[0]?.version ?? 0, previousDeliverableId: adoptedId ?? "", expectedSelectionRevision: versions[0]?.selectionRevision ?? 0 };
            const key = await layoutDraftKey(session.scope, identity, factsKey, JSON.stringify([resource.etag, resource.createdAt, resource.width, resource.height, resource.size]));
            const storage = await openLayoutDraft(session, key);
            check();
            const pending = storage.checkpoint;
            const recovery = layoutRecoveryState(pending, selection, versions);
            if (pending && recovery === "restore") {
                checkpoint.current = pending;
                setOptions(pending.options);
                setDraftMessage((pending.assetId ? "已找回素材登记回执" : pending.resourceId ? "已找回成品上传回执" : "已恢复本机排版草稿") + "，请重新核对预览后再保存。");
            } else if (pending && recovery === "conflict") {
                setConflict(pending);
            } else if (recovery === "saved" || recovery === "superseded") {
                await storage.clear();
                check();
                setCommitted(true);
                setDraftMessage(recovery === "saved" ? "上次排版已保存并采用，无需再次提交。" : "上次排版已保存。当前采用版本有变化，请核对。");
            }
            if (resource.width && resource.height) layoutEstimateBytes(resource.width, resource.height);
            const blob = await getResourceBlob(resourceStorageKey(resourceId), "ecommerce-export");
            check();
            if (!blob) throw new Error("无法读取原始底图");
            bitmap = await createImageBitmap(blob);
            check();
            layoutEstimateBytes(bitmap.width, bitmap.height);
            setBase({ bitmap, session, signal, identity, selection, storage });
        };
        void read().catch((cause) => {
            bitmap?.close();
            if (!signal.aborted) setReadError(errorMessage(cause));
        });
        return () => {
            controller.abort();
            bitmap?.close();
        };
    }, [projectId, projectRevision, roundId, imageId, taskId, outputIndex, resourceId, factsKey, adoptedId, deliverable?.selectionRevision, source.deliverableId, source.image.id, source.image.taskId, reload]);

    useEffect(() => {
        setApproved(false);
        setPreview(undefined);
        setSaveError("");
        setError("");
        if (!base) return;
        let disposed = false;
        const canvas = document.createElement("canvas");
        canvas.setAttribute("role", "img");
        canvas.setAttribute("aria-label", "商品成品排版预览");
        const draw = async () => {
            if (!commerceImageAllowsText(draft, image)) throw new Error("本图不允许新增文字");
            checkLayoutCopy(draft, image, options.copy);
            const metrics = await drawLayout(canvas, base.bitmap, options);
            if (disposed || !host.current) {
                canvas.width = 0;
                return;
            }
            assertCurrentUserSession(base.session);
            host.current.replaceChildren(canvas);
            setPreview({ base, options, metrics, canvas });
        };
        const timer = window.setTimeout(() => {
            void draw().catch((cause) => {
                if (!disposed) setError(errorMessage(cause));
            });
        }, 180);
        return () => {
            disposed = true;
            window.clearTimeout(timer);
            canvas.remove();
            canvas.width = 0;
        };
    }, [base, options, draft, image]);

    // Persist edits immediately, independently of the delayed canvas redraw.
    const update = (patch: Partial<LayoutOptions>) => {
        if (!base || saving.current || needsRefresh) return;
        const next = { ...options, ...patch };
        setOptions(next);
        setApproved(false);
        setCommitted(false);
        setConflict(undefined);
        setSaveError("");
        const row: LayoutCheckpoint = { operationId: createClientUUID(), selection: base.selection, options: next };
        checkpoint.current = row;
        setDraftError("");
        setDraftMessage("正在保存本机草稿…");
        void base.storage.write(row).then(
            () => {
                if (!base.signal.aborted && checkpoint.current === row) setDraftMessage("本机草稿已保存，尚未提交为成品。");
            },
            (cause) => {
                if (!base.signal.aborted && checkpoint.current === row) {
                    setDraftMessage("");
                    setDraftError("未能保存本机草稿，请勿刷新。" + errorMessage(cause));
                }
            },
        );
    };
    const discard = async () => {
        if (!base || saving.current) return;
        saving.current = true;
        setBusy(true);
        try {
            await base.storage.clear();
            base.signal.throwIfAborted();
            checkpoint.current = undefined;
            setConflict(undefined);
            setApproved(false);
            setDraftError("");
            setSaveError("");
            setDraftMessage("已放弃本机草稿，原作品保持不变。");
            setOptions(deliverable?.layout ?? layoutDefaults(image.copy || ""));
        } catch (cause) {
            if (!base.signal.aborted) setDraftError(errorMessage(cause));
        } finally {
            saving.current = false;
            if (!base.signal.aborted) setBusy(false);
        }
    };
    const refresh = () => {
        if (!saving.current) {
            onClose();
            onVersionsChanged?.();
        }
    };
    const mark = (event: MouseEvent<HTMLDivElement>) => {
        if (!current || !options.anchor || locked) return;
        const rect = current.canvas.getBoundingClientRect();
        const { width, height, photo } = current.metrics;
        const x = (((event.clientX - rect.left) * width) / rect.width - photo.x) / photo.width;
        const y = (((event.clientY - rect.top) * height) / rect.height - photo.y) / photo.height;
        if (x >= 0 && x <= 1 && y >= 0 && y <= 1) update({ anchor: { ...options.anchor, x, y } });
    };

    const save = async () => {
        if (!base || !current || !approved || committed || locked || saving.current || !resourceId || !taskId) return;
        saving.current = true;
        setBusy(true);
        setSaveError("");
        const { signal, session, identity, selection, storage } = base;
        try {
            const check = () => {
                signal.throwIfAborted();
                assertCurrentUserSession(session);
            };
            check();
            checkLayoutCopy(draft, image, options.copy);
            const blob = await new Promise<Blob>((resolve, reject) => current.canvas.toBlob((result) => (result ? resolve(result) : reject(new Error("无法导出成品，请降低分辨率后重试"))), "image/png"));
            check();
            const { width, height } = current.metrics;
            const pngDigest = await layoutPngDigest(blob);
            check();
            let step: LayoutCheckpoint = checkpoint.current ?? { operationId: createClientUUID(), selection, options };
            if (step.pngDigest && step.pngDigest !== pngDigest) {
                setConflict(step);
                throw new Error("重新绘制后的图片与上次预览不一致，请根据当前字体重新核对排版。");
            }
            const persist = async (patch: Partial<LayoutCheckpoint>) => {
                check();
                step = { ...step, ...patch };
                await storage.write(step);
                check();
                checkpoint.current = step;
                setDraftError("");
            };
            await persist({ pngDigest });
            setDraftMessage("正在核对原图与上传记录…");
            const acknowledge = async (saved: EcommerceDeliverable) => {
                check();
                if (!saved.id || !sameLayoutTarget(saved, identity) || saved.operationId !== step.operationId || saved.resourceId !== step.resourceId || saved.assetId !== step.assetId || !saved.adopted) {
                    setNeedsRefresh(true);
                    throw new Error("成品保存回执有变化，请刷新作品后核对");
                }
                setCommitted(true);
                try {
                    await storage.clear();
                } catch {
                    if (!signal.aborted) message.warning("成品已保存，本机草稿尚未清理。再次打开时将核对上次回执。");
                }
                check();
                checkpoint.current = undefined;
                onSaved(saved);
                onClose();
            };
            if (step.assetId) {
                const records = await listEcommerceDeliverables(projectId, signal);
                check();
                const saved = records.find((item) => sameLayoutTarget(item, identity) && item.operationId === step.operationId);
                if (saved) {
                    await acknowledge(saved);
                    return;
                }
            }
            await verifyEcommerceDeliverySelection(
                projectId,
                [{ roundId, imageId, taskId, outputIndex, sourceResourceId: resourceId, deliverableId: selection.previousDeliverableId, expectedSelectionRevision: selection.expectedSelectionRevision }],
                signal,
            );
            check();
            const asset = await uploadLayoutAsset(blob, {
                width,
                height,
                signal,
                scope: session.scope,
                idempotencyKey: "ecs-layout:" + step.operationId,
                resourceId: step.resourceId,
                assetId: step.assetId,
                onUploaded: (id) => persist({ resourceId: id }),
            });
            await persist(asset);
            setDraftMessage("素材已登记，正在保存成品版本…");
            const saved = await saveEcommerceDeliverable(projectId, { roundId, imageId, taskId, outputIndex, sourceResourceId: resourceId, ...asset, layout: options, ...selection, operationId: step.operationId }, signal);
            await acknowledge(saved);
        } catch (cause) {
            if (!signal.aborted) {
                setApproved(false);
                if (cause instanceof ApiError && cause.status === 409) setNeedsRefresh(true);
                setDraftMessage("");
                setSaveError(errorMessage(cause));
            }
        } finally {
            saving.current = false;
            if (!signal.aborted) setBusy(false);
        }
    };

    const anchor = options.anchor;
    const paragraphs = options.copy
        .split(/\r\n?|\n/)
        .map((part) => part.trim())
        .filter(Boolean);
    const changePoint = (field: "x" | "y" | "line", value: number | null) => {
        if (anchor && value != null) update({ anchor: { ...anchor, [field]: field === "line" ? value : value / 100 } });
    };
    const sku = draft.skus.find((entry) => entry.id === image.skuId);
    const facts = [sku?.name, sku?.modelNumber || draft.modelNumber, sku?.spec || draft.specifications, sku?.claims || draft.claims].filter(Boolean).join(" · ");
    return (
        <AppModal open centered title={deliverable ? `编辑排版成品 v${deliverable.version}` : "排版并确认成品"} width="min(1080px, calc(100vw - 24px))" footer={null} closable={!busy} keyboard={!busy} onCancel={() => !saving.current && onClose()}>
            <div className="ecs-precise-editor" data-canvas-no-zoom>
                <section className="ecs-precise-stage" aria-label="排版预览">
                    <div className="ecs-precise-canvas" ref={host} data-marking={!!anchor} onClick={mark} />
                    {readError ? (
                        <div role="alert">
                            {readError}{" "}
                            <Button size="small" onClick={() => setReload((value) => value + 1)}>
                                重试
                            </Button>
                        </div>
                    ) : error ? (
                        <p role="alert">{error}</p>
                    ) : !current ? (
                        <p role="status">{base ? "正在测量文字…" : "正在读取底图与成品版本…"}</p>
                    ) : (
                        <p role="status">
                            {current.metrics.width} × {current.metrics.height} · 正文 {current.metrics.size} px · 共 {current.metrics.lineCount} 行 · 预计占用 {Math.ceil(current.metrics.estimatedBytes / 1048576)} MiB
                        </p>
                    )}
                </section>
                <section className="ecs-precise-controls" aria-label="文字与标注" data-canvas-wheel-scroll>
                    {needsRefresh && (
                        <Button size="small" onClick={refresh}>
                            刷新作品并核对版本
                        </Button>
                    )}
                    {conflict && (
                        <div role="alert">
                            <p>当前版本或预览已变化。保留的本机草稿不会自动覆盖成品。</p>
                            <Button size="small" disabled={busy} onClick={() => update({ ...conflict.options, anchor: conflict.options.anchor })}>
                                用本机草稿重新预览
                            </Button>
                        </div>
                    )}
                    {draftMessage && <small role="status">{draftMessage}</small>}
                    {draftError && <small role="alert">{draftError}</small>}
                    {!needsRefresh && base && (conflict || checkpoint.current) && (
                        <Button type="link" size="small" disabled={busy} onClick={() => void discard()}>
                            放弃本机草稿
                        </Button>
                    )}
                    <label>
                        <strong>成品文案</strong>
                        <Input.TextArea
                            value={options.copy}
                            dir="auto"
                            autoSize={{ minRows: 3, maxRows: 7 }}
                            disabled={locked}
                            aria-invalid={Boolean(error)}
                            onChange={(event) => update({ copy: event.target.value })}
                            placeholder="第一段为标题，换行添加卖点或规格"
                        />
                    </label>
                    {facts && <small>商品资料 · {facts}</small>}
                    <div className="ecs-precise-options">
                        <SegmentedControl<LayoutOptions["position"]>
                            ariaLabel="文案位置"
                            block
                            disabled={locked}
                            value={options.position}
                            onChange={(position) => update({ position })}
                            options={[
                                { value: "top", label: "文案在上" },
                                { value: "bottom", label: "文案在下" },
                            ]}
                        />
                        <SegmentedControl<LayoutOptions["font"]>
                            ariaLabel="字体"
                            block
                            disabled={locked}
                            value={options.font}
                            onChange={(font) => update({ font })}
                            options={[
                                { value: "sans", label: "无衬线" },
                                { value: "serif", label: "衬线" },
                            ]}
                        />
                    </div>
                    <div className="ecs-precise-options">
                        <label>
                            正文字号（px）
                            <InputNumber min={0} max={2048} precision={0} disabled={locked} value={options.size || null} placeholder="自动" onChange={(size) => update({ size: size ?? 0 })} />
                        </label>
                        <Button disabled={locked || options.size === 0} onClick={() => update({ size: 0 })}>
                            自动适配{base ? ` · ≥${layoutMinimumSize(base.bitmap.width)} px` : ""}
                        </Button>
                    </div>
                    <Checkbox checked={!!anchor} disabled={locked} onChange={(event) => update({ anchor: event.target.checked ? { x: 0.5, y: 0.5, line: paragraphs.length > 1 ? 2 : 1 } : undefined })}>
                        参数标注
                    </Checkbox>
                    {anchor && (
                        <>
                            <Select aria-label="标注对应的文案段落" value={anchor.line} disabled={locked} options={paragraphs.map((text, index) => ({ value: index + 1, label: `${index + 1} · ${text}` }))} onChange={(line) => changePoint("line", line)} />
                            <div className="ecs-precise-options">
                                <label>
                                    水平位置（%）
                                    <InputNumber min={0} max={100} precision={1} disabled={locked} value={anchor.x * 100} onChange={(value) => changePoint("x", value)} />
                                </label>
                                <label>
                                    垂直位置（%）
                                    <InputNumber min={0} max={100} precision={1} disabled={locked} value={anchor.y * 100} onChange={(value) => changePoint("y", value)} />
                                </label>
                            </div>
                            <small>也可以点击预览中的商品，指定引线落点。请避开 Logo 和包装文字。</small>
                        </>
                    )}
                    <small>完整保留底图，文字单独排在留白区。若原图已有广告文字，请先检查重复或冲突。</small>
                    <Checkbox checked={approved} disabled={locked || committed || !current} onChange={(event) => setApproved(event.target.checked)}>
                        我已核对文字、规格、字形和商品显示
                    </Checkbox>
                    {saveError && <p role="alert">{saveError}</p>}
                    <div className="ecs-precise-actions">
                        <Button disabled={busy} onClick={onClose}>
                            关闭
                        </Button>
                        <Button type="primary" disabled={locked || committed || !current || !approved} loading={busy} onClick={() => void save()}>
                            保存并采用成品
                        </Button>
                    </div>
                </section>
            </div>
        </AppModal>
    );
}
