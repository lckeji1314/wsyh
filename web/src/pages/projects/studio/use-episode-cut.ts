import { useEffect, useMemo, useRef, useState } from "react";
import { applyCutEdit, cutFilmMarkers, wholeClip, type CutAsset, type CutClip, type CutEdit, type CutFilmReview, type EpisodeCut } from "@/lib/drama/episode-cut";
import { probeMediaUrlDurationMs } from "@/lib/media-metadata";
import { captureUserSession } from "@/lib/user-scope";
import { useCutHistory } from "@/components/cut/use-cut-history";
import type { DramaEpisodeDetail, DramaSegment } from "@/services/api/drama";
import { cutAssetUrl } from "@/services/drama-cut-media";

type SourceMetadata = { durationMs: number } | { error: string };
const reasonText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

function segmentAsset(segment: DramaSegment, id: string, durationMs: number, contentDurationMs?: number): CutAsset {
    return {
        id,
        origin: "episode",
        name: `第 ${segment.index + 1} 段 · ${segment.title}`,
        segmentId: segment.id,
        segmentIndex: segment.index,
        posterId: segment.videoResourceId === id ? segment.tailFrameResourceId : undefined,
        durationMs,
        contentDurationMs,
    };
}

export function useEpisodeCut(projectId: string, detail: DramaEpisodeDetail, mode: "original" | "cut" | "segments", showAssets: boolean) {
    const [session] = useState(() => captureUserSession(true));
    const { episode, segments } = detail;
    const key = JSON.stringify([session.scope, projectId, episode.id]);
    const sources = useMemo(() => segments.filter((item) => item.videoResourceId && (item.videoStatus === "ready" || item.videoStatus === "stale")).sort((left, right) => left.index - right.index), [segments]);
    const segmentAssets = useMemo(() => sources.map((source) => segmentAsset(source, source.videoResourceId!, source.videoDurationMs || 0, source.videoContentDurationMs)), [sources]);
    const finalDuration = detail.finalDurationMs || (episode.stage === "done" && !episode.finalStale ? episode.durationMs : 0);
    const final = useMemo<CutAsset | undefined>(
        () => (episode.finalResourceId ? { id: episode.finalResourceId, origin: "episode", name: `第 ${episode.number} 集成片`, durationMs: finalDuration } : undefined),
        [episode.finalResourceId, episode.number, finalDuration],
    );
    const [metadata, setMetadata] = useState(new Map<string, SourceMetadata>());
    const measured = useRef(new Map<string, number>());
    const [revision, setRevision] = useState(0);
    const history = useCutHistory(key, session);
    const { ready, storageStatus, storageError, films } = history;
    const hasDraft = !!history.present;
    const emptyDraft = history.present?.clips.length === 0;
    const filmReview = films.find(({ resourceId }) => resourceId === final?.id);
    const reviewClips = mode === "original" ? filmReview?.sourceClips : undefined;
    const seedFinal = mode === "cut" ? final : undefined;
    const candidates = useMemo(() => {
        if (mode === "original" || !ready) return [];
        if (showAssets || emptyDraft) return final ? [final, ...segmentAssets] : segmentAssets;
        if (hasDraft) return [];
        return seedFinal ? [seedFinal] : segmentAssets;
    }, [mode, ready, showAssets, emptyDraft, hasDraft, final, seedFinal, segmentAssets]);
    const probeIds = useMemo(() => JSON.stringify([...new Set(candidates.filter((asset) => !asset.durationMs).map((asset) => asset.id))]), [candidates]);
    useEffect(() => {
        const ids = JSON.parse(probeIds) as string[];
        if (!ids.length) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        async function measure() {
            const results = new Map<string, SourceMetadata>();
            if (revision > 0) {
                try {
                    await readSourceFiles(ids, key, measured.current, signal);
                } catch (reason) {
                    if (signal.aborted) return;
                    for (const id of ids) if (!measured.current.has(id)) results.set(id, { error: reasonText(reason) });
                }
            }
            for (const id of ids) {
                if (results.has(id)) continue;
                try {
                    const durationMs = await sourceDuration(id, key, measured.current, signal);
                    results.set(id, { durationMs });
                } catch (reason) {
                    if (signal.aborted) return;
                    results.set(id, { error: reasonText(reason) });
                }
            }
            if (!signal.aborted) setMetadata(results);
        }
        void measure();
        return () => controller.abort();
    }, [key, revision, probeIds, session]);
    const { assets, sourceErrors, measuring } = useMemo(() => {
        const assets: CutAsset[] = [];
        const sourceErrors: string[] = [];
        let measuring = false;
        for (const asset of candidates) {
            const result = metadata.get(asset.id);
            if (asset.durationMs > 0) assets.push(asset);
            else if (!result) measuring = true;
            else if ("error" in result) sourceErrors.push(`${asset.name}：${result.error}`);
            else assets.push({ ...asset, durationMs: result.durationMs });
        }
        return { assets, sourceErrors, measuring };
    }, [metadata, candidates]);
    const original = useMemo<EpisodeCut>(() => {
        if (reviewClips) return { clips: reviewClips, music: null };
        if (seedFinal) return cutFromAssets(assets.filter((asset) => asset.segmentIndex === undefined));
        return cutFromAssets(measuring || sourceErrors.length ? [] : assets.filter((asset) => asset.segmentIndex !== undefined));
    }, [assets, seedFinal, sourceErrors, measuring, reviewClips]);
    const cut = history.present ?? original;
    function change(edit: CutEdit) {
        if (!ready || (!hasDraft && measuring)) return;
        history.change(cut, applyCutEdit(cut, edit));
    }
    return {
        key,
        session,
        assets,
        sources,
        cut,
        filmReview,
        openReviewCut() {
            if (!hasDraft && reviewClips) history.start(original);
        },
        saveFilmReview(resourceId: string, changes: { clips: CutClip[] } | Pick<CutFilmReview, "notes">) {
            if (!ready) return;
            const existing = films.find((film) => film.resourceId === resourceId);
            const review = { resourceId, markers: existing?.markers ?? [], notes: existing?.notes ?? [], sourceClips: existing?.sourceClips };
            if ("clips" in changes) {
                review.markers = cutFilmMarkers(changes.clips);
                if (!review.markers.length && !existing) return;
                // 直接合成分镜时可能还没有剪辑稿，等用户选择换版才建稿。
                review.sourceClips = hasDraft ? undefined : changes.clips;
            } else review.notes = changes.notes;
            history.saveFilms([...films.filter((film) => film !== existing), review]);
        },
        ready: ready && (hasDraft || !measuring),
        readingDraft: !ready && !storageError,
        draftReadFailed: !ready && Boolean(storageError),
        hasDraft,
        measuring,
        sourceErrors,
        storageStatus,
        storageError,
        change,
        undo: history.undo,
        redo: history.redo,
        canUndo: history.canUndo,
        canRedo: history.canRedo,
        async readTake(segment: DramaSegment, resourceId: string, contentDurationMs: number | undefined, signal: AbortSignal) {
            // 版本记录可能只有请求时长，替换前按素材实长校验。
            const durationMs = await sourceDuration(resourceId, key, measured.current, signal);
            signal.throwIfAborted();
            return segmentAsset(segment, resourceId, durationMs, contentDurationMs);
        },
        async storyboardCut(signal: AbortSignal) {
            await readSourceFiles(
                segmentAssets.filter((asset) => !asset.durationMs).map((asset) => asset.id),
                key,
                measured.current,
                signal,
            );
            return cutFromAssets(segmentAssets.map((asset) => (asset.durationMs ? asset : { ...asset, durationMs: measured.current.get(asset.id)! })));
        },
        retrySources: () => {
            setMetadata(new Map());
            setRevision((current) => current + 1);
        },
        retryRead: history.retryRead,
        retrySave: history.retrySave,
    };
}

function cutFromAssets(assets: CutAsset[]): EpisodeCut {
    return { clips: assets.map((asset) => wholeClip(asset, asset.segmentIndex === undefined ? `final-${asset.id}` : `segment-${asset.segmentIndex}`)), music: null };
}

async function sourceDuration(id: string, key: string, measured: Map<string, number>, signal: AbortSignal) {
    signal.throwIfAborted();
    const known = measured.get(id);
    if (known) return known;
    const link = await cutAssetUrl({ id, origin: "episode", name: id }, key);
    try {
        const durationMs = await probeMediaUrlDurationMs(link.url, "video", signal);
        if (!durationMs) throw new Error("无法读取视频时长");
        measured.set(id, durationMs);
        return durationMs;
    } finally {
        link.release();
    }
}

async function readSourceFiles(ids: string[], key: string, measured: Map<string, number>, signal: AbortSignal) {
    const missing = [...new Set(ids)].filter((id) => !measured.has(id));
    if (!missing.length) return;
    const durations = await (await import("@/services/drama-cut-render")).probeCutFiles(missing, key, signal);
    for (const [id, duration] of durations) measured.set(id, duration);
}
