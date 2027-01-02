import { planPrevisDramaWriteback, selectedPrevisDramaPatch } from "../src/lib/canvas/previs/previs-drama-writeback";
import { describe, expect, test } from "bun:test";

import { buildDramaPrevisScene, findDramaPrevisDraft, previsReferencePlan, previsSamplePoints, syncDramaPrevisScene, type DramaPrevisRequest } from "../src/lib/canvas/drama-previs";
import { createCanvasNode } from "../src/lib/canvas/canvas-project-domain";
import type { DramaShot } from "../src/services/api/drama";
import { CanvasNodeType } from "../src/types/canvas";

function shot(position: number, durationMs: number, patch: Partial<DramaShot> = {}): DramaShot {
    return {
        id: `shot-${position}`,
        projectId: "project-a",
        episodeId: "episode-a",
        position,
        segmentIndex: 1,
        segmentTitle: "重逢",
        scene: "车站",
        castIdsJson: '["character-a"]',
        lookCastIdsJson: "[]",
        propIdsJson: "[]",
        speaker: "林雨",
        dialogue: "好久不见",
        action: "林雨抬头看向站台",
        shotSize: "近景",
        camera: "缓慢推进",
        transition: "",
        durationMs,
        imagePrompt: "傍晚车站",
        videoPrompt: "人物转身",
        sourceQuote: "她在站台等着。",
        updatedAt: "2026-11-26T08:54:00Z",
        ...patch,
    };
}

function request(): DramaPrevisRequest {
    return {
        episode: { id: "episode-a", projectId: "project-a", number: 2 },
        sourceNodeId: "source-video",
        aspectRatio: "9:16",
        segment: {
            id: "segment-a",
            revision: 1,
            index: 1,
            title: "重逢",
            shotIds: ["shot-2", "shot-3"],
            durationMs: 6750,
            videoPrompt: "参考图1的林雨走到站台",
            generated: "",
            custom: true,
            promptStatus: "ready",
            videoStatus: "ready",
            videoResourceId: "video-a",
            videoModel: {},
            referenceMode: "auto",
            audioReferenceMode: "auto",
            request: { operation: "reference_to_video", seconds: 6.75, maxVideoSeconds: 15, aspectRatio: "9:16", generateAudio: true, firstFramePending: false, references: [], referenceCapacity: 5, modelMaxImages: 5, header: "参考图1：林雨" },
        },
        shots: [shot(3, 4250), shot(2, 2500)],
    };
}

describe("制作台到 3D 预演场景", () => {
    test("按当前镜头回写勾选的摄影差异，保留手写提示词，避免附带来源剧本", () => {
        const source = request();
        const scene = buildDramaPrevisScene(source);
        scene.shots[0].duration = 4.125;
        scene.shots[0].shotSize = "wide";
        scene.cameras[0].focalLength = 85;
        scene.cameras[0].sensor = { width: 36, height: 24 };
        const ref = { kind: "segment" as const, projectId: "project-a", episodeId: "episode-a", id: source.segment.id };
        const detail = { episode: { ...source.episode, revision: 13 }, shots: source.shots, segments: [source.segment] };
        const plan = planPrevisDramaWriteback(scene, ref, detail);
        expect(plan.shotId).toBe("shot-2");
        expect(plan.title).toBe("第 2 集 · 第 2 段 · 镜头 3");
        expect(() => selectedPrevisDramaPatch(plan, [])).toThrow("勾选");
        expect(selectedPrevisDramaPatch(plan, ["durationSeconds", "shotSize"])).toEqual({ durationSeconds: 4.125, shotSize: "远景", expectedUpdatedAt: "2026-11-26T08:54:00Z" });
        expect(() => planPrevisDramaWriteback(scene, ref, { ...detail, shots: detail.shots.map((item) => ({ ...item, updatedAt: "" })) })).toThrow("版本");
        const patch = selectedPrevisDramaPatch(plan, ["camera", "imagePrompt", "videoPrompt"]);
        expect(patch.camera).toContain("85mm");
        expect(patch.imagePrompt).toStartWith("傍晚车站\n");
        expect(patch.imagePrompt).toContain("36×24mm");
        expect(patch.videoPrompt).toStartWith("人物转身\n");
        expect(JSON.stringify(patch)).not.toContain("好久不见");
        expect(JSON.stringify(patch)).not.toContain("参考图1");
        const saved = { ...detail, shots: detail.shots.map((row) => (row.id === plan.shotId ? { ...row, imagePrompt: patch.imagePrompt!, videoPrompt: patch.videoPrompt! } : row)) };
        expect(planPrevisDramaWriteback(scene, ref, saved).changes.map((row) => row.field)).not.toContain("imagePrompt");
        expect(planPrevisDramaWriteback(scene, ref, saved).changes.map((row) => row.field)).not.toContain("videoPrompt");
        expect(() => planPrevisDramaWriteback(scene, { ...ref, projectId: "project-b" }, detail)).toThrow("分镜来源");
        expect(() => planPrevisDramaWriteback(scene, ref, { ...detail, segments: [{ ...source.segment, shotIds: ["shot-3"] }] })).toThrow("已移出");
        expect(() => planPrevisDramaWriteback(scene, ref, { ...detail, episode: { ...detail.episode, revision: Number.NaN } })).toThrow("版本");
        scene.cameras[0].moves = [
            { id: "later", technique: "pan_left", start: 7, duration: 1 },
            { id: "current", technique: "push_in", start: 1, duration: 5 },
        ];
        const timed = selectedPrevisDramaPatch(planPrevisDramaWriteback(scene, ref, detail), ["videoPrompt"]);
        expect(timed.videoPrompt).toContain("1–4.13 秒");
        expect(timed.videoPrompt).not.toContain("7–8 秒");
        scene.shots[0].duration = 0.5;
        expect(() => selectedPrevisDramaPatch(planPrevisDramaWriteback(scene, ref, detail), ["durationSeconds"])).toThrow("时长");
        scene.shots[0].cameraId = "missing";
        expect(() => planPrevisDramaWriteback(scene, ref, detail)).toThrow("机位");
    });

    test("联络表在有效帧内取样，保留原参考并核对来源与容量", () => {
        const input = request();
        const scene = buildDramaPrevisScene(input);
        expect(scene.shots.map((s) => s.sourceDramaShotId)).toEqual(input.segment.shotIds);
        expect(previsSamplePoints({ duration: 1, fps: 24 }, "all").map((p) => p.time)).toEqual([0, 0.5, 23 / 24]);
        expect(previsSamplePoints({ duration: 0.02, fps: 25 }, "ends")).toHaveLength(1);
        const s = input.segment;
        s.request.references = [
            { castId: "", resourceId: "extra", kind: "image", label: "参考图1", sent: true, name: "其他图" },
            { castId: "a", kind: "character", name: "林雨", label: "参考图2", sent: true },
        ];
        const shot = scene.shots[0];
        expect(previsReferencePlan(s, [shot])).toEqual([{ resourceId: "extra", name: "其他图" }]);
        expect(() => previsReferencePlan(s, [{ ...shot, sourceDramaShotId: "other" }])).toThrow("来源镜头");
        s.request.referenceCapacity = 2;
        expect(() => previsReferencePlan(s, [shot])).toThrow("可追加 0 张");
    });
    test("保留镜头顺序、精确时长、画幅和来源文本，并从空布局开始", () => {
        const input = request();
        input.shots.push(shot(4, 1200, { segmentIndex: 2 }), shot(5, 3000, { episodeId: "another-episode" }));
        const scene = buildDramaPrevisScene(input);
        expect(scene.title).toBe("第 2 集 · 第 2 段 · 重逢");
        expect(scene.shots.map((item) => item.name)).toEqual(["镜头 3 · 车站", "镜头 4 · 车站"]);
        expect(scene.shots.map((item) => item.duration)).toEqual([2.5, 4.25]);
        expect(scene.shots.map((item) => item.aspectRatio)).toEqual(["9:16", "9:16"]);
        expect(scene.activeShotId).toBe(scene.shots[0].id);
        expect(new Set(scene.shots.map((item) => item.cameraId)).size).toBe(2);
        expect(scene.objects).toEqual([]);
        expect(scene.cameras.every((camera) => camera.keyframes.length === 0)).toBe(true);
        for (const item of scene.shots) {
            expect(item.prompt).toContain("运镜要求：缓慢推进");
            expect(item.prompt).toContain("对白（林雨）：好久不见");
            expect(item.prompt).toContain("剧本原文：她在站台等着。");
            expect(item.prompt).toContain("参考图1：林雨\n\n参考图1的林雨走到站台");
        }
    });

    test("无镜头、无效时长和不支持画幅会中止，不写入伪造的默认数据", () => {
        expect(() => buildDramaPrevisScene({ ...request(), shots: [] })).toThrow("镜头数据不完整");
        expect(() => buildDramaPrevisScene({ ...request(), shots: [shot(1, 0)] })).toThrow("镜头时长无效");
        expect(() => buildDramaPrevisScene({ ...request(), shots: [shot(1, Number.NaN)] })).toThrow("镜头时长无效");
        expect(() => buildDramaPrevisScene({ ...request(), aspectRatio: "unsupported" })).toThrow("画幅尚不支持");
    });

    test("按来源同步变更，保留手调时长、机位和追加镜头，删除的原镜头不再进入联络表", () => {
        const input = request();
        const before = buildDramaPrevisScene(input);
        const first = before.shots[0];
        first.duration = 8;
        before.cameras[0].transform.position = [3, 2, 1];
        before.shots.push({ ...first, id: "manual", prompt: "反打" });
        before.activeShotId = before.shots[1].id;
        expect(buildDramaPrevisScene(input).dramaSource?.signature).toBe(before.dramaSource?.signature);
        input.shots = [shot(2, 2500, { dialogue: "走吧" }), shot(4, 3900)];
        input.segment.shotIds = ["shot-2", "shot-4"];
        const fresh = buildDramaPrevisScene(input);
        expect(fresh.dramaSource?.signature).not.toBe(before.dramaSource?.signature);
        const synced = syncDramaPrevisScene(before, fresh);
        expect(synced.id).toBe(before.id);
        expect(synced.shots.map((s) => s.sourceDramaShotId)).toEqual(["shot-2", "shot-4", "shot-2"]);
        expect(synced.shots[0]).toMatchObject({ id: first.id, cameraId: first.cameraId, duration: 8 });
        expect(synced.shots[0].prompt).toContain("走吧");
        expect(synced.activeShotId).toBe(first.id);
        expect(synced.cameras[0].transform.position).toEqual([3, 2, 1]);
        expect(synced.shots[2].prompt).toBe("反打");
        expect(before.shots[0].prompt).toContain("好久不见");
        synced.shots[0].prompt = "导演补充";
        input.shots[0].durationMs = 1200;
        const next = syncDramaPrevisScene(synced, buildDramaPrevisScene(input));
        expect(next.shots[0]).toMatchObject({ prompt: "导演补充", duration: 1.2 });
        expect(next.cameras).toHaveLength(synced.cameras.length);
        expect(next.shots.every((s) => next.cameras.some((c) => c.id === s.cameraId))).toBe(true);
    });

    test("重复进入复用已有场景与节点，不覆盖时长、提示词和摄影机编辑", () => {
        const input = request();
        const scene = buildDramaPrevisScene(input);
        scene.shots[0].duration = 9.5;
        scene.shots[0].prompt = "编导修改后的动作";
        scene.cameras[0].transform.position = [2, 3, 4];
        const node = createCanvasNode(
            CanvasNodeType.Video,
            { x: 24, y: 32 },
            { workflowKind: "shot", previsSceneId: scene.id, dramaRef: { projectId: input.episode.projectId, kind: "segment", id: input.segment.id, episodeId: input.episode.id, segmentIndex: input.segment.index } },
        );
        const result = findDramaPrevisDraft([node], [scene], input.episode.projectId, input.segment.id);
        expect(result?.node).toBe(node);
        expect(result?.scene).toBe(scene);
        expect(result?.scene.shots[0].duration).toBe(9.5);
        expect(result?.scene.shots[0].prompt).toBe("编导修改后的动作");
        expect(result?.scene.cameras[0].transform.position).toEqual([2, 3, 4]);
        expect(findDramaPrevisDraft([node], [scene], "another-project", input.segment.id)).toBeUndefined();
        expect(findDramaPrevisDraft([node], [], input.episode.projectId, input.segment.id)).toBeUndefined();
        const second = buildDramaPrevisScene(input);
        const newNode = { ...node, id: "new", metadata: { ...node.metadata, previsSceneId: second.id } };
        expect(findDramaPrevisDraft([node, newNode], [scene, second], input.episode.projectId, input.segment.id)?.scene).toBe(second);
    });
});
