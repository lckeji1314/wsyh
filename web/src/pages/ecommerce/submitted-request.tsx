import { CachedResourceImage } from "@/components/cached-resource-image";
import { ChevronDown } from "lucide-react";
import { projectDraft, type EcommerceDraft, type EcommercePlan, type EcommerceProject } from "@/services/api/ecommerce";
import { resourceFileUrl, resourceStorageKey } from "@/services/api/resources";
import { modelOptionName } from "@/stores/use-config-store";
import { imageSizeLabel, labelOf, languages, platforms } from "./catalog";
import { writeCommerceImageTransfer } from "./image-transfer";
import { commerceGroupLabels } from "./production-groups";

export function restoreSubmittedCommerceRequest(project: EcommerceProject | null, plan: EcommercePlan | null, cached?: EcommerceDraft | null): EcommerceDraft | null {
    if (cached !== undefined) return cached ? structuredClone(cached) : null;
    if (!project) return null;
    const saved = projectDraft(project, "preview");
    if (plan?.images.some((image) => image.taskId)) return saved ?? null;
    const previous = plan?.previousImages?.findLast((image) => image.sourceDraft)?.sourceDraft;
    if (previous) return structuredClone(previous);
    return saved?.planningTaskId || saved?.directionsTaskId ? saved : null;
}

/** A sent message reads its accepted snapshot, never the next composer draft. */
export function CommerceSubmittedRequest({ draft }: { draft: EcommerceDraft | null }) {
    if (!draft || (!draft.instruction && !draft.references.length)) return null;
    const references = draft.references.filter((ref) => ref.role !== "model");
    const count = draft.imageType === "sku" ? draft.skus.reduce((sum, sku) => sum + sku.count, 0) : draft.count;
    return (
        <details className="commerce-request-message" aria-label="已发送的商品需求">
            <summary>
                <strong>已提交需求</strong>
                <span>
                    {labelOf(platforms, draft.platform)} · {draft.referenceMode === "detail" ? "逐屏参考" : `${count} 张`}
                    {references.length ? ` · ${references.length} 张素材` : ""}
                </span>
                <ChevronDown size={15} aria-hidden />
            </summary>
            <p className="commerce-request-specs">
                {labelOf(languages, draft.language)} · {modelOptionName(draft.imageModel)} · {draft.resolution.toUpperCase()}
                {!draft.productionGroups?.length && ` · ${imageSizeLabel(draft.ratio)}`}
            </p>
            {draft.productionGroups?.map(({ id, ratio, count, instruction }) => (
                <p key={id} className="commerce-request-specs">
                    {commerceGroupLabels[id]} · {count} {id === "detail" ? "屏" : "张"} · {imageSizeLabel(ratio)}
                    {instruction && ` · ${instruction}`}
                </p>
            ))}
            {draft.instruction ? <div className="commerce-request-bubble">{draft.instruction}</div> : null}
            {references.length ? (
                <div className="commerce-request-references">
                    {references.map((ref, index) => (
                        <CachedResourceImage
                            key={`${ref.resourceId}-${index}`}
                            storageKey={resourceStorageKey(ref.resourceId)}
                            alt={`第 ${index + 1} 张商品参考图`}
                            loading="lazy"
                            decoding="async"
                            draggable
                            onDragStart={(event) => writeCommerceImageTransfer(event.dataTransfer, { resourceId: ref.resourceId, name: ref.name || `商品参考图 ${index + 1}`, url: resourceFileUrl(ref.resourceId) })}
                        />
                    ))}
                </div>
            ) : null}
        </details>
    );
}
