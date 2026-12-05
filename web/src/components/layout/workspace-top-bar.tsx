import { Coins, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useId } from "react";
import { useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { currentLocale } from "@/i18n";

import { SystemAnnouncementCenter } from "@/components/layout/system-announcement-center";
import { preloadWorkspaceWalletModal } from "@/components/layout/app-top-nav";
import { WorkspaceAccountMenu } from "@/components/layout/workspace-account-menu";
import { WorkspaceTopBarExtensionSlot } from "@/components/layout/workspace-top-bar-extension";
import { LanguageMenu } from "@/components/layout/language-menu";
import { useUserStore } from "@/stores/use-user-store";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { useSpaceCreditOverview } from "@/hooks/use-space-credit-overview";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import { teamIdFromPath } from "@/lib/team-query-keys";

export function WorkspaceTopBar({ sidebarOpen, onToggleSidebar }: { sidebarOpen: boolean; onToggleSidebar: () => void }) {
    const { t } = useTranslation();
    const creditGradientId = `workspace-credit-${useId().replace(/:/g, "")}`;
    const user = useUserStore((state) => state.user);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const { pathname } = useLocation();
    const teamId = teamIdFromPath(pathname);
    const { availableMicrocredits } = useWalletBalance(user?.id, creditsEnabled && !teamId);
    const overview = useSpaceCreditOverview();
    const data = overview.isError ? undefined : overview.data;
    const scopedCredit = data?.spaces.find((space) => space.teamId === teamId);
    const spaceTitle = teamId ? "本空间积分" : "个人积分";
    const microcredits = teamId ? scopedCredit?.availableMicrocredits : availableMicrocredits;
    const balance = microcredits == null ? "—" : (microcredits / 1_000_000).toLocaleString(currentLocale(), { maximumFractionDigits: 2 });
    const exactBalance = microcredits == null ? "—" : (microcredits / 1_000_000).toLocaleString(currentLocale(), { maximumFractionDigits: 6 });
    const creditLabel = `${spaceTitle} ${exactBalance}，${teamId ? "查看团队积分" : "打开积分中心"}`;
    const secondaryActions = (
        <div className="app-workspace-secondary-actions">
            <LanguageMenu />
            {user ? <SystemAnnouncementCenter userId={user.id} className="app-workspace-topbar-icon-button" autoOpen /> : null}
        </div>
    );

    return (
        <header className="app-workspace-topbar">
            <button type="button" className="app-workspace-mobile-menu app-workspace-topbar-icon-button" aria-expanded={sidebarOpen} aria-label={sidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")} onClick={onToggleSidebar}>
                {sidebarOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
            </button>
            <WorkspaceTopBarExtensionSlot />
            <div className="app-workspace-topbar-actions">
                {creditsEnabled && user ? (
                    <button
                        type="button"
                        className="app-workspace-topbar-credit-pill"
                        aria-haspopup={teamId ? undefined : "dialog"}
                        aria-label={creditLabel}
                        title={creditLabel}
                        onPointerEnter={() => {
                            if (!teamId) void preloadWorkspaceWalletModal();
                        }}
                        onFocus={() => {
                            if (!teamId) void preloadWorkspaceWalletModal();
                        }}
                        onClick={() => openWorkspaceWallet()}
                    >
                        <Coins className="app-workspace-credit-icon" size={20} strokeWidth={1.8} stroke={`url(#${creditGradientId})`} aria-hidden>
                            <defs>
                                <linearGradient id={creditGradientId} x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
                                    <stop stopColor="var(--palette-node-image)" />
                                    <stop offset="1" stopColor="var(--product-accent-orange)" />
                                </linearGradient>
                            </defs>
                        </Coins>
                        <strong>{balance}</strong>
                    </button>
                ) : null}
                {secondaryActions}
                <WorkspaceAccountMenu />
            </div>
        </header>
    );
}
