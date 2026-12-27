import { createClientUUID } from "@/lib/client-id";
import type { RemakeMediaAnalysis, RemakeMediaFrame } from "@/services/api/remake-media";
import type { RemakeShot } from "./types";

export function targetDuration(shot: RemakeShot) {
    return shot.durationMs ?? shot.endMs - shot.startMs;
}

// 原片固定使用左闭右开毫秒区间。目标时长可以独立于原片调整，新设计的镜头没有原片区间。
export function hasSourceRange(shot: RemakeShot) {
    return shot.endMs > shot.startMs;
}

export function canMergeShots(left: RemakeShot, right?: RemakeShot) {
    if (!right) return false;
    if (!hasSourceRange(left)) return !hasSourceRange(right);
    return hasSourceRange(right) && left.endMs === right.startMs;
}

export function sourceFrames(media?: RemakeMediaAnalysis) {
    return media?.shots.flatMap((item) => [item.first, item.middle, item.last, ...(item.samples ?? [])]) ?? [];
}

// 静止画面在素材库可能被去重成同一资源。用角色对应的时间和原片区间定位，避免尾帧也跳回首帧。
export function nearestFrame(frames: RemakeMediaFrame[], startMs: number, endMs: number, center = (startMs + endMs) / 2) {
    let nearest: RemakeMediaFrame | undefined;
    for (const frame of frames) {
        if (frame.timeMs < startMs || frame.timeMs >= endMs) continue;
        if (!nearest || Math.abs(frame.timeMs - center) < Math.abs(nearest.timeMs - center)) nearest = frame;
    }
    return nearest;
}

export function splitShot(shot: RemakeShot, offsetMs: number, frames: RemakeMediaFrame[]): [RemakeShot, RemakeShot] | undefined {
    const duration = targetDuration(shot);
    const span = shot.endMs - shot.startMs;
    if (!Number.isSafeInteger(duration) || !Number.isSafeInteger(offsetMs) || offsetMs <= 0 || offsetMs >= duration || span < 0 || span === 1) return;
    const cut = span ? shot.startMs + Math.max(1, Math.min(span - 1, Math.round((offsetMs / duration) * span))) : 0;
    // 切点可能不在已有采样中。禁止把相邻镜头的图片或旧中帧当作新首尾帧。
    const tail = shot.lastResourceId
        ? nearestFrame(
              frames.filter((frame) => frame.resourceId === shot.lastResourceId),
              shot.startMs,
              shot.endMs,
              shot.endMs,
          )
        : undefined;
    // 可变帧率视频的末帧在片段终点前出现，切在该帧之后时不能把它留给后一镜。
    const tailInLeft = !!tail && tail.timeMs < cut;
    const left: RemakeShot = {
        ...shot,
        id: createClientUUID(),
        endMs: cut,
        durationMs: offsetMs,
        middleResourceId: nearestFrame(frames, shot.startMs, cut)?.resourceId,
        lastResourceId: tailInLeft ? shot.lastResourceId : undefined,
        lastPrompt: undefined,
        facts: undefined,
    };
    const right: RemakeShot = {
        ...shot,
        id: createClientUUID(),
        title: shot.title + "（续）",
        startMs: cut,
        durationMs: duration - offsetMs,
        copy: undefined,
        firstResourceId: frames.find((frame) => span > 0 && frame.timeMs === cut)?.resourceId,
        middleResourceId: nearestFrame(frames, cut, shot.endMs)?.resourceId,
        lastResourceId: tailInLeft ? undefined : shot.lastResourceId,
        firstPrompt: undefined,
        facts: undefined,
    };
    return [left, right];
}

export function mergeShots(left: RemakeShot, right: RemakeShot, frames: RemakeMediaFrame[]): RemakeShot | undefined {
    if (!canMergeShots(left, right)) return;
    const merged: RemakeShot = {
        ...left,
        id: createClientUUID(),
        title: [left.title, right.title].filter(Boolean).join(" · "),
        endMs: right.endMs,
        durationMs: targetDuration(left) + targetDuration(right),
        middleResourceId: nearestFrame(frames, left.startMs, right.endMs)?.resourceId,
        lastResourceId: right.lastResourceId ?? (hasSourceRange(right) && !frames.some((f) => f.timeMs >= right.startMs && f.timeMs < right.endMs) ? left.lastResourceId : undefined),
        lastPrompt: right.lastPrompt,
        facts: undefined,
        copy: [left.copy, right.copy].filter(Boolean).join("\n"),
    };
    for (const key of ["prompt", "action", "light", "subject", "scene", "props", "motion", "sound", "rhythm", "uncertainty"] as const) {
        if (right[key] && left[key] !== right[key]) merged[key] = [left[key], right[key]].filter(Boolean).join("\n");
    }
    return merged;
}
