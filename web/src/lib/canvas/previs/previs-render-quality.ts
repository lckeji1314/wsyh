import type { Camera, Scene, WebGLRenderer } from "three";

import type { PrevisRenderMode } from "@/types/previs";

/** 仅限编辑视口，镜头输出始终沿用原始画质。 */
export type PrevisRenderQuality = "full" | "balanced" | "economy";

export const PREVIS_RENDER_QUALITY_OPTIONS: Array<{ label: string; value: PrevisRenderQuality }> = [
    { label: "原画", value: "full" },
    { label: "均衡", value: "balanced" },
    { label: "流畅", value: "economy" },
];

export const PREVIS_RENDER_PROFILES: Record<PrevisRenderQuality, { dpr: [number, number]; sunShadowSize: number }> = {
    full: { dpr: [1, 1.5], sunShadowSize: 4096 },
    balanced: { dpr: [1, 1.25], sunShadowSize: 2048 },
    economy: { dpr: [1, 1], sunShadowSize: 1024 },
};

type PrepareEnvironment = (renderer: WebGLRenderer, camera: Camera, time: number) => () => void;
const environments = new WeakMap<Scene, PrepareEnvironment>();

/** 多个视口各有自己的天空、降水和太阳，捕捉时只借用目标视口的环境。 */
export function registerPrevisCaptureEnvironment(scene: Scene, prepare: PrepareEnvironment) {
    environments.set(scene, prepare);
    return () => {
        if (environments.get(scene) === prepare) environments.delete(scene);
    };
}

const noEnvironment = () => {};

export function preparePrevisCaptureEnvironment(renderer: WebGLRenderer, scene: Scene, camera: Camera, mode: PrevisRenderMode, time: number) {
    if (mode !== "beauty" && mode !== "clay") return noEnvironment;
    return environments.get(scene)?.(renderer, camera, time) ?? noEnvironment;
}
