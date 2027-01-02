import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getEcommerceProject, projectDraft, type EcommerceDraft, type EcommerceProject, type EcommerceSku, type EcommercePlan } from "@/services/api/ecommerce";
import { refreshResource } from "@/services/api/resources";
import { shotClaimIssue, type ScriptShot } from "./video-script-plan";

export type CommerceHandoff = { projectId: string; projectRevision?: number; activeRoundId?: string; draft: EcommerceDraft };

// Only facts and active product photos travel with these handoffs. Changing the
// display name of an uploaded file or a generation setting is not a new SKU.
export function handoffIdentity(draft: EcommerceDraft) {
    const fields = [
        draft.productName,
        draft.category,
        draft.brand,
        draft.brandText,
        draft.modelNumber,
        draft.description,
        draft.claims,
        draft.materials,
        draft.colors,
        draft.specifications,
        draft.packaging,
        draft.dimensions,
        draft.pricePosition,
        draft.lockedDetails,
        draft.forbiddenContent,
        draft.expectedQuantity,
        draft.language,
        draft.region,
        draft.platform,
    ];
    return JSON.stringify([
        fields.map((value) => value || ""),
        draft.references.filter((ref) => ["primary", "detail", "sku", "package", "logo"].includes(ref.role)).map((ref) => [ref.resourceId, ref.role, ref.view || ""]),
        draft.skus.map((sku) => [sku.id, sku.name, sku.color, sku.spec, sku.modelNumber, sku.expectedQuantity, sku.packaging, sku.claims, sku.price, sku.resourceId].map((value) => value || "")),
    ]);
}

export function assertHandoffSnapshot(owner: CommerceHandoff, current: EcommerceProject, allowLocalDraft = false) {
    if (!owner.projectId || current.id !== owner.projectId || !Number.isSafeInteger(current.revision) || current.revision < 1 || current.revision !== owner.projectRevision || (current.activeRoundId || "") !== (owner.activeRoundId || "")) {
        throw new Error("商品项目或轮次已更新，请重新打开该商品后核对");
    }
    if (!allowLocalDraft && handoffIdentity(projectDraft(current)) !== handoffIdentity(owner.draft)) throw new Error("商品、SKU、语言或参考图尚未同步，请先保存商品资料后重试");
}

export async function assertHandoffProject(owner: CommerceHandoff, signal?: AbortSignal, options?: { allowLocalDraft?: boolean }) {
    signal?.throwIfAborted();
    const session = captureUserSession();
    if (!owner.projectId || !session.userId || session.userId === "guest") throw new Error("请登录并选择已保存的商品项目");
    const latest = await getEcommerceProject(owner.projectId);
    signal?.throwIfAborted();
    assertCurrentUserSession(session);
    assertHandoffSnapshot(owner, latest, options?.allowLocalDraft);
}

export function skuForHandoff(draft: EcommerceDraft, skuId?: string): EcommerceSku | undefined {
    if (!skuId) return undefined;
    const variants = draft.skus.filter((item) => item.id === skuId);
    const variant = variants[0];
    if (variants.length !== 1 || !variant?.name.trim() || !variant.resourceId) throw new Error("请为所选 SKU 绑定专属商品图");
    const photos = draft.references.filter((item) => item.resourceId === variant.resourceId);
    if (photos.length !== 1 || photos[0].role !== "sku" || draft.skus.some((item) => item.id !== skuId && item.resourceId === variant.resourceId)) throw new Error("所选 SKU 专图已失效或与其他款式共用，请重新绑定");
    return variant;
}

/** Keep the catalogue intact when a single variant is selected for this run. */
export function templateProduct(draft: EcommerceDraft, count: number, skuId?: string) {
    const sku = skuForHandoff(draft, skuId);
    return {
        imageType: sku ? "sku" : count === 1 ? "main" : "set",
        skus: sku ? draft.skus.map((row) => ({ ...row, count: row.id === sku.id ? count : 0 })) : draft.skus,
        count,
    };
}

/** A raw SKU photo can be a video keyframe before it has an image-plan entry. */
export function handoffShotIssue(shot: Omit<ScriptShot, "id">, draft: EcommerceDraft, plan: EcommercePlan | null, product?: string) {
    const first = shot.resourceId;
    const frames = first ? (plan?.images.filter((image) => image.resourceId === first) ?? []) : [];
    if (frames.some((image) => image.language && image.language !== draft.language)) return "首帧与当前商品语言不同，请重新选择首帧";
    const raw = first ? draft.skus.find((sku) => sku.resourceId === first) : undefined;
    const matches = new Set([...frames.map((frame) => frame.skuId), raw?.id].filter((id): id is string => !!id));
    if (matches.size > 1) return "首帧关联多个 SKU，请核对款式";
    const [skuId] = matches;
    if (skuId) {
        const sku = draft.skus.find((value) => value.id === skuId);
        if (!sku || (product && sku.resourceId !== product)) return "SKU 与所选商品图不匹配，请改选对应图片或移除商品图";
        if (raw || product) {
            try {
                skuForHandoff(draft, skuId);
            } catch {
                return "SKU 专图已失效，请重新绑定";
            }
        }
    }
    if (!raw || frames.length) return shotClaimIssue(shot, draft, plan);
    // Only supplement the reviewed facts for the current, uniquely bound SKU.
    return shotClaimIssue(shot, { ...draft, claims: [draft.claims, raw.claims, raw.spec, raw.packaging, raw.price].filter(Boolean).join("\n") }, plan);
}

export async function assertHandoffReference(resourceId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const session = captureUserSession();
    if (!resourceId || !session.userId || session.userId === "guest") throw new Error("请登录并选择当前商品图");
    const media = await refreshResource(resourceId);
    signal?.throwIfAborted();
    assertCurrentUserSession(session);
    if (media?.id !== resourceId || media.userId !== session.userId || media.kind !== "image" || media.status !== "ready") throw new Error("当前商品图片不可用或不属于当前账号，请重新选择");
}
