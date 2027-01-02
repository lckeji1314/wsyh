export type CutAsset = { id: string; origin: "episode" | "file"; name: string; durationMs: number; contentDurationMs?: number; segmentId?: string; segmentIndex?: number; posterId?: string; still?: boolean };
export type CutFraming = { scale: number; panX: number; panY: number };
export type CutFramingKey = { sourceMs: number; framing: CutFraming };
export type CutReviewNote = { id: string; sourceMs: number; text: string; resolved: boolean };
type CutRange = { inMs: number; outMs: number; speed?: number; takeShiftMs?: number };
export type CutFilmMarker = CutRange & { start: number; end: number; clipId: string; segmentId: string };
export type CutFilmReview = { resourceId: string; markers: CutFilmMarker[]; notes: CutReviewNote[]; sourceClips?: CutClip[] };
export type CutDub = { lineId: string; versionId: string; sourceMs: number; asset: CutAsset; volume: number; caption?: string; offsetMs?: number; endOffsetMs?: number };
export type CutClip = CutRange & {
    id: string;
    originClipId?: string;
    asset: CutAsset;
    volume: number;
    caption: string;
    framing?: CutFraming;
    framingKeys?: CutFramingKey[];
    notes?: CutReviewNote[];
    dubs?: CutDub[];
    fadeInMs?: number;
    fadeOutMs?: number;
    fadeInAnchorMs?: number;
    fadeOutAnchorMs?: number;
    matchLoudness?: boolean;
    softenJoin?: boolean;
};
export type CutMusic = { asset: CutAsset; startMs: number; volume: number; fadeMs?: number; duckVoice?: boolean; loop?: boolean };
export type CutAudioLayer = { id: string; role: "voice" | "ambience"; asset: CutAsset; startMs: number; volume: number; offsetMs?: number; playMs?: number };
export type CutCue = { id: string; startMs: number; endMs: number; text: string; linkedDub?: boolean };
export type CutOverlay = { asset: CutAsset; startMs: number; durationMs: number; corner: "tl" | "tr" | "bl" | "br"; scale: number };
export type CutCaptionStyle = "classic" | "drama_gold" | "cinema_bar" | "minimal_white";
export type EpisodeCut = { clips: CutClip[]; music: CutMusic | null; audioLayers?: CutAudioLayer[]; overlay?: CutOverlay | null; captions?: CutCue[]; captionStyle?: CutCaptionStyle };
// 原片审阅不创建时间线，保留「从分镜开始剪辑」和已清空的剪辑稿的区别。
export type EpisodeCutDraft = (EpisodeCut | { clips?: never }) & { films?: CutFilmReview[] };
export type CutEdit =
    | { type: "append"; clip: CutClip }
    | { type: "insert"; clip: CutClip; atMs: number; rightId: string }
    | { type: "remove"; id: string }
    | { type: "move"; id: string; to: number }
    | { type: "split"; id: string; offsetMs: number; newId: string }
    | { type: "splitEqual"; id: string; newIds: string[] }
    | { type: "trim"; id: string; inMs: number; outMs: number }
    | { type: "take"; id: string; asset: CutAsset }
    | { type: "notes"; id: string; notes: CutReviewNote[] }
    | { type: "dub"; placements: { clipId: string; dub: CutDub }[] }
    | { type: "removeDub"; lineId: string }
    | { type: "relinkDub"; lineId: string; target: string }
    | { type: "dubVolume"; lineId: string; volume: number }
    | { type: "speed"; id: string; speed: number }
    | { type: "framing"; id: string; framing: CutFraming }
    | { type: "framingKey"; id: string; sourceMs: number; framing: CutFraming | null }
    | { type: "fade"; id: string; edge: "fadeInMs" | "fadeOutMs"; ms: number }
    | { type: "duplicate"; id: string; newId: string }
    | { type: "caption"; id: string; text: string }
    | { type: "captions"; cues: CutCue[] }
    | { type: "captionStyle"; style: CutCaptionStyle }
    | { type: "polishDrama" }
    | { type: "volume"; id: string; value: number }
    | { type: "music"; music: CutMusic | null }
    | { type: "sourceAudio"; id: string; field: "matchLoudness" | "softenJoin"; enabled: boolean }
    | { type: "audioLayer"; layer: CutAudioLayer }
    | { type: "removeAudioLayer"; id: string }
    | { type: "overlay"; overlay: CutOverlay | null };

export const MIN_CUT_MS = 100;
export function formatClock(ms: number) {
    const seconds = Math.max(0, Math.round(ms / 100) / 10);
    return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, "0")}`;
}
export const CUT_FPS = 30;
export const CUT_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const ORIGINAL_FRAMING: CutFraming = { scale: 1, panX: 0, panY: 0 };

export function cutTimecode(ms: number) {
    const frames = Math.round((ms * CUT_FPS) / 1000);
    const seconds = Math.floor(frames / CUT_FPS);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frames % CUT_FPS].map((part) => String(part).padStart(2, "0")).join(":");
}

function validFraming({ scale, panX, panY }: CutFraming) {
    return [scale, panX, panY].every(Number.isFinite) && scale >= 1 && scale <= 2 && Math.abs(panX) <= 1 && Math.abs(panY) <= 1;
}

export function cutTransform({ scale, panX, panY }: CutFraming) {
    return { scale, x: -50 * (scale - 1) * panX, y: -50 * (scale - 1) * panY };
}

export function cutFramingAt(clip: CutClip, sourceMs: number): CutFraming {
    const keys = clip.framingKeys;
    if (!keys?.length) return clip.framing ?? ORIGINAL_FRAMING;
    const next = keys.findIndex((key) => key.sourceMs >= sourceMs);
    if (next < 0) return keys[keys.length - 1].framing;
    const right = keys[next];
    if (!next || right.sourceMs === sourceMs) return right.framing;
    const left = keys[next - 1];
    const amount = (sourceMs - left.sourceMs) / (right.sourceMs - left.sourceMs);
    const lerp = (from: number, to: number) => from + (to - from) * amount;
    const from = cutTransform(left.framing);
    const to = cutTransform(right.framing);
    const scale = lerp(from.scale, to.scale);
    const pan = (start: number, end: number) => (scale === 1 ? 0 : Math.max(-1, Math.min(1, lerp(start, end) / (-50 * (scale - 1)))));
    return { scale, panX: pan(from.x, to.x), panY: pan(from.y, to.y) };
}

export function cutMotionPoints(clip: CutClip) {
    return [
        { offsetMs: 0, ...cutTransform(cutFramingAt(clip, clip.inMs)) },
        ...(clip.framingKeys ?? []).filter(({ sourceMs }) => sourceMs > clip.inMs && sourceMs < clip.outMs).map(({ sourceMs, framing }) => ({ offsetMs: (sourceMs - clip.inMs) / (clip.speed ?? 1), ...cutTransform(framing) })),
        { offsetMs: (clip.outMs - clip.inMs) / (clip.speed ?? 1), ...cutTransform(cutFramingAt(clip, clip.outMs)) },
    ];
}

export function cutFramingKeyNear(clip: CutClip, sourceMs: number) {
    const halfFrame = (500 * (clip.speed ?? 1)) / CUT_FPS;
    return clip.framingKeys?.find((key) => key.sourceMs >= clip.inMs && key.sourceMs <= clip.outMs && Math.abs(key.sourceMs - sourceMs) <= halfFrame);
}

export function clipOffsetAt(clip: CutRange, sourceMs: number) {
    const speed = clip.speed ?? 1;
    return Math.round(sourceMs / speed) - Math.round(clip.inMs / speed);
}

export function clipDuration(clip: CutRange) {
    return clipOffsetAt(clip, clip.outMs);
}

/** 短素材优先向前平移剪点。变速后两端分别取整，须确保后续镜头的时间不变。 */
export function cutTakeShift(clip: CutClip, durationMs: number) {
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return null;
    if (durationMs >= clip.outMs) return 0;
    const duration = clipDuration(clip);
    const speed = clip.speed ?? 1;
    for (let shift = clip.outMs - durationMs; shift <= clip.inMs; shift++) {
        if (Math.round((clip.outMs - shift) / speed) - Math.round((clip.inMs - shift) / speed) === duration) return shift;
    }
    return null;
}

export function sourceAt(clip: CutRange, offsetMs: number) {
    if (offsetMs <= 0) return clip.inMs;
    if (offsetMs >= clipDuration(clip)) return clip.outMs;
    const speed = clip.speed ?? 1;
    const sourceMs = Math.round((Math.round(clip.inMs / speed) + offsetMs) * speed);
    return Math.max(clip.inMs, Math.min(clip.outMs, sourceMs));
}

export function canSplitClip(clip: CutClip, offsetMs: number) {
    const point = sourceAt(clip, offsetMs);
    return point - clip.inMs >= MIN_CUT_MS && clip.outMs - point >= MIN_CUT_MS;
}

export function maxEqualCutParts(clip: CutClip) {
    return Math.floor((clip.outMs - clip.inMs) / MIN_CUT_MS);
}

export function cutFadeWindow(clip: CutClip) {
    const duration = clipDuration(clip);
    const max = Math.floor(duration / 2);
    return {
        duration,
        inStart: clipOffsetAt(clip, clip.fadeInAnchorMs ?? clip.inMs),
        outEnd: clipOffsetAt(clip, clip.fadeOutAnchorMs ?? clip.outMs),
        fadeIn: clip.fadeInAnchorMs === undefined ? Math.min(clip.fadeInMs ?? 0, max) : (clip.fadeInMs ?? 0),
        fadeOut: clip.fadeOutAnchorMs === undefined ? Math.min(clip.fadeOutMs ?? 0, max) : (clip.fadeOutMs ?? 0),
    };
}

export function cutFadeGain(window: ReturnType<typeof cutFadeWindow>, offset: number) {
    const { inStart, outEnd, fadeIn, fadeOut } = window;
    const rising = fadeIn ? Math.max(0, Math.min(1, (offset - inStart) / fadeIn)) : 1;
    const falling = fadeOut ? Math.max(0, Math.min(1, (outEnd - offset) / fadeOut)) : 1;
    return rising * falling;
}

export function cutFades(clip: CutClip) {
    const { duration, inStart, outEnd, fadeIn, fadeOut } = cutFadeWindow(clip);
    return {
        fadeIn: Math.max(0, Math.min(duration, inStart + fadeIn) - Math.max(0, inStart)),
        fadeOut: Math.max(0, Math.min(duration, outEnd) - Math.max(0, outEnd - fadeOut)),
    };
}

export function overlayPosition(overlay: CutOverlay) {
    const right = overlay.corner.endsWith("r");
    const bottom = overlay.corner.startsWith("b");
    return { x: right ? 0.96 - overlay.scale : 0.04, y: bottom ? 0.96 - overlay.scale : 0.04 };
}

export function initialCutOutMs(durationMs: number, contentDurationMs = 0) {
    return contentDurationMs > 0 ? Math.min(durationMs, contentDurationMs) : durationMs;
}

export function wholeClip(asset: CutAsset, id: string): CutClip {
    return { id, asset, inMs: 0, outMs: initialCutOutMs(asset.durationMs, asset.contentDurationMs), volume: asset.still ? 0 : 1, caption: "" };
}

export function cutLayout(clips: CutClip[]) {
    let cursor = 0;
    return clips.map((clip) => {
        const start = cursor;
        cursor += clipDuration(clip);
        return { clip, start, end: cursor };
    });
}

export function cutFilmMarkers(clips: CutClip[]): CutFilmMarker[] {
    return cutLayout(clips).flatMap(({ start, end, clip }) => {
        const { id, originClipId, inMs, outMs, speed, takeShiftMs, asset } = clip;
        return asset.segmentId ? [{ start, end, clipId: originClipId ?? id, segmentId: asset.segmentId, inMs, outMs, speed, takeShiftMs }] : [];
    });
}

// 配音入点跟随画面，录音偏移和结束位置始终使用原声的毫秒数。
export function cutDubTrack(clips: CutClip[]) {
    return cutLayout(clips).flatMap(({ clip, start, end }) =>
        (clip.dubs ?? []).flatMap((dub) => {
            const at = start + clipOffsetAt(clip, dub.sourceMs);
            const startMs = Math.max(at, start);
            const offsetMs = (dub.offsetMs ?? 0) + startMs - at;
            const playMs = Math.min(end - startMs, Math.min(dub.endOffsetMs ?? Infinity, dub.asset.durationMs) - offsetMs);
            if (playMs <= 0) return [];
            return [{ id: `dub-${clip.id}-${dub.lineId}`, role: "voice" as const, asset: dub.asset, volume: dub.volume, startMs, playMs, offsetMs, clipId: clip.id, dub }];
        }),
    );
}

export function remapDubClips(clips: CutClip[], mapping: Map<string, string>) {
    if (!clips.some((clip) => clip.dubs?.some(({ lineId }) => mapping.has(lineId) && mapping.get(lineId) !== lineId))) return clips;
    return clips.map((clip) => {
        if (!clip.dubs?.length) return clip;
        const dubs = clip.dubs.map((dub) => ({ ...dub, lineId: mapping.get(dub.lineId) ?? dub.lineId }));
        return { ...clip, dubs };
    });
}

export function cutDialogueCaptions(cut: EpisodeCut) {
    const cues: CutCue[] =
        cut.captions ??
        cutLayout(cut.clips)
            .filter(({ clip }) => clip.caption.trim())
            .map(({ clip, start, end }) => ({ id: `caption-${clip.id}`, text: clip.caption, startMs: start, endMs: end }));
    const visible = [...cues];
    for (const { id, dub, startMs, playMs } of cutDubTrack(cut.clips)) {
        const endMs = startMs + playMs;
        if (!dub.caption || Math.ceil((startMs * CUT_FPS) / 1000) >= Math.ceil((endMs * CUT_FPS) / 1000) || visible.some((cue) => cue.startMs < endMs && cue.endMs > startMs)) continue;
        visible.push({ id, startMs, endMs, text: dub.caption, linkedDub: true });
    }
    return visible.sort((a, b) => a.startMs - b.startMs);
}

export type CutReviewPoint = { note: CutReviewNote; clip?: CutClip; segmentId?: string; time?: number; takeAt?: number };

export function cutReviewPoints(layout: ReturnType<typeof cutLayout>, film?: CutFilmReview): CutReviewPoint[] {
    if (film) {
        // 原片只信任本机合成时的分镜切点。外部上传的成片可能已经重新剪过。
        return film.notes.map((note) => {
            const time = note.sourceMs;
            const marker = film.markers.find(({ start, end }) => time >= start && time < end);
            if (!marker || !Number.isFinite(marker.inMs)) return { note, time, segmentId: marker?.segmentId };
            // 先从成片还原素材帧。拆开的片段共享原片段编号，换短版时需抵消平移。
            const source = Math.min(marker.outMs - 1, sourceAt(marker, time - marker.start)) + (marker.takeShiftMs ?? 0);
            const matches = layout.flatMap(({ clip, start, end }) => {
                if ((clip.originClipId ?? clip.id) !== marker.clipId || clip.asset.segmentId !== marker.segmentId) return [];
                const at = source - (clip.takeShiftMs ?? 0);
                if (at < clip.inMs || at >= clip.outMs) return [];
                return [Math.min(end - 1, start + clipOffsetAt(clip, at))];
            });
            return { note, time, segmentId: marker.segmentId, takeAt: matches.length === 1 ? matches[0] : undefined };
        });
    }
    return layout.flatMap(({ clip, start, end }) =>
        (clip.notes ?? []).map((note) => {
            const visible = note.sourceMs >= clip.inMs && note.sourceMs < clip.outMs;
            const time = visible ? Math.min(end - 1, start + clipOffsetAt(clip, note.sourceMs)) : undefined;
            return { note, clip, time, segmentId: clip.asset.segmentId, takeAt: time };
        }),
    );
}

export function cutInsertionTime(row: ReturnType<typeof cutLayout>[number], position: number) {
    const offset = position - row.start;
    if (canSplitClip(row.clip, offset)) return row.start + clipOffsetAt(row.clip, sourceAt(row.clip, offset));
    return position - row.start < row.end - position ? row.start : row.end;
}

function insertCutClip(project: EpisodeCut, edit: Extract<CutEdit, { type: "insert" }>): EpisodeCut {
    const { clip, atMs, rightId } = edit;
    const duration = clipDuration(clip);
    const layout = cutLayout(project.clips);
    if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > (layout.at(-1)?.end ?? 0) || duration <= 0) return project;
    let clips = project.clips;
    let index = layout.findIndex(({ end }) => end > atMs);
    if (index === -1) index = clips.length;
    const row = layout[index];
    if (row && atMs > row.start) {
        const divided = applyCutEdit(project, { type: "split", id: row.clip.id, offsetMs: atMs - row.start, newId: rightId });
        if (divided === project) return project;
        clips = divided.clips;
        index++;
    }
    const shiftStart = <T extends { startMs: number }>(item: T): T => (item.startMs < atMs ? item : { ...item, startMs: item.startMs + duration });
    const captions = project.captions?.flatMap((cue) => {
        if (cue.endMs <= atMs) return [cue];
        if (cue.startMs >= atMs) return [{ ...cue, startMs: cue.startMs + duration, endMs: cue.endMs + duration }];
        return [
            { ...cue, endMs: atMs },
            { ...cue, id: `${cue.id}-${clip.id}`, startMs: atMs + duration, endMs: cue.endMs + duration },
        ].filter(({ startMs, endMs }) => Math.ceil((startMs * CUT_FPS) / 1000) < Math.ceil((endMs * CUT_FPS) / 1000));
    });
    return {
        ...project,
        clips: [...clips.slice(0, index), clip, ...clips.slice(index)],
        captions,
        music: project.music && shiftStart(project.music),
        audioLayers: project.audioLayers?.map(shiftStart),
        overlay: project.overlay && shiftStart(project.overlay),
    };
}

export function applyCutEdit(project: EpisodeCut, edit: CutEdit): EpisodeCut {
    if (edit.type === "insert") return insertCutClip(project, edit);
    if (edit.type === "relinkDub") {
        if (!edit.target || project.clips.some((clip) => clip.dubs?.some((dub) => dub.lineId === edit.target))) return project;
        const clips = remapDubClips(project.clips, new Map([[edit.lineId, edit.target]]));
        return clips === project.clips ? project : { ...project, clips };
    }
    if (edit.type === "dubVolume") {
        if (!Number.isFinite(edit.volume) || edit.volume < 0 || edit.volume > 1) return project;
        return { ...project, clips: project.clips.map((clip) => (!clip.dubs ? clip : { ...clip, dubs: clip.dubs.map((dub) => (dub.lineId === edit.lineId ? { ...dub, volume: edit.volume } : dub)) })) };
    }
    if (edit.type === "dub" || edit.type === "removeDub") {
        const placements = edit.type === "dub" ? edit.placements : [];
        if (
            placements.some(
                ({ clipId, dub }) =>
                    !project.clips.some((clip) => clip.id === clipId) ||
                    !dub.asset.id ||
                    !dub.lineId ||
                    !dub.versionId ||
                    !Number.isSafeInteger(dub.sourceMs) ||
                    !(dub.asset.durationMs > 0) ||
                    !Number.isFinite(dub.volume) ||
                    dub.volume < 0 ||
                    dub.volume > 1,
            )
        )
            return project;
        const changed = new Set(edit.type === "removeDub" ? [edit.lineId] : placements.map(({ dub }) => dub.lineId));
        // 原位换录音保留既有拆分和剪点。只有重新定位才将同一句归到目标片段。
        const replacements = new Map(placements.filter(({ clipId, dub }) => project.clips.find((c) => c.id === clipId)?.dubs?.some((d) => d.lineId === dub.lineId && d.sourceMs === dub.sourceMs)).map(({ dub }) => [dub.lineId, dub]));
        return {
            ...project,
            clips: project.clips.map((clip) => {
                const add = placements.filter((item) => item.clipId === clip.id && !replacements.has(item.dub.lineId)).map(({ dub }) => dub);
                if (!add.length && !clip.dubs?.some((d) => changed.has(d.lineId))) return clip;
                const keep = (clip.dubs ?? []).flatMap((dub) => {
                    const version = replacements.get(dub.lineId);
                    if (version) return [{ ...version, sourceMs: dub.sourceMs, offsetMs: dub.offsetMs, endOffsetMs: dub.endOffsetMs }];
                    return changed.has(dub.lineId) ? [] : [dub];
                });
                return { ...clip, dubs: [...keep, ...add] };
            }),
        };
    }
    if (edit.type === "captions") {
        // 单独改过字、时间或删除的字幕脱离配音。其余自动字幕继续跟随音轨。
        const detached = new Set(
            cutDialogueCaptions(project)
                .filter((cue) => cue.linkedDub && !edit.cues.some((next) => next.id === cue.id && next.linkedDub && next.startMs === cue.startMs && next.endMs === cue.endMs && next.text === cue.text))
                .map(({ id }) => id),
        );
        const clips = !detached.size ? project.clips : project.clips.map((clip) => (!clip.dubs ? clip : { ...clip, dubs: clip.dubs.map((dub) => (detached.has(`dub-${clip.id}-${dub.lineId}`) ? { ...dub, caption: undefined } : dub)) }));
        return { ...project, clips, captions: edit.cues.filter((cue) => !cue.linkedDub || detached.has(cue.id)).map(({ linkedDub, ...cue }) => cue) };
    }
    if (edit.type === "captionStyle") return project.captionStyle === edit.style ? project : { ...project, captionStyle: edit.style };
    if (edit.type === "polishDrama") {
        // 一键短剧成片精修：统一各段响度 + 柔化段间音频接点 + 自动裁掉尾帧续接余量消除停顿感。
        const polished = project.clips.map((clip, idx) => {
            const targetOut = initialCutOutMs(clip.asset.durationMs, clip.asset.contentDurationMs);
            const nextOut = targetOut - clip.inMs >= MIN_CUT_MS && clip.outMs > targetOut ? targetOut : clip.outMs;
            return {
                ...clip,
                outMs: nextOut,
                matchLoudness: clip.volume > 0 ? true : clip.matchLoudness,
                softenJoin: idx > 0 ? true : clip.softenJoin,
            };
        });
        return { ...project, clips: polished };
    }
    if (edit.type === "music") return { ...project, music: edit.music };
    if (edit.type === "audioLayer") {
        const layer = edit.layer;
        if (!Number.isSafeInteger(layer.startMs) || layer.startMs < 0 || !Number.isFinite(layer.volume) || layer.volume < 0 || layer.volume > 1) return project;
        const layers = project.audioLayers ?? [];
        return { ...project, audioLayers: layers.some(({ id }) => id === layer.id) ? layers.map((item) => (item.id === layer.id ? layer : item)) : [...layers, layer] };
    }
    if (edit.type === "removeAudioLayer") return { ...project, audioLayers: project.audioLayers?.filter(({ id }) => id !== edit.id) };
    if (edit.type === "overlay") {
        const overlay = edit.overlay;
        if (overlay && (!Number.isFinite(overlay.startMs) || overlay.startMs < 0 || !Number.isFinite(overlay.durationMs) || overlay.durationMs <= 0 || overlay.durationMs > overlay.asset.durationMs || ![0.25, 0.35, 0.5].includes(overlay.scale)))
            return project;
        return { ...project, overlay };
    }
    if (edit.type === "append") return { ...project, clips: [...project.clips, edit.clip] };
    const clips = [...project.clips];
    const index = clips.findIndex((item) => item.id === edit.id);
    if (index < 0) return project;
    const clip = clips[index];
    switch (edit.type) {
        case "notes":
            clips[index] = { ...clip, notes: edit.notes };
            break;
        case "take": {
            const { asset } = edit;
            if (clip.asset.origin !== "episode" || asset.origin !== "episode" || !asset.id || asset.id === clip.asset.id || !asset.segmentId) return project;
            if (clip.asset.segmentId ? asset.segmentId !== clip.asset.segmentId : clip.asset.segmentIndex === undefined || asset.segmentIndex !== clip.asset.segmentIndex) return project;
            const shift = cutTakeShift(clip, asset.durationMs);
            if (shift === null) return project;
            clips[index] = { ...clip, asset };
            // 保留原批注和位置。完成结论只适用于原素材，即使同长度换版也须重新核对。
            if (clip.notes) clips[index].notes = clip.notes.map((note) => ({ ...note, sourceMs: note.sourceMs - shift, resolved: false }));
            if (shift) {
                const next = clips[index];
                next.takeShiftMs = (clip.takeShiftMs ?? 0) + shift;
                next.inMs -= shift;
                next.outMs -= shift;
                if (next.fadeInAnchorMs !== undefined) next.fadeInAnchorMs -= shift;
                if (next.fadeOutAnchorMs !== undefined) next.fadeOutAnchorMs -= shift;
                if (clip.framingKeys) next.framingKeys = clip.framingKeys.map((key) => ({ ...key, sourceMs: key.sourceMs - shift }));
                if (clip.dubs) next.dubs = clip.dubs.map((dub) => ({ ...dub, sourceMs: dub.sourceMs - shift }));
            }
            break;
        }
        case "remove":
            clips.splice(index, 1);
            break;
        case "move":
            if (edit.to < 0 || edit.to >= clips.length || edit.to === index) return project;
            clips.splice(index, 1);
            clips.splice(edit.to, 0, clip);
            break;
        case "split":
        case "splitEqual": {
            const newIds = edit.type === "split" ? [edit.newId] : edit.newIds;
            const count = newIds.length + 1;
            if (count < 2 || count > maxEqualCutParts(clip) || (edit.type === "split" && !canSplitClip(clip, edit.offsetMs))) return project;
            const ids = new Set([...clips.map((item) => item.id), ...newIds]);
            if (ids.size !== clips.length + newIds.length || newIds.includes("")) return project;
            const points = edit.type === "split" ? [sourceAt(clip, edit.offsetMs)] : newIds.map((_, part) => clip.inMs + Math.round(((part + 1) * (clip.outMs - clip.inMs)) / count));
            const edges = [clip.inMs, ...points, clip.outMs];
            const { inStart, outEnd, fadeIn, fadeOut } = cutFadeWindow(clip);
            const parts = [clip.id, ...newIds].map((id, part) => {
                const inMs = edges[part];
                const outMs = edges[part + 1];
                const keepIn = fadeIn > 0 && clipOffsetAt(clip, inMs) < inStart + fadeIn;
                const keepOut = fadeOut > 0 && clipOffsetAt(clip, outMs) > outEnd - fadeOut;
                const dubs = clip.dubs?.flatMap((dub) => {
                    if (dub.sourceMs >= outMs) return [];
                    const audioAt = (ms: number) => (dub.offsetMs ?? 0) + clipOffsetAt(clip, ms) - clipOffsetAt(clip, dub.sourceMs);
                    const endOffsetMs = part === count - 1 ? dub.endOffsetMs : Math.min(dub.endOffsetMs ?? Infinity, audioAt(outMs));
                    if (audioAt(inMs) >= Math.min(dub.asset.durationMs, endOffsetMs ?? Infinity)) return [];
                    if (part && dub.sourceMs < inMs) return [{ ...dub, sourceMs: inMs, offsetMs: audioAt(inMs), endOffsetMs }];
                    return [{ ...dub, endOffsetMs }];
                });
                return {
                    ...clip,
                    id,
                    originClipId: clip.originClipId ?? clip.id,
                    inMs,
                    outMs,
                    notes: clip.notes?.filter(({ sourceMs }) => (part === 0 || sourceMs >= inMs) && (part === count - 1 || sourceMs < outMs)),
                    dubs,
                    softenJoin: part === 0 && clip.softenJoin,
                    fadeInMs: keepIn ? fadeIn : 0,
                    fadeInAnchorMs: keepIn ? (clip.fadeInAnchorMs ?? clip.inMs) : undefined,
                    fadeOutMs: keepOut ? fadeOut : 0,
                    fadeOutAnchorMs: keepOut ? (clip.fadeOutAnchorMs ?? clip.outMs) : undefined,
                };
            });
            return { ...project, clips: [...clips.slice(0, index), ...parts, ...clips.slice(index + 1)] };
        }
        case "speed":
            if (!CUT_SPEEDS.includes(edit.speed) || (clip.speed ?? 1) === edit.speed) return project;
            clips[index] = { ...clip, speed: edit.speed };
            break;
        case "sourceAudio":
            clips[index] = { ...clip, [edit.field]: edit.enabled };
            break;
        case "framing": {
            if (!validFraming(edit.framing)) return project;
            clips[index] = { ...clip, framing: edit.framing };
            break;
        }
        case "framingKey": {
            if (!Number.isInteger(edit.sourceMs) || edit.sourceMs < clip.inMs || edit.sourceMs > clip.outMs || (edit.framing && !validFraming(edit.framing))) return project;
            const match = cutFramingKeyNear(clip, edit.sourceMs);
            if (!edit.framing && !match) return project;
            const keys = (clip.framingKeys ?? []).filter((key) => key !== match);
            if (edit.framing) {
                keys.push({ sourceMs: match?.sourceMs ?? edit.sourceMs, framing: edit.framing });
                keys.sort((left, right) => left.sourceMs - right.sourceMs);
            }
            clips[index] = { ...clip, framingKeys: keys, framing: keys.length ? clip.framing : match?.framing };
            break;
        }
        case "duplicate":
            clips.splice(index + 1, 0, { ...clip, id: edit.newId, originClipId: undefined, notes: undefined });
            break;
        case "fade": {
            const entering = edit.edge === "fadeInMs";
            const existing = cutFades(clip);
            if (!Number.isFinite(edit.ms) || edit.ms < 0 || edit.ms > Math.max(clipDuration(clip) / 2, entering ? existing.fadeIn : existing.fadeOut)) return project;
            clips[index] = { ...clip, [edit.edge]: edit.ms, [entering ? "fadeInAnchorMs" : "fadeOutAnchorMs"]: edit.ms > clipDuration(clip) / 2 ? (entering ? clip.inMs : clip.outMs) : undefined };
            break;
        }
        case "trim":
            if (!Number.isFinite(edit.inMs) || !Number.isFinite(edit.outMs) || edit.inMs < 0 || edit.outMs > clip.asset.durationMs || edit.outMs - edit.inMs < MIN_CUT_MS || (edit.inMs === clip.inMs && edit.outMs === clip.outMs)) return project;
            clips[index] = { ...clip, inMs: edit.inMs, outMs: edit.outMs };
            break;
        case "volume":
            if (!Number.isFinite(edit.value) || edit.value < 0 || edit.value > 1 || edit.value === clip.volume) return project;
            clips[index] = { ...clip, volume: edit.value };
            break;
        case "caption":
            if (edit.text === clip.caption) return project;
            clips[index] = { ...clip, caption: edit.text };
            break;
    }
    return { ...project, clips };
}

export function cutFrameSize(ratio: string) {
    const [wide, tall] = ratio.split(":").map(Number);
    if (!(wide > 0 && tall > 0)) throw new Error("无法识别本集画幅");
    return { width: 2 * Math.round((540 * wide) / Math.min(wide, tall)), height: 2 * Math.round((540 * tall) / Math.min(wide, tall)) };
}
