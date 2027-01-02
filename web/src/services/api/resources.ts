import { translate } from "@/i18n";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { workspaceApiPath } from "@/lib/workspace-routes";
import { localForageStorageForScope, removeScopedStorageByPrefix } from "@/lib/localforage-storage";
import { http, apiBaseURL, ApiError } from "@/services/api/request";
import type { OSSConnectionTestInput, OSSConnectionTestResult, OSSProvider, S3Preset } from "@/lib/oss-settings";

export type RemoteResource = {
    id: string;
    userId: string;
    kind: "image" | "video" | "audio" | "file" | string;
    status: "pending" | "ready" | "failed" | "deleted" | string;
    provider: string;
    endpoint: string;
    bucket: string;
    objectKey: string;
    publicUrl: string;
    mimeType: string;
    size: number;
    width?: number;
    height?: number;
    durationMs?: number;
    etag?: string;
    playbackStatus?: string;
    playbackObjectKey?: string;
    playbackError?: string;
    error?: string;
    createdAt: string;
    updatedAt: string;
};

export type UserOSSSetting = {
    enabled: boolean;
    provider: OSSProvider;
    s3Preset: S3Preset;
    region: string;
    endpoint: string;
    cdnBaseUrl: string;
    cdnAuthMode: "" | "public" | "qiniu" | string;
    requireCDN: boolean;
    allowPrivateProxy: boolean;
    cdnIncludeBucket: boolean;
    bucket: string;
    accessKeyId: string;
    hasAccessKeySecret: boolean;
    sessionToken?: string;
    hasSessionToken: boolean;
    pathStyle: boolean;
    allowUserS3: boolean;
    publicBaseUrl: string;
    pathPrefix: string;
    testedAt?: string;
    testedDigest?: string;
    historyCount?: number;
    referencedResourceCount?: number;
    updatedAt?: string;
};

export type UserOSSSettingInput = Pick<UserOSSSetting, "enabled" | "provider" | "s3Preset" | "region" | "endpoint" | "cdnBaseUrl" | "bucket" | "accessKeyId" | "pathPrefix" | "pathStyle"> & {
    accessKeySecret?: string;
    sessionToken?: string;
    cdnAuthMode?: "" | "public" | "qiniu" | string;
    requireCDN?: boolean;
    allowPrivateProxy?: boolean;
    cdnIncludeBucket?: boolean;
};

/** totalBytes = baseBytes（后台全局容量）+ purchasedBytes（当前生效的扩容）。 */
export type AccountFileStorageUsage = {
    usedBytes: number;
    totalBytes: number;
    baseBytes: number;
    purchasedBytes: number;
    nextExpiresAt?: string;
    overLimit: boolean;
    overLimitSince?: string;
    readOnlyAt?: string;
    readOnly: boolean;
};

export type ArkPrivateAssetSync = {
    resourceId: string;
    status: "active" | string;
};

export type ResourceUploadMeta = {
    width?: number;
    height?: number;
    durationMs?: number;
    fileName?: string;
    idempotencyKey?: string;
    expectedUserId?: string;
    signal?: AbortSignal;
};

/**
 * 资源直传失败。
 *
 * `permanent` 是这条边界上唯一重要的信息：媒体直传失败后，调用方默认会把文件留在本机
 * IndexedDB，并由云端数据同步用同一幂等键重传（见 user-data-sync 的 uploadLocalStorageKey）。
 * 但鉴权失效、越权、请求本身不合法这几类失败重传多少次都是同样结果，把它们也归入
 * "稍后自动同步" 等于向用户撒谎，必须当场抛出。
 */
export class ResourceUploadError extends Error {
    readonly status?: number;
    /** true 表示重试不会自愈，调用方不得降级为本地暂存。 */
    readonly permanent: boolean;

    constructor(message: string, options: { status?: number; permanent: boolean; cause?: unknown }) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = "ResourceUploadError";
        this.status = options.status;
        this.permanent = options.permanent;
    }
}

const resourceCache = new Map<string, RemoteResource>();
const resourceRequests = new Map<string, Promise<RemoteResource>>();
const missingResourceIds = new Set<string>();
export type ResourceAccessPurpose = "display" | "copy" | "download" | "browser-process" | "provider-input" | "ecommerce-export";
export type ResourceAccessVariant = "original" | "playback" | "thumbnail";
export type ResourceAccess = {
    resourceId: string;
    requestedVariant: ResourceAccessVariant;
    actualVariant: ResourceAccessVariant;
    url: string;
    delivery: "cdn" | "origin" | "platform-local" | "platform-proxy";
    issuedAt: string;
    expiresAt?: string;
    refreshAt: string;
    revision: string;
    fallbackReason?: string;
    originalWidth?: number;
    originalHeight?: number;
};

export type ResourceAccessFetchOptions = {
    /** Bypass both in-memory and persisted display-address caches. */
    forceRefresh?: boolean;
};

type ResourceAccessBatchItem = { resourceId: string; access?: ResourceAccess; error?: { msg?: string } };
type CachedResourceAccess = { value: ResourceAccess; expiresAt: number; epoch: string; version: string };
type ResourceAccessRequestPayload = {
    resourceId: string;
    purpose: ResourceAccessPurpose;
    variant: ResourceAccessVariant;
    downloadName?: string;
};
type PendingResourceAccess = {
    key: string;
    logicalKey: string;
    scope: string;
    generation: number;
    epoch: string;
    version: string;
    payload: ResourceAccessRequestPayload;
    resolve: (value: ResourceAccess) => void;
    reject: (reason?: unknown) => void;
};
const accessCache = new Map<string, CachedResourceAccess>();
const accessRequests = new Map<string, Promise<ResourceAccess>>();
const forcedAccessRequests = new Map<string, Promise<ResourceAccess>>();
const pendingResourceAccess = new Map<string, PendingResourceAccess>();
let resourceAccessBatchTimer: ReturnType<typeof setTimeout> | undefined;
const PERSISTED_DISPLAY_ACCESS_PREFIX = "resource-access-v";
const ACCESS_EPOCH_PREFIX = "resource-access-epoch-v1:";
const ACCESS_VERSION_PREFIX = "resource-access-version-v1:";
const PLATFORM_ACCESS_EPOCH_KEY = "resource-access-platform-epoch-v1";
const accessTokenMemory = new Map<string, string>();
let tokenStorage: Storage | null | undefined;
let tokenStorageFailed = false;
const observedAccessEpochs = new Map<string, string>();
const accessInvalidationListeners = new Set<() => void>();
let accessInvalidationRevision = 0;
let accessEventWindow: Window | undefined;
let accessInvalidationChannel: BroadcastChannel | undefined;

function accessEpochStorageKey(scope: string) {
    return `${ACCESS_EPOCH_PREFIX}${scope}`;
}

function accessVersionStorageKey(scope: string, logicalKey: string) {
    return `${ACCESS_VERSION_PREFIX}${scope}:${logicalKey}`;
}

function accessTokenStorage() {
    try {
        const storage = typeof window === "undefined" ? null : window.localStorage || null;
        if (storage !== tokenStorage) {
            tokenStorage = storage;
            tokenStorageFailed = false;
            accessTokenMemory.clear();
        }
        return tokenStorageFailed ? null : storage;
    } catch {
        tokenStorageFailed = true;
        return null;
    }
}

function readAccessToken(key: string) {
    try {
        return accessTokenStorage()?.getItem(key) || null;
    } catch {
        tokenStorageFailed = true;
        return null;
    }
}

function newAccessToken() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function ensureAccessToken(key: string) {
    const stored = readAccessToken(key);
    if (stored) {
        accessTokenMemory.set(key, stored);
        return stored;
    }
    // Once persistent storage fails, keep one stable in-memory generation.
    // Recreating it per request would make concurrent media cancel each other.
    if (!accessTokenStorage()) {
        const memory = accessTokenMemory.get(key);
        if (memory) return memory;
    }
    return rotateAccessToken(key);
}

function currentAccessToken(key: string) {
    return ensureAccessToken(key);
}

function rotateAccessToken(key: string) {
    const token = newAccessToken();
    let effective = token;
    const storage = accessTokenStorage();
    if (storage) {
        try {
            storage.setItem(key, token);
            effective = storage.getItem(key) || token;
        } catch {
            // Do not read back the old persistent token after a failed write.
            // This session uses memory only, including for display descriptors.
            tokenStorageFailed = true;
        }
    }
    accessTokenMemory.set(key, effective);
    return effective;
}

function ensureAccessEpoch(scope: string) {
    return `${ensureAccessToken(PLATFORM_ACCESS_EPOCH_KEY)}.${ensureAccessToken(accessEpochStorageKey(scope))}`;
}

function currentAccessEpoch(scope: string) {
    return ensureAccessEpoch(scope);
}

function ensureAccessVersion(scope: string, logicalKey: string) {
    return ensureAccessToken(accessVersionStorageKey(scope, logicalKey));
}

function currentAccessVersion(scope: string, logicalKey: string) {
    return currentAccessToken(accessVersionStorageKey(scope, logicalKey));
}

function accessTokensCurrent(scope: string, logicalKey: string, epoch: string, version: string) {
    return scope === getActiveUserScope() && epoch === currentAccessEpoch(scope) && version === currentAccessVersion(scope, logicalKey);
}

function persistedDisplayAccessKey(resourceId: string, variant: ResourceAccessVariant, epoch: string, version: string) {
    const schemaVersion = variant === "thumbnail" ? 2 : 1;
    return `${PERSISTED_DISPLAY_ACCESS_PREFIX}${schemaVersion}:${resourceId}:${variant}:${epoch}:${version}`;
}

function shouldPersistDisplayAccess(value: ResourceAccess) {
    // 只跨页面缓存 OSS/CDN 直连地址；平台本地/代理地址仍只在内存中保留，避免把平台签名凭据落到持久存储。
    return value.delivery === "cdn" || value.delivery === "origin";
}

function resourceAccessCacheExpiry(value: ResourceAccess, now = Date.now()) {
    const expiresAt = value.expiresAt ? new Date(value.expiresAt).getTime() : Number.NaN;
    if (Number.isFinite(expiresAt) && expiresAt <= now + 1_000) return now;
    const refreshAt = value.refreshAt ? new Date(value.refreshAt).getTime() : Number.NaN;
    const candidates = [Number.isFinite(refreshAt) && refreshAt > now ? refreshAt : Number.POSITIVE_INFINITY, Number.isFinite(expiresAt) && expiresAt > now ? expiresAt - 15_000 : Number.POSITIVE_INFINITY].filter(Number.isFinite);
    if (candidates.length) return Math.max(now, Math.min(...candidates));
    return now + 5 * 60_000;
}

async function readPersistedDisplayAccess(scope: string, resourceId: string, variant: ResourceAccessVariant, epoch: string, version: string): Promise<CachedResourceAccess | undefined> {
    if (!accessTokenStorage()) return undefined;
    const storageKey = persistedDisplayAccessKey(resourceId, variant, epoch, version);
    try {
        const raw = await localForageStorageForScope(scope).getItem(storageKey);
        if (!raw) return undefined;
        const parsed = JSON.parse(raw) as Partial<CachedResourceAccess>;
        if (!parsed.value?.url || !shouldPersistDisplayAccess(parsed.value) || typeof parsed.expiresAt !== "number" || parsed.epoch !== epoch || parsed.version !== version) {
            await localForageStorageForScope(scope).removeItem(storageKey);
            return undefined;
        }
        const actualExpiresAt = parsed.value.expiresAt ? new Date(parsed.value.expiresAt).getTime() : Number.NaN;
        if (parsed.expiresAt <= Date.now() || (Number.isFinite(actualExpiresAt) && actualExpiresAt <= Date.now() + 1_000)) {
            await localForageStorageForScope(scope).removeItem(storageKey);
            return undefined;
        }
        return parsed as CachedResourceAccess;
    } catch {
        // 签名地址缓存只是性能优化，存储不可用或数据损坏时继续走后端签发。
        return undefined;
    }
}

async function persistDisplayAccess(scope: string, resourceId: string, variant: ResourceAccessVariant, logicalKey: string, entry: CachedResourceAccess) {
    if (!accessTokensCurrent(scope, logicalKey, entry.epoch, entry.version)) return;
    if (!accessTokenStorage() || !shouldPersistDisplayAccess(entry.value) || entry.expiresAt <= Date.now()) return;
    try {
        await localForageStorageForScope(scope).setItem(persistedDisplayAccessKey(resourceId, variant, entry.epoch, entry.version), JSON.stringify(entry));
    } catch {
        // 不把本地缓存失败升级为资源访问失败。
    }
}
let accessGeneration = 0;

export function subscribeResourceAccessInvalidation(listener: () => void) {
    installResourceAccessInvalidationEvents();
    syncResourceAccessEpoch(getActiveUserScope());
    accessInvalidationListeners.add(listener);
    return () => {
        accessInvalidationListeners.delete(listener);
    };
}

export function getResourceAccessInvalidationSnapshot() {
    return accessInvalidationRevision;
}

function notifyResourceAccessInvalidation() {
    accessInvalidationRevision += 1;
    accessInvalidationListeners.forEach((listener) => listener());
}

function syncResourceAccessEpoch(scope: string) {
    const epoch = currentAccessEpoch(scope);
    const previous = observedAccessEpochs.get(scope);
    observedAccessEpochs.set(scope, epoch);
    if (previous && previous !== epoch) {
        accessCache.clear();
        accessRequests.clear();
        forcedAccessRequests.clear();
        notifyResourceAccessInvalidation();
    }
    return epoch;
}

function installResourceAccessInvalidationEvents() {
    if (typeof window === "undefined" || accessEventWindow === window || !window.addEventListener) return;
    accessEventWindow = window;
    window.addEventListener("storage", (event) => {
        const scope = getActiveUserScope();
        if (event.key === null || event.key === PLATFORM_ACCESS_EPOCH_KEY || event.key === accessEpochStorageKey(scope)) syncResourceAccessEpoch(scope);
        else if (event.key.startsWith(`${ACCESS_VERSION_PREFIX}${scope}:`)) {
            accessCache.clear();
            // Requests are already keyed by version. Keep unrelated in-flight
            // entries so another lookup cannot replace a queued resolver.
        }
    });
    if (typeof window.BroadcastChannel === "function") {
        try {
            accessInvalidationChannel?.close();
            accessInvalidationChannel = new window.BroadcastChannel("yingce-resource-access");
            accessInvalidationChannel.onmessage = () => syncResourceAccessEpoch(getActiveUserScope());
        } catch {
            accessInvalidationChannel = undefined;
        }
    }
}

export function invalidateResourceAccessForSettings(kind: "platform" | "user", scope = getActiveUserScope()) {
    installResourceAccessInvalidationEvents();
    const previousEpoch = currentAccessEpoch(scope);
    rotateAccessToken(kind === "platform" ? PLATFORM_ACCESS_EPOCH_KEY : accessEpochStorageKey(scope));
    if (scope === getActiveUserScope() || kind === "platform") syncResourceAccessEpoch(getActiveUserScope());
    if (accessTokenStorage()) {
        try {
            accessInvalidationChannel?.postMessage({ kind, scope });
        } catch {
            /* Storage events and lookup checks still observe the new token. */
        }
        void removeScopedStorageByPrefix(PERSISTED_DISPLAY_ACCESS_PREFIX, scope, previousEpoch);
    }
}

/**
 * Drop every in-memory access descriptor when the authenticated scope changes.
 * Signed URLs are credentials, so an old request must not be allowed to publish
 * its result into the next account's cache after a logout/login race.
 */
export function clearResourceAccessCache() {
    const scope = getActiveUserScope();
    // A fresh unique token invalidates every generation in this scope without
    // relying on a counter that resets when the page reloads.
    const previousEpoch = currentAccessEpoch(scope);
    rotateAccessToken(accessEpochStorageKey(scope));
    observedAccessEpochs.set(scope, currentAccessEpoch(scope));
    accessGeneration += 1;
    if (resourceAccessBatchTimer !== undefined) {
        clearTimeout(resourceAccessBatchTimer);
        resourceAccessBatchTimer = undefined;
    }
    const abortError = resourceAccessAbortError();
    pendingResourceAccess.forEach((entry) => entry.reject(abortError));
    pendingResourceAccess.clear();
    accessCache.clear();
    accessRequests.clear();
    forcedAccessRequests.clear();
    resourceCache.clear();
    resourceRequests.clear();
    missingResourceIds.clear();
    notifyResourceAccessInvalidation();
    // Only cached display addresses from the previous generation are removed;
    // unrelated app state, the shared localForage database, and entries written
    // under the new token stay untouched.
    if (accessTokenStorage()) void removeScopedStorageByPrefix(PERSISTED_DISPLAY_ACCESS_PREFIX, scope, previousEpoch);
}

export function resourceStorageKey(id: string) {
    return `resource:${id}`;
}

export function getUserOSSSetting(signal?: AbortSignal) {
    return http.get<{ setting: UserOSSSetting }>("/settings/oss", { signal });
}

export async function updateUserOSSSetting(input: UserOSSSettingInput) {
    const scope = getActiveUserScope();
    const result = await http.patch<{ setting: UserOSSSetting }>("/settings/oss", input);
    invalidateResourceAccessForSettings("user", scope);
    return result;
}

export function testUserOSSConnection(input: OSSConnectionTestInput) {
    return http.post<OSSConnectionTestResult>("/settings/oss/test", input);
}

export async function getAccountFileStorageUsage() {
    const data = await http.get<{ usage: AccountFileStorageUsage }>("/resources/storage-usage");
    return data.usage;
}

export async function syncResourceToArkPrivateAsset(id: string) {
    const data = await http.post<{ sync: ArkPrivateAssetSync }>(`/resources/${encodeURIComponent(id)}/ark-private-asset`);
    return data.sync;
}

const BARE_RESOURCE_ID_PATTERN = /^[0-9a-f]{32}$/i;

export function resourceIdFromStorageKey(storageKey?: string) {
    const trimmed = storageKey?.trim() || "";
    if (trimmed.startsWith("resource:")) return trimmed.slice("resource:".length).trim();
    return BARE_RESOURCE_ID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : "";
}

export function isResourceUrl(url?: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    const path = url?.split(/[?#]/, 1)[0] || "";
    return path.startsWith(`${base}/resources/`) && path.endsWith("/file");
}

// 超过该阈值（与后端单请求 multipart 上限 50MB 一致）的本地媒体走分片上传，避免大视频导入失败。
const CHUNK_UPLOAD_THRESHOLD = 50 << 20;
const CHUNK_UPLOAD_RETRIES = 2;

type ResourceUploadTicket = { transport: "server"; uploadId?: string } | { transport: "complete"; resource: RemoteResource } | { transport: "direct"; uploadId: string; method: "PUT"; url: string; headers: Record<string, string>; expiresAt: string };

export async function uploadResourceFile(file: Blob, kind: "image" | "video" | "audio" | "file", meta?: ResourceUploadMeta, onProgress?: (uploadedBytes: number, totalBytes: number) => void): Promise<RemoteResource> {
    const name = meta?.fileName || (file instanceof File ? file.name : `${kind}.${extensionFromMime(file.type, kind)}`);
    const session = captureUserSession();
    const controller = new AbortController();
    const abort = () => controller.abort();
    session.signal.addEventListener("abort", abort, { once: true });
    meta?.signal?.addEventListener("abort", abort, { once: true });
    if (session.signal.aborted || meta?.signal?.aborted) controller.abort();
    const uploadMeta: ResourceUploadMeta = { ...meta, expectedUserId: meta?.expectedUserId || session.scope, idempotencyKey: meta?.idempotencyKey || crypto.randomUUID(), signal: controller.signal };
    let directUploadId: string | undefined;
    try {
        const ticket = await http.post<ResourceUploadTicket>(
            "/resources/direct-uploads",
            { fileName: name, kind, size: file.size, mimeType: file.type || "application/octet-stream", width: meta?.width, height: meta?.height, durationMs: meta?.durationMs },
            scopedUploadConfig(uploadMeta, uploadRequestConfig(uploadMeta.idempotencyKey)),
        );
        let resource: RemoteResource;
        if (ticket.transport === "complete") resource = ticket.resource;
        else if (ticket.transport === "server") {
            directUploadId = ticket.uploadId;
            resource = await uploadResourceViaServer(file, name, kind, uploadMeta, onProgress, ticket.uploadId);
        } else {
            directUploadId = ticket.uploadId;
            try {
                await putResourceDirectly(ticket, file, uploadMeta.signal!, onProgress);
            } catch (error) {
                if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
                // PUT 响应可能丢失。先由服务端核验对象，避免重传已成功的文件。
            }
            const path = `/resources/direct-uploads/${encodeURIComponent(ticket.uploadId)}`;
            try {
                resource = (await http.post<{ resource: RemoteResource }>(`${path}/complete`, undefined, scopedUploadConfig(uploadMeta, uploadRequestConfig(undefined, file.size)))).resource;
            } catch (error) {
                if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
                if (error instanceof ApiError && !error.retryable && error.reason !== "direct_upload_incomplete") throw error;
                const state = await http.get<{ status: "pending" | "ready" | "failed"; resource?: RemoteResource }>(path, scopedUploadConfig(uploadMeta, uploadRequestConfig()));
                if (state.status === "ready" && state.resource) resource = state.resource;
                else {
                    if (state.status !== "pending") throw new ResourceUploadError(translate("create.resourceFeedback.sessionEnded"), { permanent: true });
                    const fallback = await http.post<{ transport: "server"; uploadId: string } | { transport: "complete"; resource: RemoteResource }>(`${path}/fallback`, undefined, scopedUploadConfig(uploadMeta, uploadRequestConfig()));
                    resource = fallback.transport === "complete" ? fallback.resource : await uploadResourceViaServer(file, name, kind, uploadMeta, onProgress, fallback.uploadId);
                }
            }
        }
        assertCurrentUserSession(session);
        scopedUploadConfig(uploadMeta);
        resourceCache.set(resourceCacheKey(resource.id), resource);
        return resource;
    } catch (error) {
        assertCurrentUserSession(session);
        if (controller.signal.aborted && directUploadId && session.scope === getActiveUserScope() && !session.signal.aborted) {
            await http.delete(`/resources/direct-uploads/${encodeURIComponent(directUploadId)}`, scopedUploadConfig({ ...uploadMeta, signal: undefined }, uploadRequestConfig())).catch(() => undefined);
        }
        if (controller.signal.aborted) throw new DOMException(translate("create.resourceFeedback.cancelled"), "AbortError");
        throw normalizeUploadError(error);
    } finally {
        session.signal.removeEventListener("abort", abort);
        meta?.signal?.removeEventListener("abort", abort);
    }
}

function putResourceDirectly(ticket: Extract<ResourceUploadTicket, { transport: "direct" }>, file: Blob, signal: AbortSignal, onProgress?: (uploadedBytes: number, totalBytes: number) => void) {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new DOMException(translate("create.resourceFeedback.cancelled"), "AbortError"));
        const xhr = new XMLHttpRequest();
        const abort = () => xhr.abort();
        const finish = (error?: Error) => {
            signal.removeEventListener("abort", abort);
            xhr.onload = xhr.onerror = xhr.ontimeout = xhr.onabort = null;
            xhr.upload.onprogress = null;
            if (error) reject(error);
            else resolve();
        };
        xhr.open(ticket.method, ticket.url);
        xhr.withCredentials = false;
        xhr.timeout = uploadTimeoutMs(file.size);
        for (const [key, value] of Object.entries(ticket.headers)) xhr.setRequestHeader(key, value);
        xhr.upload.onprogress = ({ loaded }) => onProgress?.(Math.min(loaded, file.size), file.size);
        xhr.onload = () => finish(xhr.status >= 200 && xhr.status < 300 ? undefined : new Error(translate("create.resourceFeedback.storageUploadFailed", { status: xhr.status })));
        xhr.onerror = () => finish(new Error(translate("create.resourceFeedback.connectionFailed")));
        xhr.ontimeout = () => finish(new Error(translate("create.resourceFeedback.timedOut")));
        xhr.onabort = () => finish(new DOMException(translate("create.resourceFeedback.cancelled"), "AbortError"));
        signal.addEventListener("abort", abort, { once: true });
        try {
            xhr.send(file);
        } catch {
            finish(new Error(translate("create.resourceFeedback.startFailed")));
        }
    });
}

async function uploadResourceViaServer(file: Blob, name: string, kind: "image" | "video" | "audio" | "file", meta: ResourceUploadMeta, onProgress?: (uploadedBytes: number, totalBytes: number) => void, uploadId?: string) {
    if (file.size > CHUNK_UPLOAD_THRESHOLD) return uploadFileInChunks(file, name, kind, meta, onProgress, uploadId);
    const formData = new FormData();
    formData.append("kind", kind);
    formData.append("file", file, name);
    if (uploadId) formData.append("uploadId", uploadId);
    if (meta.width) formData.append("width", String(Math.round(meta.width)));
    if (meta.height) formData.append("height", String(Math.round(meta.height)));
    if (meta.durationMs) formData.append("durationMs", String(Math.round(meta.durationMs)));
    const data = await http.post<{ resource: RemoteResource }>("/resources", formData, {
        ...scopedUploadConfig(meta, uploadRequestConfig(meta.idempotencyKey, file.size)),
        onUploadProgress: onProgress
            ? ({ loaded, total }) => {
                  if (total && total > 0) onProgress(Math.min(file.size, (file.size * loaded) / total), file.size);
              }
            : undefined,
    });
    return data.resource;
}

// 分片上传：POST 开始会话 → 逐片 PUT 原始二进制（每片 8MB）→ POST 合并落库。
// 单请求体积小、可断点续传/失败重试；单文件不再受 50MB 限制（仅日/总量配额约束）。
async function uploadFileInChunks(file: Blob, name: string, kind: "image" | "video" | "audio" | "file", meta: ResourceUploadMeta | undefined, onProgress?: (uploadedBytes: number, totalBytes: number) => void, uploadId?: string) {
    // 片级失败通常意味着会话过期/网络抖动：整体重开一次会话重传（整传重试）。
    for (let attempt = 0; attempt < CHUNK_UPLOAD_RETRIES; attempt++) {
        try {
            return await runChunkedUpload(file, name, kind, meta, onProgress, uploadId);
        } catch (error) {
            if (meta?.signal?.aborted || (meta?.expectedUserId && meta.expectedUserId !== getActiveUserScope())) throw error;
            if (attempt === CHUNK_UPLOAD_RETRIES - 1) throw error;
        }
    }
    throw new Error(translate("library.assets.batch.uploadFailed"));
}

async function runChunkedUpload(file: Blob, name: string, kind: "image" | "video" | "audio" | "file", meta: ResourceUploadMeta | undefined, onProgress?: (uploadedBytes: number, totalBytes: number) => void, uploadId?: string) {
    const session = await http.post<{ uploadId: string; chunkSize: number; chunkCount: number }>(
        "/resources/uploads",
        { fileName: name, kind, size: file.size, width: meta?.width, height: meta?.height, durationMs: meta?.durationMs, uploadId, idempotencyKey: meta?.idempotencyKey },
        scopedUploadConfig(meta, uploadRequestConfig(meta?.idempotencyKey)),
    );
    for (let index = 0; index < session.chunkCount; index++) {
        const start = index * session.chunkSize;
        const end = Math.min(file.size, start + session.chunkSize);
        const blob = file.slice(start, end);
        // raw 二进制直传，与后端按裸 body 逐片落盘对齐。
        await http.put<{ index: number }>(`/resources/uploads/${encodeURIComponent(session.uploadId)}/chunks/${index}`, blob, {
            ...scopedUploadConfig(meta),
            timeout: uploadTimeoutMs(blob.size),
            headers: { ...scopedUploadConfig(meta).headers, "Content-Type": "application/octet-stream" },
            onUploadProgress: onProgress ? ({ loaded }) => onProgress(start + Math.min(loaded, blob.size), file.size) : undefined,
        });
        onProgress?.(Math.min(end, file.size), file.size);
    }
    // 合并时后端要把整份文件写入存储（对象存储为同步上传），超时按整份大小计算。
    const complete = await http.post<{ resource: RemoteResource }>(`/resources/uploads/${encodeURIComponent(session.uploadId)}/complete`, undefined, { ...scopedUploadConfig(meta), timeout: uploadTimeoutMs(file.size) });
    return complete.resource;
}

// 失败分类直接复用 request() 已经算好的 ApiError.retryable（408/425/429/5xx 可重试），
// 不在这里另起一套响应码判断，避免两处规则漂移。
// 差别只有一处：没有拿到任何 HTTP 响应（断网、超时）时 retryable 为 false，
// 但这种失败恰恰是最该退回本机等待重传的，因此单独按瞬时处理。
function normalizeUploadError(error: unknown): ResourceUploadError {
    if (error instanceof ResourceUploadError) return error;
    // 请求取消不是上传失败，保持原始语义交给调用方。
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof ApiError) {
        const status = error.status;
        const permanent = status !== undefined && !error.retryable && error.reason !== "direct_upload_busy";
        // 超过 multipart 上限时，按当前界面语言说明文件大小限制。
        if (status === 400 && /body too large|MaxBytes/i.test(error.message)) {
            return new ResourceUploadError(translate("create.resourceFeedback.bodyTooLarge"), { status, permanent: true, cause: error });
        }
        if (status === 413) return new ResourceUploadError(translate("create.resourceFeedback.tooLarge"), { status, permanent: true, cause: error });
        return new ResourceUploadError(error.message || translate("library.assets.batch.uploadFailed"), { status, permanent, cause: error });
    }
    return new ResourceUploadError(error instanceof Error ? error.message : translate("library.assets.batch.uploadFailed"), { permanent: false, cause: error });
}

export async function importResourceFromUrl(url: string, kind: "image" | "video" | "audio" | "file", meta?: Omit<ResourceUploadMeta, "fileName"> & { timeoutMs?: number }) {
    const session = meta?.signal || meta?.expectedUserId ? captureUserSession() : undefined;
    const config = uploadRequestConfig(meta?.idempotencyKey);
    if (meta?.timeoutMs && meta.timeoutMs > 0) config.timeout = meta.timeoutMs;
    const data = await http.post<{ resource: RemoteResource }>("/resources/import", { url, kind, width: meta?.width, height: meta?.height, durationMs: meta?.durationMs }, session ? scopedUploadConfig(meta, config) : config);
    if (session) {
        assertCurrentUserSession(session);
        meta?.signal?.throwIfAborted();
        if (meta?.expectedUserId && data.resource.userId !== meta.expectedUserId) throw new Error(translate("create.resourceFeedback.workspaceMismatch"));
    }
    resourceCache.set(resourceCacheKey(data.resource.id), data.resource);
    return data.resource;
}

const UPLOAD_TIMEOUT_FLOOR_MS = 60_000;
const UPLOAD_TIMEOUT_CEIL_MS = 15 * 60_000;
// 按 64KB/s（约 0.5Mbps）的保守上行带宽估算传输时间，再加一分钟留给服务端保存；50MB 约 14 分钟，仍在 15 分钟上限内。
// 固定 60s 会让慢网下的大文件必然超时，退回本机后在同步时再完整重传一遍。
const UPLOAD_MIN_BYTES_PER_SECOND = 64 * 1024;

export function uploadTimeoutMs(bytes = 0) {
    const transferMs = Math.ceil(Math.max(0, bytes) / UPLOAD_MIN_BYTES_PER_SECOND) * 1000;
    return Math.min(UPLOAD_TIMEOUT_CEIL_MS, UPLOAD_TIMEOUT_FLOOR_MS + transferMs);
}

function uploadRequestConfig(idempotencyKey?: string, bytes?: number) {
    const value = idempotencyKey?.trim();
    return { timeout: uploadTimeoutMs(bytes), ...(value ? { headers: { "X-Idempotency-Key": value } } : {}) };
}

function scopedUploadConfig(meta?: ResourceUploadMeta, config?: ReturnType<typeof uploadRequestConfig>) {
    if (meta?.signal?.aborted || (meta?.expectedUserId && meta.expectedUserId !== getActiveUserScope())) throw new DOMException(translate("create.flow.accountChanged"), "AbortError");
    return { ...config, signal: meta?.signal, headers: { ...config?.headers, ...(meta?.expectedUserId ? { "X-Canvas-Expected-User": meta.expectedUserId } : {}) } };
}

export function getResource(id: string): Promise<RemoteResource> {
    const generation = accessGeneration;
    const scope = getActiveUserScope();
    const cacheKey = resourceCacheKey(id);
    const cached = resourceCache.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    if (missingResourceIds.has(cacheKey)) return Promise.reject(new Error(translate("create.resourceFeedback.missing")));
    const pending = resourceRequests.get(cacheKey);
    if (pending) return pending;
    const task = http
        .get<{ resource: RemoteResource }>(`/resources/${encodeURIComponent(id)}`)
        .then((data) => {
            assertResourceRequestCurrent(generation, scope);
            resourceCache.set(cacheKey, data.resource);
            return data.resource;
        })
        .catch((error) => {
            assertResourceRequestCurrent(generation, scope);
            if (error instanceof ApiError && error.status === 404) missingResourceIds.add(cacheKey);
            throw error;
        })
        .finally(() => {
            if (resourceRequests.get(cacheKey) === task) resourceRequests.delete(cacheKey);
        });
    resourceRequests.set(cacheKey, task);
    return task;
}

// refreshResource 绕过缓存强制拉取资源最新状态（转码副本就绪轮询用），并回写缓存。
export function refreshResource(id: string): Promise<RemoteResource> {
    const generation = accessGeneration;
    const scope = getActiveUserScope();
    const cacheKey = resourceCacheKey(id);
    return http.get<{ resource: RemoteResource }>(`/resources/${encodeURIComponent(id)}`, { timeout: 15_000 }).then((data) => {
        assertResourceRequestCurrent(generation, scope);
        resourceCache.set(cacheKey, data.resource);
        missingResourceIds.delete(cacheKey);
        return data.resource;
    });
}

function assertResourceRequestCurrent(generation: number, scope: string) {
    if (generation !== accessGeneration || scope !== getActiveUserScope()) {
        throw new DOMException(translate("create.resourceFeedback.requestInvalidated"), "AbortError");
    }
}

const RESOURCE_ACCESS_BATCH_LIMIT = 100;
const RESOURCE_ACCESS_BATCH_DELAY_MS = 16;

function resourceAccessAbortError() {
    return new DOMException(translate("create.resourceFeedback.accessInvalidated"), "AbortError");
}

function scheduleResourceAccessBatch() {
    if (resourceAccessBatchTimer !== undefined) return;
    resourceAccessBatchTimer = setTimeout(() => {
        resourceAccessBatchTimer = undefined;
        void flushResourceAccessBatch();
    }, RESOURCE_ACCESS_BATCH_DELAY_MS);
}

function enqueueResourceAccess(entry: Omit<PendingResourceAccess, "resolve" | "reject">) {
    return new Promise<ResourceAccess>((resolve, reject) => {
        pendingResourceAccess.set(entry.key, { ...entry, resolve, reject });
        scheduleResourceAccessBatch();
    });
}

async function completeResourceAccessBatchEntry(entry: PendingResourceAccess, item: ResourceAccessBatchItem | undefined) {
    if (entry.generation !== accessGeneration || !accessTokensCurrent(entry.scope, entry.logicalKey, entry.epoch, entry.version)) throw resourceAccessAbortError();
    if (!item?.access?.url) throw new Error(item?.error?.msg || translate("create.resourceFeedback.noAccessUrl"));
    const value = item.access;
    const cachedEntry = { value, expiresAt: resourceAccessCacheExpiry(value), epoch: entry.epoch, version: entry.version } satisfies CachedResourceAccess;
    if (cachedEntry.expiresAt > Date.now()) {
        accessCache.set(entry.key, cachedEntry);
        if (entry.payload.purpose === "display") await persistDisplayAccess(entry.scope, entry.payload.resourceId, entry.payload.variant, entry.logicalKey, cachedEntry);
    }
    if (entry.generation !== accessGeneration || !accessTokensCurrent(entry.scope, entry.logicalKey, entry.epoch, entry.version)) {
        accessCache.delete(entry.key);
        if (entry.payload.purpose === "display") {
            try {
                await localForageStorageForScope(entry.scope).removeItem(persistedDisplayAccessKey(entry.payload.resourceId, entry.payload.variant, entry.epoch, entry.version));
            } catch {
                // Stale cache cleanup is best-effort; the request result is still discarded.
            }
        }
        throw resourceAccessAbortError();
    }
    return value;
}

async function flushResourceAccessBatch() {
    const currentScope = getActiveUserScope();
    const currentGeneration = accessGeneration;
    const queuedEntries = Array.from(pendingResourceAccess.values());
    pendingResourceAccess.clear();
    const entries: PendingResourceAccess[] = [];
    for (const entry of queuedEntries) {
        if (entry.scope !== currentScope || entry.generation !== currentGeneration || !accessTokensCurrent(entry.scope, entry.logicalKey, entry.epoch, entry.version)) entry.reject(resourceAccessAbortError());
        else if (entries.length < RESOURCE_ACCESS_BATCH_LIMIT) entries.push(entry);
        else pendingResourceAccess.set(entry.key, entry);
    }
    if (!entries.length) {
        if (pendingResourceAccess.size) scheduleResourceAccessBatch();
        return;
    }

    try {
        const data = await http.post<{ items: ResourceAccessBatchItem[] }>(
            "/resources/access",
            entries.map((entry) => entry.payload),
            { timeout: 15_000 },
        );
        await Promise.all(
            entries.map(async (entry, index) => {
                try {
                    const access = await completeResourceAccessBatchEntry(entry, data.items?.[index]);
                    if (entry.generation !== accessGeneration || !accessTokensCurrent(entry.scope, entry.logicalKey, entry.epoch, entry.version)) throw resourceAccessAbortError();
                    entry.resolve(access);
                } catch (error) {
                    entry.reject(error);
                }
            }),
        );
    } catch (error) {
        entries.forEach((entry) => entry.reject(error));
    } finally {
        if (pendingResourceAccess.size) scheduleResourceAccessBatch();
    }
}

export async function getResourceAccess(storageKey: string | undefined, purpose: ResourceAccessPurpose = "display", variant: ResourceAccessVariant = "original", downloadName = "", fetchOptions: ResourceAccessFetchOptions = {}) {
    const id = resourceIdFromStorageKey(storageKey);
    if (!id) throw new Error(translate("create.resourceFeedback.uploadPending"));
    const scope = getActiveUserScope();
    installResourceAccessInvalidationEvents();
    const generation = accessGeneration;
    const logicalKey = `${scope}:${id}:${purpose}:${variant}:${downloadName}`;
    const epoch = syncResourceAccessEpoch(scope);
    let version = ensureAccessVersion(scope, logicalKey);
    const forceRefresh = fetchOptions.forceRefresh === true;
    if (forceRefresh) {
        const refreshing = forcedAccessRequests.get(`${logicalKey}:${epoch}:${version}`);
        if (refreshing) {
            const access = await refreshing;
            if (generation !== accessGeneration || !accessTokensCurrent(scope, logicalKey, epoch, version)) throw resourceAccessAbortError();
            return access;
        }
        // Rotate the per-key version so an in-flight request from the previous
        // version cannot be returned or publish its stale address.
        const previousVersion = version;
        accessCache.delete(`${logicalKey}:${epoch}:${previousVersion}`);
        version = rotateAccessToken(accessVersionStorageKey(scope, logicalKey));
        if (purpose === "display" && accessTokenStorage()) void Promise.resolve(localForageStorageForScope(scope).removeItem(persistedDisplayAccessKey(id, variant, epoch, previousVersion))).catch(() => {});
    }
    const assertCurrent = () => {
        if (generation !== accessGeneration || !accessTokensCurrent(scope, logicalKey, epoch, version)) throw resourceAccessAbortError();
    };
    const key = `${logicalKey}:${epoch}:${version}`;
    if (!forceRefresh) {
        const cached = accessCache.get(key);
        if (cached && cached.expiresAt > Date.now()) {
            assertCurrent();
            return cached.value;
        }
        if (cached) accessCache.delete(key);
        const pending = accessRequests.get(key);
        if (pending) {
            const access = await pending;
            assertCurrent();
            return access;
        }
    }
    let request!: Promise<ResourceAccess>;
    request = (async () => {
        try {
            // 只跨页面复用普通展示地址。下载和模型输入地址可能包含更敏感的权限/文件名，仍只保留内存缓存。
            if (!forceRefresh && purpose === "display") {
                const persisted = await readPersistedDisplayAccess(scope, id, variant, epoch, version);
                assertCurrent();
                if (persisted) {
                    accessCache.set(key, persisted);
                    return persisted.value;
                }
            }
            assertCurrent();
            const access = await enqueueResourceAccess({
                key,
                logicalKey,
                scope,
                generation,
                epoch,
                version,
                payload: { resourceId: id, purpose, variant, ...(downloadName ? { downloadName } : {}) },
            });
            assertCurrent();
            return access;
        } catch (error) {
            if (error instanceof ApiError) throw new Error(error.message || translate("create.resourceFeedback.storageUrlFailed"));
            throw error;
        } finally {
            if (accessRequests.get(key) === request) accessRequests.delete(key);
            if (forcedAccessRequests.get(key) === request) forcedAccessRequests.delete(key);
        }
    })();
    accessRequests.set(key, request);
    if (forceRefresh) forcedAccessRequests.set(key, request);
    const access = await request;
    assertCurrent();
    return access;
}

/** 模型上游读取资源使用更长 TTL，但仍走统一资源访问合同。 */
export async function getResourceInputURL(storageKey?: string) {
    return (await getResourceAccess(storageKey, "provider-input")).url;
}

/**
 * Resolve a platform delivery URL against the configured API origin.
 *
 * Cloud deliveries are already absolute CDN/origin URLs. Local/proxy
 * deliveries are intentionally returned by the backend as controlled API
 * paths; when the frontend talks to a separate backend origin, resolving the
 * path here prevents a Blob read from accidentally targeting the web origin.
 */
export function resolveResourceAccessURL(url: string) {
    if (!url || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) return url;
    const base = String(apiBaseURL).trim();
    if (!/^https?:\/\//i.test(base)) return url;
    return new URL(url, `${base.replace(/\/+$/, "")}/`).toString();
}

function resourceCacheKey(id: string) {
    return `${getActiveUserScope()}:${id}`;
}

export function resourceFileUrl(id: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    return `${base}${workspaceApiPath(`/resources/${encodeURIComponent(id)}/file`)}`;
}

export function resolveResourceUrl(storageKey?: string, fallback = "") {
    const id = resourceIdFromStorageKey(storageKey);
    // 资源引用本身已经包含稳定 ID；恢复/展示阶段不需要再查一遍元数据。
    // 需要 publicUrl、mime 或尺寸时必须显式调用 getResource，避免隐式 N+1。
    return id ? resourceFileUrl(id) : fallback;
}

export function resolveResourceVariantUrl(storageKey: string | undefined, variant: ResourceAccessVariant, fallback = "") {
    const id = resourceIdFromStorageKey(storageKey);
    return id ? `${resourceFileUrl(id)}?variant=${encodeURIComponent(variant)}` : fallback;
}

// playbackVariantUrl 返回浏览器兼容播放副本 URL（H.265→H.264 转码结果）。
// 副本就绪前由后端回退原件，调用方再按需降级。
export function playbackVariantUrl(id: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    return `${base}/resources/${encodeURIComponent(id)}/file?variant=playback`;
}

export async function getResourceBlob(storageKey: string, purpose: ResourceAccessPurpose = "browser-process") {
    const id = resourceIdFromStorageKey(storageKey);
    if (!id) return null;
    const access = await getResourceAccess(storageKey, purpose);
    const resolvedUrl = resolveResourceAccessURL(access.url);
    const isPublicSigned = access.url.includes("/public/resources/");
    // CDN/origin/public-signed URLs carry their own authorization and must not
    // receive the application session cookie. Only session-bound private URLs
    // require include + no-store; public signed URLs return ACAO:* with no Vary:Origin
    // so both browsers and edge caches can reuse them safely.
    const credentials = !isPublicSigned && (access.delivery === "platform-local" || access.delivery === "platform-proxy") ? "include" : "omit";
    const cacheMode: RequestCache = isPublicSigned || credentials === "omit" ? "default" : "no-store";
    const response = await fetch(resolvedUrl, { credentials, mode: "cors", cache: cacheMode, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(translate("create.resourceFeedback.readFailed", { status: response.status }));
    return response.blob();
}

function extensionFromMime(mimeType: string, kind: string) {
    if (mimeType.includes("png")) return "png";
    if (mimeType.includes("jpeg")) return "jpg";
    if (mimeType.includes("webp")) return "webp";
    if (mimeType.includes("gif")) return "gif";
    if (mimeType.includes("mp4")) return "mp4";
    if (mimeType.includes("webm")) return "webm";
    if (mimeType.includes("mpeg")) return "mp3";
    if (mimeType.includes("wav")) return "wav";
    return kind === "image" ? "png" : "bin";
}
