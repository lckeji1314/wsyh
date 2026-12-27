import { Button, Popover, Spin } from "antd";
import { Switch } from "@/components/ui/base/switch";
import { ArrowUpRight, LogOut, Moon, Sun, Users } from "lucide-react";
import { CreditStar } from "@/components/ui/credit-star";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { AuthLoginLink } from "@/components/auth/auth-login-link";
import { AppChangelogButton } from "@/components/layout/app-changelog-modal";
import { AppModal } from "@/components/ui/product/app-modal";
import { useWorkspaceLogout } from "@/hooks/use-workspace-logout";
import { useUserFeedbackEnabled } from "@/lib/plugins/builtin/user-feedback";
import { WorkspaceAccountCard } from "./workspace-account-card";
import { UserAvatar } from "./user-avatar";
import { UserGroupAvatarRing } from "./user-group-badge";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { openSpaceDirectory } from "./team-space-directory";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";

const FeedbackModal = lazy(() => import("@/components/feedback/feedback-modal").then((module) => ({ default: module.FeedbackModal })));

/** 顶部账户菜单包含账户卡片、版本和主题偏好。 */
export function WorkspaceAccountMenu({ showSpaceCredits = false, showWallet = false }: { showSpaceCredits?: boolean; showWallet?: boolean }) {
    const theme = useThemeStore((state) => state.theme);
    const setTheme = useThemeStore((state) => state.setTheme);
    const user = useUserStore((state) => state.user);
    const hydrated = useUserStore((state) => state.hydrated);
    const feedbackEnabled = useUserFeedbackEnabled();
    const { handleLogout, loggingOut } = useWorkspaceLogout();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const openedByKeyboard = useRef(false);
    const menuId = useId();
    const [menuOpen, setMenuOpen] = useState(false);
    const [feedback, setFeedback] = useState<{ userId: string; open: boolean } | null>(null);
    const { t } = useTranslation();
    const currentFeedback = feedback?.userId === user?.id ? feedback : null;
    const closeFeedback = () => setFeedback((current) => (current && current.userId === user?.id ? { ...current, open: false } : current));
    useEffect(() => {
        setMenuOpen(false);
        setFeedback(null);
    }, [hydrated, user?.id, feedbackEnabled]);
    if (!hydrated) {
        return <span className="size-9 animate-pulse rounded-[var(--r-md)] bg-foreground/[.06]" aria-hidden />;
    }

    return user ? (
        <>
            <Popover
                trigger="click"
                placement="bottomRight"
                align={{ overflow: { shiftX: true, shiftY: true } }}
                arrow={false}
                rootClassName="workspace-account-popover"
                open={menuOpen}
                onOpenChange={setMenuOpen}
                afterOpenChange={(open) => {
                    if (open && openedByKeyboard.current) {
                        contentRef.current?.querySelector<HTMLElement>("a, button:not(:disabled)")?.focus({ preventScroll: true });
                    }
                    openedByKeyboard.current = false;
                }}
                content={
                    <div
                        ref={contentRef}
                        id={menuId}
                        role="dialog"
                        aria-label={t("shell.accountMenu")}
                        className="workspace-topbar-account-menu"
                        onKeyDown={(event) => {
                            if (event.key !== "Escape" || event.defaultPrevented) return;
                            // 日志弹窗通过 Portal 挂载，Escape 留给其自身处理。
                            if (!event.currentTarget.contains(event.target as Node)) return;
                            event.stopPropagation();
                            setMenuOpen(false);
                            triggerRef.current?.focus({ preventScroll: true });
                        }}
                    >
                        <WorkspaceAccountCard
                            onNavigate={() => setMenuOpen(false)}
                            onOpenFeedback={
                                feedbackEnabled
                                    ? () => {
                                          setMenuOpen(false);
                                          setFeedback({ userId: user.id, open: true });
                                      }
                                    : undefined
                            }
                        />

                        <div className="workspace-topbar-account-section">
                            {showWallet ? (
                                <button
                                    type="button"
                                    className="workspace-account-menu-row"
                                    onClick={() => {
                                        setMenuOpen(false);
                                        openWorkspaceWallet();
                                    }}
                                >
                                    <CreditStar />
                                    <span className="workspace-account-menu-label">{t("nav.tools.wallet")}</span>
                                </button>
                            ) : null}
                            {showSpaceCredits ? (
                                <button
                                    type="button"
                                    className="workspace-account-menu-row"
                                    onClick={() => {
                                        setMenuOpen(false);
                                        openSpaceDirectory();
                                    }}
                                >
                                    <Users aria-hidden />
                                    <span className="workspace-account-menu-label">查看各空间额度</span>
                                </button>
                            ) : null}
                            <AppChangelogButton className="workspace-account-menu-row" showLabel showVersion versionClassName="workspace-account-menu-version" />
                            <label className="workspace-account-menu-row workspace-topbar-account-theme">
                                {theme === "dark" ? <Moon aria-hidden /> : <Sun aria-hidden />}
                                <span className="workspace-account-menu-label">{t("shell.darkMode")}</span>
                                <Switch size="sm" checked={theme === "dark"} onChange={(checked) => setTheme(checked ? "dark" : "light")} aria-label={t("shell.darkMode")} />
                            </label>
                        </div>
                        <div className="workspace-account-menu-signout">
                            <Button type="text" className="workspace-account-menu-row workspace-account-menu-logout" icon={<LogOut aria-hidden />} loading={loggingOut} onClick={() => void handleLogout()}>
                                {t("shell.account.logout")}
                            </Button>
                        </div>
                    </div>
                }
            >
                <button
                    ref={triggerRef}
                    type="button"
                    className="app-workspace-topbar-icon-button app-workspace-account-trigger"
                    aria-label={t("shell.accountMenu")}
                    aria-expanded={menuOpen}
                    aria-haspopup="dialog"
                    aria-controls={menuOpen ? menuId : undefined}
                    title={user.displayName || user.username}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") openedByKeyboard.current = true;
                        if (event.key === "ArrowDown") {
                            event.preventDefault();
                            if (menuOpen) contentRef.current?.querySelector<HTMLElement>("a, button:not(:disabled)")?.focus({ preventScroll: true });
                            else {
                                openedByKeyboard.current = true;
                                setMenuOpen(true);
                            }
                        }
                        if (event.key === "Escape" && menuOpen) {
                            event.preventDefault();
                            setMenuOpen(false);
                        }
                    }}
                >
                    <UserGroupAvatarRing>
                        <UserAvatar user={user} className="size-7 text-[12px] [&>img]:rounded-full" />
                    </UserGroupAvatarRing>
                </button>
            </Popover>
            {feedbackEnabled && currentFeedback ? (
                <Suspense
                    fallback={
                        <AppModal open={currentFeedback.open} title={t("shell.account.feedback")} footer={null} onCancel={closeFeedback}>
                            <div className="py-6 text-center" role="status" aria-label={t("common.loading")}>
                                <Spin />
                            </div>
                        </AppModal>
                    }
                >
                    <FeedbackModal key={user.id} open={currentFeedback.open} initialTab="submit" onClose={closeFeedback} />
                </Suspense>
            ) : null}
        </>
    ) : (
        <AuthLoginLink className="app-workspace-topbar-login-pill" aria-label={t("shell.login")} title={t("shell.login")}>
            <span>{t("shell.login")}</span>
            <ArrowUpRight aria-hidden="true" />
        </AuthLoginLink>
    );
}
