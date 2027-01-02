import { describe, expect, test } from "bun:test";
import { Box3, BoxGeometry, BufferGeometry, Float32BufferAttribute, Group, InstancedMesh, Matrix4, Mesh, PlaneGeometry, Ray, Raycaster, RingGeometry, Vector3 } from "three";

import { dropPrevisObjectToGround, groundPrevisObject, groundPrevisScene, isPrevisObjectOnGround, isPrevisUprightObject } from "@/lib/canvas/previs/previs-grounding";
import { getPrevisMeshBVH, registerPrevisStaticMeshes } from "@/lib/canvas/previs/previs-mesh-bvh";
import { createPrevisObjectSnap } from "@/lib/canvas/previs/previs-object-snap";
import { createPrevisActor, createPrevisObject, createPrevisScene } from "@/lib/canvas/previs/previs-scene";
import { createPrevisSpatialIndex } from "@/lib/canvas/previs/previs-spatial-index";

describe("落地规则", () => {
    test("演员与旧 character 保持直立，普通几何体不限制旋转", () => {
        expect(isPrevisUprightObject({ kind: "actor" })).toBe(true);
        expect(isPrevisUprightObject({ kind: "primitive", primitive: "character" })).toBe(true);
        expect(isPrevisUprightObject({ kind: "primitive", primitive: "box" })).toBe(false);
    });

    test("掉到地下的演员（截图里的 -14.54）被拉回 y=0，关键帧与路径只修正地下部分", () => {
        const actor = createPrevisActor("演员", [-1.71, -14.54, -0.62]);
        const withKeys = {
            ...actor,
            keyframes: [
                { id: "k1", time: 0, transform: { ...actor.transform, position: [0, -3, 0] as [number, number, number] } },
                { id: "k2", time: 1, transform: { ...actor.transform, position: [1, 0.8, 0] as [number, number, number] } },
            ],
            motionPath: {
                points: [
                    [0, -1, 0],
                    [2, 0.5, 0],
                ] as [number, number, number][],
                speed: "walk" as const,
                startDelay: 0,
                orientToPath: true,
            },
        };
        const grounded = groundPrevisObject(withKeys);
        expect(grounded.transform.position).toEqual([-1.71, 0, -0.62]);
        expect(grounded.keyframes[0].transform.position[1]).toBe(0);
        // 路径点 Y 是离地高度：地下的点拉回 0，空中的点保留（演员沿路径悬空移动）。
        expect(grounded.keyframes[1].transform.position[1]).toBe(0.8);
        expect(grounded.motionPath!.points.map((point) => point[1])).toEqual([0, 0.5]);
    });

    test("演员可以抬高（站上桌面、台阶），不会被拉回地面", () => {
        const raised = createPrevisActor("演员", [0, 0.76, 0]);
        expect(groundPrevisObject(raised)).toBe(raised);
        const onRoof = {
            ...createPrevisActor("屋顶演员", [0, 3, 0]),
            motionPath: {
                points: [
                    [0, 3, 0],
                    [2, 3, 0],
                ] as [number, number, number][],
                speed: "walk" as const,
                startDelay: 0,
                orientToPath: true,
            },
        };
        expect(groundPrevisObject(onRoof)).toBe(onRoof);
    });

    test("道具可以抬高，但不能沉到地下", () => {
        const raised = createPrevisObject("box", "杯子", [0, 0.75, 0]);
        expect(groundPrevisObject(raised)).toBe(raised);
        // 单位立方体中心原点：底面贴地时中心在 0.5。
        expect(groundPrevisObject(createPrevisObject("box", "箱子", [0, -2, 0])).transform.position[1]).toBe(0.5);
        // 压扁的地面板（高 0.1）贴地时中心在 0.05。
        const slab = createPrevisObject("box", "地面板", [0, -1, 0]);
        expect(groundPrevisObject({ ...slab, transform: { ...slab.transform, scale: [4, 0.1, 4] } }).transform.position[1]).toBeCloseTo(0.05, 6);
        // 模型原点在底部，下限是 0。
        const model = { ...createPrevisObject("box", "模型", [0, -1, 0]), kind: "model" as const, primitive: undefined };
        expect(groundPrevisObject(model).transform.position[1]).toBe(0);
    });

    test("非有限高度视为地面", () => {
        const broken = createPrevisObject("box", "坏数据", [0, Number.NaN, 0]);
        expect(groundPrevisObject(broken).transform.position[1]).toBe(0.5);
        expect(groundPrevisObject(createPrevisActor("坏演员", [0, Number.NaN, 0])).transform.position[1]).toBe(0);
    });

    test("无变化时返回原引用，场景修复报告被修正对象", () => {
        const scene = createPrevisScene("测试");
        const ok = createPrevisActor("甲", [0, 0, 0]);
        const raised = createPrevisActor("丙", [0, 1.2, 0]);
        const sunk = createPrevisActor("乙", [1, -5, 0]);
        expect(groundPrevisObject(ok)).toBe(ok);
        const result = groundPrevisScene({ ...scene, objects: [ok, raised, sunk] });
        expect(result.fixed).toEqual(["乙"]);
        expect(result.scene.objects[0]).toBe(ok);
        expect(result.scene.objects[1]).toBe(raised);
        const clean = groundPrevisScene({ ...scene, objects: [ok, raised] });
        expect(clean.fixed).toEqual([]);
    });

    test("贴地操作把抬高的道具和演员放回地面", () => {
        const dropped = dropPrevisObjectToGround(createPrevisObject("box", "箱子", [1, 1.2, 2]));
        expect(dropped.transform.position).toEqual([1, 0.5, 2]);
        expect(dropPrevisObjectToGround(createPrevisActor("演员", [0, 3, 0])).transform.position[1]).toBe(0);
    });

    test("贴地按钮状态：演员按脚底判断，几何体按底面判断", () => {
        const actor = createPrevisActor("演员", [0, 0, 0]);
        expect(isPrevisObjectOnGround(actor, actor.transform)).toBe(true);
        expect(isPrevisObjectOnGround(actor, { ...actor.transform, position: [0, 0.76, 0] })).toBe(false);
        const box = createPrevisObject("box", "箱子", [0, 0.5, 0]);
        expect(isPrevisObjectOnGround(box, box.transform)).toBe(true);
        expect(isPrevisObjectOnGround(box, { ...box.transform, position: [0, 1.2, 0] })).toBe(false);
    });
});

function snapScene() {
    const scene = new Group();
    const moving = new Group();
    moving.position.set(4, 0.05, 2);
    moving.add(new Mesh(new BoxGeometry(0.1, 0.1, 0.1)));
    scene.add(moving);
    const add = (mesh: Mesh) => {
        const root = new Group();
        root.userData.previsSupport = true;
        root.add(mesh);
        scene.add(root);
        return root;
    };
    const begin = () => createPrevisObjectSnap(moving, createPrevisObject("box", "道具", [4, 0.05, 2]))!;
    return { scene, moving, add, begin };
}

describe("预演真实网格求交和吸附", () => {
    test("空间分区筛出与逐个包围盒检测相同的候选，保留顺序且不残留上次命中", () => {
        const items = Array.from({ length: 125 }, (_, i) => ({ world: new Box3().setFromCenterAndSize(new Vector3((i * 7) % 11, i % 3, (i * 5) % 17), new Vector3(1, 1, 1)) }));
        const index = createPrevisSpatialIndex(items);
        const out: typeof items = [];
        for (let x = 0; x < 12; x++) {
            const ray = new Ray(new Vector3(x, 1, -3), new Vector3(0, 0, 1));
            expect(index.queryRay(ray, out)).toEqual(items.filter((item) => ray.intersectsBox(item.world)));
            const region = new Box3(new Vector3(x, 0, 1), new Vector3(x + 0.5, 2, 8));
            expect(index.queryBox(region, out)).toEqual(items.filter((item) => region.intersectsBox(item.world)));
        }
    });

    test("穿过真实空洞落地，保留批量渲染下的逻辑模型，排除辅助网格", () => {
        const { add, begin } = snapScene();
        const table = new Mesh(new RingGeometry(0.35, 1, 48).rotateX(-Math.PI / 2).translate(0, 0.9, 0));
        table.visible = false;
        table.userData.previsBatchedProxy = true;
        add(table);
        const helper = new Mesh(new BoxGeometry(2, 0.5, 2));
        helper.userData.previsCaptureExclude = true;
        add(helper);
        const snap = begin();
        expect(snap.move([0, 0.05, 0], "XZ", false)[1]).toBeCloseTo(0.05);
        expect(snap.move([0.6, 0.05, 0], "XZ", false)[1]).toBeCloseTo(0.95);
        snap.dispose();
    });

    test("同一网格中跳过高处斜面，BVH 与原生多命中、面编号及吸附高度一致", async () => {
        const { add, begin, scene } = snapScene();
        const plane = new PlaneGeometry(2, 2, 40, 40).rotateX(-Math.PI / 2).toNonIndexed();
        const upper = plane.clone().rotateZ(0.95).translate(0, 1.2, 0);
        const lower = plane.translate(0, 0.6, 0);
        const geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute([...upper.attributes.position.array, ...lower.attributes.position.array], 3));
        const mesh = new Mesh(geometry);
        const copy = new Mesh(geometry);
        const group = add(mesh);
        group.scale.set(1.5, 1, 0.7);
        group.rotation.y = 0.3;
        scene.updateMatrixWorld(true);
        const ray = new Raycaster(new Vector3(0.013, 2, 0.017), new Vector3(0, -1, 0));
        const hits = () => ray.intersectObject(mesh).map((item) => [item.faceIndex, item.point.y, item.distance]);
        const native = hits();
        expect(native).toHaveLength(2);
        const snap = begin();
        const raw: [number, number, number] = [0.013, 0.05, 0.017];
        const expected = snap.move(raw, "XZ", false, ray);
        expect(expected[1]).toBeCloseTo(0.65);
        const release = registerPrevisStaticMeshes(mesh);
        const releaseCopy = registerPrevisStaticMeshes(copy);
        try {
            for (let i = 0; i < 250 && !getPrevisMeshBVH(mesh); i++) await Bun.sleep(10);
            expect(getPrevisMeshBVH(mesh)).toBeDefined();
            expect(getPrevisMeshBVH(copy)).toBe(getPrevisMeshBVH(mesh));
            expect(geometry.index).toBeNull();
            expect(hits()).toEqual(native);
            expect(snap.move(raw, "XZ", false, ray)).toEqual(expected);
            release?.();
            expect(getPrevisMeshBVH(copy)).toBeDefined();
            geometry.attributes.position.needsUpdate = true;
            expect(getPrevisMeshBVH(copy)).toBeUndefined();
        } finally {
            release?.();
            releaseCopy?.();
            snap.dispose();
        }
        expect(mesh.raycast).toBe(Mesh.prototype.raycast);
        expect(copy.raycast).toBe(Mesh.prototype.raycast);
    });

    test("旋转墙按墙体朝向吸附，单轴不越界，Y 和 Alt 保持手动位置", () => {
        const { add, begin, scene } = snapScene();
        const wall = add(new Mesh(new BoxGeometry(0.2, 2, 6)));
        wall.rotation.y = Math.PI / 4;
        wall.position.y = 1;
        const snap = begin();
        const d = 0.1 / Math.SQRT2 + 0.05;
        const raw: [number, number, number] = [d + 0.03, 0.05, -d - 0.03];
        const [x, , z] = snap.move(raw, "XZ", false);
        expect(x).toBeCloseTo(d);
        expect(z).toBeCloseTo(-d);
        expect(snap.move(raw, "X", false)[2]).toBe(raw[2]);
        expect(snap.move(raw, "Y", false)).toEqual(raw);
        expect(snap.move(raw, "XZ", true)).toEqual(raw);
        snap.dispose();
        expect(scene.children.length).toBe(2);
    });

    test("侧贴合移出台面后按最终脚底重查支撑，手动悬空不受影响", () => {
        const { add, begin, moving } = snapScene();
        add(new Mesh(new BoxGeometry(1, 0.4, 1))).position.set(-0.5, 0.2, 0);
        add(new Mesh(new BoxGeometry(0.2, 2, 2))).position.set(-0.1, 1, 0);
        const snap = begin();
        const [x, y] = snap.move([-0.01, 0.05, 0], "XZ", false);
        expect(x).toBeCloseTo(0.05);
        expect(y).toBeCloseTo(0.05);
        snap.dispose();
        moving.position.y = 0.7;
        const raised = begin();
        expect(raised.move([-0.01, 0.7, 0], "XZ", false)[1]).toBe(0.7);
        raised.dispose();
    });

    test("实例网格按实例矩阵求包围范围和世界法线，斜面不作为支撑", () => {
        const { add, begin } = snapScene();
        const mesh = new InstancedMesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), undefined, 2);
        mesh.setMatrixAt(0, new Matrix4().makeTranslation(4, 0.4, 0));
        mesh.setMatrixAt(1, new Matrix4().makeRotationZ(0.9).setPosition(4, 0.8, 0));
        add(mesh);
        const snap = begin();
        expect(snap.move([4, 0.05, 0], "XZ", false)[1]).toBeCloseTo(0.45);
        snap.dispose();
    });
});
