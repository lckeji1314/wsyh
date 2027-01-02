import { translate } from "@/i18n";
import type { InspirationReference } from "@/services/api/inspirations";
import { apiBaseURL } from "@/services/api/request";
import { resolveResourceAccessURL, resourceFileUrl } from "@/services/api/resources";

export const MAX_INSPIRATION_REFERENCES = 30;
export const inspirationReferenceLabels = {
    get image() {
        return translate("create.publish.referenceImage");
    },
    get video() {
        return translate("create.publish.referenceVideo");
    },
    get audio() {
        return translate("library.tasks.params.referenceAudios");
    },
} as const;
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export function inspirationReferenceResourceId(reference: Pick<InspirationReference, "url" | "resourceId">): string | undefined {
    if (reference.resourceId && RESOURCE_ID_PATTERN.test(reference.resourceId)) return reference.resourceId;
    const match = /^\/api\/(?:public\/)?resources\/([A-Za-z0-9_-]{1,80})\/file$/.exec(reference.url);
    return match?.[1];
}

export function normalizeInspirationReferenceUrl(input: string): string {
    const value = input.trim();
    if (!value || value.length > 2000 || /[\\\s]/.test(value)) throw new Error(translate("create.publish.invalidUrl"));
    if (!/^(?:https?:\/\/|\/)/i.test(value) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|[?#]|$)/i.test(value)) throw new Error(translate("create.publish.relativeUrl"));
    const base = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://inspiration.invalid";
    let url: URL;
    try {
        url = new URL(value, base);
    } catch {
        throw new Error(translate("create.publish.urlFormat"));
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash || value.startsWith("//")) throw new Error(translate("create.publish.urlScheme"));
    const apiOrigin = new URL(String(apiBaseURL), base).origin;
    const platform = value.startsWith("/") || url.origin === base || url.origin === apiOrigin;
    const resource = /^\/api\/(?:public\/)?resources\/([A-Za-z0-9_-]{1,80})\/file$/.exec(url.pathname);
    if (platform && resource) return `/api/resources/${resource[1]}/file`;
    if (url.pathname.startsWith("/api/") || url.pathname === "/api") throw new Error(translate("create.publish.resourceUrl"));
    if (value.startsWith("/") && (!value.startsWith("/inspirations/") || url.pathname !== value.split("?")[0])) throw new Error(translate("create.publish.fullUrl"));
    for (const key of url.searchParams.keys()) {
        if (/token|signature|credential|secret|^x-(amz|goog|oss)-|^(sig|auth|authorization|auth_?key|key|api_?key|access_?key|awsaccesskeyid|ossaccesskeyid)$/i.test(key)) throw new Error(translate("create.publish.temporaryUrl"));
    }
    return value;
}

export function normalizeInspirationReferences(input: unknown): InspirationReference[] {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input) || input.length > MAX_INSPIRATION_REFERENCES) throw new Error(translate("create.publish.referenceLimit", { limit: MAX_INSPIRATION_REFERENCES }));
    const seen = new Set<string>();
    return input.map((item) => {
        if (!item || !["image", "video", "audio"].includes(item.kind)) throw new Error(translate("create.publish.referenceRequired"));
        const resourceId = typeof item.resourceId === "string" && RESOURCE_ID_PATTERN.test(item.resourceId.trim()) ? item.resourceId.trim() : undefined;
        if (resourceId) {
            const key = `resource:${resourceId}`;
            if (seen.has(key)) throw new Error(translate("create.publish.duplicateReference"));
            seen.add(key);
            return { kind: item.kind, url: "", resourceId };
        }
        if (typeof item.url !== "string") throw new Error(translate("create.publish.referenceRequired"));
        const url = normalizeInspirationReferenceUrl(item.url);
        if (seen.has(url)) throw new Error(translate("create.publish.duplicateUrl"));
        seen.add(url);
        return { kind: item.kind, url };
    });
}

export function inspirationReferenceUrl(reference: InspirationReference): string {
    const raw = reference.url.trim();
    if (raw) {
        if (reference.resourceId) return resolveResourceAccessURL(raw);
        if (/^\/api\/public\/resources\/[A-Za-z0-9_-]{1,80}\/file(?:[?#]|$)/.test(raw)) return resolveResourceAccessURL(raw);
        return resolveResourceAccessURL(normalizeInspirationReferenceUrl(raw));
    }
    const resourceId = inspirationReferenceResourceId(reference);
    return resourceId ? resourceFileUrl(resourceId) : "";
}
