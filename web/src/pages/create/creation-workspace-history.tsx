import { History } from "lucide-react";
import { useTranslation } from "react-i18next";

import { WorkspaceSidebarHistory } from "@/components/layout/workspace-sidebar-history";
import type { CreationSidebarHistorySource } from "@/hooks/use-creation-sidebar-history";

export function CreationHistorySidebar({
    userId,
    collapsed,
    onExpand,
    onNavigate,
    ...conversationSource
}: CreationSidebarHistorySource & {
    userId: string;
    collapsed: boolean;
    onExpand: () => void;
    onNavigate: () => void;
}) {
    const { t } = useTranslation();
    if (collapsed) {
        return (
            <button type="button" className="app-workspace-nav-link is-collapsed creation-history-collapsed flex w-full items-center justify-center" aria-label={t("create.history.expand")} title={t("create.history.title")} onClick={onExpand}>
                <span className="app-workspace-nav-main flex min-w-0 items-center gap-2">
                    <span className="app-workspace-nav-icon" aria-hidden="true">
                        <History />
                    </span>
                    <span className="app-workspace-nav-title">{t("create.history.shortTitle")}</span>
                </span>
            </button>
        );
    }

    return <WorkspaceSidebarHistory userId={userId} onNavigate={onNavigate} conversationSource={conversationSource} />;
}
