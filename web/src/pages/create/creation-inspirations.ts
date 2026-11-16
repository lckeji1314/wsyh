import { curatedInspirations, inspirationSources, type CreationInspiration } from "@/lib/inspirations/catalog";
import { inspirationReferenceLabels, inspirationReferenceResourceId, inspirationReferenceUrl, normalizeInspirationReferences } from "@/lib/inspirations/references";
import type { CreationAttachment } from "./creation-assets";

export function creationInspirationAttachments(item: CreationInspiration): CreationAttachment[] {
    const counts = { image: 0, video: 0, audio: 0 };
    return normalizeInspirationReferences(item.references).map((reference, index) => {
        const url = inspirationReferenceUrl(reference);
        const resourceId = inspirationReferenceResourceId(reference.url);
        return {
            id: `inspiration:${item.id || item.title}:${index}`,
            name: `${inspirationReferenceLabels[reference.kind]} ${++counts[reference.kind]}`,
            type: reference.kind === "image" ? "image/png" : reference.kind === "video" ? "video/mp4" : "audio/mpeg",
            url,
            previewUrl: url,
            ...(reference.kind === "image" ? { dataUrl: url } : {}),
            ...(resourceId ? { storageKey: `resource:${resourceId}` } : {}),
        } as CreationAttachment;
    });
}

/** Compatibility exports for the original creation page inspiration contract. */
export const creationFeaturedWorks = curatedInspirations.map(({ sourceId, credit, ...item }) => ({
    ...item,
    ...(sourceId === "chatgpt-prompts" && credit ? { source: credit } : {}),
}));

export const inspirationSource = inspirationSources["chatgpt-prompts"];
