import { cutLayout, wholeClip, type CutAsset, type CutClip, type EpisodeCut } from "@/lib/drama/episode-cut";
import { probeMediaUrlDurationMs } from "@/lib/media-metadata";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { captureVideoPoster } from "@/lib/video-poster";
import { getResource, resolveResourceUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { CutRenderProgress } from "@/services/drama-cut-render";
import { resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { aspectRatioOf } from "../workbench/workbench-batches";

export type { CutRenderProgress };
export type MixAudio = { storageKey: string; durationMs?: number; name: string };
export type MixSource = {
    clips: { id: string; name: string; resourceId: string; ratio?: string; voice?: MixAudio }[];
    narration?: MixAudio & { shotIds?: string[] };
};
export type MixSettings = { music?: MixAudio; original: number; voice: number; bgm: number; duck: boolean; fade: boolean; keepDubbedOriginal?: boolean };
export type PreparedMix = {
    clips: CutClip[];
    narration?: CutAsset;
    dubbedShotIds: Set<string>;
    ratio: string;
    durationMs: number;
    warnings: string[];
    session: UserSessionSnapshot;
};

async function audioAsset(audio: MixAudio, signal: AbortSignal): Promise<CutAsset> {
    signal.throwIfAborted();
    const id = resourceIdFromStorageKey(audio.storageKey);
    if (!id) throw new Error(`「${audio.name}」尚未同步，请同步后再合成。`);
    const durationMs = audio.durationMs || (await probeMediaUrlDurationMs(await resolveMediaUrl(resourceStorageKey(id)), "audio", signal));
    if (!durationMs || !Number.isSafeInteger(durationMs) || durationMs < 1) throw new Error(`无法读取「${audio.name}」的时长，请更换音频。`);
    return { id, name: audio.name, origin: "episode", durationMs };
}

export async function prepareMix(source: MixSource, signal: AbortSignal): Promise<PreparedMix> {
    if (!source.clips.length) throw new Error("请先选择要合成的视频。");
    const session = captureUserSession();
    signal = AbortSignal.any([signal, session.signal]);
    const clips: CutClip[] = [];
    const warnings: string[] = [];
    const dubbedShotIds = new Set<string>();
    const first = source.clips[0];
    let ratio = aspectRatioOf(first.ratio) ? first.ratio!.replace(/[x×*]/i, ":") : "";
    for (const item of source.clips) {
        signal.throwIfAborted();
        if (!item.resourceId) throw new Error(`「${item.name}」缺少视频，请先生成或重新选择。`);
        const url = await resolveMediaUrl(resourceStorageKey(item.resourceId));
        let durationMs: number | undefined;
        if (!ratio) {
            const meta = await captureVideoPoster(url, { signal, maxWidth: 32 });
            durationMs = meta.durationMs;
            const size = durationMs ? meta : await getResource(item.resourceId);
            ratio = `${size.width}:${size.height}`;
            if (!aspectRatioOf(ratio)) throw new Error(`无法读取「${item.name}」的画幅，请检查视频。`);
        } else {
            durationMs = await probeMediaUrlDurationMs(url, "video", signal);
        }
        if (!durationMs) {
            const { probeCutFiles } = await import("@/services/drama-cut-render");
            durationMs = (await probeCutFiles([item.resourceId], session.scope, signal)).get(item.resourceId);
        }
        if (!durationMs) throw new Error(`无法读取「${item.name}」的时长。`);
        const clip = wholeClip({ origin: "episode", id: item.resourceId, name: item.name, durationMs }, item.id);
        if (source.narration) {
            if (!source.narration.shotIds || source.narration.shotIds.includes(item.id)) dubbedShotIds.add(item.id);
        } else if (item.voice) {
            const asset = await audioAsset(item.voice, signal);
            if (asset.durationMs > durationMs) warnings.push(`「${item.name}」配音超出镜头 ${((asset.durationMs - durationMs) / 1000).toFixed(2)} 秒，合成时将截去超出部分。`);
            clip.dubs = [{ lineId: item.id, versionId: asset.id, asset, sourceMs: 0, volume: 1 }];
            dubbedShotIds.add(item.id);
        }
        clips.push(clip);
    }
    const durationMs = cutLayout(clips).at(-1)!.end;
    const narration = source.narration ? await audioAsset(source.narration, signal) : undefined;
    if (narration && narration.durationMs > durationMs) warnings.push(`整篇旁白超出视频 ${((narration.durationMs - durationMs) / 1000).toFixed(2)} 秒，合成时将截去超出部分。`);
    signal.throwIfAborted();
    return { clips, narration, dubbedShotIds, durationMs, warnings, ratio, session };
}

export async function mixTimeline(prepared: PreparedMix, settings: MixSettings, signal: AbortSignal): Promise<EpisodeCut> {
    const { original, voice, bgm, music, duck, fade, keepDubbedOriginal } = settings;
    if (![original, voice, bgm].every((level) => Number.isFinite(level) && level >= 0 && level <= 1)) throw new Error("音量应在 0% 到 100% 之间。");
    const { clips, narration, dubbedShotIds } = prepared;
    return {
        clips: clips.map((clip) => ({
            ...clip,
            volume: !keepDubbedOriginal && dubbedShotIds.has(clip.id) ? 0 : original,
            dubs: clip.dubs?.map((dub) => ({ ...dub, volume: voice })),
        })),
        audioLayers: narration ? [{ id: "narration", role: "voice", asset: narration, startMs: 0, volume: voice }] : [],
        music: music && bgm > 0 ? { asset: await audioAsset(music, signal), startMs: 0, volume: bgm, fadeMs: fade ? 800 : 0, duckVoice: duck, loop: true } : null,
    };
}

export async function renderMix(prepared: PreparedMix, settings: MixSettings, signal: AbortSignal, onProgress: (value: CutRenderProgress) => void, audioOnly: boolean) {
    assertCurrentUserSession(prepared.session);
    signal = AbortSignal.any([signal, prepared.session.signal]);
    signal.throwIfAborted();
    const cut = await mixTimeline(prepared, settings, signal);
    const { renderEpisodeCut } = await import("@/services/drama-cut-render");
    return renderEpisodeCut(cut, prepared.session.scope, prepared.ratio, signal, onProgress, audioOnly);
}

export async function saveMix(blob: Blob, name: string, durationMs: number): Promise<{ assetId: string; resourceId?: string; warning?: string }> {
    const session = captureUserSession();
    const title = name.replace(/\.mp4$/i, "").trim() || "商品视频成片";
    const file = new File([blob], title + ".mp4", { type: "video/mp4" });
    const { useAssetStore, flushAssetStorePersistence } = await import("@/stores/use-asset-store");
    const { saveRemoteUserDataNow, localSavedRemotePendingMessage } = await import("@/services/user-data-sync");
    assertCurrentUserSession(session);
    const uploaded = await uploadMediaFile(file, "video", undefined, { signal: session.signal, expectedUserId: session.scope });
    assertCurrentUserSession(session);
    const assetId = useAssetStore.getState().addAsset({
        kind: "video",
        title,
        category: "material",
        coverUrl: resolveResourceUrl(uploaded.preview?.storageKey),
        tags: ["商品视频", "成片"],
        status: "confirmed",
        source: "电商 Agent",
        data: {
            storageKey: uploaded.storageKey,
            url: resolveResourceUrl(uploaded.storageKey),
            width: uploaded.width || 0,
            height: uploaded.height || 0,
            durationMs,
            hasAudio: true,
            bytes: uploaded.bytes,
            mimeType: uploaded.mimeType,
        },
    });
    await flushAssetStorePersistence();
    assertCurrentUserSession(session);
    if (uploaded.pendingRemoteUpload) return { assetId, warning: localSavedRemotePendingMessage("成片已保存到本机素材库", new Error(uploaded.remoteUploadError || "成片尚未上传")) };
    try {
        await saveRemoteUserDataNow([]);
    } catch (error) {
        assertCurrentUserSession(session);
        return { assetId, warning: localSavedRemotePendingMessage("成片已保存到本机素材库", error) };
    }
    assertCurrentUserSession(session);
    return { assetId, resourceId: resourceIdFromStorageKey(uploaded.storageKey) || undefined };
}
