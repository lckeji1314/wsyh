import { useTranslation } from "react-i18next";
import { Tooltip } from "antd";
import { Clock3, Cloud, CloudAlert, CloudCheck, CloudOff, HardDrive, LoaderCircle, TriangleAlert } from "lucide-react";
import { useSyncProgressStore, type SyncProjectProgress } from "@/stores/use-sync-progress-store";
import "./canvas-sync-status.css";

function syncIndicator(progress?: SyncProjectProgress) {
    if (!progress) return { key: "notSynced", tone: "idle", Icon: Cloud } as const;
    const { phase, localPhase, errorKind } = progress;
    if (localPhase === "error") return { key: "localFailed", tone: "error", Icon: TriangleAlert } as const;
    if (phase === "error" && errorKind === "conflict") return { key: "deleted", tone: "error", Icon: CloudOff } as const;
    if (errorKind === "conflict") return { key: "conflict", tone: "error", Icon: CloudAlert } as const;
    if (errorKind === "resources") return { key: "resources", tone: "error", Icon: CloudAlert } as const;
    if (errorKind === "network") return { key: localPhase === "saved" ? "offlineSaved" : "network", tone: "pending", Icon: CloudOff } as const;
    if (phase === "error" || errorKind) return { key: "cloudFailed", tone: "error", Icon: CloudAlert } as const;
    if (phase === "saving" || phase === "uploading") return { key: "syncing", tone: "pending", Icon: LoaderCircle } as const;
    if (localPhase === "pending") return { key: "waiting", tone: "pending", Icon: Clock3 } as const;
    if (phase === "done") return { key: "synced", tone: "done", Icon: CloudCheck } as const;
    if (localPhase === "saved") return { key: "localSaved", tone: "pending", Icon: HardDrive } as const;
    return { key: "waiting", tone: "pending", Icon: Clock3 } as const;
}

export function CanvasSyncStatus({ projectId }: { projectId: string }) {
    const { t } = useTranslation();
    const progress = useSyncProgressStore((state) => state.syncingProjects[projectId]);
    const { key, tone, Icon } = syncIndicator(progress);
    const label = t(`canvasPage.syncStatus.${key}`);
    return (
        <Tooltip title={label} trigger={["hover", "focus", "click"]}>
            <span className={`canvas-sync-status-trigger canvas-sync-status-trigger--${tone} inline-flex size-8 items-center justify-center rounded-full focus-visible:outline-2`} role="status" aria-label={label} tabIndex={0}>
                <Icon className={key === "syncing" ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"} aria-hidden />
            </span>
        </Tooltip>
    );
}
