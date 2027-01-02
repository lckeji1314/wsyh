import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SystemAnnouncementCenter } from "@/components/layout/system-announcement-center";
import { preloadWorkspaceWalletModal } from "@/components/layout/app-top-nav";
import { WorkspaceAccountMenu } from "@/components/layout/workspace-account-menu";
import { WorkspaceTopBarExtensionSlot } from "@/components/layout/workspace-top-bar-extension";
import { LanguageMenu } from "@/components/layout/language-menu";
import { useWorkspaceCredits } from "@/components/layout/workspace-sidebar-checkin";
import { CreditStar } from "@/components/ui/credit-star";
import { useUserStore } from "@/stores/use-user-store";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";

function MobileWalletBalance() {
    const { teamId, balance, creditLabel } = useWorkspaceCredits();
    const preload = () => {
        if (!teamId) void preloadWorkspaceWalletModal();
    };

    return (
        <button type="button" className="app-workspace-topbar-credit-pill" aria-haspopup={teamId ? undefined : "dialog"} aria-label={creditLabel} title={creditLabel} onPointerEnter={preload} onFocus={preload} onClick={() => openWorkspaceWallet()}>
            <CreditStar className="app-workspace-credit-icon" />
            <strong>{balance}</strong>
        </button>
    );
}

function MobileWorkspaceActions() {
    const user = useUserStore((state) => state.user);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    return (
        <div className="app-workspace-topbar-actions">
            {user && creditsEnabled ? <MobileWalletBalance /> : null}
            {user ? <SystemAnnouncementCenter key={user.id} userId={user.id} className="app-workspace-topbar-icon-button" autoOpen /> : <LanguageMenu />}
            <WorkspaceAccountMenu />
        </div>
    );
}

export function WorkspaceTopBar({ mobileViewport, sidebarOpen, onToggleSidebar }: { mobileViewport: boolean; sidebarOpen: boolean; onToggleSidebar: () => void }) {
    const { t } = useTranslation();
    // 扩展槽是对话工具栏的 Portal 挂载点。桌面由 CSS 隐藏空顶栏，保留挂载点以便进入对话时立即显示。
    return (
        <header className="app-workspace-topbar">
            {mobileViewport && (
                <button type="button" className="app-workspace-mobile-menu app-workspace-topbar-icon-button" aria-expanded={sidebarOpen} aria-label={sidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")} onClick={onToggleSidebar}>
                    {sidebarOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
                </button>
            )}
            <WorkspaceTopBarExtensionSlot />
            {mobileViewport && <MobileWorkspaceActions />}
        </header>
    );
}
