import { describe, expect, test } from "bun:test";
import { Bone, Euler, Group, Scene, Vector3 } from "three";
import { arrangePrevisDialogue, bindPrevisProps, createPrevisVisibility, duplicatePrevisGroup, evaluatePrevisBindings, removePrevisObjectWithBindings, resolvePrevisBoundDrag, unbindPrevisProps } from "../src/lib/canvas/previs/previs-object-bindings";

import { advancePrevisPlayhead, applyPrevisTransformDelta, previsTransformDelta, resolvePrevisCameraAlignment, resolvePrevisKeyframeRecord, resolvePrevisObjectTransformEdit, snapPrevisTime } from "../src/lib/canvas/previs/previs-animation-semantics";
import { createPrevisObject, createPrevisScene, createPrevisActor, createPrevisCamera, previsTransformPathLength, finitePrevisTransformKeyframes, interpolatePrevisTransform } from "../src/lib/canvas/previs/previs-scene";
import { continuePrevisScene, createDramaCoverage } from "../src/lib/canvas/previs/previs-shot-tools";
import type { PrevisKeyframe, PrevisTransform } from "../src/types/previs";

function transform(position: [number, number, number], rotation: [number, number, number] = [0, 0, 0], scale: [number, number, number] = [1, 1, 1]): PrevisTransform {
    return { position, rotation, scale };
}

function keyframe(id: string, time: number, value: PrevisTransform): PrevisKeyframe {
    return { id, time, transform: value };
}

describe("snapPrevisTime", () => {
    test("按帧率吸附并夹到非负", () => {
        expect(snapPrevisTime(1.031, 24)).toBeCloseTo(1.0416666, 6);
        expect(snapPrevisTime(-0.4, 24)).toBe(0);
        expect(snapPrevisTime(1.031, 0)).toBeCloseTo(1.0416666, 6);
    });
});

describe("摄影机对齐当前视图", () => {
    test("无关键帧时更新基础 transform", () => {
        const camera = createPrevisCamera();
        const aligned = transform([9, 3, 2]);
        const next = resolvePrevisCameraAlignment(camera, aligned, 1);
        expect(next.transform).toEqual(aligned);
        expect(next.keyframes).toEqual([]);
    });

    test("已有轨迹时写当前时间关键帧，CAM 立即显示对齐结果且不丢其他帧", () => {
        const camera = {
            ...createPrevisCamera(),
            keyframes: [keyframe("start", 0, transform([0, 0, 0])), keyframe("end", 2, transform([10, 0, 0]))],
        };
        const aligned = transform([4, 5, 6]);
        const next = resolvePrevisCameraAlignment(camera, aligned, 1);
        expect(next.transform).toBe(camera.transform);
        expect(next.keyframes).toHaveLength(3);
        expect(interpolatePrevisTransform(next.transform, next.keyframes, 1)).toEqual(aligned);
        expect(next.keyframes.find((item) => item.id === "start")).toEqual(camera.keyframes[0]);
        expect(next.keyframes.find((item) => item.id === "end")).toEqual(camera.keyframes[1]);
    });
});

describe("播放头循环推进", () => {
    test("跨越镜头末尾时保留余量", () => {
        expect(advancePrevisPlayhead(1.9, 0.3, 2)).toBeCloseTo(0.2, 8);
    });

    test("非法播放头、增量和时长安全回落", () => {
        expect(advancePrevisPlayhead(Number.NaN, 0.5, 2)).toBe(0.5);
        expect(advancePrevisPlayhead(1, Number.NaN, 2)).toBe(1);
        expect(advancePrevisPlayhead(1, 1, 0)).toBe(0);
    });
});

describe("Transform 轨迹统计", () => {
    test("按时间顺序累计空间路径，不把输入数组顺序当成路径顺序", () => {
        const keys = [keyframe("end", 2, transform([3, 4, 0])), keyframe("start", 0, transform([0, 0, 0])), keyframe("middle", 1, transform([0, 4, 0]))];
        expect(previsTransformPathLength(keys)).toBe(7);
        expect(keys.map((key) => key.id)).toEqual(["end", "start", "middle"]);
    });

    test("忽略含非法坐标的段，避免 NaN 污染轨迹显示判断", () => {
        const keys = [keyframe("valid", 0, transform([0, 0, 0])), keyframe("invalid", 1, transform([Number.NaN, 2, 0])), keyframe("valid-again", 2, transform([3, 4, 0]))];
        expect(previsTransformPathLength(keys)).toBe(0);
    });

    test("轨迹渲染过滤非法时间与坐标，不把 NaN/Infinity 传给 Three", () => {
        const keys = [keyframe("start", 0, transform([0, 0, 0])), keyframe("bad-time", Number.NaN, transform([1, 0, 0])), keyframe("bad-position", 1, transform([Number.POSITIVE_INFINITY, 0, 0])), keyframe("end", 2, transform([2, 0, 0]))];
        const renderable = finitePrevisTransformKeyframes(keys);
        expect(renderable.map((item) => item.id)).toEqual(["start", "end"]);
        expect(renderable.flatMap((item) => [item.time, ...item.transform.position]).every(Number.isFinite)).toBe(true);
    });
});

describe("resolvePrevisObjectTransformEdit：Auto Key 打开", () => {
    test("只在吸附播放头写单个关键帧，base 与其他关键帧不变", () => {
        const base = transform([0, 0, 0]);
        const keyframes = [keyframe("k0", 0, transform([0, 0, 0])), keyframe("k2", 2, transform([4, 0, 0]))];
        const edit = resolvePrevisObjectTransformEdit({ base, keyframes, rendered: transform([2, 0, 0]), edited: transform([2, 5, 0]), autoKey: true, time: 1 });
        expect(edit.transform).toEqual(base);
        expect(edit.keyframes).toHaveLength(3);
        expect(edit.keyframes.find((item) => item.time === 1)?.transform.position).toEqual([2, 5, 0]);
        expect(edit.keyframes.find((item) => item.id === "k0")?.transform.position).toEqual([0, 0, 0]);
        expect(edit.keyframes.find((item) => item.id === "k2")?.transform.position).toEqual([4, 0, 0]);
    });

    test("同一时间重复编辑复用同一关键帧而不是新增", () => {
        const edit = resolvePrevisObjectTransformEdit({ base: transform([0, 0, 0]), keyframes: [keyframe("k1", 1, transform([1, 0, 0]))], rendered: transform([1, 0, 0]), edited: transform([9, 0, 0]), autoKey: true, time: 1 });
        expect(edit.keyframes).toHaveLength(1);
        expect(edit.keyframes[0].transform.position).toEqual([9, 0, 0]);
    });
});

describe("resolvePrevisObjectTransformEdit：Auto Key 关闭", () => {
    test("无关键帧时直接改写 base，保留用户输入的精确数值", () => {
        const edited = transform([1.5, 2.25, -3], [0.1, 0.2, 0.3], [2, 2, 2]);
        const edit = resolvePrevisObjectTransformEdit({ base: transform([0, 0, 0]), keyframes: [], rendered: transform([0, 0, 0]), edited, autoKey: false, time: 0.5 });
        expect(edit.transform).toEqual(edited);
        expect(edit.keyframes).toEqual([]);
    });

    test("有关键帧时把增量整体搬到 base 和所有关键帧，编辑立即可见", () => {
        const base = transform([0, 0, 0]);
        const keyframes = [keyframe("k0", 0, transform([0, 0, 0])), keyframe("k2", 2, transform([4, 0, 0]))];
        const rendered = interpolatePrevisTransform(base, keyframes, 1);
        expect(rendered.position).toEqual([2, 0, 0]);
        const edit = resolvePrevisObjectTransformEdit({ base, keyframes, rendered, edited: transform([2, 3, 0]), autoKey: false, time: 1 });
        expect(edit.keyframes).toHaveLength(2);
        expect(edit.transform.position).toEqual([0, 3, 0]);
        expect(edit.keyframes[0].transform.position).toEqual([0, 3, 0]);
        expect(edit.keyframes[1].transform.position).toEqual([4, 3, 0]);
        // 编辑后在同一时间点的渲染值等于用户所见的编辑值。
        expect(interpolatePrevisTransform(edit.transform, edit.keyframes, 1).position).toEqual([2, 3, 0]);
    });
});

describe("未被编辑场景的兼容性", () => {
    test("单关键帧场景在编辑前后都由该关键帧决定渲染", () => {
        const base = transform([0, 0, 0]);
        const keyframes = [keyframe("only", 1, transform([7, 0, 0]))];
        expect(interpolatePrevisTransform(base, keyframes, 0).position).toEqual([7, 0, 0]);
        expect(interpolatePrevisTransform(base, keyframes, 5).position).toEqual([7, 0, 0]);
        const edit = resolvePrevisObjectTransformEdit({ base, keyframes, rendered: transform([7, 0, 0]), edited: transform([7, 2, 0]), autoKey: false, time: 3 });
        expect(edit.keyframes).toHaveLength(1);
        expect(interpolatePrevisTransform(edit.transform, edit.keyframes, 3).position).toEqual([7, 2, 0]);
    });

    test("零增量编辑不改变任何已有关键帧的渲染结果", () => {
        const base = transform([1, 1, 1], [0, 0.3, 0], [2, 2, 2]);
        const keyframes = [keyframe("a", 0, transform([0, 0, 0])), keyframe("b", 4, transform([8, 2, 0]))];
        const rendered = interpolatePrevisTransform(base, keyframes, 2);
        const edit = resolvePrevisObjectTransformEdit({ base, keyframes, rendered, edited: rendered, autoKey: false, time: 2 });
        [0, 1, 2, 3, 4].forEach((time) => {
            const before = interpolatePrevisTransform(base, keyframes, time);
            const after = interpolatePrevisTransform(edit.transform, edit.keyframes, time);
            after.position.forEach((value, index) => expect(value).toBeCloseTo(before.position[index], 10));
            after.scale.forEach((value, index) => expect(value).toBeCloseTo(before.scale[index], 10));
        });
    });
});

describe("缩放增量的零值与比例行为", () => {
    test("源缩放为 0 时用绝对偏移，不产生 Infinity 或 NaN", () => {
        const delta = previsTransformDelta(transform([0, 0, 0], [0, 0, 0], [0, 0, 0]), transform([0, 0, 0], [0, 0, 0], [3, 0, 1.5]));
        expect(delta.scaleRatio).toEqual([1, 1, 1]);
        expect(delta.scaleOffset).toEqual([3, 0, 1.5]);
        const applied = applyPrevisTransformDelta(transform([0, 0, 0], [0, 0, 0], [0, 0, 0]), delta);
        applied.scale.forEach((value) => expect(Number.isFinite(value)).toBe(true));
        expect(applied.scale).toEqual([3, 0, 1.5]);
    });

    test("非零缩放走比例，等比套用到其他关键帧", () => {
        const delta = previsTransformDelta(transform([0, 0, 0], [0, 0, 0], [2, 2, 2]), transform([0, 0, 0], [0, 0, 0], [3, 3, 3]));
        expect(delta.scaleRatio).toEqual([1.5, 1.5, 1.5]);
        expect(applyPrevisTransformDelta(transform([0, 0, 0], [0, 0, 0], [4, 4, 4]), delta).scale).toEqual([6, 6, 6]);
    });

    test("旋转增量在整条路径上保持确定性（按朝向而非欧拉三元组断言）", () => {
        const delta = previsTransformDelta(transform([0, 0, 0], [0, 0, 0]), transform([0, 0, 0], [0, Math.PI / 2, 0]));
        const applied = applyPrevisTransformDelta(transform([0, 0, 0], [0, 0, 0]), delta);
        expect(applied.rotation[1]).toBeCloseTo(Math.PI / 2, 6);
        // 连续两次同一增量等价于 yaw π；欧拉 XYZ 的规范分支会写成 (π, 0, π)，因此比较朝向。
        const twice = applyPrevisTransformDelta(applied, delta);
        const forward = new Vector3(0, 0, 1).applyEuler(new Euler(...twice.rotation));
        expect(forward.x).toBeCloseTo(0, 6);
        expect(forward.z).toBeCloseTo(-1, 6);
    });
});

describe("raw playhead 与 snapped 目的时间的分工（#2 回归）", () => {
    // 24fps 下 1.02s 落在两个帧格之间：snapped = 1.0，raw = 1.02。
    const fps = 24;
    const rawTime = 1.02;
    const snappedTime = snapPrevisTime(rawTime, fps);
    const base = transform([0, 0, 0]);
    const keyframes = [keyframe("k0", 0, transform([0, 0, 0])), keyframe("k2", 2, transform([20, 0, 0]))];

    test("前置条件：raw 与 snapped 真的解算出不同的值", () => {
        expect(snappedTime).toBeCloseTo(1, 6);
        expect(interpolatePrevisTransform(base, keyframes, rawTime).position[0]).toBeCloseTo(10.2, 6);
        expect(interpolatePrevisTransform(base, keyframes, snappedTime).position[0]).toBeCloseTo(10, 6);
    });

    test("记录关键帧：取值用 raw，写入时间用 snapped", () => {
        const record = resolvePrevisKeyframeRecord({ base, keyframes, rawTime, snappedTime });
        expect(record.time).toBeCloseTo(1, 6);
        // 取错时间会写成 10（rendered-at-snapped），这里必须是 10.2（rendered-at-raw）。
        expect(record.transform.position[0]).toBeCloseTo(10.2, 6);
        const written = record.keyframes.find((item) => Math.abs(item.time - snappedTime) < 0.001);
        expect(written?.transform.position[0]).toBeCloseTo(10.2, 6);
    });

    test("AutoKey OFF 的增量起点必须是 rendered-at-raw，否则编辑后在 raw 处漂移", () => {
        const edited = transform([10.2, 4, 0]);
        const fromRaw = interpolatePrevisTransform(base, keyframes, rawTime);
        const correct = resolvePrevisObjectTransformEdit({ base, keyframes, rendered: fromRaw, edited, autoKey: false, time: snappedTime });
        const afterCorrect = interpolatePrevisTransform(correct.transform, correct.keyframes, rawTime);
        afterCorrect.position.forEach((value, index) => expect(value).toBeCloseTo(edited.position[index], 6));

        // 用 snapped 求起点是原缺陷：编辑后在 raw 处不等于用户所见的编辑值。
        const fromSnapped = interpolatePrevisTransform(base, keyframes, snappedTime);
        const drifted = resolvePrevisObjectTransformEdit({ base, keyframes, rendered: fromSnapped, edited, autoKey: false, time: snappedTime });
        const afterDrift = interpolatePrevisTransform(drifted.transform, drifted.keyframes, rawTime);
        expect(Math.abs(afterDrift.position[0] - edited.position[0])).toBeGreaterThan(0.1);
    });

    test("AutoKey ON 在 raw 与 snapped 之间时只写一个吸附帧", () => {
        const rendered = interpolatePrevisTransform(base, keyframes, rawTime);
        const edit = resolvePrevisObjectTransformEdit({ base, keyframes, rendered, edited: transform([10.2, 7, 0]), autoKey: true, time: snappedTime });
        expect(edit.keyframes).toHaveLength(3);
        const written = edit.keyframes.find((item) => Math.abs(item.time - snappedTime) < 0.001);
        expect(written?.transform.position[1]).toBeCloseTo(7, 6);
        expect(edit.keyframes.some((item) => Math.abs(item.time - rawTime) < 0.001)).toBe(false);
    });
});

describe("组合道具、演员挂点与出入画时间", () => {
    function fixture() {
        const world = new Scene();
        const actor = createPrevisActor("演员");
        const prop = createPrevisObject("box", "手机", [3, 1, 0]);
        const parent = new Group(),
            child = new Group(),
            hand = new Bone();
        parent.userData.previsObjectId = actor.id;
        child.userData.previsObjectId = prop.id;
        hand.name = "DEF-handR";
        hand.position.set(1, 1, 0);
        parent.add(hand);
        world.add(parent, child);
        return { actor, prop, world, parent, child, hand, scene: { ...createPrevisScene(), objects: [actor, prop] } };
    }

    test("挂到真实手部关节，原位、旋转、重复求值和解除时不跳变", () => {
        const { actor, prop, world, hand, child, scene } = fixture();
        const attached = bindPrevisProps(scene, world, actor.id, [prop.id], 0, "rightHand");
        expect(prop.binding).toBeUndefined();
        evaluatePrevisBindings(world, attached.objects, 0);
        expect(child.position.toArray()).toEqual([3, 1, 0]);
        hand.rotation.y = Math.PI / 2;
        for (const time of [1, 0, 2, 1]) {
            evaluatePrevisBindings(world, attached.objects, time);
            expect(child.position.x).toBeCloseTo(1);
            expect(child.position.z).toBeCloseTo(-2);
        }
        const released = unbindPrevisProps(attached, world, [prop.id], 1).objects[1];
        expect(released.binding).toBeUndefined();
        expect(released.transform.position).toEqual(child.position.toArray());
        expect(removePrevisObjectWithBindings(attached, actor.id, world, 1).objects).toEqual([released]);
    });

    test("移到挂点不改原始轨迹，显隐左闭右开，拖动写回原参考坐标", () => {
        const { actor, prop, world, child, scene } = fixture();
        prop.visibleRange = { start: 1, end: 2 };
        const next = bindPrevisProps(scene, world, actor.id, [prop.id], 0, "rightHand", true);
        for (const time of [2, 0, 1, 1.99]) {
            evaluatePrevisBindings(world, next.objects, time);
            expect(child.visible).toBe(time >= 1 && time < 2);
            expect(child.position.toArray()).toEqual([1, 1, 0]);
        }
        const [from, to] = resolvePrevisBoundDrag(world, next.objects, next.objects[1], transform([1, 1, 0]), transform([1.5, 1, 0]));
        expect(from.position).toEqual([3, 1, 0]);
        expect(to.position).toEqual([3.5, 1, 0]);
        evaluatePrevisBindings(world, next.objects, 2);
        evaluatePrevisBindings(world, [actor, { ...prop, visibleRange: undefined }], 2);
        expect(child.visible).toBe(true);
    });

    test("整组复制重新关联父对象并保留资产引用，禁止自绑定及层级循环", () => {
        const { actor, prop, world, scene } = fixture();
        prop.assetId = "shared-asset";
        expect(() => bindPrevisProps(scene, world, prop.id, [prop.id], 0)).toThrow();
        const group = bindPrevisProps(scene, world, actor.id, [prop.id], 0);
        const clone = duplicatePrevisGroup(group, actor.id);
        expect(clone.objects[3].binding?.parentId).toBe(clone.objects[2].id);
        expect(clone.objects[2].id).not.toBe(actor.id);
        expect(clone.objects[3].assetId).toBe("shared-asset");
        expect(() => bindPrevisProps(group, world, prop.id, [actor.id], 0)).toThrow();
    });

    test("对话演员按实际间距排位，保留主角站位与手工走位帧", () => {
        const { actor, scene } = fixture();
        const other = createPrevisActor("对手", [3, 0, 0]);
        other.keyframes = [keyframe("original", 0, other.transform)];
        const result = arrangePrevisDialogue({ ...scene, objects: [actor, other] }, [actor.id, other.id], 1, 1.8);
        expect(result.objects[0].transform.position).toEqual([0, 0, 0]);
        expect(result.objects[1].keyframes[0]).toEqual(other.keyframes[0]);
        const opponent = result.objects[1].keyframes[1].transform;
        expect(opponent.position[2]).toBeCloseTo(1.8);
        expect(Math.abs(opponent.rotation[1])).toBeCloseTo(Math.PI);
    });

    test("生效区间按父子交集及实际采样帧计算，不跨过左闭右开边界", () => {
        const { actor, prop, world, scene } = fixture();
        const linked = bindPrevisProps(scene, world, actor.id, [prop.id], 0);
        const child = linked.objects[1];
        actor.visibleRange = { start: 1, end: 3 };
        child.visibleRange = { start: 2, end: 4 };
        const query = createPrevisVisibility(linked.objects);
        expect(query.interval(child)).toEqual({ start: 2, end: 3 });
        for (const fps of [12, 24, 25, 30]) {
            expect(query.frames(child, { duration: 5, fps })).toEqual({ start: 2 * fps, end: 3 * fps });
            for (const t of [0, 2, 3, 2.5, 1.9]) expect(query.at(child, t)).toBe(t >= 2 && t < 3);
            expect(query.frames(child, { duration: 2, fps })).toBeNull();
        }
        const shot = { duration: 2.2, fps: 24 };
        expect(query.frames(child, shot)).toEqual({ start: 48, end: 53 });
        expect(query.frames({ ...child, visibleRange: { start: 2.01, end: 2.02 } }, shot)).toBeNull();
        expect(query.interval({ ...child, visibleRange: { start: 3, end: 4 } })).toBeNull();
        expect(query.frames({ ...child, visible: false }, shot)).toBeNull();
        const fraction = { ...child, visibleRange: { start: 50 / 24, end: 51 / 24 } };
        expect(query.frames(fraction, shot)).toEqual({ start: 50, end: 51 });
        const hiddenParent = createPrevisVisibility([child, { ...actor, visible: false }]);
        expect(hiddenParent.at(child, 2.5)).toBe(false);
        expect(hiddenParent.interval(child)).toBeNull();
        expect(hiddenParent.frames(child, shot)).toBeNull();
    });

    test("父级缺失或循环绑定时，查询和视口都隐藏子对象", () => {
        const { actor, prop, world, child, scene } = fixture();
        const linked = bindPrevisProps(scene, world, actor.id, [prop.id], 0);
        const object = linked.objects[1];
        for (const objects of [[object], [object, { ...actor, binding: { ...object.binding!, parentId: object.id } }]]) {
            const query = createPrevisVisibility(objects);
            expect(query.at(object, 0)).toBe(false);
            expect(query.frames(object, { duration: 5, fps: 24 })).toBeNull();
            evaluatePrevisBindings(world, objects, 0);
            expect(child.visible).toBe(false);
        }
    });

    test("演员末帧隐藏只限制组合的实际显隐，重显后挂件保持自己的开关", () => {
        for (const bone of [undefined, "rightHand"] as const) {
            const { actor, prop, world, parent, child, scene } = fixture();
            actor.visibleRange = { start: 0, end: 2 };
            prop.visibleRange = { start: 2, end: 5 };
            const linked = bindPrevisProps(scene, world, actor.id, [prop.id], 0, bone);
            const shot = { ...linked.shots[0], duration: 5, fps: 24 as const };
            const saved = structuredClone(linked);
            evaluatePrevisBindings(world, linked.objects, 119 / 24);
            expect([parent.visible, child.visible]).toEqual([false, false]);
            const next = continuePrevisScene(linked, shot);
            expect(linked).toEqual(saved);
            expect(next.objects.map((item) => item.visible)).toEqual([false, true]);
            expect(next.objects[1].binding).toEqual(linked.objects[1].binding);
            world.remove(parent);
            evaluatePrevisBindings(world, next.objects, 0);
            expect(child.visible).toBe(false);
            world.add(parent);
            parent.visible = true;
            evaluatePrevisBindings(world, [{ ...next.objects[0], visible: true }, next.objects[1]], 0);
            expect(child.visible).toBe(true);
            expect(
                duplicatePrevisGroup(linked, actor.id)
                    .objects.slice(2)
                    .map((o) => o.visibleRange),
            ).toEqual([actor.visibleRange, prop.visibleRange]);
        }
    });

    test("接拍把人偶腾空量移到演员根节点时，根挂件与手挂件均保持末帧世界变换", () => {
        const last = 119 / 24;
        for (const bone of [undefined, "rightHand"] as const) {
            const { actor, prop, world, parent, child, hand, scene } = fixture();
            actor.visibleRange = { start: 2, end: 5 };
            const end = transform([3, 1, -2], [0, Math.PI / 2, 0], [1.2, 2, 1.2]);
            actor.keyframes = [keyframe("from", 0, actor.transform), { ...keyframe("to", last, end), lift: 1.5 }];
            prop.visibleRange = { start: 2, end: 5 };
            const linked = bindPrevisProps(scene, world, actor.id, [prop.id], 2, bone);
            const original = structuredClone(linked);
            const sample = (objects: typeof linked.objects, t: number, lift: number) => {
                const body = objects[0];
                const frame = interpolatePrevisTransform(body.transform, body.keyframes, t);
                parent.position.set(...frame.position);
                parent.rotation.set(...frame.rotation);
                parent.scale.set(...frame.scale);
                hand.position.set(1, 1 + lift, 0);
                evaluatePrevisBindings(world, objects, t);
                world.updateMatrixWorld(true);
                expect(parent.visible && child.visible).toBe(true);
                return child.matrixWorld.clone();
            };
            const before = sample(linked.objects, last, 1.5);
            const next = continuePrevisScene(linked, { ...linked.shots[0], duration: 5, fps: 24 });
            expect(linked).toEqual(original);
            expect(next.objects[0].transform.position[1]).toBeCloseTo(4, 8);
            const after = sample(next.objects, 0, 0);
            before.elements.forEach((value, i) => expect(after.elements[i]).toBeCloseTo(value, 7));
            const again = continuePrevisScene(next, next.shots[0]);
            const repeated = sample(again.objects, 0, 0);
            before.elements.forEach((value, i) => expect(repeated.elements[i]).toBeCloseTo(value, 7));
        }
    });

    test("按播放头取景不选择已隐藏的演员，也不让暂时隐藏的墙挡住机位", () => {
        const { actor, prop, scene } = fixture();
        actor.visibleRange = { start: 2, end: 5 };
        expect(() => createDramaCoverage({ ...scene, objects: [actor] }, "close", actor.id, "", 0)).toThrow("可见");
        prop.transform = transform([0, 1, 0], [0, 0, 0], [25, 25, 25]);
        prop.visibleRange = { start: 0, end: 2 };
        expect(createDramaCoverage(scene, "close", actor.id, "", 2).shots.length).toBe(scene.shots.length + 1);
    });

    test("任意帧率和非整帧时长均以最后可采样帧为准，手动隐藏优先", () => {
        for (const fps of [24, 25, 30] as const) {
            for (const duration of [5, 1.01, 1 / fps]) {
                const { actor, prop, scene } = fixture();
                const last = (Math.ceil(duration * fps) - 1) / fps;
                actor.visibleRange = { start: last, end: duration };
                prop.visibleRange = { start: 0, end: last || duration };
                const hidden = { ...prop, id: "manual", visible: false, visibleRange: actor.visibleRange };
                const source = { ...scene, objects: [actor, prop, hidden] };
                const next = continuePrevisScene(source, { ...source.shots[0], duration, fps });
                expect(next.objects.map((o) => o.visible)).toEqual([true, last === 0, false]);
                expect(next.objects.every((o) => o.visibleRange === undefined)).toBe(true);
                expect(actor.visibleRange).toEqual({ start: last, end: duration });
            }
        }
    });

    test("末帧接拍冻结对象显隐，保留父子绑定而不改普通时间轨", () => {
        const scene = createPrevisScene("接拍显隐");
        const shot = { ...scene.shots[0], duration: 5, fps: 24 as const };
        const parent = createPrevisActor("父演员");
        const visibleAtEnd = createPrevisObject("box", "末帧可见", [1, 0.5, 0]);
        visibleAtEnd.visibleRange = { start: 2, end: 5 };
        const hiddenAtEnd = createPrevisObject("box", "末帧隐藏", [-1, 0.5, 0]);
        hiddenAtEnd.visibleRange = { start: 0, end: 2 };
        const child = createPrevisObject("box", "挂件", [0, 0.5, 0]);
        child.binding = { parentId: parent.id, bone: undefined, reference: new Group().matrix.toArray() };
        scene.objects = [parent, visibleAtEnd, hiddenAtEnd, child];
        scene.shots = [shot];
        scene.activeShotId = shot.id;
        const continued = continuePrevisScene(scene, shot);
        const end = (shot.duration * shot.fps - 1) / shot.fps;
        expect(scene.objects.map((item) => item.visible)).toEqual([true, true, true, true]);
        expect(continued.objects.map((item) => item.visible)).toEqual([true, true, false, true]);
        expect(continued.objects.every((item) => item.visibleRange === undefined)).toBe(true);
        expect(continued.objects[3].binding?.parentId).toBe(continued.objects[0].id);
        expect(end).toBeCloseTo(119 / 24, 8);
    });
});
