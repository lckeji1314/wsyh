import { isGuestWorkspacePath } from "@/lib/guest-workspace";

/** 三个直达地址分别打开登录弹窗的对应视图。 */
export type AuthView = "login" | "register" | "recovery";
export type AuthCallback = "wechat" | "totp";

const AUTH_VIEW_PATHS: Record<AuthView, string> = {
    login: "/login",
    register: "/register",
    recovery: "/forgot-password",
};

const REFERRAL_CODE_STORAGE_KEY = "yingce:referral-code";
export const REFERRAL_CODE_LENGTH = 8;
export const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const REFERRAL_CODE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

/** 与后端 normalizeReferralCode 的预处理一致：去首尾空白并转大写。 */
export function formatReferralCodeInput(value: string | null | undefined) {
    return (value || "").trim().toUpperCase();
}

export function isValidReferralCode(value: string | null | undefined) {
    return REFERRAL_CODE_PATTERN.test(formatReferralCodeInput(value));
}

export function authViewFromPath(pathname: string): AuthView | null {
    const normalized = pathname.toLowerCase().replace(/\/+$/, "");
    const entry = (Object.entries(AUTH_VIEW_PATHS) as Array<[AuthView, string]>).find(([, path]) => path === normalized);
    return entry ? entry[0] : null;
}

/** 回调仍需服务端验证临时 Cookie，不能让浏览器已有的会话直接跳过这一步。 */
export function authCallbackFromParams(params: URLSearchParams): AuthCallback | null {
    if (params.get("totp") === "1") return "totp";
    if (params.get("wechat_register") === "1") return "wechat";
    return null;
}

/** 仅允许站内目标，且不能再转回认证入口。 */
export function safeAuthNext(value: string | null | undefined) {
    if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\r\n\t]/.test(value)) return "/";
    if (authViewFromPath(value.split(/[?#]/)[0])) return "/";
    return value;
}

/** 复制链接或在新标签页打开时保留登录后的目标。 */
export function authPageURL(view: AuthView, next?: string | null) {
    const target = safeAuthNext(next);
    return target === "/" ? AUTH_VIEW_PATHS[view] : `${AUTH_VIEW_PATHS[view]}?next=${encodeURIComponent(target)}`;
}

/** 不需要登录也能打开的页面：弹窗可以直接叠在这些页面上。 */
export function isPublicAuthLanding(pathname: string) {
    return isGuestWorkspacePath(pathname) || pathname.startsWith("/share/");
}

/**
 * 访问 /login 等直达地址时确定弹窗的背景页。
 * next 本身允许游客访问就直接打开 next，否则先回首页，登录成功后再进入 next。
 */
export function authDialogLanding(next: string) {
    const target = safeAuthNext(next);
    const pathname = target.split(/[?#]/)[0] || "/";
    return isPublicAuthLanding(pathname) ? target : "/";
}

/** 推广码只存会话级缓存：用户从推广链接进入后切换登录与注册仍能归属，关闭浏览器后失效。 */
export function rememberReferralCode(value: string | null | undefined) {
    const code = formatReferralCodeInput(value);
    if (code) window.sessionStorage.setItem(REFERRAL_CODE_STORAGE_KEY, code);
}

export function readReferralCode() {
    return window.sessionStorage.getItem(REFERRAL_CODE_STORAGE_KEY) || "";
}

export function clearReferralCode() {
    window.sessionStorage.removeItem(REFERRAL_CODE_STORAGE_KEY);
}
