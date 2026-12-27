import { useEffect, useEffectEvent, type RefObject } from "react";
import { App } from "antd";
import { useSearchParams } from "react-router";
import { assertCurrentUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { buildRemakeImport, loadRemakeTransfer, REMAKE_QUERY } from "@/lib/remake/canvas-transfer";
import { loadCanvasProjectForEditing } from "@/services/user-data-sync";
import type { CanvasNodeData, CanvasConnection } from "@/types/canvas";
import type { CanvasImportSaveStatus } from "./canvas-import-save";

type Options = {
    projectId: string;
    projectLoaded: boolean;
    assetsHydrated: boolean;
    nodesRef: RefObject<CanvasNodeData[]>;
    applyImportedCanvas: (nodes: CanvasNodeData[], connections: CanvasConnection[]) => Promise<CanvasImportSaveStatus>;
    focusCanvasNode: (id: string) => void;
};

export function useRemakeImport({ projectId, projectLoaded, assetsHydrated, nodesRef, applyImportedCanvas, focusCanvasNode }: Options) {
    const { message } = App.useApp();
    const [search, setSearch] = useSearchParams();
    const requestId = search.get(REMAKE_QUERY);

    // 用加载完成后的最新保存回调，避免把开启画布时缓存的会话写回新版本。
    const apply = useEffectEvent(async (pending: Awaited<ReturnType<typeof loadRemakeTransfer>>) => {
        assertCurrentUserSession(pending.session);
        if (requestId !== pending.transfer.requestId || projectId !== pending.transfer.canvasId) throw new DOMException("已切换画布", "AbortError");
        const { nodes, connections, focusId } = buildRemakeImport(pending.transfer, pending.media, nodesRef.current);
        const status = await applyImportedCanvas(nodes, connections);
        return { status, focusId };
    });
    const finish = useEffectEvent((id: string, focusId: string, status: CanvasImportSaveStatus) => {
        if (requestId !== id) return;
        focusCanvasNode(focusId);
        const next = new URLSearchParams(search);
        next.delete(REMAKE_QUERY);
        setSearch(next, { replace: true });
        if (status === "pending") message.warning("已转入本机画布，正在等待云端同步");
        else message.success("已转入画布并保存");
    });

    useEffect(() => {
        if (workspaceTeamId || !projectLoaded || !assetsHydrated || !projectId || !requestId) return;
        const controller = new AbortController();
        const { signal } = controller;
        const run = async () => {
            // 先展示的本机缓存可能尚未和云端对齐。复用画布打开流程进行中的请求，等它结束后再追加。
            signal.throwIfAborted();
            const [pending, project] = await Promise.all([loadRemakeTransfer(projectId, requestId, signal), loadCanvasProjectForEditing(projectId)]);
            signal.throwIfAborted();
            if (!project || project.id !== projectId) throw new Error("未能打开目标画布，请重新选择");
            const { status, focusId } = await apply(pending);
            await pending.consume();
            signal.throwIfAborted();
            assertCurrentUserSession(pending.session);
            finish(requestId, focusId, status);
        };
        const job = navigator.locks ? navigator.locks.request(`remake-import:${requestId}`, { signal }, run) : run();
        void job.catch((error) => {
            if (!signal.aborted && error?.name !== "AbortError") message.error(error instanceof Error ? error.message : "转入画布失败，请重试");
        });
        return () => controller.abort();
    }, [projectId, projectLoaded, assetsHydrated, requestId, message]);
}
