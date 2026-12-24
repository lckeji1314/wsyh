import { useId, useState } from "react";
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

type CodeProps = { value: string; onChange: (value: string) => void; allowRecovery: boolean; disabled: boolean; autoFocus?: boolean; variant?: "login" | "profile"; invalid?: boolean };

/** 六格共用一个原生输入，保留浏览器的自动填充、选区和键盘编辑。 */
function TOTPDigits({ id, label, value, onChange, disabled, autoFocus, invalid }: Omit<CodeProps, "allowRecovery" | "variant"> & { id: string; label: string }) {
    const [selection, setSelection] = useState({ start: 0, end: 0 });
    const syncSelection = (input: HTMLInputElement) => {
        setSelection({ start: input.selectionStart ?? 0, end: input.selectionEnd ?? 0 });
    };
    const start = Math.min(selection.start, value.length);
    const end = Math.min(selection.end, value.length);

    return (
        <div className="totp-digits" dir="ltr">
            <input
                id={id}
                type="text"
                inputMode="numeric"
                aria-label={label}
                aria-invalid={invalid}
                value={value}
                onChange={(event) => {
                    const normalized = event.currentTarget.value.replace(/[\s-]/g, "");
                    if (/^\d{0,6}$/.test(normalized)) {
                        onChange(normalized);
                        syncSelection(event.currentTarget);
                    }
                }}
                onSelect={(event) => syncSelection(event.currentTarget)}
                onKeyDown={(event) => {
                    const input = event.currentTarget;
                    const position = input.selectionStart;
                    if (value.length === 6 && position !== null && position < 6 && position === input.selectionEnd && /^\d$/.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
                        input.setSelectionRange(position, position + 1);
                    }
                }}
                onClick={(event) => {
                    if (event.detail !== 1) return;
                    const input = event.currentTarget;
                    const { left, width } = input.getBoundingClientRect();
                    if (!width) return;
                    const index = Math.max(0, Math.min(Math.floor(((event.clientX - left) / width) * 6), value.length, 5));
                    input.setSelectionRange(index, Math.min(index + 1, value.length));
                    syncSelection(input);
                }}
                onPaste={(event) => {
                    // 粘贴完整动态码时覆盖已输入的部分，粘贴少量数字仍交给原生选区。
                    if (/^\d{6}$/.test(event.clipboardData.getData("text").replace(/[\s-]/g, ""))) event.currentTarget.select();
                }}
                autoComplete="one-time-code"
                spellCheck={false}
                autoFocus={autoFocus}
                disabled={disabled}
                required
            />
            {Array.from({ length: 6 }, (_, index) => (
                <span key={index} aria-hidden="true" data-active={start === end ? index === Math.min(start, 5) : index >= start && index < end}>
                    {value[index]}
                </span>
            ))}
        </div>
    );
}

export function TOTPCodeInput({ value, onChange, allowRecovery, disabled, autoFocus, variant = "profile", invalid }: CodeProps) {
    const { t } = useTranslation();
    const id = useId();
    const [useRecovery, setUseRecovery] = useState(false);
    const recovery = allowRecovery && useRecovery;
    const label = recovery ? t("auth.totp.recovery") : t("auth.totp.code");
    const toggleLabel = recovery ? t("auth.totp.useApp") : t("auth.totp.useRecovery");
    const toggle = () => {
        onChange("");
        setUseRecovery(!recovery);
    };
    const field = !recovery ? (
        <TOTPDigits id={id} label={label} value={value} onChange={onChange} disabled={disabled} autoFocus={autoFocus} invalid={invalid} />
    ) : (
        <Input
            id={id}
            size="large"
            dir="ltr"
            value={value}
            onChange={(event) => {
                const normalized = event.target.value.replace(/[\s-]/g, "");
                if (/^[0-9a-f]{0,16}$/i.test(normalized)) onChange(normalized.toUpperCase().replace(/(.{4})(?=.)/g, "$1-"));
            }}
            inputMode="text"
            aria-label={label}
            aria-invalid={invalid}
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
            {variant === "login" && allowRecovery && !recovery && <p className="auth-panel-description">{t("auth.totp.prompt")}</p>}
            <div className="totp-code-head">
                <label htmlFor={id}>{label}</label>
                {allowRecovery && (
                    <button type="button" className={variant === "login" ? "auth-form-link" : "profile-totp-switch"} disabled={disabled} onClick={toggle}>
                        {toggleLabel}
                    </button>
                )}
            </div>
            {field}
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
        <div className="totp-fields">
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
