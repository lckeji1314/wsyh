import { PerspectiveCamera, Vector3 } from "three";

import { previsCameraClearance, type PrevisCollisionQuery } from "@/lib/canvas/previs/previs-camera-collision";
import { previsAspectValue } from "@/lib/canvas/previs/previs-optics";
import { dialogueActor, type DialogueActor } from "@/lib/canvas/previs/previs-shot-tools";
import { resolvePrevisActiveShot, resolvePrevisViewFraming, type PrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisObject, PrevisScene, PrevisShot } from "@/types/previs";

export function reviewCamera(frame: PrevisViewFraming, aspect: number) {
    const camera = new PerspectiveCamera(frame.fov, aspect, frame.near, frame.far);
    camera.position.set(...frame.position);
    camera.up.set(...frame.up);
    camera.lookAt(...frame.target);
    camera.updateMatrixWorld();
    return camera;
}

export function previsAxisSide(first: Vector3, second: Vector3, eye: Vector3) {
    const dx = second.x - first.x,
        dz = second.z - first.z;
    const baseline = Math.hypot(dx, dz);
    if (baseline < 0.2) return 0;
    const signed = (dx * (eye.z - first.z) - dz * (eye.x - first.x)) / baseline;
    return Math.abs(signed) < 0.05 ? 0 : Math.sign(signed);
}

/** 只统计构图内的采样点。近景主动裁掉下身不算遮挡，过肩镜头保留肩部前景。 */
export function assessPrevisSubject(camera: PerspectiveCamera, actor: DialogueActor, query: PrevisCollisionQuery) {
    const { face, height, forward } = actor;
    const across = new Vector3(forward.z, 0, -forward.x).normalize().multiplyScalar(height);
    const point = (dx: number, dy: number) =>
        face
            .clone()
            .addScaledVector(across, dx)
            .add(new Vector3(0, dy * height, 0));
    const samples = [face, point(-0.023, 0.025), point(0.023, 0.025), point(0, 0.095), point(-0.106, -0.11), point(0.106, -0.11), point(0, -0.18), point(0, -0.32)];
    const landmarks = samples.map((p) => p.clone().project(camera));
    let seen = 0,
        framed = 0,
        eyes = 0;
    let blocker: string | undefined;
    landmarks.forEach((p, i) => {
        if (![p.x, p.y, p.z].every((v) => Number.isFinite(v) && Math.abs(v) <= 1)) return;
        framed++;
        const obstacle = query.trace(camera.position, samples[i], 0, actor.object.id);
        if (obstacle) blocker ??= obstacle.name;
        else {
            seen++;
            if (i <= 2) eyes++;
        }
    });
    const facePoint = landmarks[0];
    const gaze =
        face
            .clone()
            .addScaledVector(forward, 0.25 * height)
            .project(camera).x - facePoint.x;
    return { seen, framed, eyes, blocker, visibility: framed ? seen / framed : 0, landmarks, facePoint, gaze };
}

export type PrevisRisk = { start: number; end: number; message: string };
function previousCut(scene: PrevisScene, shot: PrevisShot, viewportAspect?: number) {
    const previous = scene.shots[scene.shots.indexOf(shot) - 1];
    if (!previous) return;
    const time = Math.max(0, Math.ceil(previous.duration * previous.fps - 1e-8) - 1) / previous.fps;
    const frame = resolvePrevisViewFraming({ scene: { ...scene, activeShotId: previous.id }, mode: "camera", playhead: time, viewportAspect });
    if (frame) return { frame, time };
}

function compareCut(scene: PrevisScene, from: NonNullable<ReturnType<typeof previousCut>>, first: PrevisViewFraming, query: PrevisCollisionQuery) {
    const messages: string[] = [];
    const eye = new Vector3(...first.position);
    const before = new Vector3(...from.frame.position);
    const change = eye
        .clone()
        .sub(new Vector3(...first.target))
        .angleTo(before.clone().sub(new Vector3(...from.frame.target)));
    if (change < Math.PI / 6 && Math.abs(first.fov - from.frame.fov) < 5) messages.push("与上一镜的夹角不足 30°，景别接近，留意跳切");
    const moved = scene.objects.filter((o) => {
        if (!o.keyframes.length && !o.binding) return false;
        const previous = query.positionAt(o, from.time);
        const current = query.positionAt(o, 0);
        return previous && current && previous.distanceTo(current) > 0.35;
    });
    if (moved.length)
        messages.push(
            "与上一镜尾帧相比，站位或布景改变 · " +
                moved
                    .slice(0, 3)
                    .map((o) => o.name)
                    .join("、") +
                (moved.length > 3 ? " 等" : ""),
        );
    return messages;
}

export type PrevisReviewInput = { scene: PrevisScene; query: PrevisCollisionQuery; subject?: PrevisObject; partner?: PrevisObject; viewportAspect?: number };

/** 按镜头时间检查，跨采样间隔用胶囊扫掠；长镜头限制常规采样量，保留所有轨道转折点。 */
export function* inspectPrevisShot({ scene, query, subject, partner, viewportAspect }: PrevisReviewInput) {
    const shot = resolvePrevisActiveShot(scene);
    const source = scene.cameras.find((c) => c.id === shot?.cameraId);
    if (!shot || !source || !(shot.duration > 0 && shot.fps > 0 && Number.isFinite(shot.duration * shot.fps))) throw new Error("请先设置有效的镜头和机位");
    const aspect = previsAspectValue(shot.aspectRatio, viewportAspect);
    const last = Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1) / shot.fps;
    const { visibility } = query;
    const finalFrame = Math.round(last * shot.fps);
    const count = Math.min(600, finalFrame);
    const times = new Set<number>([0, last]);
    for (let i = 1; i < count; i++) times.add(count === finalFrame ? i / shot.fps : (i * last) / count);
    // 长镜头等间隔抽样仍保留定时显示的首末帧及其相邻帧，避免错过短暂入画。
    if (finalFrame > count) {
        for (const object of scene.objects) {
            if (!object.visibleRange && !object.binding) continue;
            const range = visibility.frames(object, shot);
            if (!range) continue;
            for (const frame of [range.start - 1, range.start, range.end - 1, range.end]) {
                if (frame > 0 && frame < finalFrame) times.add(frame / shot.fps);
            }
        }
    }
    for (const key of source.keyframes) if (key.time > 0 && key.time < last) times.add(key.time);
    for (const move of source.moves ?? []) for (const t of [move.start, move.start + move.duration]) if (t > 0 && t < last) times.add(t);
    const frameAt = (time: number) => {
        const frame = resolvePrevisViewFraming({ scene, mode: "camera", playhead: time, viewportAspect });
        if (!frame) throw new Error("无法计算该镜头的摄影机取景");
        return frame;
    };
    const samples = [...times].sort((a, b) => a - b);
    const previous = previousCut(scene, shot, viewportAspect);
    const risks: PrevisRisk[] = [];
    let previousFrame: PrevisViewFraming | undefined;
    let axis = 0;
    if (previous && subject && partner && visibility.at(subject, previous.time) && visibility.at(partner, previous.time)) {
        axis = previsAxisSide(dialogueActor(subject, previous.time).face, dialogueActor(partner, previous.time).face, new Vector3(...previous.frame.position));
    }
    let lastTime = 0;
    let lastIssues = new Map<string, PrevisRisk>();
    function inspect(time: number, frame: PrevisViewFraming) {
        const camera = reviewCamera(frame, aspect);
        const issues = new Map<string, PrevisRisk>();
        const warn = (message: string, start = time) => {
            const risk = lastIssues.get(message) ?? { message, start, end: time };
            if (!lastIssues.has(message) && !issues.has(message)) risks.push(risk);
            risk.end = time;
            issues.set(message, risk);
        };
        if (previous && !previousFrame) for (const msg of compareCut(scene, previous, frame, query)) warn(msg);
        const from = previousFrame ? new Vector3(...previousFrame.position) : camera.position;
        const radius = previsCameraClearance(frame.near, frame.fov, aspect);
        query.at(time);
        const obstacle = query.trace(from, camera.position, radius, undefined, lastTime);
        if (obstacle) warn("机身或近裁剪面与「" + obstacle.name + "」相交", Math.max(lastTime, visibility.interval(obstacle)!.start));
        if (subject && visibility.at(subject, time)) {
            const actor = dialogueActor(subject, time);
            const assessment = assessPrevisSubject(camera, actor, query);
            if (!assessment.framed || Math.abs(assessment.facePoint.x) > 1 || Math.abs(assessment.facePoint.y) > 1 || Math.abs(assessment.facePoint.z) > 1) warn(subject.name + " · 脸部出画");
            else if (!assessment.eyes || assessment.visibility < 0.5) warn(subject.name + " · 面部或躯干被「" + (assessment.blocker ?? "前景") + "」遮挡");
            else if (Math.abs(assessment.facePoint.x) > 0.7 && assessment.facePoint.x * assessment.gaze > 0.025) warn(subject.name + " · 视线方向留白较少");
            if (partner && visibility.at(partner, time)) {
                const other = dialogueActor(partner, time);
                const side = previsAxisSide(actor.face, other.face, camera.position);
                if (axis && side && axis !== side) warn(previousFrame ? "镜内越过两人轴线" : "与上一镜分处对话轴线两侧");
                if (side) axis = side;
                const toward = other.face.clone().sub(actor.face).setY(0).normalize();
                if (actor.forward.dot(toward) < -0.35 || other.forward.dot(toward) > 0.35) warn("对话人物朝向不相对，请核对视线");
            } else axis = 0;
        } else axis = 0;
        previousFrame = frame;
        lastTime = time;
        lastIssues = issues;
    }
    // 大幅度曲线运动按弦中点误差再细分，避免将绕墙轨迹错误连成穿墙直线。
    function advance(time: number, frame: PrevisViewFraming, depth = 0) {
        if (previousFrame && depth < 3 && time - lastTime > 1 / (shot!.fps * 8)) {
            const mid = (lastTime + time) * 0.5;
            const half = frameAt(mid);
            const chord = new Vector3(...previousFrame.position).lerp(new Vector3(...frame.position), 0.5);
            if (chord.distanceTo(new Vector3(...half.position)) > 0.025) {
                advance(mid, half, depth + 1);
                advance(time, frame, depth + 1);
                return;
            }
        }
        inspect(time, frame);
    }
    for (let i = 0; i < samples.length; i++) {
        advance(samples[i], frameAt(samples[i]));
        yield (i + 1) / samples.length;
    }
    return risks;
}
