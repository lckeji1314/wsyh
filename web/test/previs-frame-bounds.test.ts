import { describe, expect, test } from "bun:test";
import type { PrevisVec3 } from "@/types/previs";
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector3 } from "three";

import { PREVIS_INITIAL_FRAME_PADDING, PREVIS_MIN_ORBIT_DISTANCE, resolvePrevisFrameBounds, resolvePrevisObjectBox, resolvePrevisZoomMinDistance } from "@/lib/canvas/previs/previs-frame-bounds";
import { createPrevisActor, createPrevisModel, createPrevisObject, createPrevisScene } from "@/lib/canvas/previs/previs-scene";
import { createPrevisCollisionQuery } from "@/lib/canvas/previs/previs-camera-collision";
import { inspectPrevisShot, previsAxisSide } from "@/lib/canvas/previs/previs-continuity";
import { suggestPrevisCameras, applyPrevisSuggestion } from "@/lib/canvas/previs/previs-camera-suggestions";
import { previsObstacleBox } from "@/lib/canvas/previs/previs-shot-tools";

function finish<T>(task: Generator<number, T, unknown>) {
    let step = task.next();
    while (!step.done) step = task.next();
    return step.value;
}

describe("镜头复核", () => {
    test("定时物按采样时刻参与碰撞，忽略当前根显隐但保留内部隐藏与拾取代理语义", () => {
        const object = createPrevisObject("box", "临时围挡", [0, 1, 0]);
        object.visibleRange = { start: 2, end: 5 };
        const world = new Scene();
        const root = new Group();
        root.visible = false;
        root.userData.previsObjectId = object.id;
        root.position.y = 1;
        const visible = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
        const hidden = new Group();
        hidden.visible = false;
        hidden.position.x = 3;
        hidden.add(visible.clone());
        const proxy = visible.clone();
        proxy.position.x = 6;
        proxy.visible = false;
        proxy.userData.previsBatchedProxy = true;
        root.add(visible, hidden, proxy);
        world.add(root);
        const query = createPrevisCollisionQuery({ ...createPrevisScene(), objects: [object] }, world);
        const hit = (x: number) => query.trace(new Vector3(x, 1, 2), new Vector3(x, 1, -2));
        for (const t of [0, 2, 119 / 24, 5, 1, 2]) {
            query.at(t);
            const expected = t >= 2 && t < 5 ? object : undefined;
            expect(hit(0)).toBe(expected);
            expect(hit(6)).toBe(expected);
            expect(hit(3)).toBeUndefined();
        }
        expect(root.visible).toBe(false);
        expect(hidden.visible).toBe(false);
    });
    test("绑定物按父子交集和父物运动复核，不沿用编辑器当前矩阵", () => {
        const parent = createPrevisObject("box", "车", [0, 0, 0]);
        parent.visibleRange = { start: 1, end: 4 };
        parent.keyframes = [0, 5].map((time) => ({ id: "p" + time, time, transform: { ...parent.transform, position: [time, 0, 0] as PrevisVec3 }, easing: "linear" as const }));
        const prop = createPrevisObject("box", "车顶行李", [0, 3, 0]);
        prop.visibleRange = { start: 2, end: 5 };
        prop.binding = { parentId: parent.id, reference: new Matrix4().toArray() };
        const world = new Scene();
        const root = new Group();
        root.userData.previsObjectId = prop.id;
        root.position.set(4, 3, 0);
        root.visible = false;
        root.add(new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshBasicMaterial()));
        world.add(root);
        const query = createPrevisCollisionQuery({ ...createPrevisScene(), objects: [parent, prop] }, world);
        const hit = (x: number) => query.trace(new Vector3(x, 3, 1), new Vector3(x, 3, -1));
        query.at(2);
        expect(hit(2)).toBe(prop);
        expect(hit(4)).toBeUndefined();
        query.at(4);
        expect(hit(4)).toBeUndefined();
        query.at(1);
        expect(hit(1)).toBeUndefined();
        query.at(3);
        expect(hit(3)).toBe(prop);
        expect(root.position.toArray()).toEqual([4, 3, 0]);
        expect(root.visible).toBe(false);
    });
    test("未载入网格时，绑定物的临时包围盒也应用父物旋转、原挂点和子物关键帧", () => {
        const parent = createPrevisObject("box", "转台", [4, 0, 1]);
        parent.transform.rotation[1] = Math.PI / 2;
        const child = createPrevisObject("box", "标牌", [2, 3, 0]);
        child.binding = { parentId: parent.id, reference: new Matrix4().makeTranslation(1, 0, 0).toArray() };
        child.keyframes = [0, 2].map((time) => ({ id: "k" + time, time, transform: { ...child.transform, position: [2 + time, 3, 0] as PrevisVec3 } }));
        const query = createPrevisCollisionQuery({ ...createPrevisScene(), objects: [parent, child] }, null);
        const hit = (z: number) => query.trace(new Vector3(2, 3, z), new Vector3(6, 3, z));
        expect(hit(0)).toBe(child);
        query.at(2);
        expect(hit(0)).toBeUndefined();
        expect(hit(-2)).toBe(child);
        query.at(0);
        expect(hit(0)).toBe(child);
        expect(query.positionAt(child, 2)?.z).toBeCloseTo(-2);
        expect(query.positionAt(child, 0)?.z).toBeCloseTo(0);
    });
    test("骨骼挂点缺失标记待检，不在旧位置产生虚假障碍", () => {
        const actor = createPrevisActor();
        const prop = createPrevisObject("box", "手持牌", [5, 2, 0]);
        prop.binding = { parentId: actor.id, bone: "rightHand", reference: new Matrix4().toArray() };
        const world = new Scene();
        const root = new Group();
        root.userData.previsObjectId = prop.id;
        root.position.set(5, 2, 0);
        root.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()));
        world.add(root);
        const query = createPrevisCollisionQuery({ ...createPrevisScene(), objects: [actor, prop] }, world);
        expect(query.pending.has(prop.name)).toBe(true);
        expect(query.trace(new Vector3(5, 2, 2), new Vector3(5, 2, -2))).toBeUndefined();
    });
    test("入画前穿过墙位不误报，新出现的墙仅从首次可见时刻起检测", () => {
        const scene = createPrevisScene();
        const wall = createPrevisObject("box", "突然出现", [0, 1, 0]);
        wall.visibleRange = { start: 1 / 24, end: 1 };
        scene.objects = [wall];
        scene.shots[0].duration = 2 / 24;
        scene.cameras[0].target = [0, 1, -4];
        scene.cameras[0].keyframes = [2, -2].map((z, i) => ({ id: "k" + i, time: i / 24, transform: { ...wall.transform, position: [0, 1, z] as PrevisVec3 } }));
        const risks = finish(inspectPrevisShot({ scene, query: createPrevisCollisionQuery(scene, null) }));
        expect(risks.some((r) => r.message.includes("突然出现"))).toBe(false);
        wall.transform.position[2] = -2;
        const onCamera = finish(inspectPrevisShot({ scene, query: createPrevisCollisionQuery(scene, null) }));
        expect(onCamera.find((risk) => risk.message.includes(wall.name))?.start).toBeCloseTo(1 / 24);
    });
    test("隐藏演员不参与机位推荐、出画或对话轴线提示", () => {
        const scene = createPrevisScene();
        const hero = scene.objects[0];
        hero.visibleRange = { start: 2, end: 5 };
        const other = createPrevisActor("对手", [1, 0, 0]);
        other.visibleRange = { start: 3, end: 5 };
        scene.objects.push(other);
        const query = createPrevisCollisionQuery(scene, null);
        const input = { scene, subject: hero, partner: other, query };
        expect(() => finish(suggestPrevisCameras(input, 0, "medium"))).toThrow("可见");
        const choices = finish(suggestPrevisCameras(input, 2, "medium"));
        expect(choices.length).toBeGreaterThan(0);
        expect(choices.every((c) => c.reason.includes("按当前朝向"))).toBe(true);
        hero.transform.position[0] = 100;
        const risks = finish(inspectPrevisShot(input));
        const face = risks.find((r) => r.message.includes("脸部出画"));
        expect(face?.start).toBeCloseTo(2);
        expect(face!.end).toBeLessThan(5);
    });
    test("长镜头复核保留单帧出画并跳过切点处不可见的位移", () => {
        const scene = createPrevisScene();
        const subject = scene.objects[0];
        const shot = { ...scene.shots[0], id: "long", duration: 90 };
        scene.shots.push(shot);
        scene.activeShotId = shot.id;
        subject.visibleRange = { start: 121 / shot.fps, end: 122 / shot.fps };
        subject.keyframes = [0, 5].map((time) => ({ id: "k" + time, time, transform: { ...subject.transform, position: [time * 20, 0, 0] as PrevisVec3 } }));
        const risks = finish(inspectPrevisShot({ scene, subject, query: createPrevisCollisionQuery(scene, null) }));
        expect(risks.find((risk) => risk.message.includes("脸部出画"))?.start).toBeCloseTo(121 / shot.fps);
        expect(risks.some((risk) => risk.message.includes("站位或布景改变"))).toBe(false);
    });
    test("旋转长墙的遮挡范围只旋转一次", () => {
        const object = { ...createPrevisModel({ name: "隔墙" }), modelSize: [4, 2, 1] as PrevisVec3 };
        object.transform.rotation[1] = Math.PI / 2;
        const size = previsObstacleBox(object, 0).getSize(new Vector3());
        expect(size.x).toBeCloseTo(1);
        expect(size.z).toBeCloseTo(4);
    });
    test("组合布景内的门洞和薄墙按真实实例求交，玻璃透视不影响机身净空", () => {
        const scene = createPrevisScene();
        const object = { ...createPrevisModel({ name: "有门的墙" }), modelScene: true };
        scene.objects = [object];
        const world = new Scene();
        const root = new Group();
        root.userData.previsObjectId = object.id;
        const mesh = new InstancedMesh(new BoxGeometry(2, 2, 0.01), new MeshBasicMaterial(), 2);
        mesh.setMatrixAt(0, new Matrix4().makeTranslation(-1.5, 1, 0));
        mesh.setMatrixAt(1, new Matrix4().makeTranslation(1.5, 1, 0));
        root.add(mesh);
        world.add(root);
        const a = new Vector3(0, 1, 2),
            b = new Vector3(0, 1, -2);
        expect(createPrevisCollisionQuery(scene, null).pending.has(object.name)).toBe(true);
        const query = createPrevisCollisionQuery(scene, world);
        expect(query.trace(a, b, 0.06)).toBeUndefined();
        a.x = b.x = 0.47;
        expect(query.trace(a, b)).toBeUndefined();
        expect(query.trace(a, b, 0.06)).toBe(object);
        a.x = b.x = 1;
        expect(query.trace(a, b)).toBe(object);
        const glass = new Mesh(new BoxGeometry(1, 2, 0.01), new MeshBasicMaterial({ transparent: true, opacity: 0.3 }));
        glass.position.y = 1;
        root.add(glass);
        const withGlass = createPrevisCollisionQuery(scene, world);
        a.x = b.x = 0;
        expect(withGlass.trace(a, b)).toBeUndefined();
        expect(withGlass.trace(a, b, 0.06)).toBe(object);
    });
    test("镜头两帧之间穿过薄墙可定位，演员被挡时有提示", () => {
        const scene = createPrevisScene();
        const wall = createPrevisObject("box", "薄墙", [0, 1, 0]);
        const hero = scene.objects[0];
        hero.transform.position = [0, 0, -3];
        scene.objects.push(wall);
        const world = new Scene();
        const mesh = new Mesh(new BoxGeometry(3, 3, 0.003), new MeshBasicMaterial());
        mesh.userData.previsObjectId = wall.id;
        mesh.position.y = 1;
        world.add(mesh);
        const camera = scene.cameras[0];
        camera.target = [0, 1.5, -3];
        scene.shots[0].duration = 2 / 24;
        camera.keyframes = [2, -2].map((z, i) => ({ id: "k" + i, time: i / 24, transform: { ...camera.transform, position: [0, 1.5, z] } }));
        const risks = finish(inspectPrevisShot({ scene, subject: hero, query: createPrevisCollisionQuery(scene, world) }));
        expect(risks.some((r) => r.message.includes("近裁剪面") && r.message.includes(wall.name))).toBe(true);
        expect(risks.some((r) => r.message.includes("遮挡"))).toBe(true);
        expect(mesh.position.y).toBe(1);
    });
    test("推荐稳定有区分度，只在采纳后新增机位和镜头，不改写原场景", () => {
        const scene = createPrevisScene();
        const input = { scene, subject: scene.objects[0], query: createPrevisCollisionQuery(scene, null) };
        const before = structuredClone(scene);
        const candidates = finish(suggestPrevisCameras(input, 0, "medium"));
        expect(candidates.length).toBe(3);
        expect(finish(suggestPrevisCameras(input, 0, "medium"))).toEqual(candidates);
        expect(candidates[0].score).toBeGreaterThanOrEqual(candidates[1].score);
        const next = applyPrevisSuggestion(scene, candidates[0]);
        expect(next.shots.length).toBe(2);
        expect(next.shots[1].cameraId).toBe(next.cameras[1].id);
        expect(scene).toEqual(before);
        const a = new Vector3(0, 0, 0),
            b = new Vector3(3, 0, 0);
        expect(previsAxisSide(a, b, new Vector3(1, 1, 2))).toBe(-previsAxisSide(a, b, new Vector3(1, 1, -2)));
    });
});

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
