import { type FormEvent, useEffect, useRef, useState } from "react";
import { App, Button, Divider, Tooltip } from "antd";
import WechatOutlined from "@ant-design/icons/WechatOutlined";
import { Eye, EyeOff, KeyRound, Lock, Mail, Smartphone, TriangleAlert, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";

import { VerificationFields } from "@/components/auth/verification-fields";
import { CaptchaCancelledError, useAuthCaptcha } from "@/components/auth/use-auth-captcha";
import type { AuthView } from "@/lib/auth-entry";
import { linuxDOLoginURL, login, oidcLoginURL, type AuthSettings } from "@/services/api/auth";
import { wechatLoginURL } from "@/services/api/wechat";
import { emptyVerification, loginVerification, verificationMethods, type VerificationMethod } from "@/services/api/verification";
import { AuthForm, AuthInput, AuthPassword } from "./auth-fields";
import { AuthAgreement, AuthNotice, AuthSwitchPrompt, LinuxDOIcon, useAuthAgreement } from "./auth-form-parts";
import { restoreLoginSession } from "./restore-login-session";

type LoginMethod = "password" | VerificationMethod;

export type AuthFormProps = {
    settings: AuthSettings | null;
    settingsFailed: boolean;
    onReloadSettings: () => void;
    next: string;
    onAuthenticated: () => void;
    onTOTP: () => void;
    onViewChange: (view: AuthView) => void;
};

export function AuthLoginForm({ settings, settingsFailed, onReloadSettings, next, onAuthenticated, onTOTP, onViewChange }: AuthFormProps) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [chosenMethod, setChosenMethod] = useState<LoginMethod>("password");
    const [verification, setVerification] = useState({ ...emptyVerification });
    const [agreementAccepted, setAgreementAccepted] = useState(false);
    const submissionRef = useRef(false);
    const fieldsRef = useRef<HTMLDivElement>(null);
    const previousMethod = useRef<LoginMethod>("password");
    const agreement = useAuthAgreement(settings);
    const methods: LoginMethod[] = ["password", ...(settings ? verificationMethods(settings, "login") : [])];
    const method = methods.includes(chosenMethod) ? chosenMethod : "password";
    const alternatives = methods.filter((value) => value !== method);
    const canRegister = settings && (settings.firstUser || settings.registrationEnabled);
    const captcha = useAuthCaptcha(settings?.captcha, `login:${method}`);
    const busy = submitting || captcha.busy;

    // 后台刷新登录方式时，已失效的票据和勾选状态也不能跨方式复用。
    useEffect(() => {
        if (previousMethod.current === method) return;
        previousMethod.current = method;
        setVerification({ ...emptyVerification });
        setAgreementAccepted(false);
        fieldsRef.current?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus();
    }, [method]);

    const warnAgreementFirst = () => message.warning(t("auth.register.agreeFirst", { title: agreement.title }));

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!settings || settingsFailed || submissionRef.current || busy) return;
        if (!agreementAccepted) {
            warnAgreementFirst();
            return;
        }
        if (method !== "password" && !verification.ticket) {
            message.warning(t("auth.login.needCode"));
            return;
        }
        submissionRef.current = true;
        setSubmitting(true);
        try {
            const result = await captcha.run((proof) =>
                method === "password" ? login({ username: username.trim(), password, acceptedTerms: agreementAccepted, ...proof }) : loginVerification({ ...verification, acceptedTerms: agreementAccepted, ...proof }),
            );
            if ("totp" in result) return onTOTP();
            if (!result.user?.id) throw new Error(t("auth.login.failed"));
            await restoreLoginSession(result.user.id);
            message.success(t("auth.login.success"));
            onAuthenticated();
        } catch (error) {
            if (!(error instanceof CaptchaCancelledError)) message.error(error instanceof Error ? error.message : t("auth.login.failed"));
        } finally {
            submissionRef.current = false;
            setSubmitting(false);
        }
    };

    // 未同意协议时不生成可复制或在新标签页打开的授权链接。
    const providers = [
        { enabled: settings?.wechatEnabled, label: t("auth.login.wechat"), shortLabel: t("auth.login.short.wechat"), icon: <WechatOutlined aria-hidden />, url: wechatLoginURL },
        { enabled: settings?.linuxdoEnabled && !settings.smsAndEmailRegistration, label: t("auth.login.linuxdo"), shortLabel: "Linux.do", icon: <LinuxDOIcon />, url: linuxDOLoginURL },
        { enabled: settings?.oidcEnabled, label: t("auth.login.oidc"), shortLabel: "OIDC", icon: <KeyRound aria-hidden />, url: oidcLoginURL },
    ].filter((provider) => provider.enabled);
    const optionCount = alternatives.length + providers.length;
    const showLabels = optionCount <= 3;

    return (
        <AuthForm key={method} onSubmit={submit} className="auth-form auth-login" data-method={method}>
            {settingsFailed && (
                <AuthNotice icon={<TriangleAlert className="size-3.5" aria-hidden />}>
                    <span>
                        {t("auth.register.settingsFailed")}{" "}
                        <button type="button" className="auth-form-link is-strong" onClick={onReloadSettings}>
                            {t("auth.register.reload")}
                        </button>
                    </span>
                </AuthNotice>
            )}
            <div ref={fieldsRef} className="auth-form-fields">
                {method === "password" ? (
                    <>
                        <AuthInput
                            size="large"
                            prefix={<UserRound aria-hidden />}
                            value={username}
                            onChange={(event) => setUsername(event.target.value)}
                            aria-label={t("auth.login.account")}
                            placeholder={t("auth.login.accountPlaceholder")}
                            autoComplete="username"
                            name="username"
                            required
                        />
                        <AuthPassword
                            size="large"
                            prefix={<Lock aria-hidden />}
                            iconRender={(visible) => (visible ? <Eye aria-hidden /> : <EyeOff aria-hidden />)}
                            value={password}
                            onChange={(event) => setPassword(event.target.value)}
                            aria-label={t("auth.login.passwordLabel")}
                            placeholder={t("auth.login.passwordPlaceholder")}
                            autoComplete="current-password"
                            name="password"
                            required
                        />
                    </>
                ) : (
                    <VerificationFields key={method} purpose="login" method={method} value={verification} onChange={setVerification} disabled={submitting} captcha={captcha} />
                )}
            </div>
            {captcha.widget}
            <div className="auth-login-options">
                {settings && !settingsFailed && <AuthAgreement settings={settings} checked={agreementAccepted} onChange={setAgreementAccepted} disabled={busy} />}
                <button type="button" className="auth-form-link" disabled={busy} onClick={() => onViewChange("recovery")}>
                    {t("auth.login.forgot")}
                </button>
            </div>
            <Button type="primary" htmlType="submit" size="large" block loading={submitting} disabled={!settings || settingsFailed || captcha.blocked || captcha.busy}>
                {t("auth.login.submit")}
            </Button>
            {!settingsFailed && optionCount > 0 && (
                <>
                    <Divider plain className="auth-scene-divider auth-form-divider">
                        {t("auth.login.otherMethods")}
                    </Divider>
                    <div className="auth-providers" data-count={optionCount} role="group" aria-label={t("auth.login.method")}>
                        {alternatives.map((target) => {
                            const { label, shortLabel, Icon } =
                                target === "password"
                                    ? { label: t("auth.login.password"), shortLabel: t("auth.login.password"), Icon: Lock }
                                    : target === "sms"
                                      ? { label: t("auth.login.smsTab"), shortLabel: t("auth.login.short.sms"), Icon: Smartphone }
                                      : { label: t("auth.login.emailTab"), shortLabel: t("auth.login.short.email"), Icon: Mail };
                            return (
                                <Tooltip key={target} title={label} trigger={["hover", "focus"]}>
                                    <Button htmlType="button" size="large" block disabled={submitting} icon={<Icon aria-hidden />} aria-label={label} data-login-method={target} onClick={() => setChosenMethod(target)}>
                                        {showLabels && <span className="auth-provider-label">{shortLabel}</span>}
                                    </Button>
                                </Tooltip>
                            );
                        })}
                        {providers.map(({ label, shortLabel, icon, url }) => (
                            <Tooltip key={label} title={label} trigger={["hover", "focus"]}>
                                <Button size="large" block disabled={busy} icon={icon} aria-label={label} href={agreementAccepted && !busy ? url(next, true) : undefined} onClick={agreementAccepted ? undefined : warnAgreementFirst}>
                                    {showLabels && <span className="auth-provider-label">{shortLabel}</span>}
                                </Button>
                            </Tooltip>
                        ))}
                    </div>
                </>
            )}
            {canRegister && !settingsFailed && <AuthSwitchPrompt prompt={t("auth.login.noAccount")} action={t("auth.login.toRegister")} disabled={busy} onClick={() => onViewChange("register")} />}
        </AuthForm>
    );
}
