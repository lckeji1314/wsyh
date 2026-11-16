import type { InspirationReference } from "@/services/api/inspirations";
import { apiBaseURL } from "@/services/api/request";
import { resolveResourceAccessURL } from "@/services/api/resources";

export const MAX_INSPIRATION_REFERENCES = 30;
export const inspirationReferenceLabels = { image: "参考图片", video: "参考视频", audio: "参考音频" } as const;

export function inspirationReferenceResourceId(value: string): string | undefined {
    return /^\/api\/resources\/([A-Za-z0-9_-]{1,80})\/file$/.exec(value)?.[1];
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
        if (!item || !["image", "video", "audio"].includes(item.kind) || typeof item.url !== "string") throw new Error("请选择参考素材类型并填写链接");
        const url = normalizeInspirationReferenceUrl(item.url);
        if (seen.has(url)) throw new Error("参考素材链接重复，请删除重复项");
        seen.add(url);
        return { kind: item.kind, url };
    });
}

export function inspirationReferenceUrl(reference: InspirationReference): string {
    return resolveResourceAccessURL(normalizeInspirationReferenceUrl(reference.url));
}
