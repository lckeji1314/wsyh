import { nanoid } from "nanoid";
import { Euler, Matrix4, Vector3 } from "three";
import { createPrevisCameraMove, evaluatePrevisCamera } from "./previs-camera-moves";
import { resolvePrevisCameraTechnique, resolvePrevisShotCameraMove } from "./previs-camera-techniques";
import { previsAspectValue } from "./previs-optics";
import { initialPrevisPilotCamera } from "./previs-pilot";
import { uniquePrevisName } from "./previs-scene";
import { resolvePrevisViewFraming } from "./previs-view-modes";
import type { PrevisCamera, PrevisCameraMove, PrevisCameraTechnique, PrevisScene, PrevisShot, PrevisVec3 } from "@/types/previs";

// 只消费已有分镜和逐帧测量。位移是相对画幅的累积机位移动（向右、向下为正），滚转单位为弧度。
type Sample = { time: number; pan: number; tilt: number; zoom: number; roll: number; confidence?: number };
export type PrevisReference = {
    name: string;
    motion: string;
    uncertainty: string;
    duration?: number;
    samples?: Sample[];
    pose?: boolean;
    skipped?: number;
};
export type ReferenceSettings = {
    duration: number;
    technique?: PrevisCameraTechnique | "static";
    subjectId?: string;
    strength: number;
    translate: boolean;
    dolly: boolean;
    minConfidence: number;
};
export const PREVIS_REFERENCE_MAX_SIZE = 4 * 1024 * 1024;

type Row = Record<string, unknown>;
const row = (value: unknown): Row => (value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {});
const title = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 200) : "");
function number(value: unknown, min: number, max: number) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new Error("测量数值或单位无效，请检查时间、位移、缩放和置信度");
    return value;
}

function sampleTrack(frames: unknown[]): PrevisReference {
    if (frames.length < 2 || frames.length > 10000) throw new Error("每次请导入 2 至 10000 帧的单镜测量");
    const pose = Array.isArray(row(frames[0]).landmarks);
    const samples: Sample[] = [];
    let prior = -1;
    for (const value of frames) {
        const frame = row(value);
        const time = frame.timeMs !== undefined ? number(frame.timeMs, 0, 86400000) / 1000 : number(frame.time, 0, 86400);
        if (time <= prior) throw new Error("采样时间须严格递增，请分镜导入");
        prior = time;
        if (pose) {
            // 使用主角左右肩中点作为跟摇提示。缺失帧不按坐标原点补齐。
            if (!Array.isArray(frame.landmarks)) throw new Error("姿态帧缺少关键点");
            if (frame.source === "missing" || !frame.landmarks.length) continue;
            const left = row(frame.landmarks[11]),
                right = row(frame.landmarks[12]);
            const average = (axis: "x" | "y") => (number(left[axis], -1, 2) + number(right[axis], -1, 2)) / 2;
            const scores = [frame.score, left.visibility, right.visibility].filter((v) => v !== undefined).map((v) => number(v, 0, 1));
            samples.push({ time, pan: average("x"), tilt: average("y"), zoom: 1, roll: 0, confidence: scores.length ? Math.min(...scores) : undefined });
            continue;
        }
        // Motion Previs Studio camera_motion.json 或归一化的帧数据。忽略文件路径、媒体 ID 和其他元数据。
        const motion = frame.cameraMove !== undefined ? row(frame.cameraMove) : frame;
        if (motion.pan === undefined && motion.tilt === undefined && motion.dollyZoom === undefined && motion.zoom === undefined && motion.roll === undefined) throw new Error("此文件没有可用的二维运镜测量");
        samples.push({
            time,
            pan: number(motion.pan ?? 0, -10, 10),
            tilt: number(motion.tilt ?? 0, -10, 10),
            zoom: number(motion.dollyZoom ?? motion.zoom ?? 1, 0.01, 100),
            roll: number(motion.roll ?? 0, -Math.PI * 20, Math.PI * 20),
            confidence: frame.confidence === undefined ? undefined : number(frame.confidence, 0, 1),
        });
    }
    if (samples.length < 2) throw new Error("可用的主角姿态不足两帧");
    return { name: pose ? "主角肩部轨迹" : "二维运镜测量", motion: "", uncertainty: "", samples, pose, skipped: frames.length - samples.length, duration: prior - samples[0].time };
}

/** 支持素材复刻导出的 JSON、反推稿、RemakePlan / RemakeDraft 及单镜头描述。 */
export function parsePrevisReferenceMotion(input: string): PrevisReference[] {
    if (input.length > PREVIS_REFERENCE_MAX_SIZE) throw new Error("请将参考数据分成单镜后再导入");
    const text = input.trim();
    if (!text) throw new Error("请先输入运镜描述或导入参考数据");
    if (!/^[{[]/.test(text)) return [{ name: "手动描述", motion: title(text), uncertainty: "" }];
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error("JSON 格式有误，请检查内容是否完整");
    }
    const doc = row(row(data).plan ?? data);
    if ((doc.kind && doc.kind !== "video") || (doc.类型 && doc.类型 !== "video")) throw new Error("请选择视频复刻稿");
    if (Array.isArray(doc.frames)) {
        const track = sampleTrack(doc.frames);
        if (doc.duration !== undefined) track.duration = number(doc.duration, 0.001, 86400);
        return [track];
    }
    const shots = Array.isArray(data) ? data : (doc.shots ?? doc.镜头 ?? doc.镜头拆解 ?? (doc.motion || doc.摄影机位 ? [doc] : []));
    if (!Array.isArray(shots) || shots.length < 1 || shots.length > 500) throw new Error("请粘贴视频复刻稿、单镜运镜描述或逐帧测量 JSON");
    return shots.map((item, index) => {
        const shot = row(item);
        const motion = title(shot.motion ?? shot.摄影机位 ?? row(shot.核心参数).摄影机位);
        const start = shot.startMs,
            end = shot.endMs;
        const ms = shot.durationMs ?? (typeof shot.时长毫秒 === "string" && /^\d+$/.test(shot.时长毫秒) ? Number(shot.时长毫秒) : undefined) ?? (typeof start === "number" && typeof end === "number" && end > start ? end - start : undefined);
        if (!motion && ms === undefined && !shot.title && !shot.标题 && !shot.序号) throw new Error("未找到可用镜头");
        return {
            name: title(shot.title ?? shot.标题 ?? shot.序号) || "镜头 " + (index + 1),
            motion: motion === "无" ? "" : motion,
            uncertainty: title(shot.uncertainty ?? shot.待核实 ?? doc.uncertainty ?? row(doc.全局).待核实),
            duration: ms === undefined || ms === 0 ? undefined : number(ms, 1, 86400000) / 1000,
        };
    });
}

const language: [RegExp, ReferenceSettings["technique"]][] = [
    [/固定机位|固定镜头|静止|static/i, "static"],
    [/变焦推|变焦放大|zoom in/i, "zoom_in"],
    [/变焦拉|zoom out/i, "zoom_out"],
    [/推近|推镜|推进|push in|dolly in/i, "push_in"],
    [/拉远|拉镜|后退|pull out|dolly out/i, "pull_out"],
    [/左摇|向左.{0,3}摇|pan left/i, "pan_left"],
    [/右摇|向右.{0,3}摇|pan right/i, "pan_right"],
    [/上摇|仰摇|tilt up/i, "tilt_up"],
    [/下摇|俯摇|tilt down/i, "tilt_down"],
    [/左移|向左.{0,3}移|truck left/i, "truck_left"],
    [/右移|向右.{0,3}移|truck right/i, "truck_right"],
    [/升镜|升高|crane up/i, "crane_up"],
    [/降镜|下降|crane down/i, "crane_down"],
    [/左环绕|逆时针环绕|orbit left/i, "orbit_left"],
    [/右环绕|^顺时针环绕|orbit right/i, "orbit_right"],
    [/跟拍|跟随|follow/i, "follow"],
    [/手持|handheld/i, "handheld"],
];
export function suggestPrevisTechnique(motion: string) {
    if (/不确定|不明|未见|无法|没有|并非|不像|不要|不作|无明显/.test(motion)) return;
    const matches = language.filter(([pattern]) => pattern.test(motion));
    return matches.length === 1 ? matches[0][1] : undefined;
}

function applyTrack(camera: PrevisCamera, shot: PrevisShot, samples: Sample[], settings: ReferenceSettings, fov: number) {
    const valid = samples.filter((p) => p.confidence === undefined || p.confidence >= settings.minConfidence);
    if (valid.length < 2) throw new Error("过滤后不足两帧，请核对测量或调低置信度门槛");
    const first = valid[0];
    const lastFrame = Math.ceil(shot.duration * shot.fps - 1e-8) - 1;
    const start = samples[0].time,
        span = samples[samples.length - 1].time - start;
    const points = new Map<number, Sample>();
    for (const sample of valid) {
        const frame = Math.round((lastFrame * (sample.time - start)) / span);
        if (frame !== 0 || !points.has(0)) points.set(frame, sample);
    }
    if (points.size < 2) throw new Error("有效采样集中在同一帧，请增加时长或检查测量");
    const eye = new Vector3(...camera.transform.position);
    const forward = new Vector3(...camera.target).sub(eye);
    const distance = forward.length();
    if (!(distance > 0.001)) throw new Error("请先为当前机位设置有效的取景目标");
    forward.normalize();
    const up = new Vector3(0, 1, 0).applyEuler(new Euler(...camera.transform.rotation));
    const right = forward.clone().cross(up).normalize();
    const vertical = 2 * distance * Math.tan((fov * Math.PI) / 360);
    const width = vertical * previsAspectValue(shot.aspectRatio);
    const range = Array.from(points);
    const count = Math.min(64, range.length);
    const lens: NonNullable<PrevisCamera["lensKeys"]> = [];
    let label: PrevisCameraMove = "static";
    let peak = 0;
    // 保留首尾，按实测时间落到可编辑帧。自动裁切不确定时沿用摄影机既有画幅。
    for (let i = 0; i < count; i++) {
        const [frame, p] = range[Math.round((i * (range.length - 1)) / (count - 1))];
        const time = frame / shot.fps;
        const dx = (p.pan - first.pan) * settings.strength,
            dy = (p.tilt - first.tilt) * settings.strength;
        const ratio = Math.max(0.1, Math.min(10, (p.zoom / first.zoom) ** settings.strength));
        const shift = right
            .clone()
            .multiplyScalar(dx * width)
            .addScaledVector(up, -dy * vertical);
        const offset = settings.dolly ? distance - Math.max(0.05, distance / ratio) : 0;
        const position = eye.clone().addScaledVector(forward, offset);
        const target = new Vector3(...camera.target).add(shift);
        if (settings.translate) position.add(shift);
        if (position.y < 0) throw new Error("建议机位会移入地下，请减小幅度、改用摇镜或升高原机位");
        const axis = target.clone().sub(position).normalize();
        const rolled = up.clone().applyAxisAngle(axis, (p.roll - first.roll) * settings.strength);
        const orientation = new Matrix4().lookAt(position, target, rolled);
        const rotation = new Euler().setFromRotationMatrix(orientation).toArray().slice(0, 3) as PrevisVec3;
        camera.keyframes.push({ id: nanoid(), time, easing: "linear", transform: { ...camera.transform, position: position.toArray() as PrevisVec3, rotation }, target: target.toArray() as PrevisVec3 });
        const focalLength = settings.dolly ? camera.focalLength : Math.max(1, Math.min(300, camera.focalLength * ratio));
        lens.push({ time, focalLength, aperture: camera.aperture, focusDistance: Math.max(0.1, camera.focusDistance - offset) });
        const scale = Math.log(ratio);
        const largest = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(scale));
        if (largest > peak) {
            peak = largest;
            label = largest === Math.abs(scale) ? (scale > 0 ? "push_in" : "pull_out") : largest === Math.abs(dx) ? (dx > 0 ? "pan_right" : "pan_left") : dy > 0 ? "tilt_down" : "tilt_up";
        }
    }
    if (lens.some((key) => key.focalLength !== camera.focalLength || key.focusDistance !== camera.focusDistance)) camera.lensKeys = lens;
    return label;
}

export function appendPrevisReferenceMotion(scene: PrevisScene, reference: PrevisReference, settings: ReferenceSettings): PrevisScene {
    const source = scene.shots.find((s) => s.id === scene.activeShotId);
    const rig = scene.cameras.find((c) => c.id === source?.cameraId);
    if (!source || !rig) throw new Error("请先选择已绑定机位的镜头");
    if (scene.cameras.length >= 32 || scene.shots.length >= 64) throw new Error("已达预演机位或镜头上限，请先整理场景");
    if (!Number.isFinite(settings.duration) || settings.duration < 0.1 || settings.duration > 60) throw new Error("镜头时长应在 0.1 至 60 秒之间");
    number(settings.strength, 0.1, 2);
    number(settings.minConfidence, 0, 1);
    const camera = initialPrevisPilotCamera(scene, rig, 0);
    const state = evaluatePrevisCamera(scene, rig, 0);
    camera.aperture = state.aperture;
    camera.focusDistance = state.focusDistance;
    camera.focusSubjectId = undefined;
    camera.subjectHeightRatio = undefined;
    camera.lensKeys = undefined;
    camera.name = uniquePrevisName(
        scene.cameras.map((c) => c.name),
        "参考机位",
    );
    const shot: PrevisShot = {
        id: nanoid(),
        name: uniquePrevisName(
            scene.shots.map((s) => s.name),
            "参考运镜",
        ),
        cameraId: camera.id,
        sourceDramaShotId: source.sourceDramaShotId,
        shotSize: source.shotSize,
        duration: settings.duration,
        fps: source.fps,
        aspectRatio: source.aspectRatio,
        cameraMove: "static",
        prompt: "",
    };
    if (reference.samples) {
        const frame = resolvePrevisViewFraming({ scene, mode: "camera", cameraId: rig.id, playhead: 0 });
        if (!frame) throw new Error("当前机位无法取景");
        shot.cameraMove = applyTrack(camera, shot, reference.samples, settings, frame.fov);
    } else if (settings.technique !== "static") {
        const technique = settings.technique;
        const info = resolvePrevisCameraTechnique(technique);
        if (!technique || !info) throw new Error("请选择一种运镜手法");
        if (info.subject === "required" && !scene.objects.some((o) => o.visible && o.kind !== "layout" && o.id === settings.subjectId)) throw new Error("请为跟拍选择可见的主体");
        camera.moves = [createPrevisCameraMove({ technique, start: 0, duration: shot.duration, subjectId: info.subject === "required" ? settings.subjectId : undefined }, shot.duration)];
        shot.cameraMove = resolvePrevisShotCameraMove({ cameras: [camera] }, shot);
    }
    return { ...scene, cameras: [...scene.cameras, camera], shots: [...scene.shots, shot], activeShotId: shot.id };
}
