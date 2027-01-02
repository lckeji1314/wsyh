import type { PrevisCamera, PrevisEnvironment, PrevisMotionPath, PrevisObject, PrevisScene, PrevisShot, PrevisWorld } from "@/types/previs";
import { previsActorArchetypeLabel, previsColorLabel, previsPoseLabel } from "@/lib/canvas/previs/previs-scene";
import { resolvePrevisCatalogProp, resolvePrevisLayoutTemplate } from "@/lib/canvas/previs/previs-prop-catalog";
import { formatPrevisTimeOfDay, PREVIS_GROUND_OPTIONS, PREVIS_WEATHER_OPTIONS } from "@/lib/canvas/previs/previs-world";
import { previsActorPositionAt, resolvePrevisTravelStyle } from "@/lib/canvas/previs/previs-travel";
import { previsCameraMovePhrase, resolvePrevisCameraTechnique } from "@/lib/canvas/previs/previs-camera-techniques";
import { planPrevisMotionPath, PREVIS_PATH_EASINGS } from "@/lib/canvas/previs/previs-motion-path";
import { evaluatePrevisCamera } from "@/lib/canvas/previs/previs-camera-moves";
import { PREVIS_MOTIONS } from "@/lib/canvas/previs/previs-motion";
import { createPrevisVisibility, previsVisibleAt } from "@/lib/canvas/previs/previs-object-bindings";

export const shotSizeLabels: Record<PrevisShot["shotSize"], string> = {
    extreme_wide: "大远景",
    wide: "远景",
    full: "全身景",
    medium: "中景",
    close_up: "近景特写",
    extreme_close_up: "大特写",
};

export const cameraMoveLabels: Record<PrevisShot["cameraMove"], string> = {
    static: "固定机位",
    push_in: "镜头缓慢推进",
    pull_out: "镜头缓慢拉远",
    pan_left: "镜头向左横摇",
    pan_right: "镜头向右横摇",
    tilt_up: "镜头向上摇摄",
    tilt_down: "镜头向下摇摄",
    orbit_left: "镜头向左环绕主体",
    orbit_right: "镜头向右环绕主体",
    handheld: "克制的手持摄影运动",
};

function clipTracks<T extends { start: number; duration: number }>(tracks: T[] | undefined, start: number, end: number) {
    return tracks?.flatMap((track) => {
        const from = Math.max(start, track.start);
        const until = Math.min(end, track.start + track.duration);
        return from < until ? [{ ...track, start: from, duration: until - from }] : [];
    });
}

/** 整段提示词保留至少一个输出帧可见的对象。只裁剪描述副本，摄影机求值仍使用完整原轨道。 */
function promptObjects(scene: PrevisScene, shot: PrevisShot) {
    const visibility = createPrevisVisibility(scene.objects);
    const objects: PrevisObject[] = [];
    const timings: string[] = [];
    for (const object of scene.objects) {
        const frames = visibility.frames(object, shot);
        if (!frames) continue;
        const start = frames.start / shot.fps;
        const end = Math.min(shot.duration, frames.end / shot.fps);
        const timed = start > 0 || end < shot.duration;
        if (timed) timings.push(`${object.name} 在 ${formatNumber(start)}–${formatNumber(end)} 秒可见`);
        if (!timed && !object.visibleRange && !object.travels?.length && !object.motions?.length) {
            objects.push(object);
            continue;
        }
        objects.push({
            ...object,
            visibleRange: timed ? { start, end } : undefined,
            travels: clipTracks(object.travels, start, end),
            motions: clipTracks(object.motions, start, end),
        });
    }
    const actors = objects.filter((item) => item.kind === "actor" || item.primitive === "character");
    return { objects, actors, timing: timings.join("；") };
}

export function compilePrevisPrompt(scene: PrevisScene, shot: PrevisShot) {
    const camera = scene.cameras.find((item) => item.id === shot.cameraId) || scene.cameras[0];
    const { objects: visibleObjects, actors, timing } = promptObjects(scene, shot);
    const moves = camera ? cameraMovesPrompt(visibleObjects, { ...camera, moves: clipTracks(camera.moves, 0, shot.duration) }) : "";
    return [
        shot.prompt.trim(),
        `镜头设计：${shotSizeLabels[shot.shotSize]}，${moves ? "运镜按下方时间线进行" : cameraMoveLabels[shot.cameraMove]}，时长 ${formatNumber(shot.duration)} 秒。`,
        camera ? cameraPrompt(camera, scene, shot, visibleObjects) : "",
        camera ? lensTrackPrompt(camera, shot) : "",
        moves,
        scene.world ? worldPrompt(scene.world) : environmentPrompt(scene.environment),
        layoutPrompt(visibleObjects),
        timing,
        travelPrompt(actors),
        pathPrompt(shot, visibleObjects, camera),
        actors.length ? `角色原型与颜色映射：${actors.map((actor) => `${previsActorArchetypeLabel(actor.archetype)}${actor.name}（${actor.color}）`).join("；")}。生成视频时保持每个角色的体型、轮廓和身份稳定。` : "",
        visibleObjects.some((item) => item.kind !== "layout")
            ? `空间调度：${visibleObjects
                  .filter((item) => item.kind !== "layout")
                  .map(objectPrompt)
                  .join("；")}。`
            : "",
        assetReferencePrompt(visibleObjects),
        scene.world ? "" : `灯光：${scene.lights.map((light) => `${light.name}${formatNumber(light.intensity)}强度${light.color}`).join("，")}。`,
        "保持角色、道具、空间方向、光线方向和镜头轴线连续，遵循真实摄影机透视与物理遮挡。",
    ]
        .filter(Boolean)
        .join("\n");
}

function environmentPrompt(environment?: PrevisEnvironment) {
    if (!environment || environment.mode !== "panorama" || !environment.url) return "背景环境：使用工作台灰色预览背景。";
    return `背景环境：使用已绑定的 360° 全景图作为空间背景，保持全景图的水平朝向与镜头旋转连续；白膜角色只参考站位、比例、动作和遮挡，不把全景图拉伸成普通平面。`;
}

function timeOfDayLabel(hours: number) {
    if (hours < 5 || hours >= 20) return "夜晚";
    if (hours < 8) return "清晨";
    if (hours < 11) return "上午";
    if (hours < 14) return "正午";
    if (hours < 17) return "午后";
    return "黄昏";
}

function worldPrompt(world: PrevisWorld) {
    const weather = PREVIS_WEATHER_OPTIONS.find((item) => item.value === world.weather)?.label ?? "晴";
    const ground = PREVIS_GROUND_OPTIONS.find((item) => item.value === world.ground)?.label ?? "草地";
    return `环境与光线：${timeOfDayLabel(world.timeOfDay)}（${formatPrevisTimeOfDay(world.timeOfDay)}），天气${weather}，远景为${ground}${world.horizon ? "与连绵远山" : ""}；光线方向、色温与阴影长度符合该时刻的太阳位置。`;
}

function layoutPrompt(objects: PrevisObject[]) {
    const layouts = objects.filter((item) => item.kind === "layout" && item.layout);
    if (!layouts.length) return "";
    return `场景布景：${layouts
        .map((item) => {
            const info = resolvePrevisLayoutTemplate(item.layout?.template);
            return `${item.name}（${info?.name ?? "布景"}，约 ${Math.round(item.layout?.size ?? 0)} 米见方${info ? `，${info.hint}` : ""}${item.layout?.crowd ? "，街上有往来行人" : ""}）`;
        })
        .join("；")}。白膜只表达建筑体量、街道走向与空间层次，生成时补全真实材质与细节。`;
}

function travelPrompt(actors: PrevisObject[]) {
    const lines = actors.flatMap((actor) =>
        (actor.travels ?? []).map((travel) => {
            const style = resolvePrevisTravelStyle(travel.style);
            const from = previsActorPositionAt(actor, travel.start);
            const to = previsActorPositionAt(actor, travel.start + travel.duration);
            const height = travel.height && travel.height > 0 ? `，离地约 ${formatNumber(travel.height)} 米` : "";
            const flash = travel.style === "teleport" ? "，原地残影消失、终点瞬间出现" : "";
            return `${actor.name} 在 ${formatNumber(travel.start)}–${formatNumber(travel.start + travel.duration)} 秒从 (${formatNumber(from[0])}, ${formatNumber(from[2])}) ${style.verb} (${formatNumber(to[0])}, ${formatNumber(to[2])})${height}${flash}`;
        }),
    );
    return lines.length ? `人物位移：${lines.join("；")}。移动方向、速度与时长与预演一致。` : "";
}

const FLYING_TRAVELS = new Set(["fly", "sword_fly", "float"]);

/** 运镜时间线：每段「起止秒 + 手法短语」；跟拍飞行 / 御剑的人物时补一句机位随之升空。 */
function cameraMovesPrompt(objects: PrevisObject[], camera: PrevisCamera) {
    const moves = (camera.moves ?? []).filter((move) => resolvePrevisCameraTechnique(move.technique)).toSorted((left, right) => left.start - right.start);
    if (!moves.length) return "";
    const lines = moves.map((move) => {
        const subject = move.subjectId && objects.find((item) => item.id === move.subjectId && (!item.visibleRange || (item.visibleRange.start < move.start + move.duration && move.start < item.visibleRange.end)));
        let phrase = previsCameraMovePhrase(move, subject ? { objects: [subject] } : undefined);
        if (move.technique === "follow" && subject) {
            const flight = subject.travels?.find((travel) => FLYING_TRAVELS.has(travel.style) && travel.start < move.start + move.duration && move.start < travel.start + travel.duration);
            if (flight) phrase += `，${subject.name}${resolvePrevisTravelStyle(flight.style).label}升空时机位一起升空、保持跟随`;
        }
        return `${formatNumber(move.start)}–${formatNumber(move.start + move.duration)} 秒${phrase}`;
    });
    return `运镜：${lines.join("；")}。机位运动的方向、幅度与节奏与预演一致。`;
}

/** 路径动画：起止时间、途经点数、运动规律、停留与最高离地高度。 */
function pathPrompt(shot: PrevisShot, objects: PrevisObject[], camera?: PrevisCamera) {
    const describe = (name: string, path: PrevisMotionPath, range?: PrevisObject["visibleRange"]) => {
        let plan;
        try {
            plan = planPrevisMotionPath(path, shot.duration);
        } catch {
            return "";
        }
        if (plan.stationary) return "";
        const start = Math.max(plan.start, range?.start ?? 0);
        const end = Math.min(plan.end, range?.end ?? shot.duration);
        if (start >= end) return "";
        const first = path.points[0];
        const last = path.points[path.points.length - 1];
        const law = PREVIS_PATH_EASINGS.find((item) => item.value === (path.easing ?? "linear"))?.label ?? "匀速";
        const summary = `${name} 在 ${formatNumber(start)}–${formatNumber(end)} 秒沿${path.curve ? "平滑曲线" : "折线"}路径${law}移动`;
        // 只截取一段路径时，完整路径的端点、全长和停留点不再适用。
        if (start !== plan.start || end !== plan.end) return summary;
        const top = Math.max(...path.points.map((point) => point[1]));
        const holds = (path.holds ?? []).map((value, index) => (value > 0 ? `在第 ${index + 1} 个途经点停留 ${formatNumber(value)} 秒` : "")).filter(Boolean);
        return [
            `${summary}，经过 ${path.points.length} 个途经点，从 (${formatNumber(first[0])}, ${formatNumber(first[2])}) 到 (${formatNumber(last[0])}, ${formatNumber(last[2])})，全长约 ${formatNumber(plan.length)} 米`,
            top > 0.05 ? `离地高度在 ${formatNumber(Math.min(...path.points.map((point) => point[1])))}–${formatNumber(top)} 米之间变化` : "",
            ...holds,
        ]
            .filter(Boolean)
            .join("，");
    };
    const lines = [...objects.filter((object) => object.motionPath).map((object) => describe(object.name, object.motionPath!, object.visibleRange)), camera?.motionPath ? describe(`摄影机${camera.name}`, camera.motionPath) : ""].filter(Boolean);
    return lines.length ? `路径运动：${lines.join("；")}。速度变化、停顿与高度起伏与预演一致。` : "";
}

function assetReferencePrompt(objects: PrevisObject[]) {
    const assets = objects.filter((object) => object.sourceNodeId || object.assetId);
    if (!assets.length) return "";
    return `资产引用：${assets.map((object) => `${object.name}${object.sourceNodeId ? `（画布图片节点 ${object.sourceNodeId}）` : `（3D 素材 ${object.assetId}）`}`).join("；")}。生成时优先参考这些已绑定资产，并保持其主体身份、构图关系和空间方向。`;
}

function lensTrackPrompt(camera: PrevisCamera, shot: PrevisShot) {
    const keys = (camera.lensKeys ?? []).filter((key) => key.time >= 0 && key.time < shot.duration).toSorted((a, b) => a.time - b.time);
    if (!keys.length) return "";
    return (
        "光学关键帧：" +
        keys.map((key) => [`${formatNumber(key.time)} 秒 ${formatNumber(key.focalLength)}mm`, `f/${formatNumber(key.aperture)}`, !camera.focusSubjectId && `对焦 ${formatNumber(key.focusDistance)} 米`].filter(Boolean).join("，")).join("；") +
        "。"
    );
}

function cameraPrompt(camera: PrevisCamera, scene: PrevisScene, shot: PrevisShot, objects: PrevisObject[]) {
    const first = { ...camera, ...evaluatePrevisCamera({ ...scene, activeShotId: shot.id }, camera, 0) };
    const [x, y, z] = first.position;
    const [tx, ty, tz] = first.target;
    const subject = camera.focusSubjectId && objects.find((item) => item.id === camera.focusSubjectId && previsVisibleAt(item, 0));
    const height = y < ty - 0.4 ? "低机位" : y > ty + 1.2 ? "高机位" : "平视机位";
    const distance = Math.hypot(x - tx, y - ty, z - tz);
    const tilt = (Math.atan2(ty - y, Math.hypot(tx - x, tz - z)) * 180) / Math.PI;
    const parameters = [
        camera.sensor && `${formatNumber(camera.sensor.width)}×${formatNumber(camera.sensor.height)}mm 传感器`,
        `${formatNumber(first.focalLength)}mm 焦段，f/${formatNumber(first.aperture)} 光圈`,
        `焦点距离 ${formatNumber(first.focusDistance)} 米`,
        subject && `跟焦${subject.name}`,
        subject && camera.subjectHeightRatio && `主体占画面高度约 ${formatNumber(100 * camera.subjectHeightRatio)}%`,
        `${height}，离地 ${formatNumber(y)} 米，${tilt < 0 ? "俯" : "仰"}角 ${formatNumber(Math.abs(tilt))}°`,
        `机位距取景目标约 ${formatNumber(distance)} 米，镜头指向 (${formatNumber(tx)}, ${formatNumber(ty)}, ${formatNumber(tz)})`,
    ];
    return `摄影机：${parameters.filter(Boolean).join("，")}。`;
}

/** 分镜回写只描述预演本身，禁止把来源脚本、整段提示词和内部资源编号再次写回。 */
export function compilePrevisShotNotes(scene: PrevisScene, shot: PrevisShot) {
    const camera = scene.cameras.find((item) => item.id === shot.cameraId);
    if (!camera) throw new Error("镜头尚未绑定有效机位");
    const first = evaluatePrevisCamera({ ...scene, activeShotId: shot.id }, camera, 0);
    // 同一机位可被不同时长的镜头复用。回写只引用本镜时间范围内的动作。
    const moves = clipTracks(camera.moves, 0, shot.duration)?.toSorted((a, b) => a.start - b.start);
    const movement = moves?.map((m) => resolvePrevisCameraTechnique(m.technique)?.label).filter(Boolean) ?? [];
    const motion = movement.length ? movement.slice(0, 3).join("、") + (movement.length > 3 ? "等" : "") : camera.motionPath ? "沿路径运镜" : camera.keyframes.length > 1 ? "关键帧运镜" : cameraMoveLabels[shot.cameraMove];
    const { objects, actors, timing } = promptObjects(scene, shot);
    const actions = actors.flatMap((actor) => (actor.motions ?? []).filter((m) => PREVIS_MOTIONS[m.motion]).map((m) => `${actor.name} 在 ${formatNumber(m.start)}–${formatNumber(m.start + m.duration)} 秒${PREVIS_MOTIONS[m.motion].label}`));
    const action = [travelPrompt(actors), pathPrompt(shot, actors), actions.join("；")].filter(Boolean).join("\n");
    const imagePrompt = [shotSizeLabels[shot.shotSize], shot.aspectRatio && shot.aspectRatio !== "auto" && shot.aspectRatio, cameraPrompt(camera, scene, shot, objects)].filter(Boolean).join("，");
    const videoPrompt = [cameraMovesPrompt(objects, { ...camera, moves }) || motion, pathPrompt(shot, [], camera), lensTrackPrompt(camera, shot), timing, action].filter(Boolean).join("\n");
    return { camera: `${motion} · ${formatNumber(first.focalLength)}mm · 机高 ${formatNumber(first.position[1])} 米`, action, imagePrompt, videoPrompt };
}

function objectPrompt(object: PrevisObject) {
    const [x, y, z] = object.transform.position;
    const pose = object.pose ? `，姿势${previsPoseLabel(object.pose)}` : "";
    const archetype = object.kind === "actor" || object.primitive === "character" ? `，角色原型${previsActorArchetypeLabel(object.archetype)}` : "";
    const color = object.kind === "actor" || object.primitive === "character" ? `，${previsColorLabel(object.color)}参考色` : "";
    const catalog = object.kind === "prop" ? resolvePrevisCatalogProp(object.propId) : undefined;
    const kindLabel = catalog && catalog.name !== object.name ? `（${catalog.name}）` : "";
    return `${object.name}${kindLabel}${archetype}${color}位于 (${formatNumber(x)}, ${formatNumber(y)}, ${formatNumber(z)})${pose}`;
}

function formatNumber(value: number) {
    return Number(value.toFixed(2));
}
