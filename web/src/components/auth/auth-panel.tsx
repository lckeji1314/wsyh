import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { BrandLogoFrame } from "@/components/brand/brand-logo";
import { useAuthSettings } from "@/hooks/use-auth-entry";
import type { AuthCallback, AuthView } from "@/lib/auth-entry";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { AuthLoginForm } from "./auth-login-form";
import { AuthRegisterForm } from "./auth-register-form";
import { AuthRecoveryForm } from "./auth-recovery-form";
import { AuthTOTPForm } from "./auth-totp-form";
import { WechatRegistrationForm } from "./wechat-registration-form";
import "./auth-panel.css";

export type AuthPanelProps = {
    view: AuthView;
    callback: AuthCallback | null;
    onViewChange: (view: AuthView) => void;
    next: string;
    onAuthenticated: () => void;
    onTOTPLock: (locked: boolean) => void;
};

export function AuthPanel({ view, callback, onViewChange, next, onAuthenticated, onTOTPLock }: AuthPanelProps) {
    const { t } = useTranslation();
    const titleId = useId();
    const headerRef = useRef<HTMLElement>(null);
    const brand = useAppearanceStore((state) => state.appearance.brandName) || t("auth.register.platform");
    const { settings, failed, reload } = useAuthSettings();
    const [awaitingTOTP, setAwaitingTOTP] = useState(false);
    const step = awaitingTOTP ? "totp" : (callback ?? view);
    // 提示读屏用户当前步骤，避免打开弹窗时直接聚焦关闭按钮或唤起手机键盘。
    useEffect(() => {
        const header = headerRef.current;
        if (!header) return;
        header.closest(".ant-modal-container")?.scrollTo?.(0, 0);
        if (!header.parentElement?.contains(document.activeElement)) header.focus({ preventScroll: true });
    }, [step]);

    const titles = {
        login: t("auth.panel.loginTitle", { brand }),
        register: t("auth.panel.registerTitle", { brand }),
        recovery: t("auth.panel.recoveryTitle"),
        totp: t("auth.totp.title"),
        wechat: t("auth.wechat.completeTitle"),
    };
    const cancelTOTP = () => {
        setAwaitingTOTP(false);
        onViewChange("login");
    };
    const formProps = { settings, settingsFailed: failed, onReloadSettings: () => void reload(), next, onAuthenticated, onViewChange, onTOTP: () => setAwaitingTOTP(true) };

    return (
        <section className="auth-panel" data-step={step} aria-labelledby={titleId}>
            <header ref={headerRef} tabIndex={-1} className="auth-panel-header" aria-labelledby={titleId}>
                <BrandLogoFrame className="auth-panel-logo" logoClassName="auth-panel-logo-image" alt="" />
                <h2 id={titleId} className="auth-panel-title">
                    {titles[step]}
                </h2>
                {step === "login" && <p className="auth-panel-description">{t("auth.panel.tagline", { brand })}</p>}
                {step === "recovery" && <p className="auth-panel-description">{t("auth.panel.recoveryDescription")}</p>}
            </header>
            <div key={step} className="auth-panel-body">
                {step === "totp" && <AuthTOTPForm onAuthenticated={onAuthenticated} onCancel={cancelTOTP} onLock={onTOTPLock} />}
                {step === "wechat" && <WechatRegistrationForm settings={settings} settingsFailed={failed} onReloadSettings={formProps.onReloadSettings} next={next} />}
                {step === "recovery" && <AuthRecoveryForm settings={settings} settingsFailed={failed} onReloadSettings={formProps.onReloadSettings} onViewChange={onViewChange} />}
                {step === "register" && <AuthRegisterForm {...formProps} />}
                {step === "login" && <AuthLoginForm {...formProps} />}
            </div>
        </section>
    );
}
