import { useEffect, useId, useState } from "react";
import { App, Button, Form, Input, QRCode } from "antd";
import { Copy, Download, KeyRound, Smartphone } from "lucide-react";
import { useTranslation } from "react-i18next";
import { OtpInput } from "@/components/ui/otp-input-clean";
import { useCopyText } from "@/hooks/use-copy-text";
import "./totp-fields.css";

export function TOTPSetup({ secret, uri }: { secret: string; uri: string }) {
    const { t } = useTranslation();
    return (
        <div className="totp-fields totp-setup">
            <p>{t("auth.totp.scan")}</p>
            <div className="totp-qr" role="img" aria-label={t("auth.totp.qr")}>
                <QRCode type="svg" value={uri} size={196} bordered={false} color="var(--color-neutral-950)" bgColor="var(--color-neutral-50)" />
            </div>
            <details>
                <summary>{t("auth.totp.manual")}</summary>
                <code dir="ltr">{secret}</code>
            </details>
        </div>
    );
}

export function validTOTPCode(value: string, allowRecovery: boolean) {
    return /^\d{6}$/.test(value) || (allowRecovery && /^[a-f0-9]{16}$/i.test(value.replace(/[\s-]/g, "")));
}

type CodeProps = { value: string; onChange: (value: string) => void; allowRecovery: boolean; disabled: boolean; autoFocus?: boolean; variant?: "login" | "profile"; invalid?: boolean; error?: string };

export function TOTPCodeInput({ value, onChange, allowRecovery, disabled, autoFocus, variant = "profile", error, invalid = Boolean(error) }: CodeProps) {
    const { t } = useTranslation();
    const id = useId();
    const [useRecovery, setUseRecovery] = useState(false);
    const recovery = allowRecovery && useRecovery;
    const label = recovery ? t("auth.totp.recovery") : t("auth.totp.code");
    const toggleLabel = recovery ? t("auth.totp.useApp") : t("auth.totp.useRecovery");
    const prompt = variant === "login" && allowRecovery && !recovery;
    const describedBy = error ? `${id}-error` : prompt ? `${id}-prompt` : undefined;
    useEffect(() => {
        // 提交期间禁用输入框会丢失焦点。重试时只在用户没有移到别处的情况下回焦。
        if (invalid && autoFocus && !disabled && document.activeElement === document.body) document.getElementById(id)?.focus();
    }, [invalid, autoFocus, disabled, id]);
    const toggle = () => {
        onChange("");
        setUseRecovery(!recovery);
    };
    const field = !recovery ? (
        <OtpInput id={id} describedBy={describedBy} label={label} value={value} onChange={onChange} disabled={disabled} autoFocus={autoFocus} invalid={invalid} />
    ) : (
        <Input
            id={id}
            size="large"
            className="totp-recovery-input"
            prefix={<KeyRound aria-hidden />}
            dir="ltr"
            value={value}
            onChange={(event) => {
                const normalized = event.target.value.replace(/[\s-]/g, "");
                if (/^[0-9a-f]{0,16}$/i.test(normalized)) onChange(normalized.toUpperCase().replace(/(.{4})(?=.)/g, "$1-"));
            }}
            inputMode="text"
            aria-label={label}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            placeholder="XXXX-XXXX-XXXX-XXXX"
            status={invalid ? "error" : undefined}
            autoComplete="one-time-code"
            spellCheck={false}
            autoFocus={autoFocus}
            disabled={disabled}
            required
        />
    );

    return (
        <div className="totp-fields">
            {prompt && (
                <p id={`${id}-prompt`} className="auth-panel-description">
                    {t("auth.totp.prompt")}
                </p>
            )}
            <div className="totp-code-head">
                <label htmlFor={id}>{label}</label>
                {allowRecovery && (
                    <button type="button" className={variant === "login" ? "auth-form-link" : "profile-totp-switch"} disabled={disabled} onClick={toggle}>
                        {recovery ? <Smartphone size={14} aria-hidden /> : <KeyRound size={14} aria-hidden />}
                        {toggleLabel}
                    </button>
                )}
            </div>
            {field}
            {error && (
                <div id={`${id}-error`} role="alert" className="auth-field-error">
                    <Form.ErrorList help={error} helpStatus="error" />
                </div>
            )}
        </div>
    );
}

export function TOTPRecoveryCodes({ codes, showTitle = true }: { codes: string[]; showTitle?: boolean }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const copy = useCopyText();
    const text = codes.join("\n");
    const download = async () => {
        try {
            const { saveAs } = await import("file-saver");
            saveAs(new Blob([text], { type: "text/plain;charset=utf-8" }), "recovery-codes.txt");
        } catch {
            message.error(t("auth.totp.downloadFailed"));
        }
    };
    return (
        <div className="totp-fields totp-recovery">
            <strong role="status" className={showTitle ? undefined : "sr-only"}>
                {t("auth.totp.save")}
            </strong>
            <p>{t("auth.totp.keepSafe")}</p>
            <ul className="totp-codes" dir="ltr">
                {codes.map((code) => (
                    <li key={code}>{code}</li>
                ))}
            </ul>
            <div className="totp-actions">
                <Button htmlType="button" icon={<Copy size={16} />} onClick={() => void copy(text, t("auth.totp.copied"))}>
                    {t("auth.totp.copy")}
                </Button>
                <Button htmlType="button" icon={<Download size={16} />} onClick={() => void download()}>
                    {t("auth.totp.download")}
                </Button>
            </div>
        </div>
    );
}
