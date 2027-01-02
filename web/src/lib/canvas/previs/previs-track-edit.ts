import { PREVIS_KEYFRAME_EPSILON } from "./previs-scene";
import type { PrevisCamera, PrevisObject, PrevisScene } from "@/types/previs";

export type PrevisTimedTarget = { kind: "move"; cameraId: string; moveId: string } | { kind: "lens"; cameraId: string; time: number } | { kind: "motion"; objectId: string; motionId: string } | { kind: "model"; objectId: string; clipId: string };

export type PrevisClipTiming = { start: number; duration?: number; playbackRate?: number };

/** 每次从当前场景重新定位。切机位、撤销或更换模型动画后，旧选择不能写回。 */
export function readPrevisClipTiming(target: PrevisTimedTarget, camera: PrevisCamera | null, objects: PrevisObject[]): PrevisClipTiming | undefined {
    if (target.kind === "lens") {
        if (camera?.id === target.cameraId && camera.lensKeys?.some((key) => key.time === target.time)) return { start: target.time };
        return;
    }
    if (target.kind === "move") {
        if (camera?.id === target.cameraId) return camera.moves?.find((move) => move.id === target.moveId);
        return;
    }
    const owner = objects.find((object) => object.id === target.objectId);
    if (target.kind === "motion") return owner?.motions?.find((motion) => motion.id === target.motionId);
    if (owner?.activeMotionClipId !== target.clipId) return;
    const clip = owner.motionClips?.find((item) => item.id === target.clipId);
    if (clip && clip.frozenTime == null) return { start: clip.start, playbackRate: clip.playbackRate };
}

/** 时间轴的改时/移除。导入片段保留源时长，只调播放速率，移除只取消播放。 */
export function editPrevisClipTiming(scene: PrevisScene, target: PrevisTimedTarget, timing: PrevisClipTiming | null, shotDuration: number): PrevisScene {
    const camera = "cameraId" in target ? scene.cameras.find((item) => item.id === target.cameraId) : undefined;
    const before = readPrevisClipTiming(target, camera ?? null, scene.objects);
    if (!before) return scene;
    if (timing && (!Number.isFinite(timing.start) || timing.start < 0 || timing.start > shotDuration || timing.start > 60)) return scene;
    const start = timing?.start ?? before.start;
    const duration = timing?.duration ?? before.duration ?? 0;
    const playbackRate = timing?.playbackRate ?? before.playbackRate ?? 1;
    if (target.kind === "move" || target.kind === "lens") {
        if (!camera) return scene;
        const updateCamera = (patch: Partial<PrevisCamera>) => ({ ...scene, cameras: scene.cameras.map((item) => (item === camera ? { ...item, ...patch } : item)) });
        if (target.kind === "lens") {
            const keys = camera.lensKeys ?? [];
            if (timing && (start === before.start || keys.some((key) => key.time !== target.time && Math.abs(key.time - start) < PREVIS_KEYFRAME_EPSILON))) return scene;
            const lensKeys = timing ? keys.map((item) => (item.time === target.time ? { ...item, time: start } : item)).sort((a, b) => a.time - b.time) : keys.filter((item) => item.time !== target.time);
            return updateCamera({ lensKeys: lensKeys.length ? lensKeys : undefined });
        }
        if (timing && (!Number.isFinite(duration) || duration < 0.1 || start + duration > shotDuration + 1e-6 || (start === before.start && duration === before.duration))) return scene;
        const moves = timing ? camera.moves?.map((move) => (move.id === target.moveId ? { ...move, start, duration } : move)).sort((a, b) => a.start - b.start) : camera.moves?.filter((move) => move.id !== target.moveId);
        return updateCamera({ moves: moves?.length ? moves : undefined });
    }
    const updateObject = (apply: (object: PrevisObject) => PrevisObject) => ({ ...scene, objects: scene.objects.map((item) => (item.id === target.objectId ? apply(item) : item)) });
    if (target.kind === "motion") {
        if (timing && (!Number.isFinite(duration) || duration < 0.2 || duration > 60 || (start === before.start && duration === before.duration))) return scene;
        // 标准动作同层重叠时后添加者优先，不能按起点重排。
        return updateObject((item) => ({ ...item, motions: timing ? item.motions?.map((motion) => (motion.id === target.motionId ? { ...motion, start, duration } : motion)) : item.motions?.filter((motion) => motion.id !== target.motionId) }));
    }
    if (!timing) return updateObject((item) => ({ ...item, activeMotionClipId: undefined }));
    if (!Number.isFinite(playbackRate) || playbackRate < 0.1 || playbackRate > 4 || (start === before.start && playbackRate === before.playbackRate)) return scene;
    return updateObject((item) => ({ ...item, motionClips: item.motionClips?.map((clip) => (clip.id === target.clipId ? { ...clip, start, playbackRate } : clip)) }));
}
