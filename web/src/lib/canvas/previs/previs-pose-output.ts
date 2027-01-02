import { Vector3, type Camera, type Object3D, type Scene } from "three";
import { createPrevisVisibility } from "./previs-object-bindings";
import type { PrevisHumanoidBone, PrevisScene } from "@/types/previs";

type Joints = Partial<Record<PrevisHumanoidBone, Object3D>>;

// 仅投影骨架实际提供的关节，不从外接框猜测眼睛、手指或缺失的肢体。
const chains: Array<{ color: string; keys: PrevisHumanoidBone[] }> = [
    { color: "#ffd250", keys: ["hips", "spine", "chest", "neck", "head"] },
    { color: "#fa5040", keys: ["neck", "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand"] },
    { color: "#58ea90", keys: ["neck", "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand"] },
    { color: "#477bff", keys: ["hips", "rightUpperLeg", "rightLowerLeg", "rightFoot"] },
    { color: "#c555fb", keys: ["hips", "leftUpperLeg", "leftLowerLeg", "leftFoot"] },
];

/** 预览和控制图共用相同的投影。返回本帧是否有效，含演员按时间计划出画的黑帧。 */
export function drawPrevisPoseFrame(ctx: CanvasRenderingContext2D, scene: Scene, data: PrevisScene, camera: Camera, time: number) {
    const { width, height } = ctx.canvas;
    const skeletons: Joints[] = [];
    const visibility = createPrevisVisibility(data.objects);
    const objects = visibility.byId;
    scene.traverseVisible((node) => {
        const id: string | undefined = node.userData.previsObjectId;
        if (!id) return;
        const item = objects.get(id);
        if (!item?.visible || !(item.kind === "actor" || item.primitive === "character" || item.rig?.status === "ready")) return;
        const joints: Joints = {};
        // 读取人偶变形后的可见骨骼，跳过只用于操作的规范代理骨架。
        node.traverseVisible((child) => {
            if (child.userData.previsPoseJoints) Object.assign(joints, child.userData.previsPoseJoints());
        });
        if (!Object.keys(joints).length && item.rig?.status === "ready") {
            for (const [key, name] of Object.entries(item.rig.boneMap)) {
                if (name) joints[key as PrevisHumanoidBone] = node.getObjectByName(name);
            }
        }
        if (Object.values(joints).some(Boolean)) skeletons.push(joints);
    });
    const point = new Vector3();
    const radius = Math.max(2, Math.min(width, height) * 0.006);
    ctx.save();
    ctx.fillStyle = "black";
    ctx.fillRect(0, 0, width, height);
    ctx.lineCap = "round";
    ctx.lineWidth = radius * 1.3;
    for (const joints of skeletons) {
        for (const { color, keys } of chains) {
            ctx.strokeStyle = ctx.fillStyle = color;
            let previous: [number, number] | undefined;
            for (const key of keys) {
                const joint = joints[key];
                if (!joint) continue;
                point.setFromMatrixPosition(joint.matrixWorld).project(camera);
                if (!Number.isFinite(point.x + point.y + point.z) || Math.abs(point.z) > 1) {
                    previous = undefined;
                    continue;
                }
                const x = (point.x + 1) * 0.5 * width;
                const y = (1 - point.y) * 0.5 * height;
                if (previous) {
                    ctx.beginPath();
                    ctx.moveTo(...previous);
                    ctx.lineTo(x, y);
                    ctx.stroke();
                }
                ctx.beginPath();
                ctx.arc(x, y, key === "head" ? radius * 1.5 : radius, 0, Math.PI * 2);
                ctx.fill();
                previous = [x, y];
            }
        }
    }
    ctx.restore();
    if (skeletons.length) return true;
    // 只有所有有效演员都按时间出画，才允许整帧没有骨架。
    // 手动隐藏、场景中没有演员，或应入画的演员缺少骨骼映射，仍由调用方报告。
    let scheduled = false;
    for (const item of data.objects) {
        if (item.kind !== "actor" && item.primitive !== "character" && item.rig?.status !== "ready") continue;
        if (visibility.at(item, time)) return false;
        if (visibility.interval(item)) scheduled = true;
    }
    return scheduled;
}
