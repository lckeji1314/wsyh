import { http } from "./request";
import { invalidateAuthSessionCache, type AuthLoginResult, type LocalUser } from "./auth";
import type { CaptchaProof } from "./captcha";

export type VerificationPolicy = {
    smsLogin: boolean;
    smsPasswordReset?: boolean;
    emailLogin: boolean;
    smsRegistration: boolean;
    emailRegistration: boolean;
    smsAndEmailRegistration: boolean;
};
export type VerificationMethod = "sms" | "email" | "sms_email";
export type VerificationPurpose = "login" | "register" | "bind" | "password_reset";
export type VerificationDraft = { ticket: string; email: string; phone: string; emailCode: string; smsCode: string };
/** 登录验证码已核验，注册时只需验证服务端要求的另一项联系方式。 */
export type VerifiedRegistration = { registrationTicket: string } & ({ verifiedMethod: "email"; email: string; remainingMethod?: "sms" } | { verifiedMethod: "sms"; phone: string; remainingMethod?: "email" });
export const emptyVerification: VerificationDraft = { ticket: "", email: "", phone: "", emailCode: "", smsCode: "" };
export const methodLabels: Record<VerificationMethod, string> = { sms: "短信验证码", email: "邮件验证码", sms_email: "短信 + 邮箱双重验证" };

/** 注册是否需要验证码：首个管理员不需要；旧服务端未返回开关时按需要处理。 */
export function registrationVerificationRequired(settings: { firstUser: boolean; emailVerificationRequired?: boolean }) {
    return !settings.firstUser && settings.emailVerificationRequired !== false;
}

export function verificationMethods(policy: VerificationPolicy, purpose: "login" | "register"): VerificationMethod[] {
    if (purpose === "login") return [...(policy.smsLogin ? ["sms" as const] : []), ...(policy.emailLogin ? ["email" as const] : [])];
    if (policy.smsAndEmailRegistration) return ["sms_email"];
    return [...(policy.smsRegistration ? ["sms" as const] : []), ...(policy.emailRegistration ? ["email" as const] : [])];
}

/** 注册凭证代替已核验的登录码，补验时只提交另一项的票据和验证码。 */
export function verifiedRegistrationFields(verified: VerifiedRegistration, additional: VerificationDraft, contactEmail: string) {
    const { registrationTicket, remainingMethod } = verified;
    if (verified.verifiedMethod === "email") {
        return {
            registrationTicket,
            email: verified.email,
            ...(remainingMethod === "sms" ? { ticket: additional.ticket, phone: additional.phone, smsCode: additional.smsCode } : {}),
        };
    }
    return {
        registrationTicket,
        phone: verified.phone,
        ...(remainingMethod === "email" ? { ticket: additional.ticket, email: additional.email, emailCode: additional.emailCode } : { email: contactEmail }),
    };
}

export const startVerification = (input: { purpose: VerificationPurpose; method: VerificationMethod; email?: string; phone?: string; password?: string; autoRegister?: boolean; registrationTicket?: string } & CaptchaProof) =>
    http.post<{ ticket: string; expiresIn: number; retryAfter: number }>("/auth/verification", input, input.purpose === "bind" ? undefined : { session: "public" });
export async function loginVerification(input: VerificationDraft & { acceptedTerms: boolean } & CaptchaProof) {
    const result = await http.post<AuthLoginResult | { registration: VerifiedRegistration }>("/auth/verification/login", input, { session: "public" });
    if (!("registration" in result)) invalidateAuthSessionCache();
    return result;
}
export async function bindVerification(input: VerificationDraft) {
    const result = await http.post<{ user: LocalUser }>("/auth/verification/bind", input);
    invalidateAuthSessionCache();
    return result;
}
export const getVerificationPolicy = () => http.get<VerificationPolicy>("/admin/settings/auth-policy");
export const saveVerificationPolicy = (input: VerificationPolicy) => http.put<VerificationPolicy>("/admin/settings/auth-policy", input);
