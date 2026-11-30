import { resolveUserAvatarURL } from "@/lib/user-avatar-url";
import { assertCurrentUserSession, captureUserSession, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import { useUserStore } from "@/stores/use-user-store";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const AVATAR_TIMEOUT_MS = 30_000;
const AVATAR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export type UserAvatarSource = { key: string; userId: string; canonicalURL: string; requestURL: string };
type AvatarEntry = { source: UserAvatarSource; controller: AbortController; promise: Promise<string>; objectURL: string; releaseSession?: () => void };

// Only the current account's current avatar lives in memory. Component unmounts
// keep it available to the top bar, account menu and profile page.
let entry: AvatarEntry | undefined;
const listeners = new Set<() => void>();
let lifecycleWindow: Window | undefined;
let stopLifecycle: (() => void) | undefined;

export function profileUserAvatarSource(userId: string, candidate: string | undefined, apiBaseURL: string): UserAvatarSource | null {
    if (!candidate) return null;
    const match = candidate.match(/^\/api\/auth\/profile\/avatar\/([a-zA-Z0-9_-]+)\?v=[a-zA-Z0-9_-]+$/);
    if (!match || match[1] !== userId || typeof window === "undefined") return null;
    const requestURL = resolveUserAvatarURL(candidate, apiBaseURL);
    try {
        const parsed = new URL(requestURL, window.location.href);
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return null;
    } catch {
        return null;
    }
    return { key: `${userId}\n${requestURL}`, userId, canonicalURL: candidate, requestURL };
}

function currentAccountOwns(source: UserAvatarSource) {
    const state = useUserStore.getState();
    return state.hydrated && state.user?.id === source.userId && state.user.avatarMode !== "default" && state.user.avatarUrl === source.canonicalURL;
}

function notify() {
    for (const listener of listeners) listener();
}

export function clearUserAvatarCache() {
    const previous = entry;
    entry = undefined;
    previous?.releaseSession?.();
    previous?.controller.abort();
    if (previous?.objectURL) URL.revokeObjectURL(previous.objectURL);
    notify();
}

function ensureLifecycle() {
    if (typeof window === "undefined" || lifecycleWindow === window) return;
    stopLifecycle?.();
    lifecycleWindow = window;
    const stopStore = useUserStore.subscribe(() => {
        if (entry && !currentAccountOwns(entry.source)) clearUserAvatarCache();
    });
    const stopInvalidation = subscribeUserSessionInvalidation(clearUserAvatarCache);
    const onPageHide = (event: PageTransitionEvent) => {
        if (!event.persisted) clearUserAvatarCache();
    };
    window.addEventListener("pagehide", onPageHide);
    const ownerWindow = window;
    stopLifecycle = () => {
        stopStore();
        stopInvalidation();
        ownerWindow.removeEventListener("pagehide", onPageHide);
        clearUserAvatarCache();
        lifecycleWindow = undefined;
    };
}

export function subscribeUserAvatarCache(listener: () => void) {
    ensureLifecycle();
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function peekUserAvatarCache(key: string) {
    return entry?.source.key === key && currentAccountOwns(entry.source) ? entry.objectURL : "";
}

async function readAvatarBlob(response: Response) {
    const mimeType = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
    if (!AVATAR_MIME_TYPES.has(mimeType)) throw new Error("头像响应不是受支持的图片");
    const size = Number(response.headers.get("Content-Length"));
    if (Number.isFinite(size) && size > MAX_AVATAR_BYTES) throw new Error("头像响应超过大小限制");
    if (!response.body) throw new Error("头像响应为空");
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let bytes = 0;
    try {
        while (true) {
            const result = await reader.read();
            if (result.done) break;
            bytes += result.value.byteLength;
            if (bytes > MAX_AVATAR_BYTES) throw new Error("头像响应超过大小限制");
            chunks.push(new Uint8Array(result.value));
        }
    } finally {
        reader.releaseLock();
    }
    if (!bytes) throw new Error("头像响应为空");
    return new Blob(chunks, { type: mimeType });
}

export async function loadUserAvatar(source: UserAvatarSource): Promise<string> {
    ensureLifecycle();
    if (!currentAccountOwns(source)) return Promise.reject(new DOMException("头像所属账号已变化", "AbortError"));
    if (entry?.source.key === source.key) return entry.promise;
    clearUserAvatarCache();
    const session = captureUserSession();
    if (session.userId !== source.userId) return Promise.reject(new DOMException("头像所属会话已变化", "AbortError"));
    const controller = new AbortController();
    const pending: AvatarEntry = { source, controller, objectURL: "", promise: Promise.resolve("") };
    entry = pending;
    const onSessionAbort = () => {
        if (entry === pending) clearUserAvatarCache();
        else controller.abort();
    };
    session.signal.addEventListener("abort", onSessionAbort, { once: true });
    pending.releaseSession = () => session.signal.removeEventListener("abort", onSessionAbort);
    const timeout = window.setTimeout(() => controller.abort(), AVATAR_TIMEOUT_MS);
    pending.promise = (async () => {
        let objectURL = "";
        try {
            // The source was matched against the current user's canonical endpoint.
            // Do not follow a redirect with credentials to an unrelated destination.
            const response = await fetch(source.requestURL, { credentials: "include", signal: controller.signal, redirect: "error", referrerPolicy: "no-referrer" });
            if (!response.ok) throw new Error(`头像读取失败 (${response.status})`);
            const blob = await readAvatarBlob(response);
            assertCurrentUserSession(session);
            if (controller.signal.aborted || entry !== pending || !currentAccountOwns(source)) throw new DOMException("头像请求已失效", "AbortError");
            objectURL = URL.createObjectURL(blob);
            const image = new Image();
            image.src = objectURL;
            await image.decode();
            assertCurrentUserSession(session);
            if (controller.signal.aborted || entry !== pending || !currentAccountOwns(source)) throw new DOMException("头像请求已失效", "AbortError");
            pending.objectURL = objectURL;
            objectURL = "";
            notify();
            return pending.objectURL;
        } catch (error) {
            controller.abort();
            if (entry === pending) clearUserAvatarCache();
            throw error;
        } finally {
            if (objectURL) URL.revokeObjectURL(objectURL);
            window.clearTimeout(timeout);
            if (entry !== pending) pending.releaseSession?.();
        }
    })();
    return pending.promise;
}

if (import.meta.hot) import.meta.hot.dispose(() => stopLifecycle?.());
