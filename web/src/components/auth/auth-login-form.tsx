import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { App, Button, Checkbox, Divider, Input } from "antd";
import { Info, KeyRound, LockKeyhole, MessageCircle, TriangleAlert, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";

import { VerificationFields } from "@/components/auth/verification-fields";
import { CaptchaCancelledError, useAuthCaptcha } from "@/components/auth/use-auth-captcha";
import { REFERRAL_CODE_LENGTH, clearReferralCode, formatReferralCodeInput, isValidReferralCode, readReferralCode, type AuthView } from "@/lib/auth-entry";
import { linuxDOLoginURL, login, oidcLoginURL, register, type AuthSettings } from "@/services/api/auth";
import { ApiError } from "@/services/api/request";
import { wechatLoginURL } from "@/services/api/wechat";
import { emptyVerification, loginVerification, registrationVerificationRequired, verificationMethods, verifiedRegistrationFields, type VerificationMethod, type VerifiedRegistration } from "@/services/api/verification";
import { AuthAgreementDialog, AuthNotice, AuthTabs, LinuxDOIcon, authTabId, authTabPanelId, useAuthAgreement } from "./auth-form-parts";
import { restoreLoginSession } from "./restore-login-session";

type LoginMethod = "password" | VerificationMethod;

export type AuthFormProps = {
    settings: AuthSettings | null;
    /** 登录成功后的站内地址，第三方登录跳转回站时同样使用。 */
    next: string;
    onAuthenticated: () => void;
    onTOTP: () => void;
    onViewChange: (view: AuthView) => void;
};

/** 服务端确认账号不存在后进入的补充注册步骤；accountKind 决定账号按用户名还是邮箱创建。 */
type PendingRegistration = { accountKind: "username" | "email"; direct?: boolean; verified?: VerifiedRegistration };

/**
 * 登录注册一体表单：密码登录发现新账号或验证码登录核实新联系方式后，
 * 原地补齐注册信息。已核验的联系方式由服务端返回的注册凭证锁定。
 */
export function AuthLoginForm({ settings, settingsFailed, onReloadSettings, next, onAuthenticated, onTOTP, onViewChange }: AuthFormProps & { settingsFailed: boolean; onReloadSettings: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const tabsId = useId();
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [email, setEmail] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [chosenMethod, setChosenMethod] = useState<LoginMethod | null>(null);
    const [verification, setVerification] = useState({ ...emptyVerification });
    const [registerVerification, setRegisterVerification] = useState({ ...emptyVerification });
    const [chosenRegisterMethod, setChosenRegisterMethod] = useState<VerificationMethod | null>(null);
    const [pending, setPending] = useState<PendingRegistration | null>(null);
    const [createdAccount, setCreatedAccount] = useState<{ userId: string; successText: string } | null>(null);
    const submissionRef = useRef(false);
    const recoveryNoticeRef = useRef<HTMLSpanElement>(null);
    const [agreementAccepted, setAgreementAccepted] = useState(false);
    const [agreementOpen, setAgreementOpen] = useState(false);
    const [retryCountdown, setRetryCountdown] = useState(0);
    // 推广码由登录路由从 ?ref= 写入会话缓存，仅在注册步骤展示和提交。
    const [referralCode, setReferralCode] = useState(() => readReferralCode());
    const normalizedReferralCode = formatReferralCodeInput(referralCode);
    const referralCodeInvalid = Boolean(normalizedReferralCode && !isValidReferralCode(normalizedReferralCode));
    const agreement = useAuthAgreement(settings);

    // 始终先展示密码登录，配置加载完成时保留用户已选的可用方式。
    const methods: LoginMethod[] = ["password", ...(settings ? verificationMethods(settings, "login") : [])];
    const method = pending ? "password" : chosenMethod && methods.includes(chosenMethod) ? chosenMethod : methods[0];
    const canRegister = Boolean(settings && (settings.firstUser || settings.registrationEnabled));
    const publicRegistration = Boolean(settings?.registrationEnabled && !settings.firstUser);
    const canRegisterBySMS = publicRegistration && Boolean(settings?.smsRegistration || settings?.smsAndEmailRegistration);
    const canRegisterByEmail = publicRegistration && Boolean(settings?.emailRegistration || settings?.smsAndEmailRegistration || settings?.emailVerificationRequired === false);
    const canRegisterByCode = (method === "sms" && canRegisterBySMS) || (method === "email" && canRegisterByEmail);
    const activeLoginTicket = useRef("");
    activeLoginTicket.current = canRegisterByCode ? verification.ticket : "";
    const showLinuxDO = Boolean(settings?.linuxdoEnabled && !settings.smsAndEmailRegistration && !pending);
    const showOIDC = Boolean(settings?.oidcEnabled && !pending);
    const showWechat = Boolean(settings?.wechatEnabled && !pending);
    const showAgreement = Boolean(settings);
    const verified = pending?.verified;
    const enterUsername = Boolean(pending?.direct || verified?.verifiedMethod === "sms");
    const accountLabel = verified ? t(verified.verifiedMethod === "sms" ? "auth.register.username" : "auth.verification.email") : t("auth.login.account");
    const verificationRequired = verified ? Boolean(verified.remainingMethod) : Boolean(settings && (pending?.direct || registrationVerificationRequired(settings)));
    const registerMethods = settings && verificationRequired && !verified ? verificationMethods(settings, "register") : [];
    const registerMethod = verified?.remainingMethod ?? (chosenRegisterMethod && registerMethods.includes(chosenRegisterMethod) ? chosenRegisterMethod : registerMethods[0]);
    const verificationUnavailable = Boolean(pending && verificationRequired && !registerMethod);
    // 验证方式自带邮箱输入时不再重复显示；短信验证时邮箱作为可选或必填的附加信息。
    const showEmailField = Boolean(pending && pending.accountKind === "username" && registerMethod !== "email" && registerMethod !== "sms_email" && !settings?.firstUser);
    const emailRequired = Boolean(settings?.emailRequired);
    const captcha = useAuthCaptcha(settings?.captcha, pending ? `register:${registerMethod || "password"}` : `login:${method}`);
    const stepKey = pending ? `register:${pending.accountKind}:${pending.direct ? "direct" : "inline"}:${registerMethod || "password"}` : `login:${method}`;
    const prevStepKeyRef = useRef(stepKey);
    const prevLoginMethodRef = useRef(method);
    const methodLabel = (value: LoginMethod) => (value === "password" ? t("auth.login.password") : value === "sms" ? t("auth.login.smsTab") : t("auth.login.emailTab"));

    useEffect(() => {
        if (prevStepKeyRef.current !== stepKey) {
            prevStepKeyRef.current = stepKey;
            setAgreementAccepted(false);
        }
        if (prevLoginMethodRef.current !== method) {
            prevLoginMethodRef.current = method;
            setVerification({ ...emptyVerification });
        }
    }, [stepKey, method]);

    useEffect(() => {
        if (retryCountdown <= 0) return;
        const timer = window.setInterval(() => setRetryCountdown((value) => Math.max(0, value - 1)), 1000);
        return () => window.clearInterval(timer);
    }, [retryCountdown]);

    useEffect(() => {
        if (createdAccount) recoveryNoticeRef.current?.focus();
    }, [createdAccount]);

    const finish = async (successText: string, expectedUserId: string) => {
        await restoreLoginSession(expectedUserId);
        message.success(successText);
        onAuthenticated();
    };

    const startRegistration = (accountKind: PendingRegistration["accountKind"], verifiedContact?: VerifiedRegistration) => {
        const emailToVerify = !verifiedContact && accountKind === "email" ? username.trim() : "";
        if (verifiedContact) {
            setUsername(verifiedContact.verifiedMethod === "email" ? verifiedContact.email : "");
            setPassword("");
        }
        setPending({ accountKind, verified: verifiedContact });
        setConfirmPassword("");
        setEmail(emailToVerify);
        setAgreementAccepted(false);
        setRegisterVerification({ ...emptyVerification, email: emailToVerify });
    };

    const cancelRegistration = () => {
        if (verified) {
            setUsername("");
            setPassword("");
            setEmail("");
        }
        setPending(null);
        setCreatedAccount(null);
        setConfirmPassword("");
        setAgreementAccepted(false);
        setRegisterVerification({ ...emptyVerification });
    };

    const submitLogin = async () => {
        if (!agreementAccepted) {
            message.warning(t("auth.register.agreeFirst", { title: agreement.title }));
            return;
        }
        try {
            if (method !== "password" && !verification.ticket) throw new Error(t("auth.login.needCode"));
            const result = await captcha.run((proof) =>
                method === "password" ? login({ username: username.trim(), password, acceptedTerms: agreementAccepted, autoRegister: canRegister, ...proof }) : loginVerification({ ...verification, acceptedTerms: agreementAccepted, ...proof }),
            );
            if ("registration" in result) {
                const nextRegistration = result.registration;
                if (!canRegisterByCode || nextRegistration.verifiedMethod !== method || !nextRegistration.registrationTicket || !(nextRegistration.verifiedMethod === "email" ? nextRegistration.email : nextRegistration.phone)) {
                    throw new Error(t("auth.login.failed"));
                }
                if (activeLoginTicket.current !== verification.ticket) return;
                startRegistration(nextRegistration.verifiedMethod === "email" ? "email" : "username", nextRegistration);
                return;
            }
            if ("totp" in result) return onTOTP();
            await finish(t("auth.login.success"), result.user.id);
        } catch (error) {
            if (method === "password" && error instanceof ApiError && error.reason === "account_not_registered") {
                // The login proof has been consumed; registration obtains its own proof.
                startRegistration(error.details?.accountKind === "email" ? "email" : "username");
                return;
            }
            throw error;
        }
    };

    const submitRegistration = async (current: PendingRegistration) => {
        if (!agreementAccepted) {
            message.warning(t("auth.register.agreeFirst", { title: agreement.title }));
            return;
        }
        if (password !== confirmPassword) throw new Error(t("auth.register.mismatch"));
        if (verificationRequired && !registerVerification.ticket) throw new Error(t("auth.register.needCode"));
        const account = username.trim();
        const contactEmail = current.accountKind === "email" ? account : email.trim();
        if (emailRequired && !settings?.firstUser && !contactEmail && !registerVerification.email) throw new Error(t("auth.login.emailRequired"));
        const contact = current.verified ? verifiedRegistrationFields(current.verified, registerVerification, contactEmail) : verificationRequired ? { ...registerVerification, email: registerVerification.email || contactEmail } : { email: contactEmail };
        let created: { userId: string; successText: string };
        try {
            const result = await captcha.run((proof) =>
                register({
                    username: current.accountKind === "username" ? account : "",
                    ...contact,
                    password,
                    acceptedTerms: agreementAccepted,
                    ...(normalizedReferralCode ? { referralCode: normalizedReferralCode } : {}),
                    ...proof,
                }),
            );
            clearReferralCode();
            if (current.verified) cancelRegistration();
            if (!settings?.firstUser) window.sessionStorage.setItem("yingce:model-setup-guide", "1");
            if ("totp" in result) return onTOTP();
            created = { userId: result.user?.id || "", successText: settings?.firstUser ? t("auth.register.adminCreated") : t("auth.register.success") };
            setCreatedAccount(created);
        } catch (error) {
            if (error instanceof ApiError && error.status === 429) setRetryCountdown(Math.max(1, Math.ceil((error.retryAfterMs ?? 60000) / 1000)));
            throw error;
        }
        await finish(created.successText, created.userId);
    };

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (submissionRef.current) return;
        if (submitting || captcha.busy || retryCountdown > 0) return;
        submissionRef.current = true;
        setSubmitting(true);
        try {
            if (createdAccount) await finish(createdAccount.successText, createdAccount.userId);
            else if (pending) await submitRegistration(pending);
            else await submitLogin();
        } catch (error) {
            if (error instanceof CaptchaCancelledError) return;
            message.error(error instanceof Error ? error.message : pending ? t("auth.register.failed") : t("auth.login.failed"));
        } finally {
            submissionRef.current = false;
            setSubmitting(false);
        }
    };

    const warnAgreementFirst = () => {
        message.warning(t("auth.register.agreeFirst", { title: agreement.title }));
    };

    const registrationBlocked = verificationUnavailable;

    if (createdAccount) {
        return (
            <form onSubmit={submit} className="auth-form">
                <AuthNotice icon={<Info className="size-3.5" />} tone="blue">
                    <span ref={recoveryNoticeRef} role="status" tabIndex={-1}>
                        {t("auth.login.registrationSessionPending")}
                    </span>
                </AuthNotice>
                <Button type="primary" htmlType="submit" size="large" block loading={submitting} disabled={submitting}>
                    {t("auth.login.retrySession")}
                </Button>
                <Button
                    size="large"
                    block
                    disabled={submitting}
                    onClick={() => {
                        cancelRegistration();
                        setChosenMethod("password");
                    }}
                >
                    {t("auth.register.toLogin")}
                </Button>
            </form>
        );
    }

    return (
        <form onSubmit={submit} className="auth-form">
            {settings?.firstUser ? (
                <AuthNotice icon={<Info className="size-3.5" />} tone="blue">
                    {t("auth.register.firstUser")}
                </AuthNotice>
            ) : null}
            {pending ? (
                <AuthNotice icon={<Info className="size-3.5" />} tone="blue">
                    <span>
                        {verified ? t("auth.login.verifiedContact", { contact: verified.verifiedMethod === "email" ? verified.email : verified.phone }) : t(pending.direct ? "auth.register.smsTab" : "auth.login.newAccount")}{" "}
                        {verified?.remainingMethod ? t(verified.remainingMethod === "email" ? "auth.login.verifyEmail" : "auth.login.verifyPhone") : null}{" "}
                        <button type="button" className="auth-form-link is-strong" onClick={cancelRegistration} disabled={submitting}>
                            {t(pending.direct ? "auth.register.toLogin" : "auth.login.changeAccount")}
                        </button>
                    </span>
                </AuthNotice>
            ) : null}
            {/* 协议标题只能来自后台配置：读取失败时留下失败态并允许重新读取，不用品牌名顶替。 */}
            {settingsFailed ? (
                <AuthNotice icon={<TriangleAlert className="size-3.5" />}>
                    <span>
                        {t("auth.register.settingsFailed")}{" "}
                        <button type="button" className="auth-form-link is-strong" onClick={onReloadSettings}>
                            {t("auth.register.reload")}
                        </button>
                    </span>
                </AuthNotice>
            ) : null}
            {verificationUnavailable ? <AuthNotice icon={<TriangleAlert className="size-3.5" />}>{t("auth.register.noMethod")}</AuthNotice> : null}
            {!pending && methods.length > 1 ? (
                <AuthTabs
                    id={tabsId}
                    label={t("auth.login.method")}
                    items={methods.map((value) => ({ value, label: methodLabel(value) }))}
                    value={method}
                    disabled={submitting}
                    onChange={(value) => {
                        setChosenMethod(value);
                        setVerification({ ...emptyVerification });
                        setAgreementAccepted(false);
                    }}
                />
            ) : null}
            <div {...(!pending && methods.length > 1 ? { role: "tabpanel", id: authTabPanelId(tabsId), "aria-labelledby": authTabId(tabsId, method) } : {})} className="auth-form-fields">
                {method === "password" ? (
                    <>
                        <div className="auth-field">
                            <label htmlFor={`${tabsId}-account`}>{accountLabel}</label>
                            <Input
                                id={`${tabsId}-account`}
                                size="large"
                                prefix={<UserRound aria-hidden />}
                                value={username}
                                onChange={(event) => setUsername(event.target.value)}
                                aria-label={accountLabel}
                                placeholder={t(enterUsername ? "auth.register.usernamePlaceholder" : "auth.login.accountPlaceholder")}
                                autoComplete="username"
                                required
                                autoFocus={enterUsername}
                                // 已验证手机号的新用户仍需填写用户名。邮箱账号与密码登录时输入的账号保持锁定。
                                readOnly={Boolean(pending && !enterUsername)}
                            />
                        </div>
                        <div className="auth-field">
                            <label htmlFor={`${tabsId}-password`}>{t("auth.login.passwordLabel")}</label>
                            <Input.Password
                                id={`${tabsId}-password`}
                                size="large"
                                prefix={<LockKeyhole aria-hidden />}
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                                aria-label={t("auth.login.passwordLabel")}
                                placeholder={pending ? t("auth.register.passwordPlaceholder") : t("auth.login.passwordPlaceholder")}
                                autoComplete={pending ? "new-password" : "current-password"}
                                autoFocus={verified?.verifiedMethod === "email"}
                                required
                            />
                            {!pending && (
                                <button type="button" className="auth-form-link auth-field-action" disabled={submitting || captcha.busy} onClick={() => onViewChange("recovery")}>
                                    {t("auth.login.forgot")}
                                </button>
                            )}
                        </div>
                        {pending ? (
                            <>
                                <div className="auth-field">
                                    <label htmlFor={`${tabsId}-confirm`}>{t("auth.register.confirmPassword")}</label>
                                    <Input.Password
                                        id={`${tabsId}-confirm`}
                                        prefix={<LockKeyhole aria-hidden />}
                                        size="large"
                                        value={confirmPassword}
                                        onChange={(event) => setConfirmPassword(event.target.value)}
                                        aria-label={t("auth.register.confirmPassword")}
                                        placeholder={t("auth.register.confirmPlaceholder")}
                                        autoComplete="new-password"
                                        required
                                        autoFocus={!pending.direct && !verified}
                                    />
                                </div>
                                {showEmailField ? (
                                    <div className="auth-field">
                                        <label htmlFor={`${tabsId}-email`}>{emailRequired ? t("auth.verification.email") : t("auth.register.emailOptional")}</label>
                                        <Input
                                            size="large"
                                            id={`${tabsId}-email`}
                                            type="email"
                                            value={email}
                                            onChange={(event) => setEmail(event.target.value)}
                                            aria-label={emailRequired ? t("auth.verification.email") : t("auth.register.emailOptional")}
                                            placeholder={emailRequired ? t("auth.login.emailRequiredPlaceholder") : t("auth.register.emailPlaceholder")}
                                            autoComplete="email"
                                            required={emailRequired}
                                        />
                                    </div>
                                ) : null}
                                {registerMethods.length > 1 ? (
                                    <AuthTabs
                                        id={`${tabsId}-register`}
                                        label={t("auth.register.method")}
                                        items={registerMethods.map((value) => ({ value, label: value === "sms" ? t("auth.register.smsTab") : t("auth.register.emailTab") }))}
                                        value={registerMethod}
                                        disabled={submitting}
                                        onChange={(value) => {
                                            setChosenRegisterMethod(value);
                                            setRegisterVerification({ ...emptyVerification, email: pending.accountKind === "email" ? username.trim() : "" });
                                            setAgreementAccepted(false);
                                        }}
                                    />
                                ) : null}
                                {registerMethod ? (
                                    <VerificationFields
                                        key={registerMethod}
                                        purpose="register"
                                        method={registerMethod}
                                        registrationTicket={verified?.registrationTicket}
                                        value={registerVerification}
                                        onChange={setRegisterVerification}
                                        disabled={submitting}
                                        captcha={captcha}
                                    />
                                ) : null}
                                <div className="flex flex-col gap-1">
                                    <Input
                                        size="large"
                                        allowClear
                                        value={referralCode}
                                        maxLength={REFERRAL_CODE_LENGTH}
                                        onChange={(event) => setReferralCode(formatReferralCodeInput(event.target.value))}
                                        aria-label={t("auth.register.referralCode")}
                                        placeholder={t("auth.register.referralCodePlaceholder")}
                                        autoComplete="off"
                                        disabled={submitting}
                                        status={referralCodeInvalid ? "warning" : undefined}
                                    />
                                    {referralCodeInvalid ? (
                                        <span className="auth-turnstile-status" role="note">
                                            {t("auth.register.referralCodeInvalidHint")}
                                        </span>
                                    ) : null}
                                </div>
                            </>
                        ) : null}
                    </>
                ) : (
                    <VerificationFields key={method} purpose="login" method={method} autoRegister={canRegisterByCode} value={verification} onChange={setVerification} disabled={submitting} captcha={captcha} />
                )}
            </div>
            {captcha.widget}
            {showAgreement ? (
                <div className="auth-agreement-row" data-accepted={agreementAccepted ? "true" : "false"}>
                    <Checkbox checked={agreementAccepted} disabled={submitting} onChange={(event) => setAgreementAccepted(event.target.checked)}>
                        <span className="auth-agreement-label">{t("auth.register.agree")}</span>
                    </Checkbox>
                    <button type="button" className="auth-agreement-link" onClick={() => setAgreementOpen(true)}>
                        《{agreement.title}》
                    </button>
                </div>
            ) : null}
            <Button type="primary" htmlType="submit" size="large" block loading={submitting} disabled={registrationBlocked || retryCountdown > 0 || captcha.blocked || captcha.busy}>
                {retryCountdown > 0
                    ? t("auth.register.retryIn", { seconds: retryCountdown })
                    : pending
                      ? t("auth.login.createAndLogin")
                      : (canRegister && method === "password") || canRegisterByCode
                        ? t("auth.login.submitOrRegister")
                        : t("auth.login.submit")}
            </Button>
            {!pending && (canRegister || method !== "password") ? (
                <div className="auth-form-switch">
                    {method === "password" ? t("auth.login.autoRegisterHint") : canRegisterByCode ? t("auth.login.codeRegisterHint") : null}
                    {canRegisterBySMS && (
                        <button
                            type="button"
                            className="auth-form-link is-strong"
                            disabled={submitting || captcha.busy}
                            onClick={() => {
                                setUsername("");
                                setPassword("");
                                setEmail("");
                                setConfirmPassword("");
                                setRegisterVerification({ ...emptyVerification });
                                setChosenRegisterMethod(settings?.smsAndEmailRegistration ? "sms_email" : "sms");
                                setAgreementAccepted(false);
                                setPending({ accountKind: "username", direct: true });
                            }}
                        >
                            {t("auth.register.smsTab")}
                        </button>
                    )}
                    {method !== "password" && (
                        <button type="button" className="auth-form-link" disabled={submitting || captcha.busy} onClick={() => onViewChange("recovery")}>
                            {t("auth.login.forgot")}
                        </button>
                    )}
                </div>
            ) : null}
            {showLinuxDO || showOIDC || showWechat ? (
                <>
                    <Divider plain className="auth-scene-divider auth-form-divider">
                        {t("common.or")}
                    </Divider>
                    <div className="auth-providers">
                        {/* Linux.do、OIDC、微信主动登录均要求先勾选协议；未勾选时不渲染可右键/中键跳转的 href，点击只提示。 */}
                        {showLinuxDO ? (
                            <Button size="large" block icon={<LinuxDOIcon />} href={agreementAccepted ? linuxDOLoginURL(next, true) : undefined} onClick={agreementAccepted ? undefined : warnAgreementFirst}>
                                {t("auth.login.linuxdo")}
                            </Button>
                        ) : null}
                        {showOIDC ? (
                            <Button size="large" block icon={<KeyRound aria-hidden />} href={agreementAccepted ? oidcLoginURL(next, true) : undefined} onClick={agreementAccepted ? undefined : warnAgreementFirst}>
                                {t("auth.login.oidc")}
                            </Button>
                        ) : null}
                        {showWechat ? (
                            <Button size="large" block icon={<MessageCircle className="size-4" aria-hidden="true" />} href={agreementAccepted ? wechatLoginURL(next, true) : undefined} onClick={agreementAccepted ? undefined : warnAgreementFirst}>
                                {t("auth.login.wechat", { defaultValue: "使用微信登录" })}
                            </Button>
                        ) : null}
                    </div>
                </>
            ) : null}
            <AuthAgreementDialog open={agreementOpen} title={agreement.title} paragraphs={agreement.paragraphs} onClose={() => setAgreementOpen(false)} />
        </form>
    );
}
