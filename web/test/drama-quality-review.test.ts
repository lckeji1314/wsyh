import { expect, test } from "bun:test";
import type { DramaEpisode, DramaSegment } from "../src/services/api/drama";
import type { DramaQualityReport } from "../src/services/api/drama-quality";
import { nextPendingReport, qualityQueue, reviewEach, reviewKey } from "../src/pages/projects/studio/quality-review-queue";

function report(index: number, extra: Partial<DramaQualityReport> = {}): DramaQualityReport {
    return {
        id: "report-" + index,
        episodeId: "episode",
        segmentId: "segment-" + index,
        segmentIndex: index,
        resourceId: "resource-" + index,
        contentDurationMs: 0,
        revision: 3,
        ruleVersion: "1",
        reviewVersion: 1,
        status: "passed",
        decision: "",
        note: "",
        issues: [],
        createdAt: "2026-01-01T00:00:00Z",
        ...extra,
    };
}

test("审片队列只接受本集、当前修订与实际资源一致的就绪或失败视频，未检测与检测通过独立", () => {
    const items = [report(2), report(1, { status: "unavailable" }), report(0), report(3), report(4), report(5), report(6), report(7), report(8)];
    const detail = {
        episode: { id: "episode" } as DramaEpisode,
        segments: items.map(
            (r) =>
                ({
                    id: r.segmentId,
                    index: r.segmentIndex,
                    revision: r.revision,
                    videoResourceId: r.resourceId,
                    videoStatus: r.segmentIndex === 2 ? "failed" : r.segmentIndex === 3 ? "running" : r.segmentIndex === 4 ? "stale" : "ready",
                }) as DramaSegment,
        ),
    };
    items[5].resourceId = "previous";
    items[6].revision--;
    items[7].episodeId = "other";
    items[8].segmentIndex = 0;
    expect(qualityQueue(detail, items).map((r) => [r.segmentIndex, r.status])).toEqual([
        [0, "passed"],
        [1, "unavailable"],
        [2, "passed"],
    ]);
});

test("已调整出点或缺少审核版本的报告不能送审", () => {
    const detail = { episode: { id: "episode" } as DramaEpisode, segments: [{ id: "segment-0", index: 0, videoContentDurationMs: 1250, revision: 3, videoResourceId: "resource-0", videoStatus: "ready" } as DramaSegment] };
    expect(qualityQueue(detail, [report(0), report(0, { contentDurationMs: 1250, reviewVersion: 0 })])).toHaveLength(0);
    expect(qualityQueue(detail, [report(0, { contentDurationMs: 1250 })])).toHaveLength(1);
});

test("同一份报告换资源、修改镜段、变动质量规则或跨窗口审阅后旧勾选均失效", () => {
    const row = report(1);
    const versions = [row, { ...row, resourceId: "v2" }, { ...row, revision: 4 }, { ...row, ruleVersion: "2" }, { ...row, reviewVersion: 2 }];
    expect(new Set(versions.map(reviewKey)).size).toBe(versions.length);
});

test("下一待审跳过已有结论与当前批次，从尾部循环至队首", () => {
    const rows = [report(0), report(1, { decision: "retake" }), report(2, { decision: "accept" }), report(3)];
    expect(nextPendingReport(rows, rows[0].id)).toBe(rows[3]);
    expect(nextPendingReport(rows, rows[3].id)).toBe(rows[0]);
    expect(nextPendingReport(rows, rows[3].id, new Set([reviewKey(rows[0])]))).toBeUndefined();
});

test("审片批次单项冲突保留其他成功，重复项目只提交一次", async () => {
    const rows = [report(0), report(1), report(1), report(2)];
    const submitted: number[] = [];
    const { failures, updated } = await reviewEach(rows, new AbortController().signal, async (row) => {
        submitted.push(row.segmentIndex);
        if (row.segmentIndex === 1) throw new Error("版本冲突");
        return { ...row, decision: "accept", reviewVersion: row.reviewVersion + 1 };
    });
    expect(submitted).toEqual([0, 1, 2]);
    expect([...failures.values()]).toEqual(["版本冲突"]);
    expect([...updated.values()].map((r) => [r.segmentIndex, r.reviewVersion])).toEqual([
        [0, 2],
        [2, 2],
    ]);
});

test("审片撤出后不再继续提交后续项目", async () => {
    const stop = new AbortController();
    const submitted: number[] = [];
    const work = reviewEach([report(0), report(1)], stop.signal, async (row) => {
        submitted.push(row.segmentIndex);
        stop.abort(new Error("已关闭"));
        return row;
    });
    await expect(work).rejects.toThrow("已关闭");
    expect(submitted).toEqual([0]);
});
