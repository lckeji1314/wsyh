import type { DramaCast, DramaEpisodeDetail, DramaSegment, DramaSegmentReference, DramaShot } from "@/services/api/drama";
import { buildDramaAssetUsage, type DramaShotAssetUsage } from "./asset-usage";

export type ContinuityShot = DramaShotAssetUsage & {
    number: number;
    segment?: DramaSegment;
    requestedLooks: Record<string, DramaSegmentReference[]>;
    startMs: number;
    endMs: number;
};

export type ContinuityFlag = { key: string; title: string; note: string; first: ContinuityShot; second?: ContinuityShot; split: boolean };

// 规则变更时递增。这里只标记用户看过的镜头证据，不能代替项目审批。
const continuityRuleVersion = 2;

function sameScene(a: DramaShot, b: DramaShot) {
    if (a.episodeId !== b.episodeId || a.position + 1 !== b.position || (b.transition && b.transition !== "cut")) return false;
    if (a.sceneCastId && b.sceneCastId && a.sceneCastId !== b.sceneCastId) return false;
    const scene = b.scene.trim();
    if (!scene && (!a.sceneCastId || a.sceneCastId !== b.sceneCastId)) return false;
    return a.scene.trim() === scene && !/闪回|回忆|次日|翌日|转场|[天年日时]后|换装|换上|变装|时间跳跃/.test(scene + b.action + a.action);
}

export function checkDramaContinuity(detail: Pick<DramaEpisodeDetail, "episode" | "shots" | "segments">, cast: DramaCast[]) {
    const lookup = new Map(cast.map((a) => [a.id, a]));
    const usage = buildDramaAssetUsage(detail, cast);
    const shots: ContinuityShot[] = [];
    const flags: ContinuityFlag[] = [];
    const number = detail.episode.number;
    const add = (tag: string, title: string, note: string, first: ContinuityShot, second?: ContinuityShot, split = false) => {
        const evidence = [first, ...(second ? [second] : [])].map(({ shot, assets, segment, requestedLooks }) => [
            shot.id,
            shot.episodeId,
            shot.position,
            shot.scene,
            shot.transition,
            shot.speaker,
            shot.dialogue,
            shot.action,
            shot.shotSize,
            shot.camera,
            shot.durationMs,
            segment?.id,
            segment?.revision,
            segment?.videoResourceId,
            segment?.videoStatus,
            segment?.request.firstFrameResourceId,
            segment?.request.audioReferences?.filter((r) => r.sent).map((r) => [r.castId, r.resourceId]),
            assets.map((a) => [a.key, a.resourceId, a.issue, a.castId ? lookup.get(a.castId)?.imageVersion : undefined, requestedLooks[a.key]?.map((r) => [r.castId, r.resourceId])]),
        ]);
        flags.push({ key: JSON.stringify([continuityRuleVersion, tag, evidence]), title, note, first, second, split });
    };
    const appearances = new Map<string, ContinuityShot[]>();
    const addGroup = (items: DramaShotAssetUsage[], segment?: DramaSegment) => {
        const seen = new Set<string>();
        const looks = new Map<string, { id: string; shot: ContinuityShot }>();
        const sent = new Map<string, DramaSegmentReference[]>();
        for (const ref of segment?.request.references || []) {
            const entry = lookup.get(ref.castId);
            if (!ref.sent || entry?.kind !== "character") continue;
            const owner = entry.parentId || entry.id;
            sent.set(owner, [...(sent.get(owner) || []), ref]);
        }
        let cursor = 0;
        const scale = segment?.durationMs ? (segment.videoContentDurationMs || segment.videoDurationMs || segment.durationMs) / segment.durationMs : 1;
        for (const item of items) {
            const shot: ContinuityShot = { ...item, number, segment, requestedLooks: {}, startMs: Math.round(cursor * scale), endMs: Math.round((cursor + item.shot.durationMs) * scale) };
            cursor += item.shot.durationMs;
            if (item.shot.deleteAfter) continue;
            shots.push(shot);
            for (const asset of item.assets) {
                const entry = asset.castId && lookup.get(asset.castId);
                if (entry) {
                    const owner = entry.parentId || entry.id;
                    const list = appearances.get(owner) || [];
                    if (list.at(-1) !== shot) list.push(shot);
                    appearances.set(owner, list);
                    if (entry.kind === "character" && segment) shot.requestedLooks[asset.key] = sent.get(owner) || [];
                }
            }
            for (const asset of item.assets) {
                const entry = asset.castId && lookup.get(asset.castId);
                if (entry && entry.kind === "character" && segment) {
                    const owner = entry.parentId || entry.id;
                    const actual = shot.requestedLooks[asset.key];
                    if (segment.referenceMode === "auto" && segment.request.modelMaxImages > 0 && segment.request.referenceCapacity !== 0) {
                        const prior = looks.get(owner);
                        if (!prior) looks.set(owner, { id: entry.id, shot });
                        else if (prior.id !== entry.id && !seen.has("look:" + owner)) {
                            seen.add("look:" + owner);
                            const before = lookup.get(prior.id)?.lookName || "默认造型";
                            const after = entry.lookName || "默认造型";
                            const request = actual.length ? "当前段请求带入" + actual.map((ref) => ref.name).join("、") + "。" : "自动参考只取首套指定造型。";
                            add("look:" + owner, entry.name + " · 同段多套造型", before + " → " + after + "。" + request + "可在换装处拆段或手动调整参考。", prior.shot, shot, true);
                        }
                    } else if (segment.referenceMode === "custom" && actual.length && !actual.some((ref) => ref.castId === entry.id) && !seen.has("look:" + owner)) {
                        seen.add("look:" + owner);
                        add("look:" + owner, entry.name + " · 本镜造型与段参考不一致", "当前手动参考带入了其他造型，请核对参考或在换装处拆段。", shot);
                    }
                }
                if (seen.has(asset.key)) continue;
                seen.add(asset.key);
                if (asset.issue === "missing-asset") add(asset.key, "镜头绑定的资产已找不到", "检查人物、场景或道具绑定。", shot);
                else if (asset.issue === "missing-image" && (!segment || (asset.reference && segment.request.modelMaxImages > 0)) && entry && !["queued", "running"].includes(entry.imageStatus))
                    add(asset.key, asset.name + " · 缺少定妆或参考图", "已绑定资产，当前还没有可用的图片。", shot);
                else if (asset.issue === "not-sent" && segment?.referenceMode === "auto" && segment.request.modelMaxImages > 0 && asset.resourceId) add(asset.key, asset.name + " · 参考图未带入", "本段当前请求未发送此图，检查参考顺序和模型上限。", shot);
            }
        }
    };
    for (const { segment, shots: items } of usage.segments) addGroup(items, segment);
    addGroup(usage.unassignedShots);
    shots.sort((a, b) => a.shot.position - b.shot.position);
    for (const [owner, items] of appearances) {
        if (lookup.get(owner)?.kind !== "character") continue;
        const look = (s: ContinuityShot) => s.assets.find((a) => a.castId === owner || (a.castId && lookup.get(a.castId)?.parentId === owner));
        for (let i = 1; i < items.length; i++) {
            const a = items[i - 1],
                b = items[i];
            if (a.segment && a.segment === b.segment && a.segment.referenceMode === "auto") continue;
            if (!sameScene(a.shot, b.shot)) continue;
            const prev = look(a),
                next = look(b);
            if (prev && next && prev.castId !== next.castId) add("seam:" + owner, lookup.get(owner)?.name + " · 同场换装", prev.name + " → " + next.name + "，请核对是否为剧情安排。", a, b);
        }
    }
    return { shots, flags, appearances, warnings: usage.warnings.map((s) => "第 " + number + " 集 · " + s) };
}

export function shotLabel(shot: ContinuityShot) {
    return "第 " + shot.number + " 集 · 镜 " + (shot.shot.position + 1);
}
