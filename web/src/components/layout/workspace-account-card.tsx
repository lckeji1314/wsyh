import { Button } from "antd";
import { ChevronRight, Gift, HardDrive, LogOut, RefreshCw, Settings, ShieldCheck } from "lucide-react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { useWorkspaceLogout } from "@/hooks/use-workspace-logout";
import { accountStorageMeter } from "@/lib/account-storage-usage";
import { useUserStore } from "@/stores/use-user-store";
import { UserAvatar } from "./user-avatar";
import { UserGroupAvatarRing, UserGroupBadge } from "./user-group-badge";
import "./workspace-account-card.css";

/** 顶部账户菜单的账户操作与存储用量。 */
export function WorkspaceAccountCard({ onNavigate }: { onNavigate: () => void }) {
    const user = useUserStore((state) => state.user);
    const referralAvailable = useUserStore((state) => state.referralAvailable);
    const { handleLogout, loggingOut } = useWorkspaceLogout();
    const { t } = useTranslation();
    const query = useAccountFileStorageUsage(Boolean(user));
    const meter = accountStorageMeter(query.data);
    const status = meter.state === "read_only" ? t("account.layout.storage.readOnly") : meter.state === "grace" ? t("account.layout.storage.over") : meter.full ? t("account.layout.storage.full") : "";
    if (!user) return null;
    const name = user.displayName || user.username;
    const accountLabel = user.email || `@${user.username}`;
    const storageContent = (
        <>
            <span className="workspace-account-card-storage-icon">
                <HardDrive aria-hidden />
            </span>
            <span className="workspace-account-card-copy">
                <strong className="workspace-account-card-storage-value">{query.data ? `${meter.usedLabel} / ${meter.totalLabel}` : "—"}</strong>
                <span className="workspace-account-card-meta" role={!query.data ? "status" : undefined}>
                    {query.data ? status || t("account.layout.storage.manage") : query.isError ? t("account.layout.storage.unavailable") : t("account.layout.storage.counting")}
                </span>
            </span>
            {query.isError && !query.data ? <RefreshCw aria-hidden className={query.isFetching ? "motion-safe:animate-spin" : undefined} /> : <ChevronRight aria-hidden />}
        </>
    );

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
            <div className="workspace-account-card-storage" aria-busy={query.isFetching}>
                <span className="workspace-account-card-storage-label">{t("account.wallet.storage")}</span>
                {query.data ? (
                    <Link to="/assets" onClick={onNavigate} className="workspace-account-card-storage-link">
                        {storageContent}
                    </Link>
                ) : (
                    <button type="button" className="workspace-account-card-storage-link" disabled={query.isFetching} aria-label={t("account.layout.storage.retryLabel")} onClick={() => void query.refetch()}>
                        {storageContent}
                    </button>
                )}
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
