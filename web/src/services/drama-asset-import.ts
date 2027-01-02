import { listZipEntries, readZipEntry, type ZipEntry } from "@/lib/zip-entries";
import { MAX_DRAMA_MANIFEST_BYTES } from "@/services/api/drama-export";
import {
    getDrama,
    getDramaEpisode,
    importDramaPrompts,
    listDramaCast,
    setDramaCastImage,
    updateDramaCast,
    updateDramaCastLook,
    type DramaCast,
    type DramaCastKind,
    type DramaEpisodeDetail,
    type DramaPromptImportRequest,
    type DramaPromptImportResult,
    type DramaSegment,
    type DramaSettings,
} from "@/services/api/drama";
import { uploadResourceFile } from "@/services/api/resources";
import { ApiError } from "@/services/api/request";

// 资产包导入：浏览器按 ZIP 中央目录只读取清单与要用的图片，按设定类型与名称、集号与段号
// 套用到当前作品。全部写入都走现有的短剧接口，归属与校验由后端负责；视频与声音样本不导入。

export const DRAMA_ASSET_PACKAGE_FORMAT = "yingce.drama-asset-package";
const MANIFEST_FILE = "资产清单.json";

export type DramaAssetManifestCast = {
    kind: DramaCastKind;
    category?: string;
    name: string;
    aliases?: string[];
    role?: string;
    description?: string;
    appearance?: string;
    voiceInstructions?: string;
    lookName?: string;
    image?: string;
    imageStale?: boolean;
    voiceSample?: string;
    imagePrompt?: string;
};

export type DramaAssetManifest = {
    format: string;
    version: number;
    exportedAt: string;
    drama: { name: string; aspectRatio: string };
    includes: { media: boolean; prompts: boolean };
    cast: DramaAssetManifestCast[];
    episodes: Array<{
        number: number;
        title: string;
        synopsis?: string;
        final?: string;
        segments: Array<{ index: number; title: string; seconds?: number; video?: string; videoPrompt?: string; customPrompt?: boolean }>;
        shots: Array<{ position: number; segmentIndex: number; imagePrompt?: string; videoPrompt?: string }>;
    }>;
};

export type DramaAssetPackage = {
    file: Blob;
    manifest: DramaAssetManifest;
    /** 清单里的路径（以导出时的根目录开头）→ 压缩包里的实际条目；兼容用户解压后重新压缩改变了根目录。 */
    entry: (path: string | undefined) => ZipEntry | undefined;
};

export type DramaAssetImportOptions = { castImages: boolean; castText: boolean; segmentPrompts: boolean; shotPrompts: boolean };

export type DramaAssetImportOperation =
    | { kind: "cast-image"; label: string; castId: string; entry: ZipEntry; fileName: string; mime: string; stale: boolean }
    | { kind: "cast-text"; label: string; castId: string; look: boolean; appearance?: string; description?: string; category?: string }
    | { kind: "episode-prompts"; label: string; episodeId: string; request: Omit<DramaPromptImportRequest, "confirmation">; preview: DramaPromptImportResult };

export type DramaAssetImportPlan = {
    operations: DramaAssetImportOperation[];
    skipped: string[];
    redo?: { settings: DramaSettings; segments: DramaSegment[]; cast?: DramaCast[] };
};

export async function openDramaAssetPackage(file: Blob): Promise<DramaAssetPackage> {
    const entries = await listZipEntries(file);
    const manifestEntry = entries.filter((item) => item.name === MANIFEST_FILE || item.name.endsWith(`/${MANIFEST_FILE}`)).sort((left, right) => left.name.length - right.name.length)[0];
    if (!manifestEntry) throw new Error(`压缩包里没有「${MANIFEST_FILE}」，请选择万世映画导出的短剧资产包`);
    if (manifestEntry.size > MAX_DRAMA_MANIFEST_BYTES) throw new Error("资产清单超过 20 MiB，请分批导出后再导入");
    let manifest: DramaAssetManifest;
    try {
        manifest = JSON.parse(await (await readZipEntry(file, manifestEntry)).text()) as DramaAssetManifest;
    } catch {
        throw new Error("资产清单不是有效的 JSON，压缩包可能已损坏");
    }
    if (manifest?.format !== DRAMA_ASSET_PACKAGE_FORMAT || typeof manifest.version !== "number") throw new Error("不是万世映画短剧资产包");
    if (manifest.version > 1) throw new Error("资产包来自更新版本的万世映画，请升级后再导入");
    if (!Array.isArray(manifest.cast) || !Array.isArray(manifest.episodes)) throw new Error("资产清单缺少设定或剧集列表");
    const byName = new Map(entries.map((item) => [item.name, item]));
    const prefix = manifestEntry.name.slice(0, manifestEntry.name.length - MANIFEST_FILE.length);
    return {
        file,
        manifest,
        entry: (path) => {
            if (!path) return undefined;
            // 清单路径形如「导出根目录/设定/…」，去掉第一段后接到清单实际所在目录。
            const relative = path.split("/").slice(1).join("/");
            return byName.get(prefix + relative) || byName.get(path);
        },
    };
}

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

function castKey(kind: string, name: string, look = "") {
    return `${kind}\u0000${name.trim()}\u0000${look.trim()}`;
}

function castLabel(item: Pick<DramaAssetManifestCast, "kind" | "name" | "lookName">) {
    const kind = { character: "角色", scene: "场景", prop: "道具" }[item.kind] || "设定";
    return `${kind}「${item.name}${item.lookName ? ` · ${item.lookName}` : ""}」`;
}

function episodePromptChanges(source: DramaAssetManifest["episodes"][number], detail: DramaEpisodeDetail, options: DramaAssetImportOptions, skipped: string[]) {
    const request: Omit<DramaPromptImportRequest, "confirmation"> = { revision: detail.episode.revision, shots: [], segments: [] };
    if (options.shotPrompts) {
        if (detail.shots.length !== source.shots.length) skipped.push(`第 ${source.number} 集镜头提示词：分镜数量不一致（资产包 ${source.shots.length} 镜，当前 ${detail.shots.length} 镜）`);
        else
            source.shots.forEach((shot, index) => {
                const target = detail.shots[index];
                const image = shot.imagePrompt?.trim();
                const video = shot.videoPrompt?.trim();
                const imagePrompt = image && image !== target.imagePrompt.trim() ? image : undefined;
                const videoPrompt = video && video !== target.videoPrompt.trim() ? video : undefined;
                if (imagePrompt || videoPrompt) request.shots.push({ id: target.id, expectedUpdatedAt: target.updatedAt, imagePrompt, videoPrompt });
            });
    }
    if (options.segmentPrompts) {
        const segments = new Map(detail.segments.map((item) => [item.index, item]));
        for (const segment of source.segments) {
            const videoPrompt = segment.videoPrompt?.trim();
            if (!videoPrompt) continue;
            const target = segments.get(segment.index);
            if (!target) skipped.push(`第 ${source.number} 集第 ${segment.index + 1} 段：当前这一集没有该剧情段`);
            else if (videoPrompt !== target.videoPrompt.trim()) request.segments.push({ index: segment.index, expectedRevision: target.revision, videoPrompt });
        }
    }
    return request;
}

export async function planDramaAssetImport(projectId: string, pkg: DramaAssetPackage, options: DramaAssetImportOptions, signal?: AbortSignal): Promise<DramaAssetImportPlan> {
    const operations: DramaAssetImportOperation[] = [];
    const skipped: string[] = [];
    const plan: DramaAssetImportPlan = { operations, skipped };
    let cast: DramaCast[] | undefined;
    if (options.castImages || options.castText) {
        cast = (await listDramaCast(projectId, signal)).cast;
        const names = new Map(cast.map((item) => [item.id, item.name]));
        const current = new Map<string, DramaCast>();
        for (const item of cast) current.set(item.parentId ? castKey(item.kind, names.get(item.parentId) || item.name, item.lookName || item.name) : castKey(item.kind, item.name), item);
        for (const item of pkg.manifest.cast) {
            const label = castLabel(item);
            const target = current.get(castKey(item.kind, item.name, item.lookName));
            if (!target) {
                skipped.push(`${label}：当前作品没有同名设定`);
                continue;
            }
            if (options.castImages && item.image) {
                const entry = pkg.entry(item.image);
                const extension = item.image.split(".").pop()?.toLowerCase() || "";
                if (!entry) skipped.push(`${label}：压缩包里缺少参考图文件`);
                else if (!IMAGE_MIME[extension]) skipped.push(`${label}：参考图格式不支持`);
                else operations.push({ kind: "cast-image", label: `${label} 参考图`, castId: target.id, entry, fileName: item.image.split("/").pop() || `cast.${extension}`, mime: IMAGE_MIME[extension], stale: item.imageStale === true });
            }
            if (options.castText) {
                const appearance = item.appearance?.trim() && item.appearance.trim() !== target.appearance.trim() ? item.appearance.trim() : undefined;
                const description = !target.parentId && item.description?.trim() && item.description.trim() !== target.description.trim() ? item.description.trim() : undefined;
                const category = !target.parentId && item.category?.trim() !== target.category ? item.category?.trim() : undefined;
                if (appearance || description || category) operations.push({ kind: "cast-text", label: `${label} 设定资料`, castId: target.id, look: Boolean(target.parentId), appearance, description, category });
            }
        }
    }
    if (options.segmentPrompts || options.shotPrompts) {
        if (!pkg.manifest.includes?.prompts) skipped.push("资产包导出时未包含提示词，跳过提示词导入");
        else {
            const summary = await getDrama(projectId, signal);
            const episodes = new Map(summary.episodes.map((item) => [item.number, item]));
            const seen = new Set<string>();
            const redo: DramaSegment[] = [];
            for (const source of pkg.manifest.episodes) {
                const row = episodes.get(source.number);
                if (!row) {
                    skipped.push(`第 ${source.number} 集：当前作品没有这一集`);
                    continue;
                }
                if (seen.has(row.id)) throw new Error(`资产包里有重复的第 ${source.number} 集，请核对后重新导入`);
                seen.add(row.id);
                const detail = await getDramaEpisode(projectId, row.id, signal);
                const request = episodePromptChanges(source, detail, options, skipped);
                if (!request.shots.length && !request.segments.length) continue;
                const label = `第 ${source.number} 集提示词`;
                let preview: DramaPromptImportResult;
                try {
                    preview = await importDramaPrompts(projectId, row.id, request, signal);
                } catch (error) {
                    if (error instanceof ApiError && error.reason === "drama_segment_changed") {
                        skipped.push(`${label}：预览期间本集已变化，请重新预览后再导入`);
                        continue;
                    }
                    if (error instanceof ApiError && error.reason === "drama_episode_busy") {
                        skipped.push(`${label}：本集有任务正在处理，请在结束后重新导入`);
                        continue;
                    }
                    throw error;
                }
                if (preview.applied !== false || !preview.confirmation?.trim() || !Array.isArray(preview.segments)) throw new Error(`${label}预览不完整，请重新检查`);
                operations.push({ kind: "episode-prompts", label, episodeId: row.id, request, preview });
                const affected = new Set(preview.segments.filter((item) => item.hasVideo && (item.changed || item.tailChanged)).map((item) => item.index));
                redo.push(...detail.segments.filter((item) => affected.has(item.index)));
            }
            if (redo.length) plan.redo = { settings: summary.production.settings, segments: redo, cast };
        }
    }
    // 设定资料可能使关联段版本递增，先提交已核对版本的整集提示词。
    const order: Record<DramaAssetImportOperation["kind"], number> = { "episode-prompts": 0, "cast-image": 1, "cast-text": 2 };
    operations.sort((left, right) => order[left.kind] - order[right.kind]);
    return plan;
}

export type DramaAssetImportResult = { succeeded: number; failed: Array<{ label: string; message: string }> };

/** 逐项写入；单项失败记录原因后继续，最终把成功数与失败项交给界面展示。 */
export async function applyDramaAssetImport(projectId: string, pkg: DramaAssetPackage, plan: DramaAssetImportPlan, onProgress?: (done: number, total: number) => void): Promise<DramaAssetImportResult> {
    const result: DramaAssetImportResult = { succeeded: 0, failed: [] };
    let done = 0;
    for (const operation of plan.operations) {
        try {
            if (operation.kind === "cast-image") {
                const blob = await readZipEntry(pkg.file, operation.entry, operation.mime);
                const resource = await uploadResourceFile(blob, "image", { fileName: operation.fileName });
                await setDramaCastImage(projectId, operation.castId, resource.id, false);
            } else if (operation.kind === "cast-text") {
                if (operation.look) await updateDramaCastLook(projectId, operation.castId, { appearance: operation.appearance });
                else await updateDramaCast(projectId, operation.castId, { appearance: operation.appearance, description: operation.description, category: operation.category });
            } else {
                const { confirmation } = operation.preview;
                if (!confirmation?.trim()) throw new Error("请重新预览资产包后再导入");
                const applied = await importDramaPrompts(projectId, operation.episodeId, { ...operation.request, confirmation });
                if (!applied.applied) throw new Error("未确认写入，请核对本集后重新预览");
            }
            result.succeeded++;
        } catch (error) {
            const changed = operation.kind === "episode-prompts" && error instanceof ApiError && error.reason === "drama_segment_changed";
            result.failed.push({
                label: operation.label,
                message: changed ? "本集已变化，提示词未导入。请重新预览资产包后再导入" : error instanceof Error ? error.message : "写入失败",
            });
        }
        done++;
        onProgress?.(done, plan.operations.length);
    }
    return result;
}
