import type { DramaCast, DramaEpisodeDetail } from "@/services/api/drama";
import type { ArrangementDraft } from "./shot-arrange";
import { cutDubTrack, cutLayout, clipOffsetAt, initialCutOutMs, sourceAt, type CutAsset, type CutClip, type CutDub } from "./episode-cut";

export type VoiceSettings = { audioModel?: string; audioVoice?: string; audioSpeed?: string; audioInstructions?: string; audioParameters?: string; useSample?: boolean };
export type VoiceOrder = { text: string; signature: string; model: string; operationId: string; taskId?: string };
export type VoiceVersion = VoiceOrder & { taskId: string; asset: CutAsset };
export type VoiceAnchor = { clipId: string; sourceMs: number };
export type VoiceState = {
    edit?: { original: string; text: string };
    anchor?: VoiceAnchor;
    time?: number;
    versions?: VoiceVersion[];
    pending?: VoiceOrder;
    error?: string;
};
export type VoiceDraft = { model?: string; people: Record<string, VoiceSettings>; lines: Record<string, VoiceState> };

// 同一句的其他候选可能已更新。剪辑采用的任务、资源与当前合成参数必须同时匹配。
export function adoptedVoiceChanged(dub: CutDub, versions: readonly VoiceVersion[], signature: string) {
    return !versions.some((version) => version.taskId === dub.versionId && version.asset.id === dub.asset.id && version.asset.origin === dub.asset.origin && version.signature === signature);
}

export type VoiceLine = {
    id: string;
    actor: string;
    name: string;
    kind: "对白" | "旁白" | "画外音";
    sample?: string;
    instructions?: string;
    shotId: string;
    number: string;
    segmentId?: string;
    segmentIndex: number;
    original: string;
    sourceMs: number;
    startMs: number;
    windowMs: number;
};

function voiceParts(dialogue: string, speaker: string, names: Map<string, DramaCast>) {
    let current = speaker?.trim() ?? "";
    const parts: Pick<VoiceLine, "kind" | "actor" | "name" | "sample" | "instructions" | "original">[] = [];
    for (const line of dialogue.split(/\r?\n|(?<=[。！？!?；;”」])\s*(?=[^，。！？：“”\n]{1,16}[：:])/)) {
        const prefix = line.trim().match(/^([^，。！？：“”\n]{1,24})[：:](?!\d)\s*(.*)$/);
        const speakerLabel = prefix?.[1].trim() ?? "";
        const explicit = prefix && (speakerLabel === current || names.has(speakerLabel) || /旁白|画外音|独白|心声|解说|^[\p{L}·]{1,5}$/u.test(speakerLabel));
        if (explicit) current = speakerLabel;
        const text = (explicit ? prefix[2] : line).trim().replace(/^[「“"](.+)[」”"]$/, "$1");
        if (!text) continue;
        const off = /画外音|内心独白|心声|\b(?:O\.?S|V\.?O)\b\.?/i;
        const kind = !current || /旁白|解说|叙述者|narrator/i.test(current) ? "旁白" : off.test(current) ? "画外音" : "对白";
        const label =
            current
                .replace(off, "")
                .replace(/[（(【[]\s*[\]】)）]/g, "")
                .replace(/^[【[]|[\]】]$/g, "")
                .trim() || kind;
        const person = names.get(label);
        const name = person?.name ?? label;
        const actor = person?.id ?? "speaker:" + name;
        for (const original of text
            .split(/(?<=[。！？!?])\s*(?![。！？!?」”])/)
            .map((s) => s.trim())
            .filter(Boolean)) {
            parts.push({ kind, actor, name, sample: person?.voiceSampleResourceId, instructions: person?.voiceInstructions, original });
        }
    }
    return parts;
}

function voiceNames(cast: DramaCast[]) {
    const names = new Map<string, DramaCast>();
    for (const item of cast.filter((c) => c.kind === "character")) {
        const person = item.parentId ? (cast.find((c) => c.id === item.parentId) ?? item) : item;
        names.set(item.name.trim(), person);
        try {
            const aliases: unknown = JSON.parse(item.aliasesJson || "[]");
            if (Array.isArray(aliases)) for (const alias of aliases) if (typeof alias === "string" && alias.trim() && !names.has(alias.trim())) names.set(alias.trim(), person);
        } catch {
            /* 名称仍可用于识别角色。 */
        }
    }
    return names;
}

// 只在实际拆合的镜头之间核对说话人和整句。被拆开的半句、重句都不能按原序号套用录音。
export function arrangedVoiceIds(original: DramaEpisodeDetail, draft: ArrangementDraft, shotIds: string[], cast: DramaCast[]) {
    const keys = draft.segments.flatMap((segment) => segment.shotIds);
    if (keys.length !== shotIds.length || shotIds.some((id) => !id) || new Set(shotIds).size !== keys.length) throw new Error("缺少保存后的镜头编号");
    const groups = new Map<string, Set<string>>();
    for (const edit of draft.edits) {
        const other = edit.kind === "split" ? edit.newId : edit.otherId;
        const group = new Set([...(groups.get(edit.shotId) ?? [edit.shotId]), ...(groups.get(other) ?? [other])]);
        for (const id of group) groups.set(id, group);
    }
    const names = voiceNames(cast);
    const before = new Map(original.shots.map((shot) => [shot.id, shot]));
    const persisted = new Map(keys.map((key, index) => [key, shotIds[index]]));
    const mapping = new Map<string, string>();
    const review = (id: string) => "review:" + draft.revision + ":" + id;
    for (const group of new Set(groups.values())) {
        const collect = (shots: typeof before, saved?: Map<string, string>) => {
            const items = new Map<string, string[]>();
            for (const key of group) {
                const shot = shots.get(key);
                if (!shot) continue;
                voiceParts(shot.dialogue, shot.speaker, names).forEach(({ actor, kind, original }, index) => {
                    const signature = JSON.stringify([actor, kind, original]);
                    const id = (saved?.get(key) ?? key) + ":" + index;
                    items.set(signature, [...(items.get(signature) ?? []), id]);
                    // 新句可能复用旧句的序号，先隔离该位置更早遗留的录音。
                    if (saved) mapping.set(id, review(id));
                });
            }
            return items;
        };
        const oldLines = collect(before);
        const newLines = collect(draft.shots, persisted);
        for (const [signature, ids] of oldLines) {
            const targets = newLines.get(signature);
            for (const id of ids) mapping.set(id, ids.length === 1 && targets?.length === 1 ? targets[0] : review(id));
        }
    }
    return mapping;
}

export function remapVoiceDraft(voices: VoiceDraft, mapping: Map<string, string>) {
    const lines = Object.entries(voices.lines);
    if (!lines.some(([id]) => mapping.has(id) && mapping.get(id) !== id)) return voices;
    return { ...voices, lines: Object.fromEntries(lines.map(([id, state]) => [mapping.get(id) ?? id, state])) };
}

// 剧情段有实际片长时按分镜时长等比定位。没有视频也能提前安排和生成台词。
export function voiceScript(detail: Pick<DramaEpisodeDetail, "shots" | "segments">, cast: DramaCast[]) {
    const names = voiceNames(cast);
    const lines: VoiceLine[] = [];
    const shots = [...detail.shots].sort((a, b) => a.position - b.position);
    const indexes = [...new Set([...detail.segments.map((s) => s.index), ...shots.map((s) => s.segmentIndex)])].sort((a, b) => a - b);
    let cursor = 0;
    for (const segmentIndex of indexes) {
        const segment = detail.segments.find((s) => s.index === segmentIndex);
        const group = shots.filter((s) => s.segmentIndex === segmentIndex);
        const length = group.reduce((n, s) => n + (s.durationMs || 1000), 0);
        const duration = segment?.videoDurationMs ? initialCutOutMs(segment.videoDurationMs, segment.videoContentDurationMs) : segment?.durationMs || length;
        let elapsed = 0;
        for (const shot of group) {
            const parts = voiceParts(shot.dialogue, shot.speaker, names);
            const weight = parts.reduce((n, p) => n + p.original.length, 0);
            const span = shot.durationMs || 1000;
            let offset = 0;
            parts.forEach((part, index) => {
                const sourceMs = Math.round(((elapsed + (span * offset) / weight) * duration) / length);
                offset += part.original.length;
                const end = Math.round(((elapsed + (span * offset) / weight) * duration) / length);
                lines.push({
                    ...part,
                    id: shot.id + ":" + index,
                    shotId: shot.id,
                    number: shot.sourceNumber || String(shots.indexOf(shot) + 1),
                    segmentId: segment?.id,
                    segmentIndex,
                    sourceMs,
                    startMs: cursor + sourceMs,
                    windowMs: Math.max(1, end - sourceMs),
                });
            });
            elapsed += span;
        }
        cursor += duration;
    }
    return { lines, duration: cursor };
}

export function voiceAnchor(clips: CutClip[], time: number): VoiceAnchor | undefined {
    const row = cutLayout(clips).find((row) => row.start <= time && time < row.end);
    if (!row) return;
    return { clipId: row.clip.id, sourceMs: Math.min(row.clip.outMs - 1, sourceAt(row.clip, time - row.start)) };
}

export function positionVoices(lines: VoiceLine[], draft: VoiceDraft, clips: CutClip[]) {
    const layout = cutLayout(clips);
    const track = cutDubTrack(clips);
    const rows = lines.map((line) => {
        const state: VoiceState = draft.lines[line.id] ?? {};
        const text = state.edit?.original === line.original ? state.edit.text : line.original;
        const adopted = track.find((item) => item.dub.lineId === line.id);
        const manual = adopted ?? state.anchor ?? (state.time === undefined ? undefined : voiceAnchor(clips, state.time));
        const sourceMs = manual && "dub" in manual ? manual.dub.sourceMs : (manual?.sourceMs ?? line.sourceMs);
        const row = layout.find(({ clip }) => (manual ? clip.id === manual.clipId : (line.segmentId ? clip.asset.segmentId === line.segmentId : clip.asset.segmentIndex === line.segmentIndex) && sourceMs >= clip.inMs && sourceMs < clip.outMs));
        const anchor = row && (adopted || (sourceMs >= row.clip.inMs && sourceMs < row.clip.outMs)) ? { clipId: row.clip.id, sourceMs } : undefined;
        const startMs = adopted?.startMs ?? (row && anchor ? row.start + clipOffsetAt(row.clip, sourceMs) : (state.time ?? line.startMs));
        let availableMs = row && anchor ? row.end - startMs : line.windowMs;
        if (adopted) {
            for (const part of track) {
                if (part.dub.lineId === line.id && part.startMs === startMs + availableMs && part.offsetMs === adopted.offsetMs + availableMs) availableMs += part.playMs;
            }
        }
        const versions = state.versions ?? [];
        return { ...line, text, state, versions, adopted, anchor, startMs, availableMs };
    });
    const ordered = [...rows].sort((a, b) => a.startMs - b.startMs);
    for (const [i, row] of ordered.entries()) {
        const next = ordered[i + 1];
        if (next && !!row.anchor === !!next.anchor) row.availableMs = Math.min(row.availableMs, next.startMs - row.startMs);
    }
    return rows;
}
