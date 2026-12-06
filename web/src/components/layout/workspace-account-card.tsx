import { ArrowUpRight, ChevronRight, Gift, HardDrive, MessageSquarePlus, RefreshCw, ShieldCheck, Users } from "lucide-react";
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { useSpaceCreditOverview } from "@/hooks/use-space-credit-overview";
import { accountStorageMeter } from "@/lib/account-storage-usage";
import { settingsPath } from "@/lib/settings-navigation";
import { teamCredits, teamIdFromPath } from "@/lib/team-query-keys";
import { useUserStore } from "@/stores/use-user-store";
import { useTeamInvitations } from "./team-invitation-center";
import { UserAvatar } from "./user-avatar";
import { UserGroupAvatarRing, UserGroupBadge } from "./user-group-badge";
import "./workspace-account-card.css";

/** 顶部账户菜单的账户操作与存储用量。 */
export function WorkspaceAccountCard({ onNavigate, onOpenFeedback }: { onNavigate: () => void; onOpenFeedback?: () => void }) {
    const user = useUserStore((state) => state.user);
    const referralAvailable = useUserStore((state) => state.referralAvailable);
    const invitations = useTeamInvitations(user?.id || "", false);
    const pendingInvitationCount = invitations.isError ? 0 : (invitations.data?.length ?? 0);
    const teamsEnabled = useUserStore((state) => state.features.teamsEnabled);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const { t } = useTranslation();
    const { pathname } = useLocation();
    const teamId = teamIdFromPath(pathname);
    const overview = useSpaceCreditOverview();
    const creditData = overview.isError ? undefined : overview.data;
    const teamCredit = teamId ? creditData?.spaces.find((space) => space.teamId === teamId) : undefined;
    const spaceCredit = teamId ? teamCredit : creditData?.personal;
    const spaceName = teamId ? teamCredit?.name || t("shell.account.teamSpace") : t("shell.account.personalSpace");
    const creditSummary =
        overview.isPending && overview.isFetching ? t("shell.account.creditsLoading") : spaceCredit ? t("shell.account.availableBalance", { balance: teamCredits(spaceCredit.availableMicrocredits) }) : t("shell.account.creditsUnavailable");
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
                <span className="workspace-account-card-storage-value">
                    <strong>{query.data ? meter.usedLabel : "—"}</strong>
                    {query.data ? <span className="workspace-account-card-storage-limit"> / {meter.totalLabel}</span> : null}
                </span>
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
                <Link to={settingsPath("profile")} onClick={onNavigate} className="workspace-account-card-profile" title={t("shell.account.profileHome")}>
                    <span>{t("shell.account.profileHome")}</span>
                    <ArrowUpRight aria-hidden />
                </Link>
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
                {onOpenFeedback ? (
                    <button type="button" onClick={onOpenFeedback} aria-haspopup="dialog">
                        <MessageSquarePlus aria-hidden />
                        {t("shell.account.feedback")}
                    </button>
                ) : null}
                {teamsEnabled ? (
                    <Link
                        to="/teams"
                        onClick={onNavigate}
                        className="workspace-account-card-team"
                        aria-label={pendingInvitationCount ? `${t("shell.account.teamCreation")}，${pendingInvitationCount} 个待处理邀请` : undefined}
                        aria-busy={creditsEnabled && overview.isFetching}
                    >
                        <span className="relative shrink-0">
                            <Users aria-hidden />
                            {pendingInvitationCount > 0 ? <span className="absolute -right-1 -top-1 size-2 rounded-full border border-[var(--user-surface)] bg-[var(--status-error)]" aria-hidden /> : null}
                        </span>
                        <span className="workspace-account-card-copy">
                            <strong>{t("shell.account.teamCreation")}</strong>
                            {creditsEnabled ? (
                                <span className="workspace-account-card-team-details">
                                    <span className="workspace-account-card-meta" title={spaceName}>
                                        {spaceName}
                                    </span>
                                    <span className="workspace-account-card-credit" role={!spaceCredit ? "status" : undefined}>
                                        {creditSummary}
                                    </span>
                                </span>
                            ) : null}
                        </span>
                        <ChevronRight aria-hidden />
                    </Link>
                ) : null}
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
            </nav>
        </section>
    );
}
