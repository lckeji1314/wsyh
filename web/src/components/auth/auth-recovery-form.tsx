import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { App, Button, Skeleton } from "antd";
import { ArrowLeft, LockKeyhole, Mail, ShieldCheck, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { AuthView } from "@/lib/auth-entry";
import { resetPassword, sendPasswordResetEmailCode, type AuthSettings } from "@/services/api/auth";
import { emptyVerification } from "@/services/api/verification";
import { AuthForm, AuthInput, AuthPassword, validateAuthContact } from "./auth-fields";
import { AuthNotice, AuthTabs, authTabId, authTabPanelId } from "./auth-form-parts";
import { VerificationFields } from "./verification-fields";
import { CaptchaCancelledError, useAuthCaptcha } from "./use-auth-captcha";

type RecoveryMethod = "sms" | "email";

type RecoveryProps = {
    settings: AuthSettings | null;
    settingsFailed?: boolean;
    onReloadSettings?: () => void;
    onViewChange: (view: AuthView) => void;
};

export function AuthRecoveryForm({ settings, settingsFailed, onReloadSettings, onViewChange }: RecoveryProps) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const fieldId = useId();
    const [choice, setChoice] = useState<RecoveryMethod>("sms");
    const [draft, setDraft] = useState({ ...emptyVerification });
    const [password, setPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [countdown, setCountdown] = useState(0);
    const [sentTo, setSentTo] = useState("");
    const [sending, setSending] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const inFlight = useRef(false);
    const sms = settings?.smsPasswordReset;
    const email = settings?.emailEnabled;
    const method = sms && (!email || choice === "sms") ? "sms" : "email";
    const captcha = useAuthCaptcha(settings?.captcha, `password-recovery:${method}`);
    const busy = sending || submitting || captcha.busy;
    const normalizedEmail = draft.email.trim();
    const sent = Boolean(sentTo && sentTo === normalizedEmail);

    useEffect(() => {
        // 切换渠道或设置更新时，不能沿用上一种方式的票据、验证码和新密码。
        setDraft({ ...emptyVerification });
        setPassword("");
        setConfirmPassword("");
    }, [method]);

    useEffect(() => {
        if (!countdown) return;
        const timer = window.setTimeout(() => setCountdown((value) => value - 1), 1000);
        return () => window.clearTimeout(timer);
    }, [countdown]);

    const backToLogin = (
        <div className="auth-form-switch">
            <button type="button" className="auth-form-link has-icon" disabled={busy} onClick={() => onViewChange("login")}>
                <ArrowLeft className="size-3.5" aria-hidden />
                {t("auth.recovery.back")}
            </button>
        </div>
    );

    if (settingsFailed || !settings || (!sms && !email)) {
        return (
            <div className="auth-form">
                {settingsFailed ? (
                    <AuthNotice icon={<TriangleAlert className="size-3.5" aria-hidden />}>
                        <span>
                            {t("errors.requestFailed")}{" "}
                            {onReloadSettings && (
                                <button type="button" className="auth-form-link is-strong" onClick={onReloadSettings}>
                                    {t("common.retry")}
                                </button>
                            )}
                        </span>
                    </AuthNotice>
                ) : !settings ? (
                    <Skeleton active paragraph={{ rows: 3 }} />
                ) : (
                    <AuthNotice icon={<TriangleAlert className="size-3.5" aria-hidden />}>{t("auth.recovery.disabled")}</AuthNotice>
                )}
                {backToLogin}
            </div>
        );
    }

    const sendCode = async () => {
        if (!email || !normalizedEmail || inFlight.current || busy || captcha.blocked || countdown > 0) return;
        inFlight.current = true;
        setSending(true);
        try {
            await captcha.run((proof) => {
                // 取消人机验证不计时。请求发出后，即使回执丢失也可能已投递。
                setCountdown(60);
                setDraft((current) => ({ ...current, emailCode: "" }));
                return sendPasswordResetEmailCode(normalizedEmail, proof);
            });
            setSentTo(normalizedEmail);
            message.success(t("auth.recovery.sent"));
        } catch (error) {
            if (!(error instanceof CaptchaCancelledError)) message.error(error instanceof Error ? error.message : t("auth.recovery.sendFailed"));
        } finally {
            inFlight.current = false;
            setSending(false);
        }
    };

    const submitReset = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (inFlight.current || busy) return;
        if (method === "sms" && !draft.ticket) {
            message.warning(t("auth.login.needCode"));
            return;
        }
        inFlight.current = true;
        setSubmitting(true);
        try {
            await resetPassword(method === "sms" ? { phone: draft.phone, ticket: draft.ticket, smsCode: draft.smsCode, password } : { email: normalizedEmail, emailCode: draft.emailCode, password });
            message.success(t("auth.recovery.success"));
            onViewChange("login");
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("auth.recovery.failed"));
        } finally {
            inFlight.current = false;
            setSubmitting(false);
        }
    };

    return (
        <div className="auth-form-fields">
            {sms && email && (
                <AuthTabs<RecoveryMethod>
                    id={fieldId}
                    label={t("auth.panel.recoveryTitle")}
                    items={[
                        { value: "sms", label: t("auth.verification.smsCode") },
                        { value: "email", label: t("auth.verification.emailCode") },
                    ]}
                    value={method}
                    disabled={busy}
                    onChange={setChoice}
                />
            )}
            <AuthForm key={method} onSubmit={submitReset} className="auth-form">
                <div className="auth-form-fields" {...(sms && email ? { role: "tabpanel", id: authTabPanelId(fieldId), "aria-labelledby": authTabId(fieldId, method) } : {})}>
                    {method === "sms" ? (
                        <VerificationFields method="sms" purpose="password_reset" value={draft} onChange={setDraft} disabled={submitting} captcha={captcha} />
                    ) : (
                        <>
                            <div className="auth-field">
                                <label htmlFor={`${fieldId}-email`}>{t("auth.recovery.email")}</label>
                                <AuthInput
                                    id={`${fieldId}-email`}
                                    name="username"
                                    prefix={<Mail aria-hidden />}
                                    size="large"
                                    type="email"
                                    autoComplete="email"
                                    inputMode="email"
                                    value={draft.email}
                                    onChange={(event) => setDraft({ ...draft, email: event.target.value, emailCode: "" })}
                                    aria-label={t("auth.recovery.email")}
                                    placeholder={t("auth.recovery.emailPlaceholder")}
                                    required
                                    disabled={busy}
                                />
                            </div>
                            <div className="auth-field">
                                <label htmlFor={`${fieldId}-code`}>{t("auth.recovery.code")}</label>
                                <div className="auth-code-row">
                                    <AuthInput
                                        id={`${fieldId}-code`}
                                        prefix={<ShieldCheck aria-hidden />}
                                        size="large"
                                        value={draft.emailCode}
                                        onChange={(event) => setDraft({ ...draft, emailCode: event.target.value.replace(/\D/g, "").slice(0, 6) })}
                                        aria-label={t("auth.recovery.code")}
                                        placeholder={t("auth.recovery.codePlaceholder")}
                                        inputMode="numeric"
                                        autoComplete="one-time-code"
                                        pattern="[0-9]{6}"
                                        required
                                        disabled={busy}
                                    />
                                    <Button
                                        htmlType="button"
                                        size="large"
                                        className="auth-code-button"
                                        data-counting={countdown > 0}
                                        loading={sending}
                                        disabled={busy || countdown > 0 || captcha.blocked}
                                        onClick={(event) => {
                                            if (validateAuthContact(event.currentTarget.closest("form"))) void sendCode();
                                        }}
                                    >
                                        {countdown > 0 ? t("auth.verification.resendIn", { seconds: countdown }) : t(sent ? "auth.recovery.resend" : "auth.recovery.send")}
                                    </Button>
                                </div>
                                {sent && (
                                    <details className="auth-mail-help">
                                        <summary>{t("auth.recovery.mailHelp")}</summary>
                                        {t("auth.recovery.notReceived")}
                                    </details>
                                )}
                            </div>
                        </>
                    )}
                    <div className="auth-field">
                        <label htmlFor={`${fieldId}-password`}>{t("auth.recovery.newPassword")}</label>
                        <AuthPassword
                            id={`${fieldId}-password`}
                            size="large"
                            prefix={<LockKeyhole aria-hidden />}
                            value={password}
                            onChange={(event) => setPassword(event.target.value)}
                            aria-label={t("auth.recovery.newPassword")}
                            placeholder={t("auth.recovery.passwordPlaceholder")}
                            autoComplete="new-password"
                            minLength={8}
                            required
                            disabled={submitting}
                        />
                    </div>
                    <div className="auth-field">
                        <label htmlFor={`${fieldId}-confirm`}>{t("auth.recovery.confirmPassword")}</label>
                        <AuthPassword
                            id={`${fieldId}-confirm`}
                            size="large"
                            prefix={<LockKeyhole aria-hidden />}
                            value={confirmPassword}
                            onChange={(event) => setConfirmPassword(event.target.value)}
                            aria-label={t("auth.recovery.confirmPassword")}
                            placeholder={t("auth.recovery.confirmPlaceholder")}
                            autoComplete="new-password"
                            minLength={8}
                            required
                            disabled={submitting}
                        />
                    </div>
                </div>
                {captcha.widget}
                <Button type="primary" htmlType="submit" size="large" block loading={submitting} disabled={busy}>
                    {t("auth.recovery.submit")}
                </Button>
                {backToLogin}
            </AuthForm>
        </div>
    );
}
