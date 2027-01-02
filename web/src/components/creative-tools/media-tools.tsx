import { lazy, Suspense, useState } from "react";
import { Button, Spin } from "antd";
import { ScanLine } from "lucide-react";
import { useUserStore } from "@/stores/use-user-store";
import { getActiveUserScope, isUserSessionInvalidated } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { resourceIdFromStorageKey } from "@/services/api/resources";

export type MediaResult = { kind: "image" | "video"; resourceId: string; assetId?: string; taskId?: string; prompt: string; model?: string };
export type MediaTarget =
    | { page: "create"; kind: "image" | "video"; onAppend: (result: MediaResult, signal: AbortSignal) => Promise<void> }
    | { page: "remake"; kind: "image"; canvasId?: string; onReference: (id: string) => void }
    | { page: "ecommerce"; kind: "image"; projectId: string; skuId?: string; verify: () => Promise<void>; onPrompt?: (text: string) => void; allowText?: boolean; offlineOnly?: boolean };
export type ToolProps = MediaTarget & { resourceId: string; disabled?: boolean; className?: string };
const MediaDialog = lazy(() => import("./media-dialog"));

export function MediaTools(props: ToolProps) {
    const user = useUserStore((state) => state.user?.id);
    if (!user || workspaceTeamId || user !== getActiveUserScope() || isUserSessionInvalidated() || !props.resourceId || resourceIdFromStorageKey(props.resourceId) !== props.resourceId) return null;
    return <Launcher key={JSON.stringify([user, props.page, props.kind, props.resourceId, props.disabled])} {...props} />;
}
function Launcher(props: ToolProps) {
    const [open, setOpen] = useState(false);
    const label = props.kind === "video" ? "分析与复刻" : props.page === "ecommerce" ? (props.offlineOnly ? "离线改字" : props.allowText ? "AI 改字与反推" : "反推提示词") : "图片工具";
    const content = (
        <>
            <ScanLine size={15} aria-hidden="true" />
            {label}
        </>
    );
    const launch = () => setOpen(true);
    return (
        <>
            {props.className ? (
                <button type="button" className={props.className} disabled={props.disabled} onClick={launch}>
                    {content}
                </button>
            ) : (
                <Button size="small" disabled={props.disabled} onClick={launch}>
                    {content}
                </Button>
            )}
            {open && !props.disabled && (
                <Suspense fallback={<Spin size="small" />}>
                    <MediaDialog {...props} onClose={() => setOpen(false)} />
                </Suspense>
            )}
        </>
    );
}
