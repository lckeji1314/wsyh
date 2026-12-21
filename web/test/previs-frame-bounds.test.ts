import { describe, expect, test } from "bun:test";
import type { PrevisVec3 } from "@/types/previs";
import { PerspectiveCamera, Vector3 } from "three";

import { PREVIS_INITIAL_FRAME_PADDING, PREVIS_MIN_ORBIT_DISTANCE, resolvePrevisFrameBounds, resolvePrevisObjectBox, resolvePrevisZoomMinDistance } from "@/lib/canvas/previs/previs-frame-bounds";
import { createPrevisActor, createPrevisModel, createPrevisObject } from "@/lib/canvas/previs/previs-scene";

describe("previs frame bounds", () => {
    test("treats actors as body volumes instead of origin points", () => {
        const box = resolvePrevisObjectBox(createPrevisActor("A", [0, 0, 0]));
        expect(box.max.y).toBeGreaterThan(1.5);
        expect(box.max.x - box.min.x).toBeGreaterThan(0.5);
    });

    test("keeps the orbit camera outside an actor that contains the target", () => {
        const actor = createPrevisActor("A", [0, 0, 0]);
        const target = new Vector3(0, 1, 0);
        const minDistance = resolvePrevisZoomMinDistance([actor], target);
        const box = resolvePrevisObjectBox(actor);
        // Any camera position at minDistance from the target lies outside the actor volume.
        const corner = new Vector3(Math.max(-box.min.x, box.max.x), Math.max(target.y - box.min.y, box.max.y - target.y), Math.max(-box.min.z, box.max.z));
        expect(minDistance).toBeGreaterThan(corner.length());
    });

    test("does not restrict zoom when the target is away from every object", () => {
        const actor = createPrevisActor("A", [0, 0, 0]);
        expect(resolvePrevisZoomMinDistance([actor], new Vector3(10, 1, 10))).toBe(PREVIS_MIN_ORBIT_DISTANCE);
    });

    test("厘米级素材的观察距离随尺寸缩短，仍给近裁剪面留出空间", () => {
        const model = { ...createPrevisModel({ name: "草莓" }), modelSize: [0.042, 0.055, 0.042] as PrevisVec3 };
        const bounds = resolvePrevisFrameBounds([model])!;
        const distance = resolvePrevisZoomMinDistance([model], bounds.target);
        expect(distance).toBeLessThan(0.2);
        expect(distance).toBeGreaterThan(bounds.span.length() / 2 + 0.05);
    });

    test("长车、宽柜和大场景部件在横屏和竖屏斜视时，八个角都在画面内", () => {
        const sizes: PrevisVec3[] = [
            [2.154, 2.214, 5.042],
            [4.4905, 2.0199, 1.1699],
            [60.539, 8, 70.15],
        ];
        for (const modelSize of sizes) {
            const model = { ...createPrevisModel({ name: "模型" }), modelSize };
            model.transform.position = [20, 0, -7];
            for (const aspect of [16 / 9, 9 / 16]) {
                for (const direction of [new Vector3(0.55, 0.36, 0.9), new Vector3(-1, 0.1, 0.8)]) {
                    const bounds = resolvePrevisFrameBounds([model], undefined, aspect, 50, direction)!;
                    const distance = Math.max(resolvePrevisZoomMinDistance([model], bounds.target), bounds.fitDistance * PREVIS_INITIAL_FRAME_PADDING);
                    const camera = new PerspectiveCamera(50, aspect, 0.05, 500);
                    camera.position.copy(bounds.target).addScaledVector(direction.normalize(), distance);
                    camera.lookAt(bounds.target);
                    camera.updateMatrixWorld();
                    for (const x of [bounds.min.x, bounds.max.x]) {
                        for (const y of [bounds.min.y, bounds.max.y]) {
                            for (const z of [bounds.min.z, bounds.max.z]) {
                                const projected = new Vector3(x, y, z).project(camera);
                                expect(Math.max(Math.abs(projected.x), Math.abs(projected.y), Math.abs(projected.z))).toBeLessThan(1);
                            }
                        }
                    }
                }
            }
        }
    });

    test("ignores hidden objects and ground planes", () => {
        const hidden = { ...createPrevisActor("A", [0, 0, 0]), visible: false };
        const plane = createPrevisObject("plane", "floor", [0, 1, 0]);
        expect(resolvePrevisZoomMinDistance([hidden, plane], new Vector3(0, 1, 0))).toBe(PREVIS_MIN_ORBIT_DISTANCE);
        expect(resolvePrevisFrameBounds([hidden])).toBeNull();
    });

    test("fits every visible actor and needs more distance in portrait viewports", () => {
        const actors = [createPrevisActor("A", [0, 0, 0]), createPrevisActor("B", [1.8, 0, -0.8])];
        const wide = resolvePrevisFrameBounds(actors, undefined, 16 / 9, 50);
        const tall = resolvePrevisFrameBounds(actors, undefined, 9 / 16, 50);
        expect(wide).not.toBeNull();
        expect(tall).not.toBeNull();
        expect(wide!.min.x).toBeLessThan(0);
        expect(wide!.max.x).toBeGreaterThan(1.8);
        expect(tall!.fitDistance).toBeGreaterThan(wide!.fitDistance);
    });
});
