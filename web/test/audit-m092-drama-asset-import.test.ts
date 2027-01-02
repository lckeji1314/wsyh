import { afterEach, describe, expect, test } from "bun:test";
import { apiClient } from "@/services/api/request";
import { applyDramaAssetImport, planDramaAssetImport, type DramaAssetPackage } from "@/services/drama-asset-import";

const originalAdapter = apiClient.defaults.adapter;

afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
});

function assetPackage(): DramaAssetPackage {
    return {
        file: new Blob(),
        manifest: {
            format: "yingce.drama-asset-package",
            version: 1,
            exportedAt: "",
            drama: { name: "短剧", aspectRatio: "9:16" },
            includes: { media: false, prompts: true },
            cast: [{ kind: "character", name: "小溪", appearance: "白衣" }],
            episodes: [
                {
                    number: 1,
                    title: "开场",
                    shots: [{ position: 0, segmentIndex: 0, imagePrompt: "雨后", videoPrompt: "摇镜" }],
                    segments: [
                        { index: 0, title: "窗前", videoPrompt: "推近" },
                        { index: 1, title: "街头", videoPrompt: "拉远" },
                    ],
                },
            ],
        },
        entry: () => undefined,
    };
}

const promptPath = "/dramas/proj/episodes/ep1/import-prompts";
const updatedAt = "2026-04-01T00:00:00Z";
const options = { castImages: false, castText: false, segmentPrompts: true, shotPrompts: true };

function observeImport(failure?: "conflict" | "busy" | "changed") {
    const requests: Array<{ url: string; body: unknown }> = [];
    apiClient.defaults.adapter = async (config) => {
        const ok = (data: unknown) => ({ config, status: 200, statusText: "", headers: {}, data: { code: 0, data } });
        const url = String(config.url);
        if (config.method === "get") {
            if (url === "/dramas/proj")
                return ok({
                    project: { id: "proj" },
                    production: { status: "paused", settings: {} },
                    jobCounts: {},
                    episodes: [{ id: "ep1", number: 1, stats: {} }],
                    inbox: [],
                    inboxCount: 0,
                    inboxFailureCount: 0,
                    inboxRetryCounts: { images: 0, videos: 0 },
                });
            if (url === "/dramas/proj/cast") return ok({ cast: [{ id: "hero", kind: "character", name: "小溪", appearance: "红衣", description: "" }] });
            if (url === "/dramas/proj/episodes/ep1")
                return ok({
                    episode: { id: "ep1", revision: 42 },
                    shots: [{ id: "shot", updatedAt, imagePrompt: "白天", videoPrompt: "摇镜" }],
                    segments: [
                        { index: 0, revision: 7, videoPrompt: "定格" },
                        { index: 1, revision: 3, videoPrompt: "移动" },
                        { index: 2, revision: 4, videoPrompt: "街景" },
                    ],
                });
        }
        const body = JSON.parse(String(config.data));
        requests.push({ url, body });
        if (config.method === "patch" && url === "/dramas/proj/cast/hero") return ok({ cast: {} });
        if (config.method === "post" && url === promptPath) {
            if (failure === "busy") return { config, status: 409, statusText: "", headers: {}, data: { code: 409, reason: "drama_episode_busy", msg: "本集有任务" } };
            if (failure === "changed" || (body.confirmation && failure === "conflict")) return { config, status: 409, statusText: "", headers: {}, data: { code: 409, reason: "drama_segment_changed", msg: "本集已修改" } };
            return ok({
                confirmation: "reviewed",
                applied: body.confirmation === "reviewed",
                segments: [
                    { index: 0, changed: true, tailChanged: false, hasVideo: true, manual: true },
                    { index: 1, changed: true, tailChanged: true, hasVideo: true, manual: false },
                    { index: 2, changed: false, tailChanged: false, hasVideo: true, manual: false },
                ],
            });
        }
        throw new Error(`unexpected request: ${config.method} ${url}`);
    };
    return requests;
}

describe("M092 drama-asset-import 版本校验", () => {
    test("同集提示词整批预览，确认后一次写入，再更新设定资料", async () => {
        const pkg = assetPackage();
        const requests = observeImport();
        const plan = await planDramaAssetImport("proj", pkg, { ...options, castText: true });
        const changes = {
            revision: 42,
            shots: [{ id: "shot", expectedUpdatedAt: updatedAt, imagePrompt: "雨后" }],
            segments: [
                { index: 0, expectedRevision: 7, videoPrompt: "推近" },
                { index: 1, expectedRevision: 3, videoPrompt: "拉远" },
            ],
        };
        expect(requests).toEqual([{ url: promptPath, body: changes }]);
        expect(plan.redo?.segments.map((s) => s.index)).toEqual([0, 1]);
        const result = await applyDramaAssetImport("proj", pkg, plan);
        expect(requests.slice(1)).toEqual([
            { url: promptPath, body: { ...changes, confirmation: "reviewed" } },
            { url: "/dramas/proj/cast/hero", body: { appearance: "白衣" } },
        ]);
        expect(result).toEqual({ succeeded: 2, failed: [] });
    });

    test("01-002 保存时沿用预览的段版本，冲突后整集报告失败且不自动覆盖", async () => {
        const pkg = assetPackage();
        const requests = observeImport("conflict");
        const plan = await planDramaAssetImport("proj", pkg, { ...options, shotPrompts: false });
        const result = await applyDramaAssetImport("proj", pkg, plan);
        expect(requests).toHaveLength(2);
        expect(requests[1]?.body).toMatchObject({
            confirmation: "reviewed",
            shots: [],
            segments: [
                { index: 0, expectedRevision: 7 },
                { index: 1, expectedRevision: 3 },
            ],
        });
        expect(result.succeeded).toBe(0);
        expect(result.failed).toHaveLength(1);
        expect(result.failed[0]?.label).toContain("第 1 集");
        expect(result.failed[0]?.message).toContain("重新预览");
    });

    test("预览时版本变化只跳过该集，不丢弃其他可导入的设定", async () => {
        observeImport("changed");
        const plan = await planDramaAssetImport("proj", assetPackage(), { ...options, castText: true });
        expect(plan.operations.map((op) => op.kind)).toEqual(["cast-text"]);
        expect(plan.skipped[0]).toContain("预览期间本集已变化");
    });

    test("忙碌的集只标明跳过，不会提交未预览的修改", async () => {
        const requests = observeImport("busy");
        const pkg = assetPackage();
        const plan = await planDramaAssetImport("proj", pkg, options);
        expect(plan.operations).toHaveLength(0);
        expect(plan.skipped[0]).toContain("第 1 集");
        await applyDramaAssetImport("proj", pkg, plan);
        expect(requests).toHaveLength(1);
    });
});
