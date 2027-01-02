import { useEffect, useRef, useState, type FormEvent } from "react";
import { App, Button, Skeleton } from "antd";
import { TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import { ApiError } from "@/services/api/request";
import { getTOTPChallenge, verifyTOTPLogin, type TOTPChallenge } from "@/services/api/totp";
import { AuthNotice } from "./auth-form-parts";
import { restoreLoginSession } from "./restore-login-session";
import { TOTPCodeInput, TOTPRecoveryCodes, TOTPSetup, validTOTPCode } from "./totp-fields";

type Step = { kind: "loading" | "retry" | "expired" } | { kind: "challenge"; challenge: TOTPChallenge } | { kind: "verified"; userId: string; codes?: string[] };

export function AuthTOTPForm({ onAuthenticated, onCancel, onLock }: { onAuthenticated: () => void; onCancel: () => void; onLock?: (locked: boolean) => void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [step, setStep] = useState<Step>({ kind: "loading" });
    const [code, setCode] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const submission = useRef<AbortController | null>(null);
    const savingCodes = step.kind === "verified" && !!step.codes?.length;

    useEffect(() => {
        if (!busy && !savingCodes) return;
        onLock?.(true);
        return () => onLock?.(false);
    }, [busy, savingCodes, onLock]);

    useEffect(() => {
        if (step.kind !== "loading") return;
        const controller = new AbortController();
        getTOTPChallenge(controller.signal)
            .then((challenge) => {
                if (controller.signal.aborted) return;
                if (challenge.totp !== "verify" && !(challenge.totp === "setup" && challenge.secret && challenge.uri)) throw new Error(t("auth.login.sessionUnavailable"));
                setStep({ kind: "challenge", challenge });
            })
            .catch((cause) => {
                if (controller.signal.aborted) return;
                setError(cause instanceof Error ? cause.message : t("auth.login.failed"));
                setStep({ kind: cause instanceof ApiError && cause.status === 410 ? "expired" : "retry" });
            });
        return () => controller.abort();
    }, [step.kind, t]);

    useEffect(() => () => submission.current?.abort(), []);

    const challenge = step.kind === "challenge" ? step.challenge : null;
    // 动态码填满后仍由用户确认，输入组件不会自动提交。
    const ready = step.kind === "verified" || step.kind === "retry" || (challenge && validTOTPCode(code, challenge.totp === "verify"));
    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!ready || submission.current) return;
        setError("");
        if (step.kind === "retry") {
            setStep({ kind: "loading" });
            return;
        }
        if (step.kind !== "verified" && step.kind !== "challenge") return;
        const controller = new AbortController();
        submission.current = controller;
        setBusy(true);
        let verified = step.kind === "verified" ? step : null;
        try {
            if (!verified) {
                const result = await verifyTOTPLogin(code, controller.signal);
                if (controller.signal.aborted) return;
                if (!result.user?.id) throw new Error(t("auth.login.sessionUnavailable"));
                // 只在本次页面展示恢复码，并保留已验证状态，之后的重试只读取会话。
                verified = { kind: "verified", userId: result.user.id, codes: result.recoveryCodes };
                setStep(verified);
                if (verified.codes?.length) return;
            }
            if (verified.codes?.length) setStep({ kind: "verified", userId: verified.userId });
            await restoreLoginSession(verified.userId, controller.signal);
            message.success(t("auth.login.success"));
            onAuthenticated();
        } catch (cause) {
            if (controller.signal.aborted) return;
            if (!verified && cause instanceof ApiError && cause.status === 410) setStep({ kind: "expired" });
            setError(cause instanceof Error ? cause.message : t("auth.login.failed"));
        } finally {
            submission.current = null;
            setCode("");
            setBusy(false);
        }
    };

    return (
        <form className="auth-form auth-totp-form" noValidate onSubmit={submit}>
            {step.kind === "loading" && <Skeleton active paragraph={{ rows: 2 }} />}
            {challenge && (
                <>
                    {challenge.totp === "setup" && <TOTPSetup secret={challenge.secret} uri={challenge.uri} />}
                    <TOTPCodeInput
                        variant="login"
                        error={error}
                        value={code}
                        onChange={(value) => {
                            setCode(value);
                            setError("");
                        }}
                        allowRecovery={challenge.totp === "verify"}
                        disabled={busy}
                        autoFocus
                    />
                </>
            )}
            {step.kind === "verified" && !!step.codes?.length && <TOTPRecoveryCodes codes={step.codes} />}
            {!challenge && error && (
                <AuthNotice icon={<TriangleAlert className="size-3.5" />}>
                    <span role="alert">{error}</span>
                </AuthNotice>
            )}
            {step.kind !== "loading" && step.kind !== "expired" && (
                <Button type="primary" htmlType="submit" size="large" block disabled={!ready || busy} loading={busy}>
                    {step.kind === "verified" ? (step.codes?.length ? t("auth.totp.saved") : t("auth.login.retrySession")) : step.kind === "retry" ? t("common.retry") : t("auth.totp.submit")}
                </Button>
            )}
            {!savingCodes && (
                <Button type="text" htmlType="button" size="large" block disabled={busy} onClick={onCancel}>
                    {t("auth.recovery.back")}
                </Button>
            )}
        </form>
    );
}
