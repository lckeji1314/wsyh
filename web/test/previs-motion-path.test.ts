import { describe, expect, test } from "bun:test";

import {
    applyPrevisMotionPath,
    clearPrevisMotionPath,
    buildPrevisMotionPathKeyframes,
    insertPrevisPathPoint,
    normalizePrevisMotionPath,
    planPrevisMotionPath,
    previsPathEase,
    previsPathPointsFromStroke,
    removePrevisPathPoint,
} from "@/lib/canvas/previs/previs-motion-path";
import { evaluatePrevisActorPose } from "@/lib/canvas/previs/previs-motion";
import {
    createPrevisActor,
    createPrevisScene,
    editPrevisSceneKeyframe,
    interpolatePrevisCameraTarget,
    interpolatePrevisBoneRotation,
    setPrevisSceneKeyframeEasing,
    interpolatePrevisKeyframeLift,
    interpolatePrevisTransform,
    previsIdentityTransform,
} from "@/lib/canvas/previs/previs-scene";
import { resolvePrevisSubjectState } from "@/lib/canvas/previs/previs-camera-moves";
import type { PrevisKeyframe, PrevisMotionPath, PrevisVec3, PrevisTimeBezier } from "@/types/previs";
import { samplePrevisBezierSegment, samplePrevisTimeBezier, validPrevisTimeBezier } from "@/lib/canvas/previs/previs-camera-curves";
import { createPrevisPilotCamera } from "@/lib/canvas/previs/previs-pilot";
import { editPrevisClipTiming, readPrevisClipTiming } from "@/lib/canvas/previs/previs-track-edit";

const base = previsIdentityTransform([0, 0, 0]);

/**
 * 与 backend/internal/app/cloud_agent_previs_path_test.go 共用的三组路径：同一输入在前后端展开出同样的关键帧。
 * 校验量：帧数、首末帧、时间和、X 和、高度（lift 或 Y）和，均保留 4 位小数。
 */
export const PREVIS_PATH_GOLDEN: Array<{ name: string; locked: boolean; shot: number; path: PrevisMotionPath }> = [
    {
        name: "actor-hold-smooth",
        locked: true,
        shot: 10,
        path: {
            points: [
                [0, 0, 0],
                [4, 2, 0],
                [4, 2, 4],
            ],
            speed: "walk",
            metersPerSecond: 2,
            startDelay: 1,
            orientToPath: true,
            easing: "smooth",
            holds: [0, 1, 0],
        },
    },
    {
        name: "camera-curve-speeds",
        locked: false,
        shot: 6,
        path: {
            points: [
                [0, 3, 0],
                [2, 3, 2],
                [4, 1, 0],
                [6, 0.5, 2],
            ],
            speed: "run",
            startDelay: 0,
            orientToPath: false,
            curve: true,
            speeds: [1, 2, 0.5],
        },
    },
    {
        name: "compressed-ease-in",
        locked: true,
        shot: 5,
        path: {
            points: [
                [0, 0, 0],
                [30, 0, 0],
            ],
            speed: "walk",
            startDelay: 0,
            orientToPath: true,
            easing: "ease_in",
        },
    },
];

const r4 = (value: number) => Math.round(value * 10000) / 10000;

export function previsPathChecksum(frames: PrevisKeyframe[], locked: boolean) {
    const height = (frame: PrevisKeyframe) => (locked ? (frame.lift ?? 0) : frame.transform.position[1]);
    return {
        count: frames.length,
        first: [frames[0].id.replace(/^.*-path-/u, ""), frames[0].time, ...frames[0].transform.position],
        last: [frames[frames.length - 1].id.replace(/^.*-path-/u, ""), frames[frames.length - 1].time, ...frames[frames.length - 1].transform.position],
        timeSum: r4(frames.reduce((sum, frame) => sum + frame.time, 0)),
        xSum: r4(frames.reduce((sum, frame) => sum + frame.transform.position[0], 0)),
        heightSum: r4(frames.reduce((sum, frame) => sum + height(frame), 0)),
    };
}

const EXPECTED: Record<string, ReturnType<typeof previsPathChecksum>> = {
    "actor-hold-smooth": { count: 46, first: ["hold", 0, 0, 0, 0], last: ["45", 6.236, 4, 0, 4], timeSum: 160.789, xSum: 132, heightSum: 66 },
    "camera-curve-speeds": { count: 25, first: ["1", 0, 0, 3, 0], last: ["25", 3.019, 6, 0.5, 2], timeSum: 31.005, xSum: 75, heightSum: 47.9142 },
    "compressed-ease-in": { count: 51, first: ["1", 0, 0, 0, 0], last: ["51", 5, 30, 0, 0], timeSum: 127.5, xSum: 515.1, heightSum: 0 },
};

describe("路径展开（与后端同一组数值）", () => {
    for (const fixture of PREVIS_PATH_GOLDEN) {
        test(fixture.name, () => {
            const frames = buildPrevisMotionPathKeyframes({ id: "p", base, path: fixture.path, shotDuration: fixture.shot, locked: fixture.locked });
            expect(previsPathChecksum(frames, fixture.locked)).toEqual(EXPECTED[fixture.name]);
            for (let index = 1; index < frames.length; index += 1) expect(frames[index].time).toBeGreaterThan(frames[index - 1].time);
        });
    }
});

describe("路径动画", () => {
    test("旧行为不变：步行 1.4m/s，1 秒出发，0 秒有等待帧", () => {
        const frames = buildPrevisMotionPathKeyframes({
            id: "w",
            base,
            path: {
                points: [
                    [0, 0, 0],
                    [2.8, 0, 0],
                ],
                speed: "walk",
                startDelay: 1,
                orientToPath: true,
            },
            shotDuration: 5,
            locked: true,
        });
        expect(frames.map((frame) => [frame.id, frame.time])).toEqual([
            ["w-path-hold", 0],
            ["w-path-1", 1],
            ["w-path-2", 3],
        ]);
        expect(frames[2].transform.rotation[1]).toBeCloseTo(Math.PI / 2, 6);
    });

    test("镜头结束才出发时只写一帧原地等待", () => {
        const frames = buildPrevisMotionPathKeyframes({
            id: "w",
            base,
            path: {
                points: [
                    [0, 0, 0],
                    [1, 0, 0],
                ],
                speed: "walk",
                startDelay: 5,
                orientToPath: false,
            },
            shotDuration: 5,
            locked: true,
        });
        expect(frames.map((frame) => frame.id)).toEqual(["w-path-hold"]);
    });

    test("演员路径高度写进 lift，位置贴地；人偶悬空且不迈步，机位跟拍按真实高度", () => {
        const actor = createPrevisActor("飞人", [0, 0, 0]);
        const flying = applyPrevisMotionPath(
            actor,
            {
                points: [
                    [0, 0, 0],
                    [5, 3, 0],
                    [10, 3, 0],
                ],
                speed: "walk",
                metersPerSecond: 2.5,
                startDelay: 0,
                orientToPath: true,
            },
            6,
            true,
        );
        expect(flying.keyframes.every((frame) => frame.transform.position[1] === 0)).toBe(true);
        const mid = flying.keyframes.find((frame) => frame.transform.position[0] === 10)!;
        expect(mid.lift).toBe(3);
        const time = 3;
        expect(interpolatePrevisKeyframeLift(flying.keyframes, time)).toBeGreaterThan(2.5);
        const pose = evaluatePrevisActorPose(flying, time);
        expect(pose.worldLift).toBeCloseTo(interpolatePrevisKeyframeLift(flying.keyframes, time), 6);
        expect(pose.locomotion).toBe("still");
        expect(resolvePrevisSubjectState(flying, time).root[1]).toBeCloseTo(pose.worldLift, 6);
    });

    test("摄影机与道具的高度直接写进位置 Y", () => {
        const camera = { id: "cam", transform: previsIdentityTransform([0, 2, 0]), keyframes: [] as PrevisKeyframe[] };
        const updated = applyPrevisMotionPath(
            camera,
            {
                points: [
                    [0, 2, 0],
                    [0, 10, -20],
                ],
                speed: "walk",
                metersPerSecond: 10,
                startDelay: 0,
                orientToPath: false,
            },
            5,
            false,
        );
        expect(interpolatePrevisTransform(camera.transform, updated.keyframes, 5).position).toEqual([0, 10, -20]);
        expect(updated.keyframes.some((frame) => frame.lift)).toBe(false);
    });

    test("用时优先于速度；每段倍率改变分配；停留插入原地帧；镜头放不下时等比压缩", () => {
        const byDuration = planPrevisMotionPath(
            {
                points: [
                    [0, 0, 0],
                    [10, 0, 0],
                ],
                speed: "run",
                startDelay: 0,
                orientToPath: false,
                duration: 4,
            },
            10,
        );
        expect(byDuration.travel).toBeCloseTo(4, 6);
        const segmented = planPrevisMotionPath(
            {
                points: [
                    [0, 0, 0],
                    [2, 0, 0],
                    [4, 0, 0],
                ],
                speed: "walk",
                metersPerSecond: 1,
                startDelay: 0,
                orientToPath: false,
                speeds: [1, 2],
            },
            10,
        );
        expect(segmented.edgeTimes).toEqual([2, 1]);
        const held = planPrevisMotionPath(
            {
                points: [
                    [0, 0, 0],
                    [2, 0, 0],
                    [4, 0, 0],
                ],
                speed: "walk",
                metersPerSecond: 1,
                startDelay: 0,
                orientToPath: false,
                holds: [0, 1.5, 9],
            },
            10,
        );
        expect(held.end).toBeCloseTo(5.5, 6);
        const compressed = planPrevisMotionPath(
            {
                points: [
                    [0, 0, 0],
                    [30, 0, 0],
                ],
                speed: "walk",
                startDelay: 1,
                orientToPath: false,
            },
            5,
        );
        expect(compressed.compressed).toBe(true);
        expect(compressed.end).toBeCloseTo(5, 6);
    });

    test("运动规律：加速前慢后快、减速前快后慢、缓入缓出两头慢", () => {
        expect(previsPathEase("ease_in", 0.5)).toBeCloseTo(0.25, 6);
        expect(previsPathEase("ease_out", 0.5)).toBeCloseTo(0.75, 6);
        expect(previsPathEase("smooth", 0.5)).toBeCloseTo(0.5, 6);
        expect(previsPathEase("smooth", 0.1)).toBeLessThan(0.1);
        const frames = buildPrevisMotionPathKeyframes({
            id: "a",
            base,
            path: {
                points: [
                    [0, 0, 0],
                    [10, 0, 0],
                ],
                speed: "walk",
                metersPerSecond: 1,
                startDelay: 0,
                orientToPath: false,
                easing: "ease_in",
            },
            shotDuration: 20,
            locked: false,
        });
        const at = (time: number) => interpolatePrevisTransform(base, frames, time).position[0];
        expect(at(5)).toBeCloseTo(2.5, 1);
        expect(at(10)).toBeCloseTo(10, 6);
    });

    test("途经点插入、删除保持速度倍率与停留对齐；画笔笔迹去抖并限制点数", () => {
        const path: PrevisMotionPath = {
            points: [
                [0, 0, 0],
                [4, 0, 0],
            ],
            speed: "walk",
            startDelay: 0,
            orientToPath: true,
            speeds: [2],
            holds: [1, 0],
        };
        const inserted = insertPrevisPathPoint(path, 0);
        expect(inserted.points[1]).toEqual([2, 0, 0]);
        expect(inserted.speeds).toEqual([2, 2]);
        expect(inserted.holds).toEqual([1, 0, 0]);
        expect(removePrevisPathPoint(inserted, 1)).toEqual({ ...path, speeds: [2], holds: [1, 0] });
        expect(removePrevisPathPoint(path, 0)).toBe(path);
        const stroke: PrevisVec3[] = Array.from({ length: 400 }, (_, index) => [index * 0.05, 0, Math.sin(index / 12) * 2 + (index % 2) * 0.01]);
        const points = previsPathPointsFromStroke(stroke);
        expect(points.length).toBeLessThanOrEqual(24);
        expect(points[0]).toEqual(stroke[0]);
        expect(points.at(-1)).toEqual(stroke.at(-1));
        expect(
            normalizePrevisMotionPath(
                {
                    ...path,
                    points: [
                        [0, -2, 0],
                        [1, 3, 0],
                    ],
                },
                true,
            ).points,
        ).toEqual([
            [0, 0, 0],
            [1, 3, 0],
        ]);
    });
});

describe("预演路径与时间轴精调", () => {
    const curved: PrevisMotionPath = {
        points: [
            [0, 0, 0],
            [8, 0, 0],
        ],
        speed: "walk",
        duration: 4,
        startDelay: 0,
        orientToPath: false,
        bezierHandles: [{ out: [0, 4, 0] }, { in: [0, 4, 0] }],
    };

    test("贝塞尔路径插点保形，并按弧长重分配时间", () => {
        const divided = insertPrevisPathPoint(curved, 0);
        expect(divided.points[1]).toEqual([4, 3, 0]);
        for (const t of [0, 0.12, 0.33, 0.5, 0.68, 0.88, 1]) {
            const [segment, progress] = t < 0.5 ? [0, t * 2] : [1, t * 2 - 1];
            const old = samplePrevisBezierSegment(curved, 0, t);
            samplePrevisBezierSegment(divided, segment, progress).forEach((n, i) => expect(n).toBeCloseTo(old[i], 6));
        }
        const frames = buildPrevisMotionPathKeyframes({ id: "cam", base, path: curved, shotDuration: 5, locked: false });
        const times = frames.slice(1).map((item, i) => item.time - frames[i].time);
        expect(new Set(times.map((x) => x.toFixed(3))).size).toBeGreaterThan(1);
        const xyz = (time: number) => interpolatePrevisTransform(base, frames, time).position;
        expect(xyz(2)).toEqual([4, 3, 0]);
        expect(xyz(1)[0]).toBeCloseTo(8 - xyz(3)[0], 2);
    });
    test("时间曲线拒绝回退与越界，掌镜、变换、骨骼沿同一时间函数采样", () => {
        const curve: PrevisTimeBezier = [0.5, 0, 1, 0.5];
        expect(validPrevisTimeBezier([0.8, 0.1, 0.2, 0.3])).toBe(false);
        expect(validPrevisTimeBezier([0.1, 0.9, 0.2, 0.3])).toBe(false);
        expect(validPrevisTimeBezier([0, 0, 1, NaN])).toBe(false);
        expect(validPrevisTimeBezier([0, 0, 1, 1])).toBe(true);
        expect(samplePrevisTimeBezier([0, 0, 1, 1], 0.4)).toBeCloseTo(0.4, 6);
        const progress = samplePrevisTimeBezier(curve, 0.5);
        expect(progress).toBeLessThan(0.5);
        const scene = createPrevisScene();
        const camera = scene.cameras[0];
        camera.keyframes = [
            { id: "left", time: 0, transform: base, target: [0, 0, -1] },
            { id: "right", time: 2, transform: previsIdentityTransform([4, 0, 0]), target: [4, 0, -1] },
        ];
        const target = { track: "camera" as const, cameraId: camera.id, keyframeId: "left" };
        expect(editPrevisSceneKeyframe(scene, target, { time: 2 })).toBe(scene);
        expect(editPrevisSceneKeyframe(scene, target, { timeBezier: [0.8, 0, 0.2, 1] })).toBe(scene);
        const changed = editPrevisSceneKeyframe(scene, target, { timeBezier: curve });
        const frames = changed.cameras[0].keyframes;
        expect(interpolatePrevisTransform(base, frames, 1).position[0]).toBeCloseTo(progress * 4, 5);
        expect(interpolatePrevisCameraTarget(frames, 1)?.[0]).toBeCloseTo(progress * 4, 5);
        expect(
            interpolatePrevisBoneRotation(
                [0, 0, 0, 1],
                [
                    { id: "left", time: 0, rotation: [0, 0, 0, 1], timeBezier: curve },
                    { id: "right", time: 2, rotation: [0, 1, 0, 0] },
                ],
                1,
            )[1],
        ).toBeCloseTo(Math.sin((progress * Math.PI) / 2), 5);
        const reset = setPrevisSceneKeyframeEasing(changed, target, "linear");
        expect(reset.cameras[0].keyframes[0].timeBezier).toBeUndefined();
        expect(camera.keyframes[0].timeBezier).toBeUndefined();
        const retimed = editPrevisSceneKeyframe(changed, target, { time: 3 });
        expect(retimed.cameras[0].keyframes.map((k) => k.id)).toEqual(["right", "left"]);
    });
    test("手工帧接管同一时刻，重画、改时和清除路径都保留手工数据", () => {
        const original = { id: "c", transform: base, keyframes: [{ id: "manual", time: 0, transform: previsIdentityTransform([1, 2, 0]), target: [0, 1, 0] as PrevisVec3 }] };
        const changed = applyPrevisMotionPath(original, curved, 5, false);
        expect(changed.keyframes.filter((key) => key.time === 0)).toEqual(original.keyframes);
        expect(clearPrevisMotionPath(changed).keyframes).toEqual(original.keyframes);
        const second = applyPrevisMotionPath(changed, { ...curved, startDelay: 1 }, 6, false);
        expect(second.keyframes.filter((key) => key.time === 0)).toEqual(original.keyframes);
        expect(second.keyframes.at(-1)?.time).toBeCloseTo(5, 3);
        expect(clearPrevisMotionPath(second).keyframes).toEqual(original.keyframes);
    });
    test("片段改时不倒换动作优先级，不改变原始 GLB 动画时长，移除只停用当前片段", () => {
        const scene = createPrevisScene();
        const actor = scene.objects[0];
        actor.motions = [
            { id: "base", motion: "idle", start: 0, duration: 1 },
            { id: "top", motion: "wave", start: 2, duration: 1 },
        ];
        actor.motionClips = [{ id: "glb", sourceAnimation: "Walk", name: "行走", duration: 3, start: 1, playbackRate: 1, loop: false }];
        actor.activeMotionClipId = "glb";
        const motion = { kind: "motion" as const, objectId: actor.id, motionId: "base" };
        const model = { kind: "model" as const, objectId: actor.id, clipId: "glb" };
        const timed = editPrevisClipTiming(scene, motion, { start: 2.25, duration: 2 }, 5);
        expect(timed.objects[0].motions?.map((item) => item.id)).toEqual(["base", "top"]);
        expect(timed.objects[0].motions?.[0].duration).toBe(2);
        expect(editPrevisClipTiming(timed, motion, { start: 2, duration: 0 }, 5)).toBe(timed);
        expect(editPrevisClipTiming(timed, model, { start: 3, playbackRate: 9 }, 5)).toBe(timed);
        const faster = editPrevisClipTiming(timed, model, { start: 1.25, playbackRate: 2 }, 5);
        expect(faster.objects[0].motionClips?.[0]).toMatchObject({ start: 1.25, duration: 3, playbackRate: 2, sourceAnimation: "Walk" });
        const stopped = editPrevisClipTiming(faster, model, null, 5);
        expect(stopped.objects[0].activeMotionClipId).toBeUndefined();
        expect(stopped.objects[0].motionClips).toBe(faster.objects[0].motionClips);
        expect(editPrevisClipTiming(stopped, model, { start: 2 }, 5)).toBe(stopped);
        expect(actor.activeMotionClipId).toBe("glb");
        expect(actor.motions[0].duration).toBe(1);
    });
    test("机位段不能越过镜头，光学帧改时不能覆盖已有帧", () => {
        const scene = createPrevisScene();
        const camera = scene.cameras[0];
        camera.moves = [
            { id: "a", technique: "push_in", start: 0, duration: 1 },
            { id: "b", technique: "pan_left", start: 2, duration: 1 },
        ];
        const move = { kind: "move" as const, cameraId: camera.id, moveId: "a" };
        expect(editPrevisClipTiming(scene, move, { start: 4.01 }, 5)).toBe(scene);
        const next = editPrevisClipTiming(scene, move, { start: 3, duration: 1.25 }, 5);
        expect(next.cameras[0].moves?.map((m) => m.id)).toEqual(["b", "a"]);
        camera.lensKeys = [
            { time: 1, aperture: 2.8, focusDistance: 3, focalLength: 50 },
            { time: 2, aperture: 4, focusDistance: 5, focalLength: 75 },
        ];
        const lens = { kind: "lens" as const, cameraId: camera.id, time: 1 };
        expect(editPrevisClipTiming(scene, lens, { start: 2.0001 }, 5)).toBe(scene);
        const changed = editPrevisClipTiming(scene, lens, { start: 4 }, 5);
        expect(changed.cameras[0].lensKeys?.map((k) => [k.time, k.focalLength])).toEqual([
            [2, 75],
            [4, 50],
        ]);
        expect(readPrevisClipTiming(lens, changed.cameras[0], scene.objects)).toBeUndefined();
    });
    test("掌镜减帧保留原时间与折点，平滑保留首尾构图", () => {
        const scene = createPrevisScene();
        const shot = { ...scene.shots[0], duration: 121 / 24 };
        const poses = [0, 1, 2, 3, 2, 1].map((x) => ({ transform: previsIdentityTransform([x, 1, 0]), target: [x, 1, -1] as PrevisVec3 }));
        const simple = createPrevisPilotCamera(scene.cameras[0], shot, poses, { simplify: true });
        expect(simple.keyframes.map((key) => key.time)).toEqual([0, 3, 5]);
        const smooth = createPrevisPilotCamera(scene.cameras[0], shot, poses, { smooth: true });
        expect(smooth.keyframes[0].target).toEqual(poses[0].target);
        expect(smooth.keyframes.at(-1)?.target).toEqual(poses.at(-1)?.target);
        expect(smooth.keyframes[3].transform.position[0]).toBeLessThan(3);
        expect(poses[3].transform.position[0]).toBe(3);
    });
});
