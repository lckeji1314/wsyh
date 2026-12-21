import { useState } from "react";
import { App, Button, Input, QRCode } from "antd";
import { Copy, Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCopyText } from "@/hooks/use-copy-text";
import "./totp-fields.css";

export function TOTPSetup({ secret, uri }: { secret: string; uri: string }) {
    const { t } = useTranslation();
    return (
        <div className="totp-fields">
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

type CodeProps = { value: string; onChange: (value: string) => void; allowRecovery: boolean; disabled: boolean; autoFocus?: boolean };

export function TOTPCodeInput({ value, onChange, allowRecovery, disabled, autoFocus }: CodeProps) {
    const { t } = useTranslation();
    const [useRecovery, setUseRecovery] = useState(false);
    const recovery = allowRecovery && useRecovery;
    const label = recovery ? t("auth.totp.recovery") : t("auth.totp.code");

    return (
        <div className="totp-fields">
            <label>
                {label}
                <Input
                    size="large"
                    key={String(recovery)}
                    dir="ltr"
                    value={value}
                    onChange={(event) => {
                        const raw = event.target.value;
                        const normalized = raw.replace(/[\s-]/g, "");
                        if (recovery && /^[0-9a-f]{0,16}$/i.test(normalized)) onChange(normalized.toUpperCase().replace(/(.{4})(?=.)/g, "$1-"));
                        if (!recovery && /^\d{0,6}$/.test(normalized)) onChange(normalized);
                    }}
                    inputMode={recovery ? "text" : "numeric"}
                    aria-label={label}
                    placeholder={recovery ? "XXXX-XXXX-XXXX-XXXX" : "000000"}
                    autoComplete="one-time-code"
                    spellCheck={false}
                    autoFocus={autoFocus}
                    disabled={disabled}
                    required
                />
            </label>
            {allowRecovery && (
                <Button
                    type="link"
                    htmlType="button"
                    disabled={disabled}
                    onClick={() => {
                        onChange("");
                        setUseRecovery(!recovery);
                    }}
                >
                    {recovery ? t("auth.totp.useApp") : t("auth.totp.useRecovery")}
                </Button>
            )}
        </div>
    );
}

export function TOTPRecoveryCodes({ codes }: { codes: string[] }) {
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
        <div className="totp-fields">
            <strong role="status">{t("auth.totp.save")}</strong>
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
