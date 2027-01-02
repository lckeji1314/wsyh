import type { PrevisShot } from "@/types/previs";

/** 按镜头实际时长切换，镜内按各自拍摄帧率取整；不改变工作台活动镜头或播放头。 */
export function createPrevisShotSequence(shots: PrevisShot[]) {
    if (!shots.length) throw new Error("请先选择镜头");
    let duration = 0;
    const clips = shots.map((shot) => {
        if (!shot.cameraId || !Number.isFinite(shot.duration * shot.fps) || shot.duration <= 0 || shot.fps <= 0) throw new Error(`「${shot.name}」的机位、时长或帧率无效`);
        const start = duration;
        duration += shot.duration;
        return { shot, start, end: duration, last: Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1) };
    });
    return { clips, duration };
}

export type PrevisShotSequence = ReturnType<typeof createPrevisShotSequence>;

export function resolvePrevisSequenceFrame(sequence: PrevisShotSequence, seconds: number) {
    const time = Number.isFinite(seconds) ? Math.min(sequence.duration, Math.max(0, seconds)) : 0;
    const found = sequence.clips.findIndex(({ end }) => time + 1e-9 < end);
    const index = found < 0 ? sequence.clips.length - 1 : found;
    const { shot, start, last } = sequence.clips[index];
    const frame = Math.min(last, Math.max(0, Math.floor((time - start) * shot.fps + 1e-8)));
    return { index, shot, frame, localTime: frame / shot.fps, time };
}
