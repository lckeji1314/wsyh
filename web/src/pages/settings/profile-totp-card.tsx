import { Button, Input } from "antd";
import { ShieldCheck } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { TOTPCodeInput, TOTPRecoveryCodes, TOTPSetup, validTOTPCode } from "@/components/auth/totp-fields";
import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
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

    return (
        <section className="profile-security-card profile-totp-card" aria-labelledby="profile-totp-title">
            <div className="profile-totp-main">
                <div className="profile-card-heading">
                    <span className={status.enabled ? "profile-card-icon is-emerald" : "profile-card-icon is-indigo"}>
                        <ShieldCheck className="size-4" aria-hidden="true" />
                    </span>
                    <div>
                        <h4 id="profile-totp-title">{t("account.settings.profile.totp.title")}</h4>
                        <p>{status.enabled ? t("account.settings.profile.totp.enabled", { remaining: status.recoveryRemaining }) : t("account.settings.profile.totp.hint")}</p>
                        {status.required ? <p>{t("account.settings.profile.totp.required")}</p> : null}
                        {offerOIDC ? <p>{t("account.settings.profile.totp.oidcHint")}</p> : !canStart ? <p>{t("account.settings.profile.totp.reauth")}</p> : null}
                        {status.enabled && setupAuthorized && <p>{t("account.settings.profile.totp.replaceReady")}</p>}
                    </div>
                </div>
                <div className="profile-actions">
                    {offerOIDC && (
                        <Button disabled={disabled} href={oidcLoginURL("/settings?section=profile", false)}>
                            {t("account.settings.profile.totp.oidcLogin")}
                        </Button>
                    )}
                    {(!offerOIDC || canStart) && (
                        <Button disabled={disabled || !canStart} onClick={() => setAction(status.enabled ? "replace" : "enable")}>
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

    return (
        <AppModal
            open
            centered
            width={464}
            title={saved ? t("account.settings.profile.totp.title") : title}
            closable={!busy && !saved}
            keyboard={!busy && !saved}
            mask={{ closable: false }}
            onCancel={cancel}
            footer={
                <div className="flex flex-wrap justify-end gap-2">
                    {!saved && (
                        <Button disabled={busy} onClick={cancel}>
                            {t("common.cancel")}
                        </Button>
                    )}
                    <Button type="primary" danger={disabling} loading={busy} disabled={!ready} htmlType="submit" form="profile-totp-form">
                        {saved ? t("account.settings.profile.totp.saved") : disabling ? t("account.settings.profile.totp.disable") : step.kind === "bind" ? t("account.settings.profile.totp.confirm") : t("account.settings.profile.totp.next")}
                    </Button>
                </div>
            }
        >
            <form
                id="profile-totp-form"
                className="grid gap-4 py-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                {step.kind === "recovery" ? (
                    <TOTPRecoveryCodes codes={step.codes} />
                ) : (
                    <>
                        {step.kind === "bind" ? (
                            <TOTPSetup secret={step.setup.secret} uri={step.setup.uri} />
                        ) : (
                            <Callout tone={disabling ? "warning" : "info"}>
                                {disabling
                                    ? t("account.settings.profile.totp.disableHint")
                                    : firstBinding
                                      ? t("account.settings.profile.totp.enableHint")
                                      : directSetup
                                        ? t("account.settings.profile.totp.replaceAuthorized")
                                        : t("account.settings.profile.totp.replaceHint")}
                                {action === "replace" && allowRecovery && !directSetup && <p>{t("account.settings.profile.totp.consume")}</p>}
                            </Callout>
                        )}
                        {directSetup ? null : firstBinding ? (
                            hasPassword ? (
                                <label className="grid gap-2">
                                    {t("account.settings.profile.currentPassword")}
                                    <Input.Password
                                        value={password}
                                        autoComplete="current-password"
                                        autoFocus
                                        required
                                        disabled={busy}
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
                                key={step.kind}
                                value={code}
                                autoFocus
                                disabled={busy}
                                allowRecovery={allowRecovery}
                                onChange={(value) => {
                                    setCode(value);
                                    setError("");
                                }}
                            />
                        )}
                    </>
                )}
                {error ? (
                    <Callout tone="error" role="alert">
                        {error}
                    </Callout>
                ) : null}
            </form>
        </AppModal>
    );
}
