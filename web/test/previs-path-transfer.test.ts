import { describe, expect, test } from "bun:test";
import { exportPlan, exportReverseVideo } from "@/lib/remake/export";
import { appendPrevisReferenceMotion, parsePrevisReferenceMotion, suggestPrevisTechnique, type ReferenceSettings } from "@/lib/canvas/previs/previs-reference-motion";
import { applyPrevisMotionPath, isPrevisPathKeyframe } from "@/lib/canvas/previs/previs-motion-path";
import { resolvePrevisPathSource, transferPrevisPathToActor } from "@/lib/canvas/previs/previs-path-transfer";
import { createPrevisActor, createPrevisCamera, createPrevisScene, previsIdentityTransform } from "@/lib/canvas/previs/previs-scene";
import type { PrevisMotionPath, PrevisScene } from "@/types/previs";

const SHOT = 8;

/** 摄影机上画了一条从 1.6 米升到 3 米的运镜轨迹，用时 3 秒、减速收尾。 */
function setup(): PrevisScene {
    const base = createPrevisScene();
    const actor = { ...createPrevisActor("主角", [0, 0, 0]), id: "hero" };
    const cameraPath: PrevisMotionPath = {
        points: [
            [0, 1.6, 6],
            [4, 2.4, 2],
            [8, 3, -2],
        ],
        speed: "walk",
        duration: 3,
        easing: "ease_out",
        startDelay: 0,
        orientToPath: false,
    };
    const camera = applyPrevisMotionPath({ ...createPrevisCamera(), id: "cam", transform: previsIdentityTransform([0, 1.6, 6]), target: [0, 1.5, 0] }, cameraPath, SHOT, false);
    return {
        ...base,
        objects: [actor],
        cameras: [camera],
        shots: [{ ...base.shots[0], cameraId: "cam", duration: SHOT }],
        paths: [
            {
                id: "sketch-1",
                label: "路径1",
                points: [
                    [0, 0, 0],
                    [6, 2, 0],
                    [12, 2, 6],
                ],
            },
        ],
    };
}

const actorOf = (scene: PrevisScene) => scene.objects.find((item) => item.id === "hero")!;
const cameraOf = (scene: PrevisScene) => scene.cameras.find((item) => item.id === "cam")!;

describe("人物沿运镜轨迹走", () => {
    test("trail：人物贴地沿同一节奏走，镜头沿原轨迹晚 0.8 秒出发并盯住人物", () => {
        const next = transferPrevisPathToActor(setup(), { source: { kind: "camera", id: "cam" }, actorId: "hero", keepHeight: false, cameraId: "cam", cameraMode: "trail", shotDuration: SHOT });
        const actor = actorOf(next);
        expect(actor.motionPath?.easing).toBe("ease_out");
        expect(actor.motionPath?.duration).toBe(3);
        expect(actor.motionPath?.points.every((point) => point[1] === 0)).toBe(true);
        expect(actor.keyframes.every((key) => !key.lift)).toBe(true);
        const camera = cameraOf(next);
        expect(camera.motionPath?.startDelay).toBeCloseTo(0.8, 6);
        expect(camera.motionPath?.points.map((point) => point[1])).toEqual([1.6, 2.4, 3]);
        expect(camera.moves?.map((move) => [move.technique, move.subjectId])).toEqual([["look_at", "hero"]]);
    });

    test("keepHeight：人物按轨迹高度悬空飞行，高度进 lift，位置贴地", () => {
        const next = transferPrevisPathToActor(setup(), { source: { kind: "camera", id: "cam" }, actorId: "hero", keepHeight: true, cameraMode: "none", shotDuration: SHOT });
        const actor = actorOf(next);
        expect(actor.keyframes.every((key) => key.transform.position[1] === 0)).toBe(true);
        expect(Math.max(...actor.keyframes.map((key) => key.lift ?? 0))).toBeCloseTo(3, 6);
        expect(cameraOf(next).motionPath?.startDelay).toBe(0);
    });

    test("follow：去掉镜头原路径与路径关键帧，改为后方跟拍；重复操作不叠加旧跟拍", () => {
        const once = transferPrevisPathToActor(setup(), { source: { kind: "camera", id: "cam" }, actorId: "hero", keepHeight: false, cameraId: "cam", cameraMode: "follow", shotDuration: SHOT });
        const twice = transferPrevisPathToActor(once, { source: { kind: "object", id: "hero" }, actorId: "hero", keepHeight: false, cameraId: "cam", cameraMode: "follow", shotDuration: SHOT });
        const camera = cameraOf(twice);
        expect(camera.motionPath).toBeUndefined();
        expect(camera.keyframes.some((key) => isPrevisPathKeyframe(key, "cam"))).toBe(false);
        expect(camera.moves?.map((move) => [move.technique, move.subjectId, move.params?.side])).toEqual([["follow", "hero", "behind"]]);
    });

    test("keep：镜头路径不变，只加注视", () => {
        const scene = setup();
        const next = transferPrevisPathToActor(scene, { source: { kind: "camera", id: "cam" }, actorId: "hero", keepHeight: false, cameraId: "cam", cameraMode: "keep", shotDuration: SHOT });
        expect(cameraOf(next).motionPath).toEqual(cameraOf(scene).motionPath);
        expect(cameraOf(next).moves?.map((move) => move.technique)).toEqual(["look_at"]);
    });

    test("参考轨迹交给人物：按画下的折线走，不超出画的高度；找不到来源时报错", () => {
        const source = resolvePrevisPathSource(setup(), { kind: "sketch", id: "sketch-1" });
        expect(source?.curve).toBe(false);
        const next = transferPrevisPathToActor(setup(), { source: { kind: "sketch", id: "sketch-1" }, actorId: "hero", keepHeight: true, cameraMode: "none", shotDuration: SHOT });
        expect(Math.max(...actorOf(next).keyframes.map((key) => key.lift ?? 0))).toBeLessThanOrEqual(2 + 1e-6);
        expect(() => transferPrevisPathToActor(setup(), { source: { kind: "sketch", id: "missing" }, actorId: "hero", keepHeight: false, cameraMode: "none", shotDuration: SHOT })).toThrow("没有找到这条轨迹");
        expect(() => transferPrevisPathToActor(setup(), { source: { kind: "camera", id: "cam" }, actorId: "ghost", keepHeight: false, cameraMode: "none", shotDuration: SHOT })).toThrow("没有找到这个人物");
    });
});

describe("参考镜头运镜映射", () => {
    const config: ReferenceSettings = { duration: 2, translate: false, dolly: false, strength: 1, minConfidence: 0.4 };
    const source = { id: "s", startMs: 1800, endMs: 3800, durationMs: 2800, title: "侧面", prompt: "", motion: "缓慢向右摇", uncertainty: "可能有横移" };
    const measured = {
        duration: 1,
        frames: [
            { time: 0, cameraMove: { pan: 0, tilt: 0, dollyZoom: 1, roll: 0 }, confidence: 1 },
            { time: 0.25, cameraMove: { pan: -0.5, tilt: 0, dollyZoom: 0.5, roll: 0 }, confidence: 0.05 },
            { time: 0.5, cameraMove: { pan: 0.05, tilt: 0, dollyZoom: 1.5, roll: 0.1 }, confidence: 0.9 },
            { time: 0.9, cameraMove: { pan: 0.1, tilt: 0, dollyZoom: 2, roll: 0.2 }, confidence: 0.95 },
        ],
    };

    test("兼容实际导出的原稿、改编、反推稿、复刻草稿及仅有时间的拆镜", async () => {
        const plan = { kind: "video" as const, summary: "摘要", prompt: "", shots: [source] };
        const [original] = parsePrevisReferenceMotion(await exportPlan(plan, "original", "json").text());
        expect(original).toMatchObject({ name: "侧面", duration: 2, motion: source.motion, uncertainty: source.uncertainty });
        expect(parsePrevisReferenceMotion(await exportPlan(plan, "plan", "json").text())[0].duration).toBe(2.8);
        expect(parsePrevisReferenceMotion(await exportReverseVideo(plan).text())[0].motion).toBe(source.motion);
        expect(parsePrevisReferenceMotion(JSON.stringify({ plan }))[0].duration).toBe(2.8);
        const [timing] = parsePrevisReferenceMotion(JSON.stringify({ shots: [{ index: 1, startMs: 1500, endMs: 3000 }] }));
        expect(timing.duration).toBe(1.5);
        expect(suggestPrevisTechnique(timing.motion)).toBeUndefined();
    });

    test("文字建议需要主动应用，新增独立机位，不替换原路径、参考和导出节点", () => {
        const original = setup();
        original.shots[0].composition = { imageNodeId: "a", videoNodeId: "b" };
        const before = structuredClone(original);
        const [hint] = parsePrevisReferenceMotion(source.motion);
        const technique = suggestPrevisTechnique(hint.motion);
        expect(technique).toBe("pan_right");
        const next = appendPrevisReferenceMotion(original, hint, { ...config, technique });
        expect(original).toEqual(before);
        expect(next.cameras).toHaveLength(2);
        expect(next.shots.at(-1)?.id).toBe(next.activeShotId);
        expect(next.shots.at(-1)?.cameraId).toBe(next.cameras.at(-1)?.id);
        expect(next.shots.at(-1)?.composition).toBeUndefined();
        expect(next.shots.at(-1)?.cameraMove).toBe("pan_right");
        expect(next.cameras.at(-1)?.motionPath).toBeUndefined();
        expect(next.cameras.at(-1)?.moves?.[0].duration).toBe(2);
        expect(suggestPrevisTechnique("先推近，再向右摇")).toBeUndefined();
        expect(() => appendPrevisReferenceMotion(original, hint, { ...config, technique: "follow" })).toThrow("主体");
    });

    test("低可信帧不参与，摇镜与横移、光学变焦与推轨保留不同物理含义", () => {
        const scene = setup();
        const [track] = parsePrevisReferenceMotion(JSON.stringify(measured));
        const next = appendPrevisReferenceMotion(scene, track, config);
        const camera = next.cameras.at(-1)!;
        const end = (2 * scene.shots[0].fps - 1) / scene.shots[0].fps;
        expect(camera.keyframes).toHaveLength(3);
        expect(camera.keyframes.at(-1)?.time).toBe(end);
        expect(camera.keyframes.at(-1)?.transform.position).toEqual(camera.transform.position);
        expect(camera.keyframes.at(-1)?.target?.[0]).toBeGreaterThan(camera.target[0]);
        expect(camera.keyframes.at(-1)?.transform.rotation).not.toEqual(camera.transform.rotation);
        expect(camera.lensKeys?.at(-1)?.focalLength).toBeCloseTo(camera.focalLength * 2);
        const moved = appendPrevisReferenceMotion(scene, track, { ...config, dolly: true, translate: true }).cameras.at(-1)!;
        expect(moved.keyframes.at(-1)?.transform.position[0]).toBeGreaterThan(moved.transform.position[0]);
        expect(moved.keyframes.at(-1)?.transform.position[2]).toBeLessThan(moved.transform.position[2]);
        expect(moved.lensKeys?.at(-1)?.focalLength).toBe(moved.focalLength);
        expect(() => appendPrevisReferenceMotion(scene, track, { ...config, minConfidence: 1 })).toThrow("不足两帧");
    });

    test("主角姿态仅提供跟摇参考，排除丢失帧；拒绝坏时间与非有限值", () => {
        const pose = (time: number, x: number) => ({ time, score: 0.9, landmarks: Array.from({ length: 33 }, () => ({ x, y: 0.5 })) });
        const [track] = parsePrevisReferenceMotion(JSON.stringify({ frames: [pose(0, 0.3), { time: 0.2, source: "missing", landmarks: [] }, pose(0.4, 0.4)] }));
        expect(track.pose).toBe(true);
        expect(track.skipped).toBe(1);
        const scene = setup();
        const next = appendPrevisReferenceMotion(scene, track, config);
        expect(next.objects).toBe(scene.objects);
        expect(next.cameras.at(-1)?.keyframes).toHaveLength(2);
        expect(() => parsePrevisReferenceMotion(JSON.stringify({ frames: [pose(1, 0), pose(1, 1)] }))).toThrow("时间");
        expect(() => parsePrevisReferenceMotion('{"frames":[{"timeMs":0,"pan":0},{"timeMs":100,"pan":1e999}]}')).toThrow("数值");
        expect(() => parsePrevisReferenceMotion('{"类型":"image"}')).toThrow("视频");
    });
});
