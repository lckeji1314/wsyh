import { invalidateAuthSessionCache, type LocalUser } from "./auth";
import { http } from "./request";

export type TOTPPolicy = { enabled: boolean; requireAdmin: boolean; requireUser: boolean; allowUserDisable: boolean };
export type TOTPChallenge = { totp: "verify" } | { totp: "setup"; secret: string; uri: string };
type ProfileProof = { currentPassword: string; code: string };

export const getTOTPChallenge = (signal: AbortSignal) => http.get<TOTPChallenge>("/auth/totp/challenge", { signal, session: "public" });

export async function verifyTOTPLogin(code: string, signal: AbortSignal) {
    const result = await http.post<{ user: LocalUser; recoveryCodes?: string[] }>("/auth/totp/verify", { code }, { signal, session: "public" });
    invalidateAuthSessionCache();
    return result;
}

export const startProfileTOTP = (input: ProfileProof) => http.post<{ ticket: string; secret: string; uri: string }>("/auth/profile/totp/start", input);

export async function confirmProfileTOTP(input: { ticket: string; code: string }) {
    const result = await http.post<{ recoveryCodes: string[] }>("/auth/profile/totp/confirm", input);
    invalidateAuthSessionCache();
    return result;
}

export async function disableProfileTOTP(input: ProfileProof) {
    const result = await http.post<{ changed: true }>("/auth/profile/totp/disable", input);
    invalidateAuthSessionCache();
    return result;
}

export const getTOTPPolicy = () => http.get<TOTPPolicy>("/admin/settings/totp");
export const saveTOTPPolicy = (input: TOTPPolicy) => http.put<TOTPPolicy>("/admin/settings/totp", input);
