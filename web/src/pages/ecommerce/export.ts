import { saveAs } from "file-saver";

import { getResourceBlob, resolveResourceUrl, resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { apiBaseURL } from "@/services/api/request";
import { createClientUUID } from "@/lib/client-id";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, type UserSessionSnapshot } from "@/lib/user-scope";
import { useAssetStore, type ImageAsset } from "@/stores/use-asset-store";
import { loadAssetsForUse } from "@/services/user-data-sync";
import type { EcommercePlanImage } from "@/services/api/ecommerce";
import { ecommerceOutputSize } from "./output-size";
import { commerceImageGroup } from "./production-groups";

const deliveryFolders = { main: "01_商品主图", set: "02_产品套图", detail: "03_商品详情页", other: "04_其他作品" };
export type EcommerceExportItem = {
    image: EcommercePlanImage;
    assetId: string;
    index: number;
    resourceId?: string;
    deliverableId?: string;
    selectionKey?: string;
    selectionRevision?: number;
    sourceResourceId?: string;
    deliveryCopy?: string;
    outputIndex?: number;
    groupId?: keyof typeof deliveryFolders;
};
export type EcommerceDownload = { blob: Blob; fileName: string };

function deliveryGroup(item: EcommerceExportItem) {
    return item.groupId ?? commerceImageGroup(item.image, item.image.sourceDraft);
}

/** 仅调整交付顺序，保留方案、详情页和历史轮次中的位置。 */
export function orderedCommerceDelivery(items: EcommerceExportItem[], order: readonly string[]) {
    const groups = Object.keys(deliveryFolders);
    const rank = new Map(order.map((id, index) => [id, index]));
    return [...items]
        .sort((a, b) => groups.indexOf(deliveryGroup(a)) - groups.indexOf(deliveryGroup(b)) || (rank.get(a.selectionKey ?? a.image.taskId!) ?? order.length) - (rank.get(b.selectionKey ?? b.image.taskId!) ?? order.length))
        .map((item, index) => ({ ...item, index }));
}

function deliverDownload(blob: Blob, fileName: string): EcommerceDownload {
    saveAs(blob, fileName);
    return { blob, fileName };
}

/** Browser downloads start in the click handler; large ZIPs stream from storage. */
// Match nginx.conf /api/ proxy_read_timeout (3600s) so slow ZIP header responses
// are never aborted by premature iframe removal while still bounding lifetime.
const ZIP_DOWNLOAD_FRAME_MAX_AGE_MS = 3_600_000;

export function startCommerceArchive(endpoint: string, fields: [string, string][]): boolean {
    if (!/^\/ecommerce\/[\w/-]+$/.test(endpoint) || !fields.length) return false;
    const owner = getActiveUserScope();
    const frame = document.createElement("iframe");
    frame.name = `commerce-download-${createClientUUID()}`;
    frame.hidden = true;
    frame.title = "图片 ZIP 下载";
    let settled = false;
    let submitted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) globalThis.clearTimeout(timer);
        if (typeof window !== "undefined") window.removeEventListener("pagehide", cleanup);
        frame.remove();
    };
    timer = globalThis.setTimeout(cleanup, ZIP_DOWNLOAD_FRAME_MAX_AGE_MS);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    if (typeof window !== "undefined") window.addEventListener("pagehide", cleanup, { once: true });
    frame.onerror = cleanup;
    frame.onload = () => {
        try {
            const raw = frame.contentDocument?.body?.textContent?.trim();
            if (!raw) {
                if (submitted && frame.contentWindow?.location?.href !== "about:blank") cleanup();
                return;
            }
            const failure = JSON.parse(raw) as { code?: number; msg?: string };
            if (failure.code && owner === getActiveUserScope() && typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("commerce-download-error", { detail: { owner, message: failure.msg || "下载未完成，请重试" } }));
            }
            cleanup();
        } catch {
            /* Attachment responses are handled by the browser download manager. */
            cleanup();
        }
    };
    document.body.append(frame);
    const form = document.createElement("form");
    form.method = "post";
    form.action = `${String(apiBaseURL).replace(/\/+$/, "")}${endpoint}`;
    form.hidden = true;
    form.target = frame.name;
    for (const [name, value] of fields) {
        const field = document.createElement("input");
        field.type = "hidden";
        field.name = name;
        field.value = value;
        form.append(field);
    }
    document.body.append(form);
    try {
        submitted = true;
        form.submit();
        return true;
    } catch (cause) {
        cleanup();
        throw cause;
    } finally {
        form.remove();
    }
}

export function startEcommerceDownload(items: EcommerceExportItem[]): boolean {
    if (!items.length || items.some((item) => !item.resourceId)) return false;
    // Reused slots may intentionally refer to the same file. Only the native
    // file download deduplicates these, never the review or long-page order.
    items = [...new Map([...items].reverse().map((item) => [item.resourceId, item])).values()].reverse();
    if (items.length > 1) {
        const groups = items.map(deliveryGroup);
        const categorized = groups.some((group) => group !== "other");
        const fields: [string, string][] = [];
        for (const [index, item] of items.entries()) {
            fields.push(["resourceId", item.resourceId!]);
            if (categorized) fields.push(["groupId", groups[index]]);
        }
        return startCommerceArchive("/ecommerce/download", fields);
    }
    const url = `${resourceFileUrl(items[0].resourceId!)}?download=1`;
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    return true;
}

// 浏览器回退与服务端保持同样的件数和总字节上限，拼接前另行限制解码和画布占用。
const maxExportBytes = 2 * 1024 ** 3;
const maxCanvasPixels = 80_000_000;
const maxLongPixels = 180_000_000;

function checkOwner(owner: UserSessionSnapshot) {
    assertCurrentUserSession(owner);
    if (owner.scope !== getActiveUserScope()) throw new DOMException("工作区已切换，请重新导出", "AbortError");
}

async function getExportAsset(assetId: string, owner: UserSessionSnapshot, resourceId?: string) {
    checkOwner(owner);
    if (!assetId) throw new Error("请先选择已保存的图片");
    if (!useAssetStore.getState().assets.some((item) => item.id === assetId)) await loadAssetsForUse([assetId]);
    checkOwner(owner);
    const asset = useAssetStore.getState().assets.find((item) => item.id === assetId);
    if (asset?.kind !== "image") throw new Error("图片尚未保存到素材库，请稍后重试");
    if (resourceId && resourceIdFromStorageKey(asset.data.storageKey) !== resourceId) throw new Error("图片版本已更新，请刷新作品后重新选择");
    if (asset.data.bytes > maxExportBytes) throw new Error("单张图片超过 2 GB，请选择较小的图片");
    return asset;
}

async function readImageBlob(asset: ImageAsset, owner: UserSessionSnapshot) {
    checkOwner(owner);
    const { storageKey, dataUrl } = asset.data;
    let blob = storageKey ? await getResourceBlob(storageKey, "ecommerce-export") : null;
    if (!blob) {
        const url = storageKey ? resolveResourceUrl(storageKey) : dataUrl;
        if (!url) throw new Error("图片资源地址不可用");
        const response = await fetch(url, { credentials: "include", signal: owner.signal });
        if (!response.ok) throw new Error(`读取图片失败（${response.status}）`);
        blob = await response.blob();
    }
    checkOwner(owner);
    if (!blob.size || blob.size > maxExportBytes) throw new Error("图片文件为空或超过 2 GB，请重新选择");
    return blob;
}

export async function imageBlob(assetId: string): Promise<Blob> {
    const owner = captureUserSession();
    return readImageBlob(await getExportAsset(assetId, owner), owner);
}

type Dimensions = { width: number; height: number };

function checkRasterSize({ width, height }: Dimensions) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height > maxCanvasPixels) throw new Error("单屏图片尺寸无效或过大，请改用原图下载");
}

async function withBitmap<T>(blob: Blob, draw: (bitmap: ImageBitmap) => T | Promise<T>): Promise<T> {
    const bitmap = await createImageBitmap(blob);
    try {
        checkRasterSize(bitmap);
        return await draw(bitmap);
    } finally {
        bitmap.close();
    }
}

async function renderPng({ width, height }: Dimensions, draw: (context: CanvasRenderingContext2D) => void | Promise<void>) {
    const canvas = document.createElement("canvas");
    try {
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("浏览器无法创建导出画布");
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        await draw(context);
        return await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("图片编码失败，请减少单次导出数量"))), "image/png"));
    } finally {
        canvas.width = canvas.height = 0;
    }
}

function drawScreen(context: CanvasRenderingContext2D, bitmap: ImageBitmap, width: number, height: number, y: number, letterbox: boolean) {
    if (!letterbox) {
        context.drawImage(bitmap, 0, y, width, height);
        return;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, y, width, height);
    const scale = Math.min(width / bitmap.width, height / bitmap.height);
    const w = bitmap.width * scale;
    const h = bitmap.height * scale;
    context.drawImage(bitmap, (width - w) / 2, y + (height - h) / 2, w, h);
}

async function composedImageBlob(item: EcommerceExportItem, owner: UserSessionSnapshot): Promise<Blob> {
    const asset = await getExportAsset(item.assetId, owner, item.resourceId);
    const original = await readImageBlob(asset, owner);
    // 已确认排版的成品直接交付原文件，不能再按生成底图的尺寸二次绘制。
    if (item.deliverableId) return original;
    const target = ecommerceOutputSize(item.image.ratio, 0, 0);
    if (!target.width) return original;
    if (asset.data.width && asset.data.height) checkRasterSize(asset.data);
    return withBitmap(original, (bitmap) => {
        if (target.width === bitmap.width && target.height === bitmap.height) return original;
        return renderPng(target, (context) => drawScreen(context, bitmap, target.width, target.height, 0, true));
    });
}

async function exportArchive(owner: UserSessionSnapshot, write: (add: (name: string, blob: Blob) => Promise<void>) => Promise<void>) {
    // 复用分块写 ZIP 的实现，不将整批图片同时复制成 ArrayBuffer。
    const { packageFiles } = await import("@/lib/remake/results");
    let bytes = 0;
    const archive = await packageFiles(
        (append) =>
            write(async (name, blob) => {
                checkOwner(owner);
                bytes += blob.size;
                if (bytes > maxExportBytes) throw new Error("本次下载超过 2 GB，请分批选择图片");
                await append(name, blob);
            }),
        owner.signal,
    );
    checkOwner(owner);
    return archive;
}

const safeName = (value: string) => value.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").slice(0, 64) || "商品";
const imageExtension = (blob: Blob) => (blob.type === "image/jpeg" ? "jpg" : blob.type === "image/webp" ? "webp" : "png");

export async function downloadEcommerceImage(item: EcommerceExportItem) {
    const owner = captureUserSession();
    const blob = await composedImageBlob(item, owner);
    checkOwner(owner);
    return deliverDownload(blob, `${String(item.index + 1).padStart(2, "0")}-${safeName(item.image.imageType)}.${imageExtension(blob)}`);
}

function checkExportItems(items: EcommerceExportItem[]) {
    if (!items.length) throw new Error("请先选择已完成的图片");
    if (items.length > 500) throw new Error("一次最多导出 500 张图片，请分批选择");
}

export async function exportEcommerceZip(projectName: string, items: EcommerceExportItem[]) {
    checkExportItems(items);
    const owner = captureUserSession();
    const sequence = { main: 0, set: 0, detail: 0, other: 0 };
    const archive = await exportArchive(owner, async (add) => {
        for (const item of items) {
            const group = deliveryGroup(item);
            const number = String(++sequence[group]).padStart(2, "0");
            const data = await composedImageBlob(item, owner);
            await add(`${deliveryFolders[group]}/${number}.${imageExtension(data)}`, data);
        }
        const metadata = items.map(({ image, index, deliverableId, deliveryCopy, outputIndex }) => ({
            order: index + 1,
            type: image.imageType,
            prompt: image.prompt,
            copy: deliveryCopy ?? image.copy,
            model: image.imageModel,
            taskId: image.taskId,
            deliverableId,
            outputIndex,
        }));
        await add("策划信息.json", new Blob([JSON.stringify(metadata, null, 2)], { type: "application/json" }));
    });
    return deliverDownload(archive, `${safeName(projectName)}-电商图片.zip`);
}

type LongScreen = { asset: ImageAsset; source: Dimensions; target: Dimensions; height: number };
type LongSection = { width: number; height: number; screens: LongScreen[] };

async function planLongSections(items: EcommerceExportItem[], owner: UserSessionSnapshot) {
    const available = new Set(useAssetStore.getState().assets.map((asset) => asset.id));
    const missing = items.map((item) => item.assetId).filter((id) => !available.has(id));
    if (missing.length) await loadAssetsForUse(missing);
    const screens: LongScreen[] = [];
    let bytes = 0;
    for (const item of items) {
        const asset = await getExportAsset(item.assetId, owner, item.resourceId);
        bytes += asset.data.bytes || 0;
        if (bytes > maxExportBytes) throw new Error("本次拼接超过 2 GB，请分批选择图片");
        let source: Dimensions = asset.data;
        if (!source.width || !source.height) source = await withBitmap(await readImageBlob(asset, owner), ({ width, height }) => ({ width, height }));
        checkRasterSize(source);
        const target = item.deliverableId ? source : ecommerceOutputSize(item.image.ratio, source.width, source.height);
        screens.push({ asset, source, target, height: 0 });
    }

    const width = Math.max(...screens.map(({ target }) => target.width));
    const sections: LongSection[] = [];
    let totalHeight = 0;
    for (const screen of screens) {
        screen.height = Math.max(1, Math.round((screen.target.height * width) / screen.target.width));
        totalHeight += screen.height;
        if (width > 16384 || screen.height > 32767 || width * screen.height > maxCanvasPixels || width * totalHeight > maxLongPixels) throw new Error("长图超出浏览器可靠尺寸，请分批拼接或使用 ZIP 下载各屏");
        let part = sections[sections.length - 1];
        if (!part || part.height + screen.height > 32767 || width * (part.height + screen.height) > maxCanvasPixels) {
            part = { width, height: 0, screens: [] };
            sections.push(part);
        }
        part.screens.push(screen);
        part.height += screen.height;
    }
    return sections;
}

function composeSection(part: LongSection, owner: UserSessionSnapshot) {
    checkOwner(owner);
    return renderPng(part, async (context) => {
        let y = 0;
        for (const { asset, source, target, height } of part.screens) {
            const blob = await readImageBlob(asset, owner);
            await withBitmap(blob, (bitmap) => {
                if (bitmap.width !== source.width || bitmap.height !== source.height) throw new Error("图片尺寸与保存记录不一致，请刷新作品后重新导出");
                drawScreen(context, bitmap, part.width, height, y, source.width !== target.width || source.height !== target.height);
            });
            y += height;
        }
    });
}

export async function exportEcommerceLongImage(projectName: string, items: EcommerceExportItem[]) {
    checkExportItems(items);
    const owner = captureUserSession();
    const sections = await planLongSections(items, owner);
    if (sections.length === 1) {
        const blob = await composeSection(sections[0], owner);
        checkOwner(owner);
        return deliverDownload(blob, `${safeName(projectName)}-详情长图.png`);
    }
    const archive = await exportArchive(owner, async (add) => {
        for (const [index, section] of sections.entries()) {
            await add(`${String(index + 1).padStart(3, "0")}-详情长图.png`, await composeSection(section, owner));
        }
    });
    return deliverDownload(archive, `${safeName(projectName)}-详情长图分段.zip`);
}
