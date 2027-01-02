import type { DramaEpisodeDetail } from "@/services/api/drama";
import type { DramaQualityReport } from "@/services/api/drama-quality";

/** 勾选的是看到的这一版报告。切换素材、规则重跑或另一窗口提交意见都会撤销勾选。 */
export function reviewKey(report: DramaQualityReport) {
    return JSON.stringify([report.id, report.episodeId, report.segmentId, report.revision, report.resourceId, report.contentDurationMs, report.ruleVersion, report.reviewVersion]);
}

export function qualityQueue(detail: Pick<DramaEpisodeDetail, "episode" | "segments">, reports: DramaQualityReport[]) {
    const segments = new Map(detail.segments.map((segment) => [segment.id, segment]));
    return reports
        .filter((report) => {
            const segment = segments.get(report.segmentId);
            return (
                report.episodeId === detail.episode.id &&
                !!segment &&
                !!report.id &&
                !!report.resourceId &&
                !!report.ruleVersion &&
                Number.isSafeInteger(report.reviewVersion) &&
                report.reviewVersion > 0 &&
                report.contentDurationMs === (segment.videoContentDurationMs ?? 0) &&
                report.segmentIndex === segment.index &&
                report.revision === segment.revision &&
                report.resourceId === segment.videoResourceId &&
                (segment.videoStatus === "ready" || segment.videoStatus === "failed")
            );
        })
        .sort((a, b) => a.segmentIndex - b.segmentIndex);
}

export function nextPendingReport(rows: DramaQualityReport[], currentId: string, excluded = new Set<string>()) {
    const start = rows.findIndex((r) => r.id === currentId);
    for (let i = 1; i <= rows.length; i++) {
        const row = rows[(start + i) % rows.length];
        if (row.id !== currentId && !row.decision && !excluded.has(reviewKey(row))) return row;
    }
}

/** 一次只提交一份，保留部分成功及失败行。关掉审片台或切换账号后不再发下一条。 */
export async function reviewEach(reports: DramaQualityReport[], signal: AbortSignal, submit: (report: DramaQualityReport) => Promise<DramaQualityReport>) {
    const failures = new Map<string, string>();
    const updated = new Map<string, DramaQualityReport>();
    for (const report of reports) {
        signal.throwIfAborted();
        const key = reviewKey(report);
        if (failures.has(key) || updated.has(key)) continue;
        try {
            updated.set(key, await submit(report));
        } catch (error) {
            signal.throwIfAborted();
            failures.set(key, error instanceof Error && error.message ? error.message : "审片意见保存失败");
        }
    }
    signal.throwIfAborted();
    return { failures, updated };
}
