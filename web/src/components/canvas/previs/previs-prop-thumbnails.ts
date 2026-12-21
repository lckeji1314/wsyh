import { useEffect, useRef, useState } from "react";
import { ACESFilmicToneMapping, Color, DirectionalLight, HemisphereLight, Mesh, PerspectiveCamera, Scene, SRGBColorSpace, Vector3, WebGLRenderer } from "three";

import { PREVIS_PROP_CATALOG, type PrevisPropCategoryId } from "@/lib/canvas/previs/previs-prop-catalog";
import { buildPrevisPropParts, defaultPrevisPropColor, previsPropMaterial, previsPropPartsBounds } from "@/lib/canvas/previs/previs-prop-geometry";

// 道具都是内置几何体，缓存只包含按默认参数渲染的缩略图。
const thumbnails = new Map<string, string>();

function createThumbnailRenderer() {
    const canvas = document.createElement("canvas");
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    const dispose = () => {
        renderer.dispose();
        renderer.forceContextLoss();
    };
    try {
        renderer.setPixelRatio(1);
        renderer.setSize(176, 132, false);
        renderer.outputColorSpace = SRGBColorSpace;
        renderer.toneMapping = ACESFilmicToneMapping;
        renderer.setClearColor(new Color("#000000"), 0);
        const scene = new Scene();
        scene.add(new HemisphereLight("#ffffff", "#8a939c", 1.6));
        const sun = new DirectionalLight("#fff4e2", 2.4);
        sun.position.set(4, 8, 5);
        scene.add(sun);
        const camera = new PerspectiveCamera(28, 176 / 132, 0.05, 5000);
        const direction = new Vector3(1, 0.75, 1.25).normalize();
        const render = (id: string) => {
            const parts = buildPrevisPropParts(id, 0);
            const meshes = parts.map((part) => new Mesh(part.geometry, previsPropMaterial(part.key, defaultPrevisPropColor(id))));
            try {
                meshes.forEach((mesh) => scene.add(mesh));
                const bounds = previsPropPartsBounds(parts);
                bounds.min.y = Math.max(bounds.min.y, 0);
                const center = bounds.getCenter(new Vector3());
                const radius = Math.max(0.3, bounds.getSize(new Vector3()).length() / 2);
                camera.position.copy(center).addScaledVector(direction, (radius / Math.sin((camera.fov * Math.PI) / 360)) * 0.92);
                camera.lookAt(center);
                renderer.render(scene, camera);
                return canvas.toDataURL("image/png");
            } finally {
                // 材质和几何由道具库共享，不在这里销毁。
                meshes.forEach((mesh) => scene.remove(mesh));
            }
        };
        return { render, dispose };
    } catch (error) {
        dispose();
        throw error;
    }
}

export function usePrevisPropThumbnails(enabled: boolean, category: PrevisPropCategoryId) {
    const [value, setValue] = useState(() => new Map(thumbnails));
    const renderer = useRef<ReturnType<typeof createThumbnailRenderer> | null>(null);
    useEffect(() => {
        if (!enabled) return;
        return () => {
            renderer.current?.dispose();
            renderer.current = null;
        };
    }, [enabled]);
    useEffect(() => {
        if (!enabled) return;
        setValue(new Map(thumbnails));
        // 切类只重排未完成的任务，沿用本次打开的离屏上下文。后台结果不逐项刷新弹窗。
        const queue = PREVIS_PROP_CATALOG.filter((item) => !thumbnails.has(item.id)).sort((a, b) => Number(b.category === category) - Number(a.category === category));
        let frame = 0;
        let idle = 0;
        let timer = 0;
        const schedule = () => {
            const next = queue.shift();
            if (!next) {
                renderer.current?.dispose();
                renderer.current = null;
                return;
            }
            const visible = next.category === category;
            const run = () => {
                try {
                    if (!thumbnails.has(next.id)) {
                        renderer.current ??= createThumbnailRenderer();
                        thumbnails.set(next.id, renderer.current.render(next.id));
                    }
                    if (visible) setValue(new Map(thumbnails));
                } catch {
                    // WebGL 不可用时保留文字卡片，下次打开再尝试。
                    renderer.current?.dispose();
                    renderer.current = null;
                    return;
                }
                schedule();
            };
            // 每帧至多生成一张，非当前分类只占用空闲时段。
            frame = window.requestAnimationFrame(() => {
                if (window.requestIdleCallback) idle = window.requestIdleCallback(run, visible ? { timeout: 120 } : undefined);
                else timer = window.setTimeout(run, visible ? 0 : 80);
            });
        };
        schedule();
        return () => {
            window.cancelAnimationFrame(frame);
            if (idle) window.cancelIdleCallback(idle);
            if (timer) window.clearTimeout(timer);
        };
    }, [category, enabled]);
    return value;
}
