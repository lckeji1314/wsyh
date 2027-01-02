import { describe, expect, test } from "bun:test";
import { visualFrameEvidence, visualIssueSamples } from "../src/lib/drama/visual-samples";
import type { DramaEpisodeDetail, DramaSegment, DramaShot } from "../src/services/api/drama";
import type { DramaQualityReport, DramaQualityIssue } from "../src/services/api/drama-quality";

const segment = { id: "part-A", revision: 7, index: 3, videoStatus: "ready", videoResourceId: "video-A", videoContentDurationMs: 3000, videoDurationMs: 5000, durationMs: 6000 } as DramaSegment;
const report = { episodeId: "episode-1", segmentId: "part-A", revision: 7, resourceId: "video-A", contentDurationMs: 3000 } as DramaQualityReport;
const issue = { startMs: 1500, endMs: 1800, evidenceMs: [1400, 1630, 1910, 4800] } as DramaQualityIssue;
const detail = {
    episode: { id: "episode-1", number: 1 } as DramaEpisodeDetail["episode"],
    segments: [segment],
    shots: [1, 0].map((position) => ({ id: "shot-" + position, updatedAt: "2025-01-01T01:23:45Z", episodeId: "episode-1", segmentIndex: 3, durationMs: 3000, position }) as DramaShot),
};

describe("短剧按需视觉证据", () => {
    test("按正片时长定位异常前后两镜，两个送审位置均绑定段版本与资源", () => {
        const samples = visualIssueSamples(detail, report, issue)!;
        expect(samples).toHaveLength(2);
        expect(samples.map((s) => [s.shot.id, s.sampleMs])).toEqual([
            ["shot-0", 1400],
            ["shot-1", 1630],
        ]);
        expect(visualFrameEvidence(samples[1], 1650)).toEqual({ episodeId: "episode-1", shotId: "shot-1", shotUpdatedAt: "2025-01-01T01:23:45Z", segmentId: "part-A", resourceId: "video-A", revision: 7, contentDurationMs: 3000, timeMs: 1650 });
    });

    test("片头没有前帧时用后帧，忽略越界证据", () => {
        const samples = visualIssueSamples(detail, report, { ...issue, startMs: 0, endMs: 160, evidenceMs: [-5, 100, 200, 3500] });
        expect(samples?.map((s) => s.sampleMs)).toEqual([100, 200]);
        expect(visualIssueSamples(detail, report, { ...issue, startMs: 3000, endMs: 3350 })).toBeUndefined();
    });

    test("换版、换集、视频过期、镜头删除均不沿用旧报告", () => {
        for (const patch of [{ revision: 6 }, { contentDurationMs: 2800 }, { episodeId: "episode-2" }, { resourceId: "video-B" }, { segmentId: "part-B" }]) {
            expect(visualIssueSamples(detail, { ...report, ...patch }, issue)).toBeUndefined();
        }
        expect(visualIssueSamples({ ...detail, segments: [{ ...segment, videoStatus: "stale" }] }, report, issue)).toBeUndefined();
        expect(visualIssueSamples({ ...detail, shots: detail.shots.map((s) => ({ ...s, deleteAfter: "pending" })) }, report, issue)).toBeUndefined();
    });
});
