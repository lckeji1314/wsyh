import { App, Button } from "antd";
import { AlertCircle, CheckCircle2, LoaderCircle, Lock, RefreshCw, Wallet } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { CreditStar } from "@/components/ui/credit-star";
import { AppModal } from "@/components/ui/product/app-modal";
import { formatCredits } from "@/constant/credits";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import { ApiError } from "@/services/api/request";
import { INSUFFICIENT_TOPUP_CREDITS_REASON, SKILL_ALREADY_UNLOCKED_REASON, SKILL_PRICE_CHANGED_REASON, addSkill, getSkill, purchaseSkill, skillPriceMicrocredits, type Skill, type SkillPurchaseResult } from "@/services/api/skills";
import { getWallet, resolveGeneralCreditSources, totalAvailableMicrocredits, type CreditAccount } from "@/services/api/wallet";
import { useAuthDialogStore } from "@/stores/use-auth-dialog-store";
import { useUserStore } from "@/stores/use-user-store";

export type UnlockableSkillSummary = Pick<Skill, "skillId" | "skillName"> & Partial<Pick<Skill, "description" | "isPaid" | "priceMicrocredits" | "isUnlocked" | "isAdded" | "isOwner">>;

type SkillUnlockModalProps = {
    skill: UnlockableSkillSummary | null;
    open?: boolean;
    /** 解锁成功后是否自动加入「我的技能」，默认 true。 */
    autoInstall?: boolean;
    onClose: () => void;
    onUnlocked?: (result: SkillPurchaseResult) => void;
};

function resolveTopupAvailableMicrocredits(account: CreditAccount | null): number {
    if (!account) return 0;
    const sources = resolveGeneralCreditSources(account);
    if (sources.status === "ready") return Math.max(0, sources.topupAvailableMicrocredits);
    if (typeof account.topupAvailableMicrocredits === "number" && Number.isFinite(account.topupAvailableMicrocredits)) {
        return Math.max(0, account.topupAvailableMicrocredits);
    }
    return 0;
}

export function SkillUnlockModal({ skill, open, autoInstall = true, onClose, onUnlocked }: SkillUnlockModalProps) {
    const modalOpen = open ?? Boolean(skill);
    const { message } = App.useApp();
    const openAuth = useAuthDialogStore((state) => state.openDialog);
    const user = useUserStore((state) => state.user);

    const [account, setAccount] = useState<CreditAccount | null>(null);
    const [walletLoading, setWalletLoading] = useState(false);
    const [walletError, setWalletError] = useState("");
    const [currentPrice, setCurrentPrice] = useState(0);
    const [priceLoading, setPriceLoading] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        if (!modalOpen || !skill) return;
        const initial = skillPriceMicrocredits(skill);
        setCurrentPrice(initial);
        if (initial > 0 || !user) return;
        let cancelled = false;
        setPriceLoading(true);
        getSkill(skill.skillId)
            .then((result) => {
                if (!cancelled) setCurrentPrice(skillPriceMicrocredits(result.skill));
            })
            .catch(() => {
                // Keep 0 and let wallet/submit show actionable error.
            })
            .finally(() => {
                if (!cancelled) setPriceLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [modalOpen, skill, user]);

    const loadWallet = useCallback(async () => {
        if (!user) {
            setAccount(null);
            setWalletError("");
            return;
        }
        setWalletLoading(true);
        setWalletError("");
        try {
            const summary = await getWallet(1, 1, "all");
            setAccount(summary.account);
        } catch (cause) {
            setWalletError(cause instanceof Error ? cause.message : "钱包余额读取失败");
        } finally {
            setWalletLoading(false);
        }
    }, [user]);

    useEffect(() => {
        if (!modalOpen || !skill) return;
        void loadWallet();
    }, [loadWallet, modalOpen, skill]);

    useEffect(() => {
        if (!modalOpen || typeof window === "undefined") return;
        const handleWalletUpdated = () => {
            void loadWallet();
        };
        window.addEventListener("wallet:updated", handleWalletUpdated);
        return () => window.removeEventListener("wallet:updated", handleWalletUpdated);
    }, [loadWallet, modalOpen]);

    const topupAvailable = resolveTopupAvailableMicrocredits(account);
    const totalAvailable = totalAvailableMicrocredits(account);
    const nonPurchasableCredits = Math.max(0, totalAvailable - topupAvailable);
    const sufficient = currentPrice > 0 && topupAvailable >= currentPrice;
    const remaining = topupAvailable - currentPrice;
    const shortfall = Math.max(0, currentPrice - topupAvailable);

    const handleConfirm = async () => {
        if (!skill || submitting) return;
        if (!user) {
            openAuth("login");
            return;
        }
        if (!sufficient) {
            openWorkspaceWallet({ tab: "topup", category: "credits" });
            return;
        }
        setSubmitting(true);
        try {
            const result = await purchaseSkill(skill.skillId, {
                expectedPriceMicrocredits: currentPrice,
                autoInstall,
            });
            if (result.account) setAccount(result.account);
            message.success(result.alreadyUnlocked ? (autoInstall ? `已拥有「${skill.skillName}」权益，已安装到我的技能` : `你已拥有「${skill.skillName}」永久权益`) : autoInstall ? `已解锁并加入「${skill.skillName}」` : `已解锁「${skill.skillName}」`);
            onUnlocked?.(result);
            onClose();
        } catch (cause) {
            if (cause instanceof ApiError && cause.reason === SKILL_PRICE_CHANGED_REASON) {
                try {
                    const fresh = await getSkill(skill.skillId);
                    setCurrentPrice(skillPriceMicrocredits(fresh.skill));
                } catch {
                    // Ignore refresh failure and still notify the user.
                }
                message.warning("技能解锁价格已更新，请核对最新价格后重新确认");
                return;
            }
            if (cause instanceof ApiError && cause.reason === SKILL_ALREADY_UNLOCKED_REASON) {
                try {
                    const fresh = autoInstall ? await addSkill(skill.skillId) : await getSkill(skill.skillId);
                    message.success(autoInstall ? `已拥有「${skill.skillName}」权益，已免费安装` : `你已解锁「${skill.skillName}」`);
                    onUnlocked?.({ skill: fresh.skill, alreadyUnlocked: true });
                    onClose();
                    return;
                } catch {
                    // Fall through to standard message.
                }
            }
            if (cause instanceof ApiError && cause.reason === INSUFFICIENT_TOPUP_CREDITS_REASON) {
                void loadWallet();
            }
            message.error(cause instanceof Error ? cause.message : "技能解锁失败，请稍后重试");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <AppModal
            open={modalOpen && Boolean(skill)}
            width="min(460px, calc(100vw - 32px))"
            centered
            destroyOnHidden
            mask={{ closable: !submitting }}
            closable={!submitting}
            onCancel={onClose}
            className="library-modal skill-unlock-modal"
            title={
                <div className="flex items-center gap-2.5 pr-6">
                    <span className="grid size-8 shrink-0 place-items-center rounded-[var(--r-md)] border border-[var(--user-border)] bg-[var(--user-surface-muted)] text-[var(--user-studio-accent)]">
                        <Lock className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 truncate text-[16px] font-semibold tracking-[-0.015em] text-[var(--user-ink)]">{skill ? `解锁「${skill.skillName}」` : "解锁精品技能"}</span>
                </div>
            }
            footer={
                <div className="flex items-center justify-end gap-2 pt-1">
                    <Button disabled={submitting} onClick={onClose}>
                        取消
                    </Button>
                    {!user ? (
                        <Button type="primary" onClick={() => openAuth("login")}>
                            登录后解锁
                        </Button>
                    ) : walletError ? (
                        <Button icon={<RefreshCw className="size-3.5" />} onClick={() => void loadWallet()}>
                            重新读取余额
                        </Button>
                    ) : !walletLoading && !priceLoading && currentPrice > 0 && !sufficient ? (
                        <Button type="primary" icon={<Wallet className="size-3.5" />} onClick={() => openWorkspaceWallet({ tab: "topup", category: "credits" })}>
                            前往充值
                        </Button>
                    ) : (
                        <Button type="primary" loading={submitting} disabled={walletLoading || priceLoading || currentPrice <= 0} onClick={() => void handleConfirm()}>
                            {autoInstall ? "确认解锁并安装" : "确认解锁"}
                        </Button>
                    )}
                </div>
            }
        >
            {skill ? (
                <div className="flex flex-col gap-4 pt-1 text-[var(--user-ink)]">
                    <div className="flex items-center gap-2 text-[13px] text-[var(--user-ink-muted)]">
                        <CheckCircle2 className="size-4 shrink-0 text-[var(--user-ink-muted)]" aria-hidden="true" />
                        <span>一次购买，永久使用，后续更新免费。</span>
                    </div>

                    <div className="rounded-[var(--r-lg)] border border-[var(--user-border)] bg-[var(--user-surface-muted)] px-4 py-3.5">
                        <dl className="m-0 flex flex-col gap-2.5 text-[13.5px]">
                            <div className="flex items-center justify-between gap-3">
                                <dt className="text-[var(--user-ink-muted)]">解锁价格</dt>
                                <dd className="m-0 inline-flex items-center gap-1.5 font-semibold tabular-nums text-[var(--user-ink)]">
                                    <CreditStar className="size-3.5 text-[var(--user-studio-accent)]" aria-hidden="true" />
                                    {priceLoading ? "读取中…" : `${formatCredits(currentPrice, 2)} 积分`}
                                </dd>
                            </div>

                            <div className="flex flex-col gap-1">
                                <div className="flex items-center justify-between gap-3">
                                    <dt className="text-[var(--user-ink-muted)]">实付可用余额</dt>
                                    <dd className="m-0 font-medium tabular-nums text-[var(--user-ink)]">
                                        {!user ? (
                                            <span className="text-[var(--user-ink-soft)]">请先登录</span>
                                        ) : walletLoading ? (
                                            <span className="inline-flex items-center gap-1.5 text-[var(--user-ink-soft)]">
                                                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                                                读取中…
                                            </span>
                                        ) : walletError ? (
                                            <span className="text-[var(--status-error)]">读取失败</span>
                                        ) : (
                                            `${formatCredits(topupAvailable, 2)} 积分`
                                        )}
                                    </dd>
                                </div>
                                {user && !walletLoading && !walletError && nonPurchasableCredits > 0 ? (
                                    <p className="m-0 text-[12px] leading-5 text-[var(--user-ink-soft)]">仅支持实付充值积分购买；账户另有 {formatCredits(nonPurchasableCredits, 2)} 签到、赠送或专项积分不可用于解锁。</p>
                                ) : null}
                            </div>

                            <div className="h-px bg-[var(--user-border)]" aria-hidden="true" />

                            {user && !walletLoading && !walletError && currentPrice > 0 ? (
                                sufficient ? (
                                    <div className="flex items-center justify-between gap-3">
                                        <dt className="text-[var(--user-ink-muted)]">购买后剩余</dt>
                                        <dd className="m-0 font-semibold tabular-nums text-[var(--user-ink)]">{formatCredits(remaining, 2)} 积分</dd>
                                    </div>
                                ) : (
                                    <div className="flex items-start gap-2 rounded-[var(--r-md)] border border-[var(--user-border)] bg-[var(--user-surface)] px-3 py-2 text-[12.5px] leading-5 text-[var(--user-ink)]">
                                        <AlertCircle className="mt-0.5 size-4 shrink-0 text-[var(--user-studio-accent)]" aria-hidden="true" />
                                        <div className="min-w-0 flex-1">
                                            实付充值积分不足，还差 <strong className="font-semibold tabular-nums">{formatCredits(shortfall, 2)} 积分</strong>。 充值完成后本窗口会自动刷新余额。
                                        </div>
                                    </div>
                                )
                            ) : walletError ? (
                                <p className="m-0 text-[12.5px] text-[var(--status-error)]">{walletError}</p>
                            ) : null}
                        </dl>
                    </div>

                    <p className="m-0 text-[12px] leading-5 text-[var(--user-ink-soft)]">使用技能产生的模型调用费用另计；卸载后重新安装不会重复扣费。</p>
                </div>
            ) : null}
        </AppModal>
    );
}
