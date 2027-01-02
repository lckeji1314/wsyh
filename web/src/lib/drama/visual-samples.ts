import type { DramaEpisodeDetail, DramaSegment } from "@/services/api/drama";
import type { DramaQualityIssue, DramaQualityReport } from "@/services/api/drama-quality";
import type { ContinuityShot } from "./continuity";

export type VisualSample = Pick<ContinuityShot, "number" | "shot" | "startMs" | "endMs"> & {
    segment: DramaSegment;
    sampleMs?: number;
};

export function visualDuration(segment: DramaSegment) {
    return segment.videoContentDurationMs || segment.videoDurationMs || segment.durationMs;
}

export function visualFrameEvidence({ shot, segment }: VisualSample, timeMs: number) {
    return {
        episodeId: shot.episodeId,
        shotId: shot.id,
        shotUpdatedAt: shot.updatedAt,
        segmentId: segment.id,
        revision: segment.revision,
        resourceId: segment.videoResourceId,
        contentDurationMs: segment.videoContentDurationMs || 0,
        timeMs,
    };
}

// 证据来自同一段版本。把疑点内的帧与其前一帧对照，片头缺少前帧时改用后一帧。
// 取样点由原片时间决定，镜头归属按正片内各镜的时长比例估算。
export function visualIssueSamples(detail: Pick<DramaEpisodeDetail, "episode" | "segments" | "shots">, report: DramaQualityReport, issue: DramaQualityIssue): [VisualSample, VisualSample] | undefined {
    const segment = detail.segments.find((item) => item.id === report.segmentId);
    if (
        !segment ||
        report.episodeId !== detail.episode.id ||
        !report.resourceId ||
        segment.videoResourceId !== report.resourceId ||
        segment.revision !== report.revision ||
        (segment.videoContentDurationMs || 0) !== report.contentDurationMs ||
        segment.videoStatus === "stale"
    )
        return;
    const duration = visualDuration(segment);
    if (!(duration > 1) || !Number.isFinite(issue.startMs) || !Number.isFinite(issue.endMs) || issue.startMs < 0 || issue.startMs >= duration || issue.endMs < issue.startMs) return;
    const start = Math.round(issue.startMs);
    const end = Math.min(duration - 1, Math.round(issue.endMs));
    const center = Math.round((start + end) / 2);
    const stamps = (issue.evidenceMs || []).filter((time) => Number.isSafeInteger(time) && time >= 0 && time < duration);
    const inside = stamps.filter((time) => time >= start && time <= end).sort((a, b) => Math.abs(a - center) - Math.abs(b - center))[0] ?? center;
    const before = stamps.filter((time) => time < start).sort((a, b) => b - a)[0];
    const after = stamps.filter((time) => time > end).sort((a, b) => a - b)[0];
    const context = before ?? after ?? (start > 0 ? Math.max(0, start - 100) : Math.min(duration - 1, end + 100));
    if (context === inside) return;
    const shots = detail.shots.filter((item) => item.segmentIndex === segment.index && item.episodeId === report.episodeId).sort((a, b) => a.position - b.position);
    const total = shots.reduce((sum, shot) => sum + shot.durationMs, 0);
    if (total <= 0) return;
    const at = (sampleMs: number): VisualSample | undefined => {
        let cursor = 0;
        for (const shot of shots) {
            const startMs = Math.round((cursor * duration) / total);
            cursor += shot.durationMs;
            const endMs = Math.round((cursor * duration) / total);
            if (sampleMs < endMs) return shot.deleteAfter ? undefined : { shot, segment, number: detail.episode.number, startMs, endMs, sampleMs };
        }
    };
    const a = at(Math.min(context, inside)),
        b = at(Math.max(context, inside));
    if (a && b) return [a, b];
}
