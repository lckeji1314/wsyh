import { Button, Checkbox, Input } from "antd";
import { Check, KeyRound, LockKeyhole, RefreshCw, Shield, ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { AuthAgreementDialog, useAuthAgreement } from "@/components/auth/auth-form-parts";
import { TOTPCodeInput, TOTPRecoveryCodes, TOTPSetup, validTOTPCode } from "@/components/auth/totp-fields";
import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
import { useAuthSettings } from "@/hooks/use-auth-entry";
import { oidcLoginURL } from "@/services/api/auth";
import type { UserProfile } from "@/services/api/profile";
import { confirmProfileTOTP, disableProfileTOTP, startProfileTOTP } from "@/services/api/totp";

type Props = {
    status: NonNullable<UserProfile["totp"]>;
    hasPassword: boolean;
    identityReady: boolean;
    oidcBound: boolean;
    setupAuthorized: boolean;
    disabled: boolean;
    onFinished: (notice: string) => Promise<void>;
    onRefresh: () => void;
};

type Action = "enable" | "replace" | "disable";
type Step = { kind: "verify" } | { kind: "bind"; setup: Awaited<ReturnType<typeof startProfileTOTP>> } | { kind: "recovery"; codes: string[] };

export function ProfileTOTPCard(props: Props) {
    const { t } = useTranslation();
    const { status, identityReady, disabled, setupAuthorized, oidcBound, hasPassword } = props;
    const [action, setAction] = useState<Action | null>(null);
    const offerOIDC = !status.enabled && !hasPassword && oidcBound && !setupAuthorized;
    const canStart = status.enabled || setupAuthorized || identityReady;
    const StatusIcon = status.enabled ? ShieldCheck : Shield;

    return (
        <section className="profile-security-card profile-totp-card" aria-labelledby="profile-totp-title">
            <div className="profile-totp-main">
                <div className="profile-card-heading">
                    <span className={status.enabled ? "profile-card-icon is-emerald" : "profile-card-icon is-indigo"}>
                        <StatusIcon size={20} strokeWidth={1.75} aria-hidden />
                    </span>
                    <div>
                        <div className="profile-totp-title">
                            <h4 id="profile-totp-title">{t("account.settings.profile.totp.title")}</h4>
                            <span className="profile-totp-status" data-enabled={status.enabled}>
                                {status.enabled ? t("account.settings.profile.totp.enabledLabel") : t("account.settings.profile.totp.disabledLabel")}
                            </span>
                        </div>
                        {status.enabled ? (
                            <p className="profile-totp-remaining" data-empty={status.recoveryRemaining === 0}>
                                <KeyRound size={14} aria-hidden />
                                {t("account.settings.profile.totp.remainingCodes", { remaining: status.recoveryRemaining })}
                            </p>
                        ) : (
                            <p>{t("account.settings.profile.totp.hint")}</p>
                        )}
                        {status.required ? <p>{t("account.settings.profile.totp.required")}</p> : null}
                        {offerOIDC ? <p>{t("account.settings.profile.totp.oidcHint")}</p> : !canStart ? <p>{t("account.settings.profile.totp.reauth")}</p> : null}
                        {status.enabled && setupAuthorized && <p>{t("account.settings.profile.totp.replaceReady")}</p>}
                    </div>
                </div>
                <div className="profile-actions">
                    {offerOIDC && <ProfileOIDCLogin disabled={disabled} />}
                    {(!offerOIDC || canStart) && (
                        <Button
                            type={status.enabled ? "default" : "primary"}
                            icon={status.enabled ? <RefreshCw size={15} aria-hidden /> : <Smartphone size={16} aria-hidden />}
                            disabled={disabled || !canStart}
                            onClick={() => setAction(status.enabled ? "replace" : "enable")}
                        >
                            {status.enabled ? t("account.settings.profile.totp.replace") : t("account.settings.profile.totp.enable")}
                        </Button>
                    )}
                    {status.enabled && status.canDisable && !status.required ? (
                        <Button type="text" danger disabled={disabled} onClick={() => setAction("disable")}>
                            {t("account.settings.profile.totp.disable")}
                        </Button>
                    ) : null}
                </div>
            </div>
            {action ? <ProfileTOTPDialog {...props} action={action} onClose={() => setAction(null)} /> : null}
        </section>
    );
}

// 无密码账号首次绑定依赖一次完整的 OIDC 登录，只有同意当前协议后才提供登录链接。
function ProfileOIDCLogin({ disabled }: { disabled: boolean }) {
    const { t } = useTranslation();
    const { settings, failed, reload } = useAuthSettings();
    const agreement = useAuthAgreement(settings);
    const [acceptedSettings, setAcceptedSettings] = useState<typeof settings>(null);
    const [open, setOpen] = useState(false);
    if (failed) {
        return (
            <>
                <span role="alert">{t("auth.register.settingsFailed")}</span>
                <Button onClick={() => void reload()}>{t("auth.register.reload")}</Button>
            </>
        );
    }
    if (!settings) return <Button loading>{t("account.settings.profile.totp.oidcLogin")}</Button>;
    const accepted = acceptedSettings === settings;
    return (
        <>
            <div className="auth-agreement-row max-w-full flex-wrap" data-accepted={accepted ? "true" : "false"}>
                <Checkbox checked={accepted} disabled={disabled} onChange={(event) => setAcceptedSettings(event.target.checked ? settings : null)}>
                    {t("auth.register.agree")}
                </Checkbox>
                <button type="button" className="auth-agreement-link wrap-anywhere" onClick={() => setOpen(true)}>
                    《{agreement.title}》
                </button>
            </div>
            <Button disabled={disabled || !accepted} href={accepted && !disabled ? oidcLoginURL("/settings?section=profile", true) : undefined}>
                {t("account.settings.profile.totp.oidcLogin")}
            </Button>
            <AuthAgreementDialog open={open} title={agreement.title} paragraphs={agreement.paragraphs} onClose={() => setOpen(false)} />
        </>
    );
}

function ProfileTOTPSteps({ step }: { step: Step["kind"] }) {
    const { t } = useTranslation();
    const current = step === "verify" ? 0 : step === "bind" ? 1 : 2;
    const labels = [t("account.settings.profile.totp.verifyStep"), t("account.settings.profile.totp.bindStep"), t("account.settings.profile.totp.saveStep")];

    return (
        <ol className="profile-totp-steps">
            {labels.map((label, index) => (
                <li key={index} aria-current={current === index ? "step" : undefined} data-complete={index < current}>
                    <span aria-hidden>{index < current ? <Check size={14} strokeWidth={2.5} /> : index + 1}</span>
                    {label}
                </li>
            ))}
        </ol>
    );
}

function ProfileTOTPDialog({ status, hasPassword, identityReady, oidcBound, setupAuthorized, onFinished, onRefresh, action, onClose }: Props & { action: Action; onClose: () => void }) {
    const { t } = useTranslation();
    const [step, setStep] = useState<Step>({ kind: "verify" });
    const [password, setPassword] = useState("");
    const [code, setCode] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const submitting = useRef(false);
    const saved = step.kind === "recovery";
    const disabling = action === "disable";
    const firstBinding = action === "enable" && step.kind === "verify";
    const directSetup = setupAuthorized && !disabling && step.kind === "verify";
    const allowRecovery = step.kind === "verify" && status.enabled && status.recoveryRemaining > 0;
    const ready = saved || directSetup || (firstBinding ? identityReady && (!hasPassword || !!password) : validTOTPCode(code, allowRecovery));
    const title = disabling ? t("account.settings.profile.totp.disable") : action === "replace" ? t("account.settings.profile.totp.replace") : t("account.settings.profile.totp.enable");

    const cancel = () => {
        if (submitting.current || saved) return;
        if (action === "replace" && step.kind === "bind") onRefresh();
        onClose();
    };

    const submit = async () => {
        if (submitting.current || !ready) return;
        submitting.current = true;
        setBusy(true);
        setError("");
        try {
            if (saved) {
                await onFinished(t("account.settings.profile.totp.updated"));
            } else if (disabling) {
                await disableProfileTOTP({ currentPassword: "", code });
                await onFinished(t("account.settings.profile.totp.disabled"));
            } else if (step.kind === "bind") {
                const result = await confirmProfileTOTP({ ticket: step.setup.ticket, code });
                setStep({ kind: "recovery", codes: result.recoveryCodes });
            } else {
                const setup = await startProfileTOTP(directSetup ? { currentPassword: "", code: "" } : { currentPassword: password, code });
                setStep({ kind: "bind", setup });
            }
            setPassword("");
            setCode("");
        } catch (err) {
            setError(err instanceof Error ? err.message : t("account.settings.profile.totp.failed"));
        } finally {
            submitting.current = false;
            setBusy(false);
        }
    };

    const DialogIcon = disabling ? ShieldOff : saved ? ShieldCheck : step.kind === "bind" ? Smartphone : Shield;
    const submitLabel = saved ? t("account.settings.profile.totp.saved") : disabling ? t("account.settings.profile.totp.disable") : step.kind === "bind" ? t("account.settings.profile.totp.confirm") : t("account.settings.profile.totp.next");

    return (
        <AppModal
            open
            flush
            centered
            className="profile-totp-dialog"
            width="min(484px, calc(100vw - 32px))"
            title={
                <span className="profile-totp-heading" data-tone={disabling ? "danger" : saved ? "success" : "default"}>
                    <span>
                        <DialogIcon size={20} strokeWidth={1.75} aria-hidden />
                    </span>
                    {saved ? t("account.settings.profile.totp.title") : title}
                </span>
            }
            styles={{ header: { margin: 0 } }}
            closable={!busy && !saved}
            keyboard={!busy && !saved}
            mask={{ closable: false }}
            onCancel={cancel}
            footer={null}
        >
            <form
                id="profile-totp-form"
                className="profile-totp-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                <div className="profile-totp-body" key={step.kind}>
                    {!disabling && <ProfileTOTPSteps step={step.kind} />}
                    {step.kind === "recovery" ? (
                        <TOTPRecoveryCodes codes={step.codes} showTitle={false} />
                    ) : (
                        <>
                            {step.kind === "bind" ? (
                                <TOTPSetup secret={step.setup.secret} uri={step.setup.uri} />
                            ) : disabling ? (
                                <Callout tone="warning">{t("account.settings.profile.totp.disableHint")}</Callout>
                            ) : (
                                <p className="profile-totp-description">
                                    {firstBinding ? t("account.settings.profile.totp.enableHint") : directSetup ? t("account.settings.profile.totp.replaceAuthorized") : t("account.settings.profile.totp.replaceHint")}
                                </p>
                            )}
                            {directSetup ? null : firstBinding ? (
                                hasPassword ? (
                                    <label className="profile-totp-password">
                                        {t("account.settings.profile.currentPassword")}
                                        <Input.Password
                                            value={password}
                                            size="large"
                                            prefix={<LockKeyhole size={16} aria-hidden />}
                                            autoComplete="current-password"
                                            autoFocus
                                            required
                                            disabled={busy}
                                            status={error ? "error" : undefined}
                                            onChange={(event) => {
                                                setPassword(event.target.value);
                                                setError("");
                                            }}
                                        />
                                    </label>
                                ) : !identityReady ? (
                                    <p role="alert">{oidcBound ? t("account.settings.profile.totp.oidcHint") : t("account.settings.profile.totp.reauth")}</p>
                                ) : null
                            ) : (
                                <TOTPCodeInput
                                    value={code}
                                    autoFocus
                                    disabled={busy}
                                    invalid={Boolean(error)}
                                    allowRecovery={allowRecovery}
                                    onChange={(value) => {
                                        setCode(value);
                                        setError("");
                                    }}
                                />
                            )}
                            {action === "replace" && allowRecovery && !directSetup && <Callout tone="warning">{t("account.settings.profile.totp.consume")}</Callout>}
                        </>
                    )}
                    {error && (
                        <Callout tone="error" role="alert">
                            {error}
                        </Callout>
                    )}
                </div>
                <footer className="profile-totp-footer">
                    {!saved && (
                        <Button htmlType="button" disabled={busy} onClick={cancel}>
                            {t("common.cancel")}
                        </Button>
                    )}
                    <Button type="primary" danger={disabling} loading={busy} disabled={!ready} block={saved} htmlType="submit">
                        {submitLabel}
                    </Button>
                </footer>
            </form>
        </AppModal>
    );
}
