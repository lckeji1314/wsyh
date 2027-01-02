import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { listEcommerceDeliverables, verifyEcommerceDeliverySelection, type EcommerceDeliverable } from "@/services/api/ecommerce-delivery";
import type { TranslationImage } from "@/services/api/ecommerce-translation";
import { readCommerceTranslationText } from "@/services/api/ecommerce-translation-ocr";
import { getResourceBlob, refreshResource, resourceStorageKey } from "@/services/api/resources";
import { assertCommerceConsumerCopy } from "./consumer-copy";
import { layoutPngDigest, uploadLayoutAsset } from "./layout-asset";
import { drawLayout, layoutEstimateBytes } from "./layout-engine";
import { commerceRestrictedPhrase } from "./platform-knowledge";

function translationSession(image: TranslationImage, signal: AbortSignal) {
    const session = captureUserSession();
    if (workspaceTeamId || !session.userId || session.userId === "guest" || !image.resourceId.trim()) throw new Error("请先选择个人空间内已保存的图片");
    const current = AbortSignal.any([session.signal, signal]);
    const check = () => {
        current.throwIfAborted();
        assertCurrentUserSession(session);
    };
    check();
    return { userId: session.userId, scope: session.scope, current, check };
}

async function selectedLayout(image: TranslationImage, signal: AbortSignal) {
    if (!image.projectId || !image.deliverableId) throw new Error("未找到精确排版的来源");
    const items = await listEcommerceDeliverables(image.projectId, signal);
    signal.throwIfAborted();
    const item = items.find((row) => row.id === image.deliverableId && row.projectId === image.projectId && row.resourceId === image.resourceId);
    if (!item?.adopted || !item.layout?.copy?.trim() || !item.sourceResourceId || !item.taskId || !item.imageId) throw new Error("精确排版或采用版本已变化，请重新选择作品");
    return item;
}

function verifyLayout(item: EcommerceDeliverable, signal: AbortSignal) {
    return verifyEcommerceDeliverySelection(
        item.projectId,
        [
            {
                roundId: item.roundId || "",
                imageId: item.imageId || "",
                taskId: item.taskId,
                outputIndex: item.outputIndex ?? 0,
                sourceResourceId: item.sourceResourceId,
                deliverableId: item.id,
                expectedSelectionRevision: item.selectionRevision ?? 0,
            },
        ],
        signal,
    );
}

function layoutParagraphs(item: EcommerceDeliverable) {
    const position = item.layout.position === "top" ? "顶部" : "底部";
    return item.layout.copy
        .split(/\r\n?|\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((original, i) => ({ original, location: position + "排版第 " + (i + 1) + " 段" }));
}

export async function localRead(image: TranslationImage, signal: AbortSignal) {
    const { current, check } = translationSession(image, signal);
    if (image.deliverableId) {
        const item = await selectedLayout(image, current);
        check();
        await verifyLayout(item, current);
        check();
        return layoutParagraphs(item);
    }

    const result = await readCommerceTranslationText(image.resourceId, current);
    check();
    if (!result?.width || !result.height || !Array.isArray(result.lines)) throw new Error("识别结果不完整，请重新核对原图");
    return result.lines.map(({ text, box }) => {
        const [x1, y1, x2, y2] = box;
        if (!text?.trim() || !box.every(Number.isSafeInteger) || x1 < 0 || y1 < 0 || x2 > result.width || y2 > result.height || x2 <= x1 || y2 <= y1) throw new Error("离线识别的文字位置无效，请人工核对");
        const location = "原图 " + result.width + "×" + result.height + "，文字框左上 (" + x1 + "," + y1 + ")，右下 (" + x2 + "," + y2 + ")";
        return { original: text.trim(), location };
    });
}

export async function localLayout(image: TranslationImage, texts: string[], language: string, key: string, signal: AbortSignal) {
    const { userId, scope, current, check } = translationSession(image, signal);
    const lines = image.lines;
    if (!language || !key.trim() || !lines?.length || texts.length !== lines.length) throw new Error("请先确认译文与原图的全部段落");
    const item = await selectedLayout(image, current);
    check();
    const original = layoutParagraphs(item);
    if (lines.length !== original.length || lines.some((line, i) => original[i].original !== line.original || !texts[i]?.trim() || (line.locked && texts[i] !== line.original))) throw new Error("排版原文或锁定内容有变化，请重新校对");
    // A leader refers to the original paragraph index, even when its translation wraps.
    const copy = texts.map((text) => text.trim().replace(/\r\n?|\n/g, " ")).join("\n");
    assertCommerceConsumerCopy(copy);
    const restricted = commerceRestrictedPhrase(copy);
    if (restricted) throw new Error("请核对译稿中的「" + restricted + "」");
    const source = await refreshResource(item.sourceResourceId);
    check();
    if (source.userId !== userId || source.id !== item.sourceResourceId || source.kind !== "image" || source.status !== "ready") throw new Error("原始底图已不可用");
    if (source.width && source.height) layoutEstimateBytes(source.width, source.height);
    const blob = await getResourceBlob(resourceStorageKey(source.id), "ecommerce-export");
    check();
    if (!blob) throw new Error("无法读取精确排版底图");
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    try {
        check();
        layoutEstimateBytes(bitmap.width, bitmap.height);
        const { width, height } = await drawLayout(canvas, bitmap, { ...item.layout, copy });
        check();
        const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob((file) => (file ? resolve(file) : reject(new Error("无法保存译图，请降低分辨率后重试"))), "image/png"));
        check();
        const digest = await layoutPngDigest(png);
        const idempotencyKey = "translation-" + (await sha256Hex(JSON.stringify([scope, item.id, language, key, digest])));
        check();
        await verifyLayout(item, current);
        check();
        return await uploadLayoutAsset(png, { width, height, scope, signal: current, idempotencyKey, onUploaded: async () => check() });
    } finally {
        bitmap.close();
        canvas.width = 0;
        canvas.height = 0;
    }
}
