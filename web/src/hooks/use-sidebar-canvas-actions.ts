import { useCallback, useEffect, useRef, useState } from "react";

import { getActiveUserScope } from "@/lib/user-scope";
import { hasRemoteUserDataSyncSession, loadCanvasProjectForEditing, saveRemoteUserDataNow } from "@/services/user-data-sync";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useUserStore } from "@/stores/use-user-store";

export function useSidebarCanvasActions(userId: string) {
    const [busyId, setBusyId] = useState<string>();
    const pending = useRef(false);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const assertActive = useCallback(() => {
        const session = useUserStore.getState();
        if (!mounted.current || !userId || session.user?.id !== userId || getActiveUserScope() !== userId) throw new Error("账号已切换，请重新选择画布");
        if (!session.hydrated || !useCanvasStore.getState().hydrated || !hasRemoteUserDataSyncSession()) throw new Error("画布数据尚未就绪，请稍后重试");
    }, [userId]);

    const requireAvailable = useCallback(
        (id: string) => {
            assertActive();
            if (!id.trim() || id !== id.trim()) throw new Error("画布 ID 无效，请重新选择画布");
            if (pending.current || useCanvasUiStore.getState().deleteProjectIds.length > 0) throw new Error("请先完成当前画布操作");
        },
        [assertActive],
    );

    const withProject = useCallback(
        async (id: string, operation: (project: CanvasProject) => Promise<void>) => {
            requireAvailable(id);
            pending.current = true;
            setBusyId(id);
            try {
                const project = await loadCanvasProjectForEditing(id);
                assertActive();
                if (!project || project.id !== id) throw new Error("画布不存在或无法访问");
                await operation(project);
                assertActive();
            } finally {
                pending.current = false;
                if (mounted.current) setBusyId(undefined);
            }
        },
        [assertActive, requireAvailable],
    );

    const rename = useCallback(
        async (id: string, title: string) => {
            const nextTitle = title.trim();
            if (!nextTitle) throw new Error("画布名称不能为空");
            await withProject(id, async (project) => {
                if (project.title !== nextTitle) useCanvasStore.getState().renameProject(id, nextTitle);
                await saveRemoteUserDataNow(id);
            });
        },
        [withProject],
    );

    const exportProject = useCallback(
        async (id: string) => {
            await withProject(id, async (project) => {
                const { exportCanvasProjects } = await import("@/lib/canvas/canvas-export");
                assertActive();
                await exportCanvasProjects([project], project.title, { assertActive });
            });
        },
        [assertActive, withProject],
    );

    const deleteProject = useCallback(
        (id: string) => {
            requireAvailable(id);
            useCanvasUiStore.getState().setDeleteProjectIds([id]);
        },
        [requireAvailable],
    );

    return { rename, exportProject, deleteProject, busyId };
}
