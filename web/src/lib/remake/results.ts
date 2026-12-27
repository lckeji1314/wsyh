import { downloadName } from "@/lib/media-package";
import { probeMediaUrlDurationMs } from "@/lib/media-metadata";
import { getResourceBlob, refreshResource, resourceFileUrl, resourceStorageKey } from "@/services/api/resources";
import type { RemakeKind } from "./types";

export type RemakeResultItem = {
    id: string;
    title: string;
    kind: RemakeKind;
    resourceId?: string;
    text?: string;
    shotId?: string;
    expectedDurationMs?: number;
    state: "ready" | "pending" | "done" | "failed";
    error?: string;
    sourceResourceId?: string;
    prompt: string;
};

export type ResultInspection = {
    error?: string;
    durationMs?: number;
    width?: number;
    height?: number;
    mimeType?: string;
};

export type DeliveryRow = {
    item: RemakeResultItem;
    targetMs?: number;
    inspection?: ResultInspection;
    notes: string[];
    reviewed: boolean;
};

type Progress = (message: string) => void;

export function missingResult(item: RemakeResultItem) {
    if (item.state === "pending") return "正在生成";
    if (item.state === "ready") return "尚未生成";
    if (item.state === "failed") return item.error || "生成失败";
    if (item.kind === "text") return item.text?.trim() ? "" : "未收到文案";
    return item.resourceId ? "" : "未收到作品文件";
}

// 检查媒体的客观信息。人物、商品、对白和镜头衔接由创作者对照确认。
export async function inspectResult(item: RemakeResultItem, signal: AbortSignal): Promise<ResultInspection> {
    signal.throwIfAborted();
    const error = missingResult(item);
    if (error) return { error };
    if (item.kind === "text") return {};
    const id = item.resourceId!;
    const resource = await refreshResource(id);
    signal.throwIfAborted();
    if (resource.id !== id || resource.status !== "ready" || item.kind !== resource.kind || resource.size <= 0) return { error: "作品文件不可用，请核对素材库" };
    const { width, height, mimeType } = resource;
    const durationMs = item.kind === "video" ? resource.durationMs || (await probeMediaUrlDurationMs(resourceFileUrl(id), "video", signal)) : undefined;
    return { durationMs, width, height, mimeType };
}

export function technicalNotes(row: DeliveryRow) {
    const error = missingResult(row.item) || row.inspection?.error;
    if (error) return [error];
    if (row.item.kind === "text") return [];
    if (!row.inspection) return ["未核对文件"];
    const { width, height, durationMs } = row.inspection;
    const notes: string[] = [];
    if (!width || !height) notes.push("缺少画面尺寸");
    if (row.item.kind === "video") {
        if (!durationMs) notes.push("未读到片长");
        else if (row.targetMs && Math.round(durationMs / 100) !== Math.round(row.targetMs / 100)) {
            notes.push(`片长 ${(durationMs / 1000).toFixed(1)} 秒，目标 ${(row.targetMs / 1000).toFixed(1)} 秒`);
        }
    }
    return notes;
}

export function reviewReport(rows: DeliveryRow[]) {
    return new Blob(
        [
            JSON.stringify(
                rows.map((row, index) => ({
                    order: index + 1,
                    title: row.item.title,
                    kind: row.item.kind,
                    state: row.item.state,
                    targetMs: row.targetMs,
                    durationMs: row.inspection?.durationMs,
                    width: row.inspection?.width,
                    height: row.inspection?.height,
                    technicalNotes: technicalNotes(row),
                    review: row.reviewed ? "已人工确认" : row.notes.length ? "需修改" : "待人工核对",
                    notes: row.notes,
                    prompt: row.item.prompt,
                })),
                null,
                2,
            ),
        ],
        { type: "application/json;charset=utf-8" },
    );
}

const extensions: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/x-matroska": "mkv",
};

export function resultFileName(item: RemakeResultItem, mimeType?: string) {
    const title = downloadName(item.title || "复刻作品").slice(0, 64);
    const type = mimeType?.split(";", 1)[0].toLowerCase() || "";
    return title + "." + (item.kind === "text" ? "txt" : extensions[type] || "bin");
}

export async function readResultFile(item: RemakeResultItem, signal: AbortSignal) {
    const check = await inspectResult(item, signal);
    if (check.error) throw new Error(item.title + " · " + check.error);
    if (item.kind === "text") return { blob: new Blob([item.text!], { type: "text/plain;charset=utf-8" }), name: resultFileName(item), check };
    const blob = await getResourceBlob(resourceStorageKey(item.resourceId!));
    signal.throwIfAborted();
    if (!blob?.size) throw new Error(`无法下载「${item.title}」`);
    return { blob, name: resultFileName(item, check.mimeType || blob.type), check };
}

// 避免一次把整批原视频转为 ArrayBuffer。读取失败时中止，不交付缺片的压缩包。
export async function packageFiles(write: (add: (name: string, blob: Blob) => Promise<void>) => Promise<void>, signal: AbortSignal): Promise<Blob> {
    signal.throwIfAborted();
    const { Zip, ZipPassThrough } = await import("fflate");
    const paths = new Set<string>();
    const chunks: Blob[] = [];
    const zip = new Zip((error, bytes) => {
        if (error) throw error;
        chunks.push(new Blob([bytes as BlobPart]));
    });
    async function add(name: string, blob: Blob) {
        signal.throwIfAborted();
        if (paths.has(name) || name.split(/[\\/]/).some((part) => !part || part === "." || part === ".." || part.includes(":"))) throw new Error("打包文件的路径无效或重复");
        paths.add(name);
        const entry = new ZipPassThrough(name);
        zip.add(entry);
        const step = 1024 * 1024;
        for (let offset = 0; offset < blob.size; offset += step) {
            signal.throwIfAborted();
            entry.push(new Uint8Array(await blob.slice(offset, offset + step).arrayBuffer()));
        }
        entry.push(new Uint8Array(), true);
    }
    try {
        signal.throwIfAborted();
        await write(add);
        signal.throwIfAborted();
        zip.end();
        return new Blob(chunks, { type: "application/zip" });
    } catch (error) {
        zip.terminate();
        throw error;
    }
}

export async function packageResults(rows: DeliveryRow[], signal: AbortSignal, progress: Progress) {
    return packageFiles(async (add) => {
        const verified: DeliveryRow[] = [];
        for (const [index, row] of rows.entries()) {
            progress(`正在打包 ${index + 1} / ${rows.length}`);
            const { blob, name, check } = await readResultFile(row.item, signal);
            await add(String(index + 1).padStart(3, "0") + "_" + name, blob);
            verified.push({ ...row, inspection: check });
        }
        await add("作品清单与质检.json", reviewReport(verified));
    }, signal);
}

export async function combineResults(rows: DeliveryRow[], signal: AbortSignal, progress: Progress, render: (clips: { id: string; name: string; resourceId: string }[]) => Promise<Blob>) {
    if (rows.length < 2 || rows.some(({ item }) => item.kind !== "video" || missingResult(item))) throw new Error("请勾选至少两段已生成的视频");
    const clips: { id: string; name: string; resourceId: string }[] = [];
    const formats = new Set<string>();
    let expected = 0;
    for (const { item } of rows) {
        const check = await inspectResult(item, signal);
        if (check.error) throw new Error(item.title + " · " + check.error);
        if (check.width && check.height && check.mimeType === "video/mp4" && check.durationMs) {
            formats.add(check.width + "x" + check.height);
            expected += check.durationMs;
        } else formats.add("transcode");
        clips.push({ id: item.id, name: item.title, resourceId: item.resourceId! });
    }
    // 同规格片段优先无损拼接。异构视频或时长异常时用既有时间线渲染器统一画幅和音轨。
    if (formats.size === 1 && expected > 0) {
        const { mergeVideos } = await import("@/lib/canvas/canvas-video-merge");
        signal.throwIfAborted();
        let merged: Blob;
        try {
            merged = await mergeVideos(
                clips.map((c) => ({ id: c.id, storageKey: resourceStorageKey(c.resourceId) })),
                (p) => progress(`正在合成 ${p.progress}%`),
            );
        } catch {
            signal.throwIfAborted();
            progress("重新编码片段…");
            return render(clips);
        }
        signal.throwIfAborted();
        const url = URL.createObjectURL(merged);
        try {
            const actual = await probeMediaUrlDurationMs(url, "video", signal);
            if (actual && Math.abs(actual - expected) <= 100 * clips.length) return merged;
        } finally {
            URL.revokeObjectURL(url);
        }
    }
    progress("按首段画幅合成视频…");
    return render(clips);
}
