import { useCallback, useEffect, useRef, useState } from "react";

import { useCanvasExport } from "@/components/canvas/use-canvas-export";
import { translate } from "@/i18n";
import { getActiveUserScope } from "@/lib/user-scope";
import { hasRemoteUserDataSyncSession, loadCanvasProjectForEditing, saveRemoteUserDataNow } from "@/services/user-data-sync";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useUserStore } from "@/stores/use-user-store";

export function useSidebarCanvasActions(userId: string) {
    const { exportProjects } = useCanvasExport();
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
        if (!mounted.current || !userId || session.user?.id !== userId || getActiveUserScope() !== userId) throw new Error(translate("create.shell.canvasAccountChanged"));
        if (!session.hydrated || !useCanvasStore.getState().hydrated || !hasRemoteUserDataSyncSession()) throw new Error(translate("create.shell.canvasNotReady"));
    }, [userId]);

    const requireAvailable = useCallback(
        (id: string) => {
            assertActive();
            if (!id.trim() || id !== id.trim()) throw new Error(translate("create.shell.canvasInvalidId"));
            if (pending.current || useCanvasUiStore.getState().deleteProjectIds.length > 0) throw new Error(translate("create.shell.canvasBusy"));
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
                if (!project || project.id !== id) throw new Error(translate("create.shell.canvasUnavailable"));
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
            if (!nextTitle) throw new Error(translate("create.shell.canvasNameRequired"));
            await withProject(id, async (project) => {
                if (project.title !== nextTitle) useCanvasStore.getState().renameProject(id, nextTitle);
                await saveRemoteUserDataNow(id);
            });
        },
        [withProject],
    );

    const exportProject = (id: string) => withProject(id, (project) => exportProjects(async () => [project], project.title || translate("canvasB.common.canvas"), assertActive));

    const deleteProject = useCallback(
        (id: string) => {
            requireAvailable(id);
            useCanvasUiStore.getState().setDeleteProjectIds([id]);
        },
        [requireAvailable],
    );

    return { rename, exportProject, deleteProject, busyId };
}
