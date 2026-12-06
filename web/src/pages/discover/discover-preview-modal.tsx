import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Modal, Spin } from "antd";
import { CheckCircle2, Eye, Heart, Layers, Loader2, LockKeyhole, Sparkles, X } from "lucide-react";
import { useNavigate } from "react-router";

import { ReadOnlyCanvasStage } from "@/components/canvas/read-only-canvas-stage";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { workspacePath } from "@/lib/workspace-routes";
import { cloneDiscoverCanvas, getAdminDiscoverCanvas, getDiscoverCloneStatus, getPublicDiscoverCanvas, toggleDiscoverCanvasLike, type DiscoverCanvasItem, type DiscoverCloneStatus, type PublicDiscoverCanvasDetail } from "@/services/api/discover";
import { loadAssetsForUse, refreshCanvasAfterAgent } from "@/services/user-data-sync";
import { useUserStore } from "@/stores/use-user-store";

type DiscoverPreviewModalProps = {
    item: DiscoverCanvasItem | null;
    open: boolean;
    adminMode?: boolean;
    onClose: () => void;
    onItemUpdated?: (next: DiscoverCanvasItem) => void;
};

type CloneOperation = { controller: AbortController; timer?: number; finished: boolean };

function formatBytes(bytes: number) {
    if (!bytes || bytes <= 0) return "0 KB";
    if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(1)} GB`;
    if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function DiscoverPreviewModal(props: DiscoverPreviewModalProps) {
    const userId = useUserStore((state) => state.user?.id);
    return <DiscoverPreviewContent key={JSON.stringify([userId, props.item?.id, props.adminMode])} {...props} userId={userId} />;
}

function DiscoverPreviewContent({ item, open, adminMode = false, onClose, onItemUpdated, userId }: DiscoverPreviewModalProps & { userId?: string }) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const { openAuth } = useAuthEntry();

    const [detail, setDetail] = useState<PublicDiscoverCanvasDetail | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [liking, setLiking] = useState(false);
    const [cloneJob, setCloneJob] = useState<DiscoverCloneStatus | null>(null);
    const [cloning, setCloning] = useState(false);
    const lifetimeRef = useRef<AbortController | null>(null);
    const cloneOperationRef = useRef<CloneOperation | null>(null);
    const stopClone = useCallback(() => {
        const operation = cloneOperationRef.current;
        cloneOperationRef.current = null;
        if (!operation) return;
        operation.controller.abort();
        window.clearTimeout(operation.timer);
    }, []);
    const isCurrent = useCallback((controller: AbortController) => lifetimeRef.current === controller && !controller.signal.aborted && useUserStore.getState().user?.id === userId, [userId]);
    const closePreview = () => {
        lifetimeRef.current?.abort();
        stopClone();
        onClose();
    };

    useEffect(() => {
        const controller = new AbortController();
        lifetimeRef.current = controller;
        stopClone();
        setDetail(null);
        setLiking(false);
        setCloneJob(null);
        setCloning(false);
        setLoading(Boolean(open && item));
        setLoadError("");
        if (!open || !item) {
            return () => controller.abort();
        }
        const fetchDetail = adminMode ? getAdminDiscoverCanvas(item.id, controller.signal) : getPublicDiscoverCanvas(item.id, controller.signal);
        fetchDetail
            .then((result) => {
                if (!isCurrent(controller)) return;
                setDetail(result);
                onItemUpdated?.(result.item);
            })
            .catch((error) => {
                if (!isCurrent(controller)) return;
                setLoadError(error instanceof Error ? error.message : "读取画布预览失败");
            })
            .finally(() => {
                if (isCurrent(controller)) setLoading(false);
            });
        return () => {
            controller.abort();
            stopClone();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, item?.id, adminMode, isCurrent, stopClone]);

    const currentItem = detail?.item || item;

    const handleLike = async () => {
        if (!currentItem || liking || adminMode) return;
        if (!userId) {
            openAuth({ preferDialog: true });
            return;
        }
        const controller = lifetimeRef.current;
        if (!controller || !isCurrent(controller)) return;
        setLiking(true);
        try {
            const result = await toggleDiscoverCanvasLike(currentItem.id, controller.signal);
            if (!isCurrent(controller)) return;
            const nextItem: DiscoverCanvasItem = { ...currentItem, liked: result.liked, likeCount: result.likeCount };
            setDetail((prev) => (prev ? { ...prev, item: nextItem } : prev));
            onItemUpdated?.(nextItem);
        } catch (error) {
            if (isCurrent(controller)) message.error(error instanceof Error ? error.message : "点赞失败");
        } finally {
            if (isCurrent(controller)) setLiking(false);
        }
    };

    const finishCloneSuccess = async (job: DiscoverCloneStatus, operation: CloneOperation, isActive: () => boolean) => {
        if (!isActive() || operation.finished || !job.newCanvasId) return;
        operation.finished = true;
        const canvasId = job.newCanvasId;
        try {
            await refreshCanvasAfterAgent(canvasId, "sync");
            if (!isActive()) return;
            if (job.copiedAssetIds?.length) {
                await loadAssetsForUse(job.copiedAssetIds, { refresh: true });
            }
        } catch {
            // 画布已创建成功，前端缓存同步失败时由目标画布页打开时补拉
        }
        if (!isActive()) return;
        if (currentItem) {
            const nextItem: DiscoverCanvasItem = { ...currentItem, cloneCount: currentItem.cloneCount + 1 };
            setDetail((prev) => (prev ? { ...prev, item: nextItem } : prev));
            onItemUpdated?.(nextItem);
        }
        setCloning(false);
        setCloneJob(null);
        message.success(job.copiedAssetCount > 0 ? `已复刻画布与 ${job.copiedAssetCount} 份素材到你的账号` : "已复刻画布到你的账号");
        closePreview();
        navigate(workspacePath(`/canvas/${encodeURIComponent(canvasId)}`));
    };

    const handleClone = async () => {
        if (!currentItem || cloneOperationRef.current) return;
        if (!userId) {
            openAuth({ preferDialog: true });
            return;
        }
        const lifetime = lifetimeRef.current;
        if (!lifetime || !isCurrent(lifetime)) return;
        const operation: CloneOperation = { controller: new AbortController(), finished: false };
        cloneOperationRef.current = operation;
        const signal = AbortSignal.any([lifetime.signal, operation.controller.signal]);
        const isActive = () => isCurrent(lifetime) && cloneOperationRef.current === operation && !signal.aborted;
        const acceptStatus = async (clone: DiscoverCloneStatus) => {
            if (!isActive() || operation.finished) return;
            setCloneJob(clone);
            if (clone.status === "succeeded") {
                await finishCloneSuccess(clone, operation, isActive);
            } else if (clone.status === "failed") {
                stopClone();
                setCloning(false);
                message.error(clone.error || "复刻画布失败");
            } else {
                // 等本次请求结束后再安排下一次，慢请求不会叠加轮询。
                operation.timer = window.setTimeout(() => void poll(clone.cloneId), 800);
            }
        };
        const poll = async (cloneId: string) => {
            if (!isActive()) return;
            try {
                const { clone } = await getDiscoverCloneStatus(cloneId, signal);
                await acceptStatus(clone);
            } catch (error) {
                if (!isActive()) return;
                stopClone();
                setCloning(false);
                message.error(error instanceof Error ? error.message : "查询复刻进度失败");
            }
        };
        setCloning(true);
        try {
            const { clone } = await cloneDiscoverCanvas(currentItem.id, signal);
            await acceptStatus(clone);
        } catch (error) {
            if (!isActive()) return;
            stopClone();
            setCloning(false);
            setCloneJob(null);
            message.error(error instanceof Error ? error.message : "创建同款画布失败");
        }
    };

    return (
        <Modal open={open} onCancel={closePreview} footer={null} closable={false} centered width="min(1260px, 94vw)" destroyOnHidden styles={{ body: { padding: 0, overflow: "hidden", borderRadius: 16 } }}>
            <div className="discover-preview-modal">
                <header className="discover-preview-header">
                    <div className="discover-preview-title-group">
                        {currentItem?.category ? <span className="discover-preview-category">{currentItem.category}</span> : null}
                        <h3 title={currentItem?.title}>{currentItem?.title || "画布预览"}</h3>
                        <span className="discover-preview-readonly-pill">
                            <LockKeyhole className="size-3" aria-hidden="true" />
                            只读预览
                        </span>
                    </div>
                    <div className="discover-preview-actions">
                        {currentItem ? (
                            <span className="discover-preview-stat" title="节点与素材统计">
                                <Layers className="size-3.5" aria-hidden="true" />
                                {currentItem.nodeCount} 节点 · {currentItem.assetCount} 素材 ({formatBytes(currentItem.totalBytes)})
                            </span>
                        ) : null}
                        {currentItem ? (
                            <span className="discover-preview-stat" title="浏览次数">
                                <Eye className="size-3.5" aria-hidden="true" />
                                {currentItem.viewCount}
                            </span>
                        ) : null}
                        {!adminMode && currentItem ? (
                            <Button size="small" loading={liking} icon={<Heart className={`size-3.5 ${currentItem.liked ? "fill-current text-rose-500" : ""}`} />} onClick={() => void handleLike()}>
                                {currentItem.likeCount}
                            </Button>
                        ) : null}
                        {currentItem && currentItem.status === "published" ? (
                            <Button type="primary" icon={<Sparkles className="size-4" />} loading={cloning} onClick={() => void handleClone()}>
                                {cloning ? "正在准备画布…" : "一键同款"}
                            </Button>
                        ) : null}
                        <Button type="text" icon={<X className="size-4" />} aria-label="关闭画布预览" onClick={closePreview} />
                    </div>
                </header>

                {currentItem?.description ? <p className="discover-preview-desc">{currentItem.description}</p> : null}

                <div className="discover-preview-stage">
                    {loading ? (
                        <div className="discover-preview-center">
                            <Spin size="large" />
                            <span>正在打开画布预览…</span>
                        </div>
                    ) : loadError ? (
                        <div className="discover-preview-center">
                            <p className="text-sm text-rose-500">{loadError}</p>
                        </div>
                    ) : detail?.project ? (
                        <ReadOnlyCanvasStage project={detail.project} autoFit allowTempNodes={false} readOnlyMessage="预览画布不可直接编辑，点击右上角「一键同款」可深拷贝到你的账号。" footerHint={<span>可拖拽画布或点击节点查看提示词与脚本内容</span>} />
                    ) : null}

                    {cloning && cloneJob
                        ? (() => {
                              const isDone = cloneJob.status === "succeeded";
                              const percent = isDone ? 100 : Math.min(99, Math.max(5, Math.round(cloneJob.progress || 10)));
                              const stageText = cloneJob.stage || (cloneJob.copiedAssetCount > 0 ? `正在深拷贝画布与 ${cloneJob.copiedAssetCount} 份素材到你的空间…` : "正在深拷贝画布与素材到你的空间…");
                              return (
                                  <div className="discover-clone-overlay" role="status" aria-live="polite">
                                      <div className="discover-clone-card">
                                          <div className="discover-clone-card-head">
                                              <span className={`discover-clone-icon ${isDone ? "is-done" : ""}`} aria-hidden="true">
                                                  {isDone ? <CheckCircle2 className="size-4" /> : <Loader2 className="size-4 animate-spin" />}
                                              </span>
                                              <strong className="discover-clone-title">{isDone ? "复刻完成，正在进入画布…" : "正在复刻同款画布"}</strong>
                                              <span className="discover-clone-percent">{percent}%</span>
                                          </div>
                                          <div className="discover-clone-progress-track" aria-hidden="true">
                                              <div className={`discover-clone-progress-bar ${isDone ? "is-done" : ""}`} style={{ width: `${percent}%` }} />
                                          </div>
                                          <p className="discover-clone-stage">
                                              {stageText}
                                              {!isDone && cloneJob.copiedAssetCount > 0 ? `（已处理 ${cloneJob.copiedAssetCount} 份素材）` : ""}
                                          </p>
                                          {!isDone ? (
                                              <div className="discover-clone-footer">
                                                  <Button size="small" onClick={closePreview}>
                                                      后台继续
                                                  </Button>
                                              </div>
                                          ) : null}
                                      </div>
                                  </div>
                              );
                          })()
                        : null}
                </div>
            </div>
        </Modal>
    );
}
