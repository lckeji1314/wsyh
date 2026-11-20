import { Button } from "antd";
import { ChevronRight, Coins, Gift, HardDrive, LogOut, RefreshCw, Settings, ShieldCheck } from "lucide-react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { currentLocale } from "@/i18n";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { useWorkspaceLogout } from "@/hooks/use-workspace-logout";
import { accountStorageMeter } from "@/lib/account-storage-usage";
import { progressFillStyle } from "@/lib/progress-fill";
import { useUserStore } from "@/stores/use-user-store";
import { UserAvatar } from "./user-avatar";
import { UserGroupAvatarRing, UserGroupBadge } from "./user-group-badge";
import "./workspace-account-card.css";

/** 顶部账户菜单的账户操作与存储用量。 */
export function WorkspaceAccountCard({ onWallet, onNavigate }: { onWallet: () => void; onNavigate: () => void }) {
    const user = useUserStore((state) => state.user);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const { availableMicrocredits, refreshing, refresh } = useWalletBalance(user?.id, creditsEnabled);
    const referralAvailable = useUserStore((state) => state.referralAvailable);
    const { handleLogout, loggingOut } = useWorkspaceLogout();
    const { t } = useTranslation();
    const query = useAccountFileStorageUsage(Boolean(user));
    const meter = accountStorageMeter(query.data);
    const status = meter.state === "read_only" ? t("account.layout.storage.readOnly") : meter.state === "grace" ? t("account.layout.storage.over") : meter.full ? t("account.layout.storage.full") : "";
    if (!user) return null;
    const name = user.displayName || user.username;
    const accountLabel = user.email || `@${user.username}`;
    const balance = availableMicrocredits === null ? null : (availableMicrocredits / 1_000_000).toLocaleString(currentLocale(), { maximumFractionDigits: 2 });
    const loadingBalance = balance === null && refreshing;

    return (
        <section className="workspace-account-card" aria-label={t("shell.account.region")}>
            <header className="workspace-account-card-identity">
                <UserGroupAvatarRing>
                    <UserAvatar user={user} className="workspace-account-card-avatar" />
                </UserGroupAvatarRing>
                <div className="workspace-account-card-copy">
                    <div className="workspace-account-card-name">
                        <strong title={name}>{name}</strong>
                        <UserGroupBadge />
                    </div>
                    <span className="workspace-account-card-meta" title={accountLabel}>
                        {accountLabel}
                    </span>
                </div>
                <em>{user.role === "admin" ? t("shell.account.admin") : t("shell.account.creator")}</em>
            </header>
            {creditsEnabled ? (
                <div className="workspace-account-card-wallet">
                    <span className="workspace-account-card-wallet-label">{t("shell.account.availableCredits")}</span>
                    <button type="button" disabled={loadingBalance} aria-busy={loadingBalance} onClick={balance === null ? () => void refresh() : onWallet}>
                        <span className="workspace-account-card-wallet-icon">
                            <Coins aria-hidden />
                        </span>
                        <span className="workspace-account-card-copy">
                            <strong className="workspace-account-card-balance">{balance ?? "—"}</strong>
                            <span className="workspace-account-card-meta">{balance === null ? t("shell.account.refreshBalance") : t("shell.account.topup")}</span>
                        </span>
                        {balance === null ? <RefreshCw aria-hidden className={refreshing ? "motion-safe:animate-spin" : undefined} /> : <ChevronRight aria-hidden />}
                    </button>
                </div>
            ) : null}
            <div className="workspace-account-card-storage" aria-busy={query.isPending}>
                <Link to="/assets" onClick={onNavigate} className="workspace-account-card-storage-link">
                    <span className="workspace-account-card-storage-label">
                        <HardDrive aria-hidden="true" />
                        {t("account.wallet.storage")}
                    </span>
                    {query.data ? (
                        <>
                            <strong className="workspace-account-card-storage-value">
                                <span>{meter.usedLabel}</span> / <span>{meter.totalLabel}</span>
                            </strong>
                            <span
                                className="workspace-account-card-storage-track"
                                data-tone={meter.state !== "ok" ? "critical" : meter.tone}
                                role="progressbar"
                                aria-label={t("account.layout.storage.progress")}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={meter.percent}
                                aria-valuetext={t("library.assets.storage.valueText", { used: meter.usedLabel, total: meter.totalLabel })}
                            >
                                <span style={progressFillStyle(meter.percent)} />
                            </span>
                            {status ? <span className="workspace-account-card-storage-status">{status}</span> : null}
                        </>
                    ) : (
                        <span className="workspace-account-card-storage-status" role="status">
                            {query.isError ? t("account.layout.storage.unavailable") : t("account.layout.storage.counting")}
                        </span>
                    )}
                </Link>
                {query.isError && !query.data ? (
                    <Button className="workspace-account-card-storage-retry" size="small" loading={query.isFetching} onClick={() => void query.refetch()}>
                        {t("common.retry")}
                    </Button>
                ) : null}
            </div>
            <nav className="workspace-account-card-actions" aria-label={t("shell.account.actions")}>
                <Link to="/settings?section=profile" onClick={onNavigate}>
                    <Settings aria-hidden />
                    {t("shell.account.settings")}
                </Link>
                {referralAvailable ? (
                    <Link to="/referral" onClick={onNavigate}>
                        <Gift aria-hidden />
                        {t("shell.account.referral")}
                    </Link>
                ) : null}
                {user.role === "admin" ? (
                    <Link to="/admin" onClick={onNavigate}>
                        <ShieldCheck aria-hidden />
                        {t("shell.account.adminConsole")}
                    </Link>
                ) : null}
                <Button danger type="text" icon={<LogOut aria-hidden />} loading={loggingOut} onClick={() => void handleLogout()}>
                    {t("shell.account.logout")}
                </Button>
            </nav>
        </section>
    );
}
