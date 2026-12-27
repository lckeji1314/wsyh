import { App } from "antd";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { useNavigate } from "react-router";

import { canRemakeCanvasImage } from "@/lib/canvas/canvas-image-remake";
import { canRemakeCanvasVideo } from "@/lib/canvas/canvas-video-regeneration";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { getResource, resourceIdFromStorageKey } from "@/services/api/resources";
import { ensureRemoteResourceReferences } from "@/services/user-data-sync-media";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export function useCanvasRemakeAnalysis(projectId: string, nodesRef: RefObject<CanvasNodeData[]>, saveCanvasProject: () => Promise<boolean>) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const pending = useRef<symbol | undefined>(undefined);
    useEffect(
        () => () => {
            pending.current = undefined;
        },
        [projectId],
    );

    return useCallback(
        async (source: CanvasNodeData) => {
            if (pending.current || workspaceTeamId || !projectId) return;
            const token = Symbol();
            pending.current = token;
            try {
                const session = captureUserSession();
                const kind = source.type === CanvasNodeType.Image ? "image" : "video";
                const { storageKey, content, naturalWidth, naturalHeight, originalFileName, durationMs } = source.metadata || {};
                const stillCurrent = () => {
                    if (pending.current !== token) return false;
                    assertCurrentUserSession(session);
                    const live = nodesRef.current.find((node) => node.id === source.id);
                    if (!live || live.type !== source.type || !(canRemakeCanvasVideo(live) || canRemakeCanvasImage(live)) || live.metadata?.storageKey !== storageKey || (!storageKey && live.metadata?.content !== content)) {
                        throw new Error("参考素材已变化，请重新选择节点");
                    }
                    return true;
                };
                if (!stillCurrent()) return;
                // 使用画布同步时相同的媒体键，只有实际资源编号进入地址栏。
                const media = await ensureRemoteResourceReferences({ storageKey, content, naturalWidth, naturalHeight, originalFileName, durationMs });
                if (!stillCurrent()) return;
                const resourceId = resourceIdFromStorageKey(media.storageKey);
                if (!resourceId) throw new Error("请先将参考素材上传至当前账号的素材库");
                const resource = await getResource(resourceId);
                if (!stillCurrent()) return;
                if (resource.id !== resourceId || resource.status !== "ready" || resource.kind !== kind) throw new Error("参考素材尚未就绪，请重新选择");
                const saved = await saveCanvasProject();
                if (!stillCurrent()) return;
                if (!saved) throw new Error("画布尚未同步，已保留当前编辑，请稍后重试");
                const query = new URLSearchParams({ kind, resourceId, canvasId: projectId });
                void navigate(`/remake?${query}`);
            } catch (error) {
                if (pending.current === token && !(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "参考素材准备失败");
            } finally {
                if (pending.current === token) pending.current = undefined;
            }
        },
        [message, navigate, nodesRef, projectId, saveCanvasProject],
    );
}
