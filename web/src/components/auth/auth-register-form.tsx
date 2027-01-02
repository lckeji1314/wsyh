import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { App, Button, Skeleton } from "antd";
import { Info, LockKeyhole, Mail, Ticket, TriangleAlert, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";

import { REFERRAL_CODE_LENGTH, clearReferralCode, formatReferralCodeInput, isValidReferralCode, readReferralCode } from "@/lib/auth-entry";
import { register, type AuthSettings } from "@/services/api/auth";
import { ApiError } from "@/services/api/request";
import { emptyVerification, registrationVerificationRequired, verificationMethods, type VerificationMethod } from "@/services/api/verification";
import { AuthForm, AuthInput, AuthPassword } from "./auth-fields";
import { AuthAgreement, AuthNotice, AuthSwitchPrompt, AuthTabs, authTabId, authTabPanelId, useAuthAgreement } from "./auth-form-parts";
import type { AuthFormProps } from "./auth-login-form";
import { restoreLoginSession } from "./restore-login-session";
import { CaptchaCancelledError, useAuthCaptcha } from "./use-auth-captcha";
import { VerificationFields } from "./verification-fields";

type RegistrationMethod = "username" | VerificationMethod;

function registrationMethods(settings: AuthSettings): RegistrationMethod[] {
    if (settings.firstUser) return ["username"];
    if (settings.smsAndEmailRegistration || registrationVerificationRequired(settings)) return verificationMethods(settings, "register");
    // 免验证码注册时，仍允许按站点策略选择验证手机号。
    return settings.smsRegistration ? ["username", "sms"] : ["username"];
}

export function AuthRegisterForm({ settings, settingsFailed, onReloadSettings, onAuthenticated, onTOTP, onViewChange }: AuthFormProps) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const fieldId = useId();
    const [chosenMethod, setChosenMethod] = useState<RegistrationMethod | null>(null);
    const [username, setUsername] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [verification, setVerification] = useState({ ...emptyVerification });
    const [referralCode, setReferralCode] = useState(readReferralCode);
    const [agreementAccepted, setAgreementAccepted] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [retryCountdown, setRetryCountdown] = useState(0);
    const [createdAccount, setCreatedAccount] = useState<{ userId: string; successText: string } | null>(null);
    const submissionRef = useRef(false);
    const recoveryNoticeRef = useRef<HTMLSpanElement>(null);
    const agreement = useAuthAgreement(settings);
    const methods = settings && (settings.firstUser || settings.registrationEnabled) ? registrationMethods(settings) : [];
    const method = chosenMethod && methods.includes(chosenMethod) ? chosenMethod : methods[0];
    const captcha = useAuthCaptcha(settings?.captcha, `register:${method}`);
    const busy = submitting || captcha.busy;
    const normalizedReferralCode = formatReferralCodeInput(referralCode);
    const referralCodeInvalid = Boolean(normalizedReferralCode && !isValidReferralCode(normalizedReferralCode));

    useEffect(() => {
        setVerification({ ...emptyVerification });
        setAgreementAccepted(false);
    }, [method]);

    useEffect(() => {
        if (!retryCountdown) return;
        const timer = window.setTimeout(() => setRetryCountdown((seconds) => seconds - 1), 1000);
        return () => window.clearTimeout(timer);
    }, [retryCountdown]);

    useEffect(() => {
        if (createdAccount) recoveryNoticeRef.current?.focus();
    }, [createdAccount]);

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (submissionRef.current || busy || retryCountdown > 0) return;
        let account = createdAccount;
        submissionRef.current = true;
        setSubmitting(true);
        try {
            if (!account) {
                if (!settings || settingsFailed || !method || captcha.blocked) return;
                if (!agreementAccepted) {
                    message.warning(t("auth.register.agreeFirst", { title: agreement.title }));
                    return;
                }
                if (password !== confirmPassword) throw new Error(t("auth.register.mismatch"));
                if (method !== "username" && (!verification.ticket || (method !== "email" && verification.smsCode.length !== 6) || (method !== "sms" && verification.emailCode.length !== 6))) {
                    throw new Error(t("auth.register.needCode"));
                }
                const contactEmail = method === "email" || method === "sms_email" ? verification.email : email.trim();
                if (!settings.firstUser && settings.emailRequired && !contactEmail) throw new Error(t("auth.login.emailRequired"));
                const result = await captcha.run((proof) =>
                    register({
                        username: username.trim(),
                        password,
                        ...(method !== "username" ? verification : {}),
                        email: contactEmail,
                        acceptedTerms: agreementAccepted,
                        ...(normalizedReferralCode ? { referralCode: normalizedReferralCode } : {}),
                        ...proof,
                    }),
                );
                clearReferralCode();
                if (!settings.firstUser) window.sessionStorage.setItem("yingce:model-setup-guide", "1");
                if ("totp" in result) return onTOTP();
                // 注册请求已经成功。恢复会话失败时，只重试核对本次创建的账号。
                account = { userId: result.user.id, successText: t(settings.firstUser ? "auth.register.adminCreated" : "auth.register.success") };
                setCreatedAccount(account);
            }
            await restoreLoginSession(account.userId);
            message.success(account.successText);
            onAuthenticated();
        } catch (error) {
            if (error instanceof CaptchaCancelledError) return;
            if (!account && error instanceof ApiError && error.status === 429) setRetryCountdown(Math.max(1, Math.ceil((error.retryAfterMs ?? 60000) / 1000)));
            message.error(error instanceof Error ? error.message : t(account ? "auth.login.sessionUnavailable" : "auth.register.failed"));
        } finally {
            submissionRef.current = false;
            setSubmitting(false);
        }
    };

    const backToLogin = <AuthSwitchPrompt prompt={t("auth.register.hasAccount")} action={t("auth.register.toLogin")} onClick={() => onViewChange("login")} disabled={busy} />;

    if (createdAccount) {
        return (
            <AuthForm className="auth-form" onSubmit={submit}>
                <AuthNotice icon={<Info className="size-3.5" />} tone="blue">
                    <span ref={recoveryNoticeRef} role="status" tabIndex={-1}>
                        {t("auth.login.registrationSessionPending")}
                    </span>
                </AuthNotice>
                <Button type="primary" htmlType="submit" size="large" block loading={submitting} disabled={submitting}>
                    {t("auth.login.retrySession")}
                </Button>
                {backToLogin}
            </AuthForm>
        );
    }

    if (settingsFailed || !settings || !method) {
        return (
            <div className="auth-form">
                {settingsFailed ? (
                    <AuthNotice icon={<TriangleAlert className="size-3.5" />}>
                        <span>
                            {t("auth.register.settingsFailed")}{" "}
                            <button type="button" className="auth-form-link is-strong" onClick={onReloadSettings}>
                                {t("auth.register.reload")}
                            </button>
                        </span>
                    </AuthNotice>
                ) : !settings ? (
                    <Skeleton active paragraph={{ rows: 3 }} />
                ) : (
                    <AuthNotice icon={<TriangleAlert className="size-3.5" />}>{t(settings.registrationEnabled ? "auth.register.noMethod" : "auth.register.closed")}</AuthNotice>
                )}
                {backToLogin}
            </div>
        );
    }

    const emailLabel = t(settings.emailRequired ? "auth.verification.email" : "auth.register.emailOptional");
    return (
        <AuthForm className="auth-form" onSubmit={submit}>
            {settings.firstUser ? (
                <AuthNotice icon={<Info className="size-3.5" />} tone="blue">
                    {t("auth.register.firstUser")}
                </AuthNotice>
            ) : null}
            {methods.length > 1 ? (
                <AuthTabs<RegistrationMethod>
                    id={fieldId}
                    label={t("auth.register.method")}
                    items={methods.map((value) => ({ value, label: t(value === "username" ? "auth.register.username" : value === "sms" ? "auth.register.smsTab" : "auth.register.emailTab") }))}
                    value={method}
                    disabled={busy}
                    onChange={setChosenMethod}
                />
            ) : null}
            <div className="auth-form-fields" {...(methods.length > 1 ? { role: "tabpanel", id: authTabPanelId(fieldId), "aria-labelledby": authTabId(fieldId, method) } : {})}>
                <div className="auth-field">
                    <label htmlFor={`${fieldId}-username`}>{t("auth.register.username")}</label>
                    <AuthInput
                        id={`${fieldId}-username`}
                        prefix={<UserRound aria-hidden />}
                        size="large"
                        autoComplete="username"
                        aria-label={t("auth.register.username")}
                        placeholder={t("auth.register.usernamePlaceholder")}
                        value={username}
                        onChange={(event) => setUsername(event.target.value)}
                        required
                        disabled={submitting}
                    />
                </div>
                {method !== "username" ? <VerificationFields key={method} purpose="register" method={method} value={verification} onChange={setVerification} disabled={submitting} captcha={captcha} /> : null}
                {!settings.firstUser && (method === "username" || method === "sms") ? (
                    <div className="auth-field">
                        <label htmlFor={`${fieldId}-email`}>{emailLabel}</label>
                        <AuthInput
                            id={`${fieldId}-email`}
                            prefix={<Mail aria-hidden />}
                            size="large"
                            type="email"
                            autoComplete="email"
                            aria-label={emailLabel}
                            placeholder={t(settings.emailRequired ? "auth.login.emailRequiredPlaceholder" : "auth.register.emailPlaceholder")}
                            value={email}
                            onChange={(event) => setEmail(event.target.value)}
                            required={settings.emailRequired}
                            disabled={submitting}
                        />
                    </div>
                ) : null}
                <div className="auth-field">
                    <label htmlFor={`${fieldId}-password`}>{t("auth.login.passwordLabel")}</label>
                    <AuthPassword
                        id={`${fieldId}-password`}
                        prefix={<LockKeyhole aria-hidden />}
                        size="large"
                        autoComplete="new-password"
                        aria-label={t("auth.login.passwordLabel")}
                        placeholder={t("auth.register.passwordPlaceholder")}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        minLength={8}
                        required
                        disabled={submitting}
                    />
                </div>
                <div className="auth-field">
                    <label htmlFor={`${fieldId}-confirm`}>{t("auth.register.confirmPassword")}</label>
                    <AuthPassword
                        id={`${fieldId}-confirm`}
                        prefix={<LockKeyhole aria-hidden />}
                        size="large"
                        autoComplete="new-password"
                        aria-label={t("auth.register.confirmPassword")}
                        placeholder={t("auth.register.confirmPlaceholder")}
                        value={confirmPassword}
                        onChange={(event) => setConfirmPassword(event.target.value)}
                        minLength={8}
                        required
                        disabled={submitting}
                    />
                </div>
                <div className="flex flex-col gap-1">
                    <AuthInput
                        size="large"
                        prefix={<Ticket aria-hidden />}
                        allowClear
                        value={referralCode}
                        maxLength={REFERRAL_CODE_LENGTH}
                        onChange={(event) => setReferralCode(formatReferralCodeInput(event.target.value))}
                        aria-label={t("auth.register.referralCode")}
                        placeholder={t("auth.register.referralCodePlaceholder")}
                        autoComplete="off"
                        disabled={submitting}
                        status={referralCodeInvalid ? "warning" : undefined}
                        aria-describedby={referralCodeInvalid ? `${fieldId}-referral-hint` : undefined}
                    />
                    {referralCodeInvalid ? (
                        <span className="auth-turnstile-status" id={`${fieldId}-referral-hint`} role="note">
                            {t("auth.register.referralCodeInvalidHint")}
                        </span>
                    ) : null}
                </div>
            </div>
            {captcha.widget}
            <AuthAgreement settings={settings} checked={agreementAccepted} onChange={setAgreementAccepted} disabled={submitting} />
            <Button type="primary" htmlType="submit" size="large" block loading={submitting} disabled={retryCountdown > 0 || captcha.blocked || busy}>
                {retryCountdown > 0 ? t("auth.register.retryIn", { seconds: retryCountdown }) : t("auth.register.submit")}
            </Button>
            {backToLogin}
        </AuthForm>
    );
}
