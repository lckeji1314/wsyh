import {
    Color,
    DoubleSide,
    Euler,
    HalfFloatType,
    Matrix4,
    Mesh,
    MeshBasicMaterial,
    MeshDepthMaterial,
    MeshNormalMaterial,
    MeshStandardMaterial,
    NoToneMapping,
    OrthographicCamera,
    PerspectiveCamera,
    SRGBColorSpace,
    Vector3,
    Vector4,
    WebGLRenderTarget,
    type Material,
    type Object3D,
    type Scene,
} from "three";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { applyClaySceneMaterials } from "@/lib/canvas/previs/previs-clay-materials";
import { PREVIS_AUTO_ASPECT_FALLBACK, previsAspectValue, resolvePrevisDepthRange, resolvePrevisOutputSize } from "@/lib/canvas/previs/previs-optics";
import { interpolatePrevisTransform } from "@/lib/canvas/previs/previs-scene";
import { evaluatePrevisCamera } from "@/lib/canvas/previs/previs-camera-moves";
import { createPrevisVisibility, evaluatePrevisBindings } from "@/lib/canvas/previs/previs-object-bindings";
import { preparePrevisCaptureEnvironment } from "@/lib/canvas/previs/previs-render-quality";
import { PrevisDepthOfField } from "@/lib/canvas/previs/previs-depth-of-field";
import { resolvePrevisRenderLens } from "@/lib/canvas/previs/previs-camera-focus";
import { drawPrevisPoseFrame } from "@/lib/canvas/previs/previs-pose-output";
import { recordPrevisTiming } from "@/lib/canvas/previs/previs-performance";
import { resolvePrevisActiveShot, resolvePrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import { PREVIS_WORLD_CAMERA_FAR } from "@/lib/canvas/previs/previs-world";
import type { PrevisRenderMode, PrevisScene, PrevisVec3 } from "@/types/previs";
import type { CaptureContext } from "./previs-viewport";

export type PrevisCaptureOptions = { longEdge?: number; depthNear?: number; depthFar?: number; signal?: AbortSignal; shotId?: string; time?: number; primeEncoder?: boolean; objectMaskId?: string; forMp4Transcode?: boolean };
export type PrevisCaptureSource = () => CaptureContext | null;

// 单帧按采样时刻等待。录制和连播预先检查参与任一输出帧的资产，不等到切镜或演员入画才发现失败。
type CaptureScope = number | readonly { duration: number; fps: number }[];
const visibilityPlans = new WeakMap<PrevisScene["objects"], ReturnType<typeof createPrevisVisibility>>();

function captureVisibility(document: PrevisScene) {
    let plan = visibilityPlans.get(document.objects);
    if (!plan) {
        plan = createPrevisVisibility(document.objects);
        visibilityPlans.set(document.objects, plan);
    }
    return plan;
}

/** 一个镜头在预览、监看、单帧和录制中使用同一米制范围。 */
export function resolvePrevisShotDepthRange(scene: PrevisScene, shotId = scene.activeShotId) {
    const shot = scene.shots.find((item) => item.id === shotId);
    const camera = scene.cameras.find((item) => item.id === shot?.cameraId);
    if (!shot || !camera) return { near: 0, far: 30 };
    const doc = scene.activeShotId === shot.id ? scene : { ...scene, activeShotId: shot.id };
    const visibility = captureVisibility(scene);
    const samples = new Map<number, PrevisVec3[]>();
    const last = Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1);
    const cameraFrames = new Set<number>();
    if (camera.keyframes.length || camera.moves?.length || camera.focusSubjectId) {
        for (let i = 1; i < 4; i++) cameraFrames.add(Math.round((last * i) / 4));
        // 掌镜和烘焙轨道可能逐帧记点，限制全部道具共用的机位采样数。
        const stride = Math.max(1, Math.ceil(camera.keyframes.length / 24));
        for (let i = 0; i < camera.keyframes.length; i += stride) cameraFrames.add(Math.round(camera.keyframes[i].time * shot.fps));
    }
    const point = new Vector3(),
        vector = new Vector3(),
        rotation = new Euler();
    for (const item of scene.objects) {
        const frames = visibility.frames(item, shot);
        if (!frames) continue;
        const parent = item.binding && visibility.byId.get(item.binding.parentId);
        const reference = item.binding?.reference;
        const inverse = Array.isArray(reference) && reference.length === 16 ? new Matrix4().fromArray(reference) : null;
        if (parent && (!inverse || !inverse.elements.every(Number.isFinite) || Math.abs(inverse.determinant()) <= 1e-12)) continue;
        inverse?.invert();
        const indices = new Set([frames.start, frames.end - 1]);
        for (const frame of cameraFrames) if (frame >= frames.start && frame < frames.end) indices.add(frame);
        // 关键点可能落在两帧之间，只取实际输出且父子均可见的帧。
        for (const track of [item.keyframes, parent?.keyframes]) {
            if (!track) continue;
            for (const key of track) {
                const f = key.time * shot.fps;
                if (f >= frames.start && f < frames.end) indices.add(Math.floor(f));
                if (f > frames.start - 1 && f <= frames.end - 1) indices.add(Math.ceil(f));
            }
        }
        for (const frame of indices) {
            const time = frame / shot.fps;
            let position = interpolatePrevisTransform(item.transform, item.keyframes, time).position;
            if (parent && inverse) {
                // 与绑定求值同序，先回到绑定参考系再应用父级变换。纯文档无实时骨架，关节位置以演员根近似。
                const pose = interpolatePrevisTransform(parent.transform, parent.keyframes, time);
                if (Math.abs(pose.scale[0] * pose.scale[1] * pose.scale[2]) <= 1e-12) continue;
                position = point
                    .set(...position)
                    .applyMatrix4(inverse)
                    .multiply(vector.set(...pose.scale))
                    .applyEuler(rotation.set(...pose.rotation))
                    .add(vector.set(...pose.position))
                    .toArray();
            }
            const positions = samples.get(frame);
            if (positions) positions.push(position);
            else samples.set(frame, [position]);
        }
    }
    // 一次估算复用同帧机位。出画后镜头移动不应改变已离场物体的测距。
    let near = Infinity,
        far = 0;
    for (const [frame, objectPositions] of samples) {
        const cameraPosition = evaluatePrevisCamera(doc, camera, frame / shot.fps).position;
        const range = resolvePrevisDepthRange({ cameraPositions: [cameraPosition], objectPositions });
        near = Math.min(near, range.near);
        far = Math.max(far, range.far);
    }
    return samples.size ? { near, far } : { near: 0, far: 30 };
}

/** 加载中的模型、背板、全景图不能以占位物进入导出。预览正常可操作。 */
function assetsReady(context: CaptureContext, scope: CaptureScope) {
    const { document, scene, assetStates } = context;
    let ready = true;
    if (document.environment?.mode === "panorama" && document.environment.url) {
        const state = scene.userData.previsPanorama;
        if (state?.status === "error") throw new Error("全景图加载失败，请重新载入背景后再导出");
        ready = state?.status === "ready" && state.url === document.environment.url;
    }
    for (const item of document.objects) {
        if (!item.visible || !(item.kind === "actor" || item.primitive === "character" || item.kind === "model" || (item.kind === "billboard" && item.url))) continue;
        if (item.visibleRange || item.binding) {
            const visibility = captureVisibility(document);
            if (typeof scope === "number" ? !visibility.at(item, scope) : !scope.some((shot) => visibility.frames(item, shot))) continue;
        }
        const status = assetStates.get(item.id);
        if (status === "error") throw new Error(`「${item.name}」加载失败，请重试后再导出`);
        if (status !== "ready") ready = false;
    }
    return ready;
}

export async function waitForPrevisAssets(source: PrevisCaptureSource, signal?: AbortSignal, requested?: CaptureScope) {
    signal?.throwIfAborted();
    const initial = source();
    if (!initial || initial.gl.getContext().isContextLost()) throw new Error("3D 视口尚未就绪或已失去上下文");
    const active = resolvePrevisActiveShot(initial.document);
    const scope = requested ?? (active ? [active] : []);
    if (typeof scope === "number" ? !Number.isFinite(scope) : !scope.length) throw new Error("没有有效的镜头或采样时间");
    if (assetsReady(initial, scope)) return;
    await new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + 30000;
        const cleanup = () => {
            window.clearInterval(timer);
            signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
            cleanup();
            reject(signal?.reason);
        };
        const timer = window.setInterval(() => {
            try {
                const current = source();
                if (!current || current.gl !== initial.gl || current.document.id !== initial.document.id || current.gl.getContext().isContextLost()) throw new Error("加载期间已切换场景或渲染器，请重试");
                if (performance.now() > deadline) throw new Error("仍有模型或贴图未加载完成，请稍后重试");
                if (!assetsReady(current, scope)) return;
                cleanup();
                resolve();
            } catch (error) {
                cleanup();
                reject(error);
            }
        }, 50);
        signal?.addEventListener("abort", abort, { once: true });
    });
}

function suspendSelection(mesh: Mesh, restore: Array<() => void>, seen: Set<Material>) {
    const unselect = (material: Material) => {
        if (!(material instanceof MeshStandardMaterial) || seen.has(material)) return;
        const { previsBaseColor, previsBaseEmissive } = material.userData;
        if (previsBaseColor == null && !previsBaseEmissive) return;
        seen.add(material);
        const color = material.color.clone();
        const emissive = material.emissive.clone();
        const intensity = material.emissiveIntensity;
        restore.push(() => {
            material.color.copy(color);
            material.emissive.copy(emissive);
            material.emissiveIntensity = intensity;
        });
        if (previsBaseColor != null) material.color.set(previsBaseColor);
        material.emissive.set(previsBaseEmissive?.[0] ?? 0);
        material.emissiveIntensity = previsBaseEmissive?.[1] ?? 0;
    };
    if (Array.isArray(mesh.material)) mesh.material.forEach(unselect);
    else unselect(mesh.material);
}

/** 定时出画仍需输出一张黑色遮罩以对齐帧号。目标被删除、手动隐藏或父绑定无效时仍报错。 */
function timedMaskIsEmpty(data: PrevisScene, objectId: string, time: number) {
    const visibility = captureVisibility(data);
    const target = visibility.byId.get(objectId);
    const parent = target?.binding && visibility.byId.get(target.binding.parentId);
    if (!target?.visible || (target.binding && (!parent?.visible || parent.binding))) throw new Error("选中的遮罩对象不可见或已被删除");
    return !visibility.at(target, time);
}

/** 遮罩保留遮挡者的深度，只有目标物体在镜头中可见的像素为白色。 */
function applyObjectMask(scene: Scene, objectId: string, restore: Array<() => void>) {
    const target = new MeshBasicMaterial({ color: 0xffffff, fog: false, side: DoubleSide });
    const occluder = new MeshBasicMaterial({ color: 0, fog: false, side: DoubleSide });
    // 屏蔽实例颜色，避免多实例遮罩混入原布景配色。
    target.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace("#include <opaque_fragment>", "gl_FragColor = vec4(1.0);");
    };
    const originals = new Map<Mesh, Mesh["material"]>();
    restore.push(() => {
        for (const [mesh, original] of originals) mesh.material = original;
        target.dispose();
        occluder.dispose();
    });
    let found = false;
    scene.traverseVisible((node) => {
        if (!(node instanceof Mesh)) return;
        let object: Object3D | null = node;
        while (object && !object.userData.previsObjectId) object = object.parent;
        const selected = object?.userData.previsObjectId === objectId;
        found ||= selected;
        originals.set(node, node.material);
        node.material = selected ? target : occluder;
    });
    if (!found) throw new Error("选中的遮罩对象不可见或已被删除");
}

/** 近白远黑，固定米制范围。禁止逐帧自动归一化，否则深度视频会闪烁。 */
export function createPrevisDepthMaterial(near: number, far: number) {
    if (!Number.isFinite(near) || !Number.isFinite(far) || near < 0 || far <= near) throw new Error("深度范围必须满足 0 ≤ 近端 < 远端");
    const material = new MeshDepthMaterial();
    const captureNear = { value: 0.05 };
    const captureFar = { value: 500 };
    const ortho = { value: false };
    material.onBeforeCompile = (shader) => {
        shader.uniforms.depthNear = { value: near };
        shader.uniforms.depthFar = { value: far };
        shader.uniforms.captureNear = captureNear;
        shader.uniforms.captureFar = captureFar;
        shader.uniforms.ortho = ortho;
        shader.fragmentShader = `uniform bool ortho; uniform float depthNear; uniform float depthFar; uniform float captureNear; uniform float captureFar;\n${shader.fragmentShader}`.replace(
            "1.0 - fragCoordZ",
            "1.0 - clamp(((ortho ? mix(captureNear, captureFar, fragCoordZ) : -perspectiveDepthToViewZ(fragCoordZ, captureNear, captureFar)) - depthNear) / (depthFar - depthNear), 0.0, 1.0)",
        );
    };
    material.onBeforeRender = (_renderer, _scene, camera) => {
        if (camera instanceof PerspectiveCamera || camera instanceof OrthographicCamera) {
            captureNear.value = camera.near;
            captureFar.value = camera.far;
            ortho.value = camera instanceof OrthographicCamera;
        }
    };
    return material;
}

/** 截图、录制、第二屏共用一个镜头渲染出口，不改变编辑视口尺寸或活动相机。 */
export function createPrevisShotSurface(source: PrevisCaptureSource, options: PrevisCaptureOptions = {}) {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器无法创建捕捉画布");
    const camera = new PerspectiveCamera();
    const target = new WebGLRenderTarget(2, 2);
    // 颜色先保留 HDR 线性值，再做显示转换；数据 pass 始终写无色彩转换的独立字节目标。
    // 不能在已分配的同一纹理上切换 sRGB/线性格式，否则深度读回可能被硬件编码。
    const colorTarget = new WebGLRenderTarget(2, 2, { type: HalfFloatType });
    const output = new OutputPass();
    const dof = new PrevisDepthOfField();
    const clay = new MeshStandardMaterial({ color: "#d6d9dd", roughness: 0.88, metalness: 0 });
    let depth: { data: PrevisScene; shotId: string; material: MeshDepthMaterial } | undefined;
    const getDepth = (data: PrevisScene, shotId: string) => {
        if (depth?.data !== data || depth.shotId !== shotId) {
            const range = resolvePrevisShotDepthRange(data, shotId);
            const material = createPrevisDepthMaterial(options.depthNear ?? range.near, options.depthFar ?? range.far);
            depth?.material.dispose();
            depth = { data, shotId, material };
        }
        return depth.material;
    };
    const normal = new MeshNormalMaterial();
    let pixels = new Uint8Array(16);
    let image = new ImageData(2, 2);
    let disposed = false;
    // 自适应画幅取会话开始时的视口比例并冻结：录制或监看期间调整窗口不能改变输出尺寸。
    let viewportAspect: number | undefined;
    let lastFrame: { gl: CaptureContext["gl"]; document: CaptureContext["document"]; renderCount: number; mode: PrevisRenderMode; time: number; shotId: string } | null = null;
    return {
        canvas,
        needsRender(mode: PrevisRenderMode, time = options.time, shotId = options.shotId) {
            const context = source();
            if (disposed || !context || context.gl.getContext().isContextLost()) {
                lastFrame = null;
                return false;
            }
            const { gl, document: data, playhead } = context;
            if (!assetsReady(context, time ?? playhead)) return false;
            // 主视口按需绘制；模型、纹理异步就绪或交互预览也会产生新帧，不一定修改文档。
            return (
                !lastFrame || lastFrame.gl !== gl || lastFrame.document !== data || lastFrame.renderCount !== gl.info.render.frame || lastFrame.mode !== mode || lastFrame.time !== (time ?? playhead) || lastFrame.shotId !== (shotId ?? data.activeShotId)
            );
        },
        render(mode: PrevisRenderMode, time = options.time, shotId = options.shotId, queueRead?: (read: Promise<void>) => void) {
            if (disposed) throw new Error("捕捉会话已关闭");
            options.signal?.throwIfAborted();
            const started = performance.now();
            const context = source();
            if (!context || context.gl.getContext().isContextLost()) throw new Error("3D 视口尚未就绪或已失去上下文");
            if (!assetsReady(context, time ?? context.playhead)) throw new Error("模型和贴图仍在加载，请稍后重试");
            const { gl, scene, document: data, playhead } = context;
            viewportAspect ??= readPrevisViewportAspect(gl.domElement) ?? PREVIS_AUTO_ASPECT_FALLBACK;
            // 仅给本次求值指定镜头，焦段和画幅也必须按该镜头换算。禁止回落到其他镜头的画面。
            const document = shotId === undefined || data.activeShotId === shotId ? data : { ...data, activeShotId: shotId };
            const shot = resolvePrevisActiveShot(document);
            if (shotId !== undefined && shot?.id !== shotId) throw new Error("指定的镜头已不存在");
            const framing = resolvePrevisViewFraming({ scene: document, mode: "camera", playhead: time ?? playhead, viewportAspect });
            if (!shot || !framing || !data.cameras.some((item) => item.id === shot.cameraId)) throw new Error("镜头未绑定有效摄影机");
            const { width, height } = resolvePrevisOutputSize(previsAspectValue(shot.aspectRatio, viewportAspect), options.longEdge ?? 1280);
            if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width;
                canvas.height = height;
                target.setSize(width, height);
                colorTarget.setSize(width, height);
                pixels = new Uint8Array(width * height * 4);
                image = new ImageData(width, height);
            }
            camera.position.set(...framing.position);
            camera.up.set(...framing.up);
            camera.lookAt(...framing.target);
            camera.fov = framing.fov;
            camera.aspect = width / height;
            camera.near = framing.near;
            // 世界环境的地面与远山远超镜头默认 500m 远裁剪面。
            camera.far = data.world ? Math.max(framing.far, PREVIS_WORLD_CAMERA_FAR) : framing.far;
            camera.updateProjectionMatrix();
            camera.updateMatrixWorld(true);
            const previousTarget = gl.getRenderTarget();
            const viewport = gl.getViewport(new Vector4());
            const scissor = gl.getScissor(new Vector4());
            const scissorTest = gl.getScissorTest();
            const previousMaterial = scene.overrideMaterial;
            const background = scene.background;
            const toneMapping = gl.toneMapping;
            const clearColor = gl.getClearColor(new Color());
            const clearAlpha = gl.getClearAlpha();
            const shadowAutoUpdate = gl.shadowMap.autoUpdate;
            const shadowNeedsUpdate = gl.shadowMap.needsUpdate;
            const resume = context.suspendDisplayMaterialOverride();
            const hidden: Object3D[] = [];
            const restore: Array<() => void> = [];
            const selectedMaterials = new Set<Material>();
            const evaluators: Object3D[] = [];
            const shadowEnabled = gl.shadowMap.enabled;
            try {
                // 导出的对象和灯光可能处于另一帧，不能沿用交互期冻结的阴影。
                gl.shadowMap.autoUpdate = true;
                const controlPass = mode === "depth" || mode === "normal" || mode === "pose" || !!options.objectMaskId;
                if (controlPass) gl.shadowMap.enabled = false;
                if (scene.userData.previsFullDetail) restore.push(scene.userData.previsFullDetail());
                if (options.objectMaskId && scene.userData.previsIndividualMeshes) restore.push(scene.userData.previsIndividualMeshes());
                scene.traverse((object) => {
                    // 天空、雨雪只属于成片：控制图里会被 overrideMaterial 画成实体遮挡。
                    if (object.visible && (isPrevisCaptureHelper(object) || (controlPass && object.userData.previsDataPassExclude))) {
                        hidden.push(object);
                        object.visible = false;
                    }
                    if (object.userData.previsEvaluate) {
                        evaluators.push(object);
                        object.userData.previsEvaluate(time ?? playhead);
                    }
                    if (!controlPass && object instanceof Mesh) suspendSelection(object, restore, selectedMaterials);
                });
                evaluatePrevisBindings(scene, data.objects, time ?? playhead);
                scene.updateMatrixWorld();
                if (options.objectMaskId ? timedMaskIsEmpty(data, options.objectMaskId, time ?? playhead) : mode === "pose") {
                    if (options.objectMaskId) {
                        ctx.save();
                        ctx.fillStyle = "black";
                        ctx.fillRect(0, 0, width, height);
                        ctx.restore();
                    } else if (!drawPrevisPoseFrame(ctx, scene, data, camera, time ?? playhead)) {
                        throw new Error("没有可投影的演员骨骼，请先添加演员或映射模型骨骼");
                    }
                    lastFrame = { gl, document: data, renderCount: gl.info.render.frame, mode, time: time ?? playhead, shotId: shot.id };
                    return canvas;
                }
                scene.overrideMaterial = options.objectMaskId ? null : mode === "depth" ? getDepth(data, shot.id) : mode === "normal" ? normal : null;
                if (mode === "clay" && !options.objectMaskId) restore.push(applyClaySceneMaterials(scene, clay));
                restore.push(preparePrevisCaptureEnvironment(gl, scene, camera, options.objectMaskId ? "depth" : mode, time ?? playhead));
                if (mode !== "beauty") scene.background = new Color(mode === "depth" || mode === "pose" ? "#000000" : "#d8dde3");
                if (options.objectMaskId) {
                    applyObjectMask(scene, options.objectMaskId, restore);
                    scene.background = new Color(0);
                }
                const dataPass = controlPass;
                // 视口的纯色背景直接清屏，不受 tone mapping 影响；输出时保持同样语义。
                const flatBackground = !dataPass && scene.background instanceof Color ? scene.background.clone().getHex(SRGBColorSpace) : null;
                if (flatBackground !== null) {
                    scene.background = null;
                    gl.setClearColor(0x000000, 0);
                }
                if (dataPass) gl.toneMapping = NoToneMapping;
                const lens = !dataPass && mode === "beauty" && framing.lens?.depthOfField ? resolvePrevisRenderLens(framing, document, scene, camera.aspect) : undefined;
                const focus = lens && dof.prepare(gl, colorTarget, lens);
                gl.setRenderTarget(dataPass ? target : colorTarget);
                gl.setScissorTest(false);
                gl.clear();
                gl.render(scene, camera);
                if (!dataPass) output.render(gl, target, focus ? dof.apply(gl, colorTarget, camera, lens) : colorTarget, 0, false);
                const readStarted = performance.now();
                const finish = () => {
                    recordPrevisTiming("readPixels", performance.now() - readStarted);
                    options.signal?.throwIfAborted();
                    if (gl.getContext().isContextLost()) throw new Error("读取画面时已失去 3D 上下文");
                    if (flatBackground !== null) {
                        const rgb = [(flatBackground >> 16) & 255, (flatBackground >> 8) & 255, flatBackground & 255];
                        for (let i = 0; i < pixels.length; i += 4) {
                            if (pixels[i + 3] === 255) continue;
                            const alpha = pixels[i + 3] / 255;
                            for (let channel = 0; channel < 3; channel++) pixels[i + channel] = Math.round(pixels[i + channel] * alpha + rgb[channel] * (1 - alpha));
                            pixels[i + 3] = 255;
                        }
                    }
                    for (let y = 0; y < height; y++) image.data.set(pixels.subarray((height - y - 1) * width * 4, (height - y) * width * 4), y * width * 4);
                    ctx.putImageData(image, 0, 0);
                };
                const readSync = () => {
                    gl.readRenderTargetPixels(target, 0, 0, width, height, pixels);
                    finish();
                };
                const device = gl.getContext();
                // 异步仅用于独占 surface 的截图；实时监看和录制必须同步拿到整帧。
                if (queueRead && "fenceSync" in device && typeof gl.readRenderTargetPixelsAsync === "function") {
                    const pending = gl.readRenderTargetPixelsAsync(target, 0, 0, width, height, pixels);
                    device.bindBuffer(device.PIXEL_PACK_BUFFER, null);
                    queueRead(
                        pending.then(finish, () => {
                            options.signal?.throwIfAborted();
                            if (device.isContextLost()) throw new Error("读取画面时已失去 3D 上下文");
                            readSync();
                        }),
                    );
                } else {
                    readSync();
                }
            } finally {
                for (let i = restore.length - 1; i >= 0; i--) restore[i]();
                gl.shadowMap.enabled = shadowEnabled;
                gl.shadowMap.autoUpdate = shadowAutoUpdate;
                if (!shadowAutoUpdate) gl.shadowMap.needsUpdate = shadowNeedsUpdate || (time ?? playhead) !== playhead;
                scene.overrideMaterial = previousMaterial;
                scene.background = background;
                hidden.forEach((object) => {
                    object.visible = true;
                });
                for (const object of evaluators) object.userData.previsEvaluate(playhead);
                evaluatePrevisBindings(scene, data.objects, playhead);
                scene.updateMatrixWorld();
                gl.toneMapping = toneMapping;
                gl.setClearColor(clearColor, clearAlpha);
                gl.setRenderTarget(previousTarget);
                gl.setViewport(viewport);
                gl.setScissor(scissor);
                gl.setScissorTest(scissorTest);
                resume();
                recordPrevisTiming("capture", performance.now() - started);
            }
            // 在离屏渲染后采样，避免监看自己的绘制再次触发下一帧。
            lastFrame = { gl, document: data, renderCount: gl.info.render.frame, mode, time: time ?? playhead, shotId: shotId ?? data.activeShotId };
            return canvas;
        },
        dispose() {
            disposed = true;
            lastFrame = null;
            target.dispose();
            colorTarget.dispose();
            output.dispose();
            depth?.material.dispose();
            dof.dispose();
            clay.dispose();
            normal.dispose();
        },
    };
}

export async function captureFrame(source: PrevisCaptureSource, mode: PrevisRenderMode, options?: PrevisCaptureOptions) {
    const time = options?.time ?? source()?.playhead;
    await waitForPrevisAssets(source, options?.signal, time);
    const surface = createPrevisShotSurface(source, options);
    try {
        let pending: Promise<void> | undefined;
        surface.render(mode, time, options?.shotId, (read) => {
            pending = read;
        });
        if (pending) await pending;
        options?.signal?.throwIfAborted();
        return await canvasToBlob(surface.canvas);
    } finally {
        surface.dispose();
    }
}

/**
 * 首次启动编码器时浏览器只会缓存有限帧。先用静帧启动一次并丢弃该片段，
 * 再从镜头零点计时，避免快速送完的短镜头只剩前半段。
 */
async function primePrevisRecorder(recorder: MediaRecorder, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const listeners = new AbortController();
    try {
        await new Promise<void>((resolve, reject) => {
            const options = { signal: listeners.signal };
            signal?.addEventListener("abort", () => reject(signal.reason), options);
            document.addEventListener(
                "visibilitychange",
                () => {
                    if (document.hidden) reject(new Error("录制已中止：请保持世界引擎标签页可见"));
                },
                options,
            );
            AbortSignal.timeout(10000).addEventListener("abort", () => reject(new Error("视频编码器启动超时")), options);
            recorder.addEventListener("start", () => recorder.stop(), options);
            recorder.addEventListener("stop", () => resolve(), options);
            recorder.addEventListener("error", () => reject(new Error("视频编码器启动失败")), options);
            recorder.start(250);
        });
    } finally {
        listeners.abort();
    }
}

/** 仅在送入现有 MP4 转码器前使用。IVF 的时间基为 1/fps，每个包以帧号计时。 */
export async function encodePrevisFrames(canvas: HTMLCanvasElement, render: (time: number) => void, frameCount: number, fps: number, signal?: AbortSignal): Promise<Blob | null> {
    if (!Number.isInteger(fps) || typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return null;
    const { width, height } = canvas;
    const config: VideoEncoderConfig = { codec: "vp8", width, height, framerate: fps, bitrate: 8_000_000, latencyMode: "quality" };
    const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
    signal?.throwIfAborted();
    if (!support?.supported) return null;
    const header = new Uint8Array(32);
    header.set([68, 75, 73, 70, 0, 0, 32, 0, 86, 80, 56, 48]); // DKIF, version 0, VP80
    const view = new DataView(header.buffer);
    view.setUint16(12, width, true);
    view.setUint16(14, height, true);
    view.setUint32(16, fps, true);
    view.setUint32(20, 1, true);
    view.setUint32(24, frameCount, true);
    const packets: BlobPart[] = [header];
    let failure: Error | undefined;
    const encoder = new VideoEncoder({
        output(chunk) {
            const index = Math.round((chunk.timestamp * fps) / 1_000_000);
            if (index !== packets.length - 1 || !chunk.byteLength) {
                failure = new Error("视频帧丢失或顺序异常");
                return;
            }
            const packet = new Uint8Array(12 + chunk.byteLength);
            const data = new DataView(packet.buffer);
            data.setUint32(0, chunk.byteLength, true);
            data.setUint32(4, index, true);
            chunk.copyTo(packet.subarray(12));
            packets.push(packet);
        },
        error(error) {
            failure = error;
        },
    });
    const close = () => {
        if (encoder.state !== "closed") encoder.close();
    };
    const onHidden = () => {
        if (!document.hidden) return;
        failure = new Error("录制已中止：请保持世界引擎标签页可见");
        close();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        encoder.configure(config);
        signal?.addEventListener("abort", close, { once: true });
        document.addEventListener("visibilitychange", onHidden);
        onHidden();
        const timestamp = (i: number) => Math.round((i * 1_000_000) / fps);
        for (let i = 0; i < frameCount; i++) {
            signal?.throwIfAborted();
            if (failure) throw failure;
            if (i) render(i / fps); // 首帧已用于确定画幅。
            const frame = new VideoFrame(canvas, { timestamp: timestamp(i), duration: timestamp(i + 1) - timestamp(i) });
            try {
                encoder.encode(frame, { keyFrame: i % (2 * fps) === 0 });
            } finally {
                frame.close();
            }
            // 限制待编码帧数，及时让出主线程。超时或取消时关闭编码器，拒绝未完成的 flush。
            if ((i + 1) % 4 === 0 || i + 1 === frameCount) {
                timer = setTimeout(() => {
                    failure = new Error("视频编码超时");
                    close();
                }, 15000);
                await encoder.flush();
                clearTimeout(timer);
            }
        }
        if (failure) throw failure;
        if (packets.length !== frameCount + 1) throw new Error("视频帧数与镜头不一致");
        return new Blob(packets, { type: "video/x-ivf" });
    } catch (error) {
        signal?.throwIfAborted();
        throw failure ?? error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", close);
        document.removeEventListener("visibilitychange", onHidden);
        close();
    }
}

/** 导出按镜头时间求值，不依赖播放头循环，也不修改工作台状态。 */
export async function recordCanvas(source: PrevisCaptureSource, duration: number, fps: number, mode: PrevisRenderMode = "clay", options: PrevisCaptureOptions = {}) {
    if (!Number.isFinite(duration) || duration <= 0 || duration > 60 || !Number.isFinite(fps) || fps < 1 || fps > 60) throw new Error("录制时长或帧率无效");
    await waitForPrevisAssets(source, options.signal, [{ duration, fps }]);
    const started = performance.now();
    const finalFrame = Math.max(0, Math.ceil(duration * fps - 1e-8) - 1);
    const surface = createPrevisShotSurface(source, options);
    let stream: MediaStream | undefined;
    let timer = 0;
    let watchdog = 0;
    let recorder: MediaRecorder | undefined;
    let onAbort = () => {};
    let onHidden = () => {};
    try {
        surface.render(mode, 0);
        if (options.forMp4Transcode) {
            const encoded = await encodePrevisFrames(surface.canvas, (time) => surface.render(mode, time), finalFrame + 1, fps, options.signal);
            if (encoded) return encoded;
        }
        if (typeof MediaRecorder === "undefined") throw new Error("当前浏览器不支持录屏，请使用 Chrome 或 Edge");
        if (!surface.canvas.captureStream) throw new Error("当前浏览器不支持画面录制");
        stream = surface.canvas.captureStream(fps);
        const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/mp4", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type));
        if (!mimeType) throw new Error("当前浏览器没有可用的视频编码器");
        recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });
        // 控制通道常是本次会话的首次录制。冷启动时编码器可能只保留首尾两帧，
        // 对白膜、深度和姿态都先完成一次启动，再从镜头零点开始正式送帧。
        const prime = options.primeEncoder ?? (mode !== "beauty" || duration <= 1);
        if (prime) {
            await primePrevisRecorder(recorder, options.signal);
            surface.render(mode, 0);
        }
        const activeRecorder = recorder;
        const chunks: Blob[] = [];
        return await new Promise<Blob>((resolve, reject) => {
            let failure: Error | null = null;
            const stop = (error?: Error) => {
                failure ||= error ?? null;
                window.clearTimeout(timer);
                if (activeRecorder.state !== "inactive") activeRecorder.stop();
            };
            // 首帧在调用 start 时就能被采集，冷启动的 start 事件却可能晚于整个短镜头。
            // 立即按镜头时间送帧，正常结束时等编码器就绪，避免片头停顿或过早停录丢帧。
            let encoderReady = false;
            let framesComplete = false;
            let submittedFrame = 0;
            const scheduleTick = () => {
                // 各帧对齐同一零点，不能把本帧绘制和 GPU 读回耗时累积到下一帧。
                const deadline = recordingStartedAt + Math.min(duration, (submittedFrame + 1) / fps) * 1000;
                timer = window.setTimeout(tick, Math.max(0, Math.ceil(deadline - performance.now())));
            };
            const tick = () => {
                try {
                    if (failure) return;
                    const elapsed = (performance.now() - recordingStartedAt) / 1000;
                    if (elapsed >= duration) {
                        // 渲染较慢时最后一次 tick 可能跨过片尾。补送末帧，转码时按镜头时长裁切。
                        if (options.primeEncoder || submittedFrame < finalFrame) {
                            surface.render(mode, finalFrame / fps);
                            timer = window.setTimeout(() => {
                                framesComplete = true;
                                if (encoderReady) stop();
                            }, 1000 / fps);
                            return;
                        }
                        framesComplete = true;
                        if (encoderReady) stop();
                        return;
                    }
                    const frame = Math.min(finalFrame, Math.floor(elapsed * fps));
                    if (frame > submittedFrame) {
                        surface.render(mode, frame / fps);
                        submittedFrame = frame;
                    }
                    scheduleTick();
                } catch (error) {
                    stop(error instanceof Error ? error : new Error("录制期间渲染失败"));
                }
            };
            onAbort = () => stop(new Error("录制已取消"));
            onHidden = () => {
                if (document.hidden) stop(new Error("录制已中止：请保持世界引擎标签页可见"));
            };
            activeRecorder.ondataavailable = (event) => {
                if (event.data.size) chunks.push(event.data);
            };
            activeRecorder.onstart = () => {
                encoderReady = true;
                // 冷启动时在 start 回调内同步 stop 会丢掉仍在编码队列中的后续帧。
                if (framesComplete && !failure) timer = window.setTimeout(stop, 100);
            };
            activeRecorder.onerror = () => {
                reject(new Error("视频编码失败"));
            };
            activeRecorder.onstop = () => {
                const blob = new Blob(chunks, { type: activeRecorder.mimeType });
                if (failure) reject(failure);
                else if (!blob.size) reject(new Error("录制没有产生视频数据"));
                else resolve(blob);
            };
            options.signal?.addEventListener("abort", onAbort, { once: true });
            document.addEventListener("visibilitychange", onHidden);
            activeRecorder.start(250);
            const recordingStartedAt = performance.now();
            scheduleTick();
            watchdog = window.setTimeout(
                () => {
                    stop(new Error("视频编码超时"));
                    reject(new Error("视频编码超时"));
                },
                duration * 1000 + 10000,
            );
            if (options.signal?.aborted) onAbort();
            if (document.hidden) onHidden();
        });
    } finally {
        window.clearTimeout(timer);
        window.clearTimeout(watchdog);
        options.signal?.removeEventListener("abort", onAbort);
        document.removeEventListener("visibilitychange", onHidden);
        if (recorder && recorder.state !== "inactive") recorder.stop();
        stream?.getTracks().forEach((track) => track.stop());
        surface.dispose();
        recordPrevisTiming("record", performance.now() - started);
    }
}

export function canvasToBlob(canvas: HTMLCanvasElement) {
    return new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("3D 预览图导出失败"))), "image/png"));
}

/** 视口 CSS 尺寸的宽高比；canvas 尚未布局时返回 undefined。 */
function readPrevisViewportAspect(element: HTMLCanvasElement) {
    const width = element.clientWidth;
    const height = element.clientHeight;
    return width > 0 && height > 0 ? width / height : undefined;
}

/** 编辑辅助物（网格、机位模型、路径、gizmo、骨骼线、关节球）不进入成片与控制图。 */
function isPrevisCaptureHelper(object: Object3D) {
    if (object.userData.previsCaptureExclude) return true;
    const flags = object as Object3D & { isTransformControls?: boolean; isTransformControlsGizmo?: boolean; isTransformControlsPlane?: boolean };
    return Boolean(flags.isTransformControls || flags.isTransformControlsGizmo || flags.isTransformControlsPlane) || object.type === "SkeletonHelper";
}
