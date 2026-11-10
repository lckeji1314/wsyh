import { Button } from "antd";
import { ArrowUpRight, Gift, HardDrive, LogOut, Settings, ShieldCheck } from "lucide-react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { useWorkspaceLogout } from "@/hooks/use-workspace-logout";
import { accountStorageMeter } from "@/lib/account-storage-usage";
import { progressFillStyle } from "@/lib/progress-fill";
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

    return (
        <section className="workspace-account-card" aria-label={t("shell.account.region")}>
            <header className="workspace-account-card-identity">
                <UserGroupAvatarRing>
                    <UserAvatar user={user} className="workspace-account-card-avatar" />
                </UserGroupAvatarRing>
                <div>
                    <strong className="workspace-account-card-name">
                        <span>{user.displayName || user.username}</span>
                        <UserGroupBadge />
                    </strong>
                    <span>@{user.username}</span>
                </div>
                <em>{user.role === "admin" ? t("shell.account.admin") : t("shell.account.creator")}</em>
            </header>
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
                    <Settings />
                    <span>{t("shell.account.settings")}</span>
                    <ArrowUpRight />
                </Link>
                {referralAvailable ? (
                    <Link to="/referral" onClick={onNavigate}>
                        <Gift />
                        <span>{t("shell.account.referral")}</span>
                        <ArrowUpRight />
                    </Link>
                ) : null}
                {user.role === "admin" ? (
                    <Link to="/admin" onClick={onNavigate}>
                        <ShieldCheck />
                        <span>{t("shell.account.adminConsole")}</span>
                        <ArrowUpRight />
                    </Link>
                ) : null}
                <Button danger type="text" icon={<LogOut />} loading={loggingOut} onClick={() => void handleLogout()}>
                    {t("shell.account.logout")}
                </Button>
            </nav>
        </section>
    );
}
