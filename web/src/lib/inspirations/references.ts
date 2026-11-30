import type { InspirationReference } from "@/services/api/inspirations";
import { apiBaseURL } from "@/services/api/request";
import { resolveResourceAccessURL, resourceFileUrl } from "@/services/api/resources";

export const MAX_INSPIRATION_REFERENCES = 30;
export const inspirationReferenceLabels = { image: "参考图片", video: "参考视频", audio: "参考音频" } as const;
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export function inspirationReferenceResourceId(reference: Pick<InspirationReference, "url" | "resourceId">): string | undefined {
    if (reference.resourceId && RESOURCE_ID_PATTERN.test(reference.resourceId)) return reference.resourceId;
    const match = /^\/api\/(?:public\/)?resources\/([A-Za-z0-9_-]{1,80})\/file$/.exec(reference.url);
    return match?.[1];
}

export function normalizeInspirationReferenceUrl(input: string): string {
    const value = input.trim();
    if (!value || value.length > 2000 || /[\\\s]/.test(value)) throw new Error("请输入有效的素材链接（最多 2000 字符）");
    if (!/^(?:https?:\/\/|\/)/i.test(value) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|[?#]|$)/i.test(value)) throw new Error("请使用完整素材链接，不要包含相对目录");
    const base = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://inspiration.invalid";
    let url: URL;
    try {
        url = new URL(value, base);
    } catch {
        throw new Error("素材链接格式不正确");
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash || value.startsWith("//")) throw new Error("请使用 HTTP(S) 素材链接或本站资源链接");
    const apiOrigin = new URL(String(apiBaseURL), base).origin;
    const platform = value.startsWith("/") || url.origin === base || url.origin === apiOrigin;
    const resource = /^\/api\/(?:public\/)?resources\/([A-Za-z0-9_-]{1,80})\/file$/.exec(url.pathname);
    if (platform && resource) return `/api/resources/${resource[1]}/file`;
    if (url.pathname.startsWith("/api/") || url.pathname === "/api") throw new Error("请粘贴本站资源文件链接，或公开素材链接");
    if (value.startsWith("/") && (!value.startsWith("/inspirations/") || url.pathname !== value.split("?")[0])) throw new Error("请使用完整素材链接");
    for (const key of url.searchParams.keys()) {
        if (/token|signature|credential|secret|^x-(amz|goog|oss)-|^(sig|auth|authorization|auth_?key|key|api_?key|access_?key|awsaccesskeyid|ossaccesskeyid)$/i.test(key)) throw new Error("此链接包含临时授权，请使用素材的固定链接");
    }
    return value;
}

export function normalizeInspirationReferences(input: unknown): InspirationReference[] {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input) || input.length > MAX_INSPIRATION_REFERENCES) throw new Error(`参考素材最多 ${MAX_INSPIRATION_REFERENCES} 条`);
    const seen = new Set<string>();
    return input.map((item) => {
        if (!item || !["image", "video", "audio"].includes(item.kind)) throw new Error("请选择参考素材类型并填写素材");
        const resourceId = typeof item.resourceId === "string" && RESOURCE_ID_PATTERN.test(item.resourceId.trim()) ? item.resourceId.trim() : undefined;
        if (resourceId) {
            const key = `resource:${resourceId}`;
            if (seen.has(key)) throw new Error("参考素材重复，请删除重复项");
            seen.add(key);
            return { kind: item.kind, url: "", resourceId };
        }
        if (typeof item.url !== "string") throw new Error("请选择参考素材类型并填写素材");
        const url = normalizeInspirationReferenceUrl(item.url);
        if (seen.has(url)) throw new Error("参考素材链接重复，请删除重复项");
        seen.add(url);
        return { kind: item.kind, url };
    });
}

export function inspirationReferenceUrl(reference: InspirationReference): string {
    const raw = reference.url.trim();
    if (raw) {
        const revision = resolveInspirationRevisionReference(raw);
        if (revision) return revision.url;
        // 服务端已经签发的公开地址是访客可直接读取的展示地址，不能再改写成私有资源路径。
        if (/^\/api\/public\/resources\/[A-Za-z0-9_-]{1,80}\/file(?:[?#]|$)/.test(raw)) return resolveResourceAccessURL(raw);
        return resolveResourceAccessURL(normalizeInspirationReferenceUrl(raw));
    }
    const resourceId = inspirationReferenceResourceId(reference);
    return resourceId ? resourceFileUrl(resourceId) : "";
}

// Read-only delivery URLs preserve revision-bound authorization. They must not
// enter normalizeInspirationReferenceUrl, which validates user-authored input.
export function resolveInspirationRevisionReference(value: string): { url: string; resourceId: string; inspirationId: string; revision: number } | undefined {
    if (value.length > 2000 || /[\\\s]/.test(value) || value.startsWith("//") || !/^(?:https?:\/\/|\/)/i.test(value)) return;
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|[?#]|$)/i.test(value)) return;
    const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://inspiration.invalid";
    try {
        const url = new URL(value, origin);
        const api = new URL(String(apiBaseURL), origin);
        if (!/^https?:$/.test(url.protocol) || !/^https?:$/.test(api.protocol) || api.username || api.password || url.username || url.password || url.search || url.hash || (url.origin !== origin && url.origin !== api.origin)) return;
        const apiPath = api.pathname.replace(/\/+$/, "");
        const path = url.origin === api.origin && url.pathname.startsWith(`${apiPath}/inspirations/`) ? `/api${url.pathname.slice(apiPath.length)}` : url.pathname;
        const match = /^\/api\/inspirations\/([^/]+)\/revisions\/([1-9]\d*)\/resources\/([A-Za-z0-9_-]{1,80})$/.exec(path);
        if (!match) return;
        const inspirationId = decodeURIComponent(match[1]);
        const revision = Number(match[2]);
        if (!/^user:[A-Za-z0-9_-]{1,59}$/.test(inspirationId) || !Number.isSafeInteger(revision)) return;
        api.pathname = `${apiPath}${path.slice("/api".length)}`;
        api.search = "";
        api.hash = "";
        return { url: api.toString(), resourceId: match[3], inspirationId, revision };
    } catch {
        return;
    }
}
