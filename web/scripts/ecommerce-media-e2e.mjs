// Local browser fixture. Store bytes supplied by the isolated test only.
// Nothing falls through to a real upload URL, remote import or model channel.
import { createHash, randomUUID } from "node:crypto";
import { zipSync } from "fflate";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const filePath = (id) => "/api/resources/" + encodeURIComponent(id) + "/file";
const folders = { main: "01_商品主图", set: "02_产品套图", detail: "03_商品详情页", other: "04_其他作品" };
const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/wav": "wav" };

function failure(status, msg) {
    return Response.json({ code: status, msg, data: null }, { status });
}

/** Preload an owned local reference or a deterministic provider result. */
export function registerMedia(ctx, bytes, options = {}) {
    const data = Buffer.from(bytes);
    const id = options.id || randomUUID().replaceAll("-", "");
    const kind = options.kind || "image";
    const mimeType = options.mimeType || ({ image: "image/png", video: "video/mp4", audio: "audio/wav" }[kind] ?? "application/octet-stream");
    if (!ctx.userId || !data.length || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error("Invalid fixture resource");
    const etag = digest(data);
    const original = ctx.resources.get(id);
    if (original && (original.userId !== ctx.userId || original.etag !== etag)) throw new Error("Refusing to overwrite a fixture resource");
    const stamp = new Date().toISOString();
    const isPNG = data.length >= 24 && data.subarray(0, 8).equals(png);
    const resource = original ?? {
        id,
        userId: ctx.userId,
        kind,
        mimeType,
        size: data.length,
        width: isPNG ? data.readUInt32BE(16) : options.width,
        height: isPNG ? data.readUInt32BE(20) : options.height,
        durationMs: options.durationMs,
        etag,
        provider: "local",
        bucket: "",
        endpoint: "",
        objectKey: id + "." + (extensions[mimeType] || "bin"),
        publicUrl: "",
        status: "ready",
        createdAt: stamp,
        updatedAt: stamp,
    };
    ctx.resources.set(id, resource);
    ctx.files.set(id, data);
    if (options.assetId) {
        const url = filePath(id);
        const asset = {
            id: options.assetId,
            kind,
            title: options.name || "验收作品",
            source: "ecommerce",
            category: "material",
            tags: ["受控验收"],
            coverUrl: url,
            data: { storageKey: "resource:" + id, dataUrl: url, width: resource.width, height: resource.height, bytes: data.length, mimeType },
            createdAt: stamp,
            updatedAt: stamp,
        };
        if (kind === "video" || kind === "audio") Object.assign(asset.data, { url, durationMs: resource.durationMs });
        ctx.assets.set(asset.id, asset);
    }
    return resource;
}

function owned(ctx, id) {
    const resource = ctx.resources.get(id);
    if (resource?.userId === ctx.userId && resource.status === "ready" && ctx.files.has(id)) return resource;
}

function fileResponse(req, ctx, resource) {
    const data = ctx.files.get(resource.id);
    const headers = new Headers({ "Content-Type": resource.mimeType, "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" });
    if (req.query.get("download") === "1") headers.set("Content-Disposition", 'attachment; filename="product-' + resource.id + "." + (extensions[resource.mimeType] || "bin") + '"');
    const range = new Headers(req.headers).get("range");
    let start = 0;
    let end = data.length - 1;
    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 });
        start = match[1] ? Number(match[1]) : Math.max(0, data.length - Number(match[2]));
        if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
        if (start > end || !Number.isSafeInteger(start)) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + data.length } });
        headers.set("Content-Range", "bytes " + start + "-" + end + "/" + data.length);
    }
    headers.set("Content-Length", String(end - start + 1));
    return new Response(req.method === "HEAD" ? null : data.subarray(start, end + 1), { headers, status: range ? 206 : 200 });
}

function archive(req, ctx) {
    const fields = req.method === "GET" ? req.query : new URLSearchParams(req.raw.toString("utf8"));
    const ids = fields.getAll("resourceId");
    const groups = fields.getAll("groupId");
    if (!ids.length || ids.length > 500 || new Set(ids).size !== ids.length || (groups.length && groups.length !== ids.length)) return failure(400, "下载清单无效");
    const files = {};
    const counts = new Map();
    for (const [index, id] of ids.entries()) {
        const resource = owned(ctx, id);
        const group = groups[index];
        if (!resource || resource.kind !== "image") return failure(404, "下载图片不可用");
        if (groups.length && !Object.hasOwn(folders, group)) return failure(400, "下载分组无效");
        const number = (counts.get(group) ?? 0) + 1;
        counts.set(group, number);
        const folder = group ? folders[group] + "/" : "";
        files[folder + String(number).padStart(2, "0") + "." + extensions[resource.mimeType]] = ctx.files.get(id);
    }
    return new Response(zipSync(files, { level: 0 }), { headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="products.zip"' } });
}

async function upload(req, ctx) {
    const headers = new Headers(req.headers);
    const expected = headers.get("x-canvas-expected-user");
    if (expected && expected !== ctx.userId) return failure(409, "上传账号已变化");
    const key = headers.get("x-idempotency-key");
    const uploads = (ctx.mediaUploads ??= new Map());
    const scope = JSON.stringify([ctx.userId, key]);
    const prior = key && uploads.get(scope);
    if (req.path === "/resources/direct-uploads") {
        if (!prior) return { transport: "server" };
        if (prior.size !== req.body.size || prior.kind !== req.body.kind || prior.mimeType !== req.body.mimeType) return failure(409, "同一上传编号对应不同内容");
        return { transport: "complete", resource: prior };
    }
    const form = await new Response(req.raw, { headers: { "Content-Type": headers.get("content-type") || "" } }).formData();
    const file = form.get("file");
    const kind = form.get("kind");
    if (!file?.size || !["image", "video", "audio", "file"].includes(kind) || file.size > 50 << 20) return failure(400, "无效的验收文件");
    const bytes = Buffer.from(await file.arrayBuffer());
    const existing = key && uploads.get(scope);
    if (existing) return existing.etag === digest(bytes) && existing.kind === kind ? { resource: existing } : failure(409, "上传编号冲突");
    const resource = registerMedia(ctx, bytes, {
        kind,
        mimeType: file.type,
        name: file.name,
        width: Number(form.get("width")) || undefined,
        height: Number(form.get("height")) || undefined,
        durationMs: Number(form.get("durationMs")) || undefined,
    });
    if (key) uploads.set(scope, resource);
    return { resource };
}

// The small, controlled test batch uses one volume. Verify that the browser
// submits the same selection it previewed, and check the downloaded bytes.
function batchArchive(req, ctx, batchId, download) {
    const batch = ctx.qaBatch;
    if (!batch || batch.id !== batchId) return failure(404, "批次不存在");
    const form = download ? new URLSearchParams(req.raw.toString("utf8")) : null;
    const approvedOnly = download ? form.get("approvedOnly") === "true" : req.body?.approvedOnly === true;
    const ids = download ? form.getAll("itemId") : req.body?.itemIds;
    const selected = ids ? batch.items.filter((item) => ids.includes(item.id)) : batch.items;
    if (!selected.length || (ids && selected.length !== ids.length) || selected.length > 500) return failure(400, "交付项无效");
    const rows = [];
    const files = {};
    const namesByResource = new Map();
    const skipped = [];
    let bytes = 0;
    for (const item of selected) {
        const resource = owned(ctx, item.resourceId);
        const name = item.imageName || item.projectName || item.id;
        if (item.status !== "succeeded" || resource?.kind !== "image" || (item.layoutMode === "precise" && !item.deliverableId)) {
            skipped.push({ itemId: item.id, name, reason: "该图位还没有可用成品" });
            continue;
        }
        if (approvedOnly && item.decision !== "approved") {
            skipped.push({ itemId: item.id, name, reason: "尚未人工确认" });
            continue;
        }
        if (!namesByResource.has(resource.id)) {
            const segment = (value) =>
                String(value || "通用")
                    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
                    .slice(0, 40);
            const file = [segment(item.projectName), segment(item.skuName || item.skuId), segment(item.language), segment(item.groupId), String(rows.length + 1) + "_" + segment(name) + "." + extensions[resource.mimeType]].join("/");
            files[file] = ctx.files.get(resource.id);
            namesByResource.set(resource.id, file);
            bytes += files[file].length;
        }
        rows.push({ itemId: item.id, taskId: item.taskId, resourceId: resource.id, etag: resource.etag, path: namesByResource.get(resource.id), decision: item.decision || "pending" });
    }
    const version = digest(JSON.stringify([batchId, approvedOnly, rows]));
    const itemIds = rows.map((row) => row.itemId);
    if (!download) return { parts: rows.length ? [{ part: 1, files: namesByResource.size, bytes, version, itemIds }] : [], skipped };
    if (skipped.length || version !== form.get("version") || form.get("part") !== "1") return failure(409, "交付清单已变化");
    const csv = ["交付项,资源,文件路径,人工决定", ...rows.map((row) => [row.itemId, row.resourceId, row.path, row.decision].join(","))];
    files["交付清单.csv"] = Buffer.from("\ufeff" + csv.join("\r\n"));
    files["质检报告.json"] = Buffer.from(JSON.stringify(rows));
    const data = zipSync(files, { level: 0 });
    (ctx.batchArchives ??= []).push({ batchId, part: 1, version, itemIds, fileCount: namesByResource.size, bytes: data.length });
    return new Response(data, { headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="batch-1.zip"' } });
}

function assetList(ctx, query) {
    const all = Array.from(ctx.assets.values());
    const rows = all.filter((asset) => (!query.get("kind") || query.get("kind") === asset.kind) && (!query.get("category") || query.get("category") === asset.category) && (!query.get("q") || asset.title?.includes(query.get("q"))));
    const page = Math.max(1, Number(query.get("page")) || 1);
    const pageSize = Math.max(1, Number(query.get("pageSize")) || Math.max(all.length, 1));
    const counts = (field) => Object.fromEntries(Object.entries(Object.groupBy(all, (asset) => asset[field] || "")).map(([key, list]) => [key, list.length]));
    return { assets: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, hasMore: rows.length > page * pageSize, kindCounts: counts("kind"), categoryCounts: counts("category"), folderCounts: counts("folderId"), page, pageSize };
}

export async function mediaResponse(req, ctx) {
    const { method, path, body, query } = req;
    const batchDelivery = /^\/ecommerce\/batches\/([^/]+)\/delivery\/(preview|download)$/.exec(path);
    if (method === "POST" && batchDelivery) return batchArchive(req, ctx, decodeURIComponent(batchDelivery[1]), batchDelivery[2] === "download");
    if (path === "/ecommerce/download" && (method === "GET" || method === "POST")) return archive(req, ctx);
    if (method === "POST" && ["/resources/direct-uploads", "/resources"].includes(path)) return upload(req, ctx);
    if (method === "POST" && path === "/resources/import") return failure(400, "本次验收关闭外部导入");
    if (method === "GET" && path === "/resources/storage-usage") {
        const usedBytes = Array.from(ctx.files.values()).reduce((total, bytes) => total + bytes.length, 0);
        return { usage: { usedBytes, totalBytes: 1 << 30, baseBytes: 1 << 30, purchasedBytes: 0, overLimit: false, readOnly: false } };
    }
    if (method === "POST" && path === "/resources/access") {
        if (!Array.isArray(body)) return failure(400, "缺少资源清单");
        return {
            items: body.map(({ resourceId, variant }) => {
                const resource = owned(ctx, resourceId);
                if (!resource) return { resourceId, error: { msg: "资源不可用" } };
                const access = {
                    resourceId,
                    requestedVariant: variant,
                    actualVariant: "original",
                    url: filePath(resourceId),
                    delivery: "platform-local",
                    issuedAt: new Date().toISOString(),
                    refreshAt: new Date(Date.now() + 300000).toISOString(),
                    revision: resource.etag,
                    originalWidth: resource.width,
                    originalHeight: resource.height,
                };
                return { resourceId, access };
            }),
        };
    }
    const match = /^\/resources\/([^/]+)(\/file)?$/.exec(path);
    if (match && ["GET", "HEAD"].includes(method)) {
        const resource = owned(ctx, decodeURIComponent(match[1]));
        if (!resource) return failure(404, "资源不存在");
        return match[2] ? fileResponse(req, ctx, resource) : { resource };
    }
    if (method === "GET" && path === "/asset-folders") return { folders: [] };
    if (method === "GET" && path === "/assets") return assetList(ctx, query);
    if (method === "POST" && path === "/assets/batch") return { assets: body.ids.map((id) => ctx.assets.get(id)).filter(Boolean) };
    const assetMatch = /^\/assets\/([^/]+)$/.exec(path);
    if (assetMatch) {
        const id = decodeURIComponent(assetMatch[1]);
        if (method === "GET") {
            if (ctx.failNextAsset === true || ctx.failNextAsset === id) {
                ctx.failNextAsset = false;
                return failure(503, "受控素材读取失败");
            }
            return ctx.assets.has(id) ? { asset: ctx.assets.get(id) } : failure(404, "素材不存在");
        }
        if (method === "PUT") {
            const asset = body?.asset;
            if (!id || asset?.id !== id) return failure(400, "素材标识不匹配");
            const key = asset.data?.storageKey;
            if (key?.startsWith("resource:") && !owned(ctx, key.slice(9))) return failure(404, "素材资源不可用");
            ctx.assets.set(id, asset);
            return { asset };
        }
    }
}
