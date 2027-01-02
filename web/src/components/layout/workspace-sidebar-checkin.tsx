import { App, Tooltip } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";

import { RollingCreditText } from "@/components/rolling-credit-text";
import { CreditStar } from "@/components/ui/credit-star";
import { useSpaceCreditOverview } from "@/hooks/use-space-credit-overview";
import { useWalletBalance, walletBalanceQueryKey, type WalletSnapshot } from "@/hooks/use-wallet-balance";
import { currentLocale } from "@/i18n";
import { shouldShowSidebarCheckin } from "@/lib/sidebar-checkin";
import { teamIdFromPath } from "@/lib/team-query-keys";
import { cn } from "@/lib/utils";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import { ApiError } from "@/services/api/request";
import { checkinCredits, totalAvailableMicrocredits, type CreditAccount } from "@/services/api/wallet";
import { useUserStore } from "@/stores/use-user-store";
import { preloadWorkspaceWalletModal } from "./app-top-nav";

function formatBalance(microcredits: number | null | undefined, maximumFractionDigits = 6) {
    return microcredits == null ? "—" : (microcredits / 1_000_000).toLocaleString(currentLocale(), { maximumFractionDigits });
}

/** 侧栏与移动顶栏共享余额来源。团队只读当前成员的空间额度，不能回退到个人钱包。 */
export function useWorkspaceCredits() {
    const { t } = useTranslation();
    const { pathname } = useLocation();
    const teamId = teamIdFromPath(pathname);
    const userId = useUserStore((state) => state.user?.id);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const { availableMicrocredits, policy } = useWalletBalance(userId, creditsEnabled && !teamId);
    const overview = useSpaceCreditOverview();
    const data = overview.isError ? undefined : overview.data;
    const scopedCredit = data?.spaces.find((space) => space.teamId === teamId);
    const microcredits = teamId ? scopedCredit?.availableMicrocredits : availableMicrocredits;
    const balance = formatBalance(microcredits, 2);
    const exactBalance = formatBalance(microcredits);
    const creditLabel = t(teamId ? "create.shell.openTeamWallet" : "shell.openWallet", { balance: exactBalance });
    return { teamId, userId, creditsEnabled, balance, exactBalance, creditLabel, policy };
}

export function WorkspaceSidebarCheckin({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const { teamId, userId, creditsEnabled, balance, exactBalance, creditLabel, policy } = useWorkspaceCredits();
    const pending = useRef(false);
    const [claiming, setClaiming] = useState(false);
    if (!userId || !creditsEnabled) return null;

    const canClaim = !teamId && policy?.checkedInToday === false && shouldShowSidebarCheckin({ creditsEnabled, ...policy });
    const amount = formatBalance(policy?.checkinBonusMicrocredits);
    const claimLabel = t("account.layout.checkin.claimToday", { amount });
    const summary = t("account.layout.checkin.summary", { title: t("account.layout.checkin.title"), amount });
    const action = teamId ? "team" : !policy ? "loading" : canClaim ? "claim" : "topup";

    const preloadWallet = () => {
        if (!teamId) void preloadWorkspaceWalletModal();
    };
    const openWallet = () => {
        onNavigate?.();
        openWorkspaceWallet();
    };

    // 先采用真实签到回执，再通过共享事件刷新各处余额。并发返回的较新账本不可被旧回执覆盖。
    const markClaimed = (receipt?: CreditAccount) => {
        queryClient.setQueryData<WalletSnapshot>(walletBalanceQueryKey(userId), (current) => {
            if (!current?.policy || current.account?.userId !== userId) return current;
            const account = receipt && receipt.version >= current.account.version ? receipt : current.account;
            return { account, availableMicrocredits: totalAvailableMicrocredits(account), policy: { ...current.policy, checkedInToday: true } };
        });
    };

    const claim = async () => {
        if (!canClaim || pending.current || useUserStore.getState().user?.id !== userId) return;
        pending.current = true;
        setClaiming(true);
        try {
            const { account, granted } = await checkinCredits();
            if (useUserStore.getState().user?.id !== userId) return;
            if (!granted || account?.userId !== userId) throw new Error(t("account.layout.checkin.failed"));
            markClaimed(account);
            message.success(t("account.layout.checkin.success"));
        } catch (error) {
            if (useUserStore.getState().user?.id !== userId) return;
            if (error instanceof ApiError && error.status === 409) markClaimed();
            else message.error(error instanceof Error ? error.message : t("account.layout.checkin.failed"));
        } finally {
            pending.current = false;
            setClaiming(false);
            if (useUserStore.getState().user?.id === userId) window.dispatchEvent(new CustomEvent("wallet:updated"));
        }
    };

    if (collapsed) {
        const label = canClaim ? `${t("shell.account.availableBalance", { balance: exactBalance })} · ${claimLabel}` : creditLabel;
        return (
            <Tooltip title={label} placement="right" trigger={["hover", "focus"]}>
                <button
                    type="button"
                    className={cn("app-workspace-sidebar-checkin is-collapsed", canClaim && "has-bonus")}
                    aria-label={label}
                    aria-busy={claiming}
                    aria-haspopup={teamId || canClaim ? undefined : "dialog"}
                    disabled={claiming}
                    onPointerEnter={canClaim ? undefined : preloadWallet}
                    onFocus={canClaim ? undefined : preloadWallet}
                    onClick={canClaim ? () => void claim() : openWallet}
                >
                    {claiming ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> : <CreditStar className="app-workspace-credit-icon" />}
                </button>
            </Tooltip>
        );
    }

    return (
        <aside className="app-workspace-sidebar-checkin" data-action={action} aria-label={t("shell.credits")}>
            <button type="button" className="app-workspace-sidebar-checkin-balance" aria-haspopup={teamId ? undefined : "dialog"} aria-label={creditLabel} title={creditLabel} onPointerEnter={preloadWallet} onFocus={preloadWallet} onClick={openWallet}>
                <CreditStar className="app-workspace-credit-icon" />
                <strong>
                    <RollingCreditText text={balance} />
                </strong>
                {teamId && <ChevronRight className="size-3.5 shrink-0" aria-hidden />}
            </button>
            {canClaim ? (
                <button type="button" className={cn("app-workspace-sidebar-checkin-claim", claiming && "is-loading")} disabled={claiming} aria-busy={claiming} title={summary} aria-label={claimLabel} onClick={() => void claim()}>
                    {claiming ? t("account.layout.checkin.claiming") : t("account.layout.checkin.shortClaim", { amount })}
                </button>
            ) : action === "topup" ? (
                <button type="button" className="app-workspace-sidebar-checkin-topup" aria-haspopup="dialog" onPointerEnter={preloadWallet} onFocus={preloadWallet} onClick={openWallet}>
                    {t("account.wallet.topupShort")}
                    <ChevronRight className="size-3.5 shrink-0" aria-hidden />
                </button>
            ) : null}
        </aside>
    );
}
