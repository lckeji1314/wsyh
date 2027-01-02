import { createContext, useContext, useId, useState, type ComponentProps, type SubmitEvent } from "react";
import { Form, Input } from "antd";
import { useTranslation } from "react-i18next";

type FieldError = { id: string; message: string };
const ValidationContext = createContext<{ error: FieldError | null; report: (input: HTMLInputElement) => void } | null>(null);

// 发码只校验联系方式，允许先收码再填写密码。checkValidity 不会弹出浏览器的提示气泡。
export function validateAuthContact(form: HTMLFormElement | null) {
    if (!form) return false;
    const contacts = form.querySelectorAll<HTMLInputElement>('input[type="email"], input[autocomplete="tel"]');
    return Array.from(contacts).every((input) => input.checkValidity());
}

/** 每次只提示并聚焦第一处错误。保留输入框原有的 required、邮箱格式及密码管理器语义。 */
export function AuthForm({ onSubmit, ...props }: ComponentProps<"form">) {
    const { t } = useTranslation();
    const [error, setError] = useState<FieldError | null>(null);
    const report = (input: HTMLInputElement) => {
        const field = input.autocomplete === "username" && input.name === "username" ? t("auth.login.accountPlaceholder") : input.getAttribute("aria-label") || input.placeholder;
        let message = t("auth.validation.required", { field });
        if (input.value.trim() || input.autocomplete.endsWith("password")) {
            if (input.type === "email") message = t("auth.validation.email");
            else if (input.pattern === "[0-9]{6}") message = t("auth.validation.code");
            else if (input.value && input.minLength > 0 && input.value.length < input.minLength) message = t("auth.validation.minLength", { min: input.minLength });
            else if (input.value && input.autocomplete === "new-password") message = t("auth.register.mismatch");
        }
        setError({ id: input.id, message });
        input.focus();
    };
    const submit = (event: SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        let password: string | undefined;
        for (const input of event.currentTarget.querySelectorAll<HTMLInputElement>("input[data-auth-input]")) {
            if (input.disabled || input.readOnly) continue;
            const secret = input.autocomplete.endsWith("password");
            const missing = input.required && !(secret ? input.value : input.value.trim());
            const mismatch = input.autocomplete === "new-password" && password !== undefined && input.value !== password;
            if (missing || !input.validity.valid || (input.value && input.minLength > input.value.length) || mismatch) {
                report(input);
                return;
            }
            if (input.autocomplete === "new-password") password = input.value;
        }
        setError(null);
        onSubmit?.(event);
    };
    return (
        <ValidationContext.Provider value={{ error, report }}>
            <form
                {...props}
                noValidate
                onSubmit={submit}
                onInput={(event) => {
                    if (error && event.target instanceof HTMLInputElement && event.target.id === error.id) setError(null);
                }}
            />
        </ValidationContext.Provider>
    );
}

function AuthControl({ password, ...props }: ComponentProps<typeof Input.Password> & { password?: boolean }) {
    const validation = useContext(ValidationContext);
    const fallbackId = useId();
    const id = props.id ?? fallbackId;
    const Control = password ? Input.Password : Input;
    if (!validation) return <Control {...props} />;
    const message = validation.error?.id === id ? validation.error.message : undefined;
    return (
        <div className="auth-control" data-invalid={message ? true : undefined}>
            <Control
                {...props}
                id={id}
                data-auth-input=""
                status={message ? "error" : props.status}
                aria-invalid={message ? true : undefined}
                aria-describedby={message ? `${id}-error` : props["aria-describedby"]}
                onInvalid={(event) => {
                    event.preventDefault();
                    validation.report(event.currentTarget);
                }}
            />
            {message && (
                <div id={`${id}-error`} role="alert" className="auth-field-error">
                    <Form.ErrorList help={message} helpStatus="error" />
                </div>
            )}
        </div>
    );
}

export function AuthInput(props: ComponentProps<typeof Input>) {
    return <AuthControl {...props} />;
}

export function AuthPassword(props: ComponentProps<typeof Input.Password>) {
    return <AuthControl {...props} password />;
}
