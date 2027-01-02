import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PREVIS_ASPECT_RATIOS, previsHorizontalFov, previsVerticalFov, resolvePrevisDepthRange, resolvePrevisOutputSize, resolvePrevisSafeFrame, resolvePrevisShotFov } from "../src/lib/canvas/previs/previs-optics";
import { createPrevisActor, createPrevisCamera } from "../src/lib/canvas/previs/previs-scene";
import { evaluatePrevisCamera } from "../src/lib/canvas/previs/previs-camera-moves";
import { samplePrevisLens, editPrevisLensKey, resolvePrevisRenderLens } from "../src/lib/canvas/previs/previs-camera-focus";
import { Group, Bone } from "three";
import type { PrevisViewFraming } from "../src/lib/canvas/previs/previs-view-modes";
import { UAL_BONE } from "../src/lib/canvas/previs/previs-mannequin";
import { previsBlurScale } from "../src/lib/canvas/previs/previs-depth-of-field";

describe("摄影机光学轨与自动追焦", () => {
    test("物理传感器支持内接裁切与锁定单边，旧竖屏取景不变", () => {
        const sensor = { width: 36, height: 24 };
        const aspect = 9 / 16;
        const cropped = previsVerticalFov(35, aspect, sensor);
        expect(cropped).toBeCloseTo((2 * Math.atan(12 / 35) * 180) / Math.PI);
        expect(previsVerticalFov(35, aspect, { ...sensor, fit: "horizontal" })).toBeCloseTo(previsVerticalFov(35, aspect));
        expect(previsVerticalFov(35, 16 / 9, { ...sensor, fit: "vertical" })).toBeCloseTo(cropped);
        expect(previsVerticalFov(35, 16 / 9, sensor)).toBeLessThan(cropped);
        expect(previsVerticalFov(35, aspect, { width: -5, height: 0 })).toBeCloseTo(previsVerticalFov(35, aspect));
    });
    test("镜头光学帧支持按时标插入、逆序求值、覆盖单项与删除", () => {
        const camera = createPrevisCamera();
        camera.lensKeys = editPrevisLensKey(camera, 2, { focalLength: 85, aperture: 5.6, focusDistance: 8 });
        camera.lensKeys = editPrevisLensKey(camera, 0, { focalLength: 35, aperture: 2.8, focusDistance: 2 });
        expect(samplePrevisLens(camera, 5).focusDistance).toBe(8);
        expect(samplePrevisLens(camera, 1).focalLength).toBe(60);
        expect(samplePrevisLens(camera, 1).aperture).toBeCloseTo(4.2);
        expect(samplePrevisLens(camera, 1).focusDistance).toBe(5);
        camera.lensKeys = editPrevisLensKey(camera, 2, { focusDistance: 6 });
        expect(camera.lensKeys?.length).toBe(2);
        expect(evaluatePrevisCamera({ objects: [] }, camera, 1).focusDistance).toBe(4);
        expect(editPrevisLensKey(camera, Infinity, {})).toBe(camera.lensKeys);
        camera.lensKeys = editPrevisLensKey(camera, 2, "delete");
        expect(editPrevisLensKey(camera, 0, "delete")).toBeUndefined();
    });
    test("偏离轴线的目标用光轴深度对焦，锁占比不移动摄影机，遮到背面后使用手动焦面", () => {
        const subject = createPrevisActor("演员", [2, 0, 0]);
        const camera = createPrevisCamera();
        camera.transform.position = [0, 1, 6];
        camera.target = [0, 1, 0];
        camera.focusSubjectId = subject.id;
        camera.subjectHeightRatio = 0.7;
        camera.sensor = { width: 36, height: 24 };
        const measured = evaluatePrevisCamera({ objects: [subject] }, camera, 0);
        expect(measured.focusDistance).toBeCloseTo(6);
        expect(measured.projection?.heightRatio).toBeCloseTo(0.7);
        expect(measured.position).toEqual(camera.transform.position);
        expect(measured.tracking).toBe(true);
        subject.transform.position = [2, 0, 8];
        const behind = evaluatePrevisCamera({ objects: [subject] }, camera, 0);
        expect(behind.tracking).not.toBe(true);
        expect(behind.focusDistance).toBe(camera.focusDistance);
        expect(behind.focalLength).toBe(camera.focalLength);
    });
    test("骨骼追焦读取当前手部的世界坐标，倒拖不保留上一帧偏移", () => {
        const actor = createPrevisActor();
        const camera = createPrevisCamera();
        camera.focusSubjectId = actor.id;
        camera.focusAnchor = "rightHand";
        const scene = { cameras: [camera], objects: [actor] };
        const world = new Group();
        const group = new Group();
        group.userData.previsObjectId = actor.id;
        const bone = new Bone();
        bone.name = UAL_BONE.rightHand;
        bone.position.set(0.2, 1.2, 1);
        group.position.set(0, 0, 2);
        group.add(bone);
        world.add(group);
        const frame: PrevisViewFraming = {
            cameraId: camera.id,
            position: [0, 1, 8],
            target: [0, 1, 0],
            up: [0, 1, 0],
            fov: 50,
            near: 0.05,
            far: 500,
            lens: { focalLength: 35, focusDistance: 8, gateWidth: 36, aperture: 2.8, depthOfField: true, tracking: true },
        };
        expect(resolvePrevisRenderLens(frame, scene, world, 1)?.focusDistance).toBeCloseTo(5);
        bone.position.z = 2;
        expect(resolvePrevisRenderLens(frame, scene, world, 1)?.focusDistance).toBeCloseTo(4);
        bone.position.z = 1;
        expect(resolvePrevisRenderLens(frame, scene, world, 1)?.focusDistance).toBeCloseTo(5);
        group.visible = false;
        expect(resolvePrevisRenderLens(frame, scene, world, 1)).toBe(frame.lens);
    });
    test("局部焦点跟随主体旋转、缩放，隐藏区间应退出追焦", () => {
        const subject = createPrevisActor();
        subject.transform.rotation[1] = Math.PI / 2;
        subject.transform.scale = [2, 1, 1];
        subject.visibleRange = { start: 1, end: 2 };
        const camera = createPrevisCamera();
        camera.transform.position = [0, 1, 6];
        camera.target = [0, 1, 0];
        camera.focusSubjectId = subject.id;
        camera.focusAnchor = "custom";
        camera.focusOffset = [1, 1, 0];
        expect(evaluatePrevisCamera({ objects: [subject] }, camera, 0).tracking).not.toBe(true);
        expect(evaluatePrevisCamera({ objects: [subject] }, camera, 1).focusDistance).toBeCloseTo(8);
        expect(evaluatePrevisCamera({ objects: [subject] }, camera, 2).tracking).not.toBe(true);
    });
    test("弥散圈随光圈、焦距与有效画幅缩放，过近焦平面无效时关闭效果", () => {
        const lens = { depthOfField: true, focusDistance: 3, aperture: 2, focalLength: 50, gateWidth: 36 };
        const scale = previsBlurScale(lens, 1280);
        expect(scale).toBeGreaterThan(0);
        expect(previsBlurScale({ ...lens, aperture: 4 }, 1280)).toBeCloseTo(scale * 0.5);
        expect(previsBlurScale({ ...lens, gateWidth: 18 }, 1280)).toBeCloseTo(scale * 2);
        expect(previsBlurScale(lens, 640)).toBeCloseTo(scale * 0.5);
        expect(previsBlurScale({ ...lens, focusDistance: 0.05 }, 1280)).toBe(0);
    });
});

describe("镜头光学与输出边界", () => {
    test("36mm 传感器、画幅和焦段共同决定取景，忽略陈旧 fov", () => {
        expect(previsHorizontalFov(18)).toBeCloseTo(90);
        expect(previsVerticalFov(18, 1)).toBeCloseTo(90);
        expect(resolvePrevisShotFov({ focalLength: 18, fov: 10 }, { aspectRatio: "16:9" })).toBeCloseTo(58.715507);
    });
    test("横竖画幅输出偶数尺寸，拒绝不可用的纹理尺寸", () => {
        expect(resolvePrevisOutputSize(9 / 16)).toEqual({ width: 720, height: 1280 });
        expect(resolvePrevisOutputSize(2.39)).toEqual({ width: 1280, height: 536 });
        for (const value of [NaN, Infinity, 0, -1, 8193]) expect(() => resolvePrevisOutputSize(1, value)).toThrow();
    });
    test("宽与窄容器均以内接框表达镜头画幅", () => {
        expect(resolvePrevisSafeFrame({ width: 1000, height: 800 }, 9 / 16)).toEqual({ width: 450, height: 800, left: 275, top: 0 });
        const frame = resolvePrevisSafeFrame({ width: 300, height: 800 }, 16 / 9);
        expect(frame.width).toBe(300);
        expect(frame.height).toBeCloseTo(168.75);
        expect(frame.top).toBeCloseTo((800 - 168.75) / 2);
    });
    test("整段镜头共用范围，并给场景距离留余量", () => {
        expect(
            resolvePrevisDepthRange({
                cameraPositions: [
                    [0, 0, 0],
                    [0, 0, 2],
                ],
                objectPositions: [[0, 0, 10]],
            }),
        ).toEqual({ near: 6.5, far: 13 });
    });
    test("超过远端上限的对象不会反转 near/far", () => {
        expect(resolvePrevisDepthRange({ cameraPositions: [[0, 0, 0]], objectPositions: [[1000, 0, 0]], maxFar: 80 })).toEqual({ near: 78, far: 80 });
        expect(resolvePrevisDepthRange({ cameraPositions: [], objectPositions: [], maxFar: 10 })).toEqual({ near: 0, far: 10 });
        expect(() => resolvePrevisDepthRange({ cameraPositions: [], objectPositions: [], maxFar: NaN })).toThrow();
    });
});

describe("画幅与后端一致", () => {
    test("Agent 可写的画幅与前端画幅选项同序", () => {
        const source = readFileSync(join(import.meta.dir, "../../backend/internal/app/cloud_agent_previs_mutation.go"), "utf8");
        const backend = /var cloudAgentPrevisAspectRatios = \[\]string\{([^}]*)\}/
            .exec(source)?.[1]
            .match(/"([^"]+)"/g)
            ?.map((item) => item.slice(1, -1));
        expect(backend).toEqual(PREVIS_ASPECT_RATIOS.map((item) => item.value));
    });
});
