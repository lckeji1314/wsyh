import { useEffect, useRef, useState } from "react";
import { Button } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { Box3, DirectionalLight, HemisphereLight, LoadingManager, PerspectiveCamera, Scene, Spherical, Vector3, WebGLRenderer, type Object3D } from "three";
import { GLTFLoader, OrbitControls } from "three-stdlib";
import { disposePrevisObject3D } from "@/lib/canvas/previs/previs-resources";
import { getMediaBlob } from "@/services/file-storage";
import { useUserStore } from "@/stores/use-user-store";

type ModelFile = { storageKey: string; url?: string; fileName?: string };

/** 按需加载单个真实 GLB；沿用资源授权与世界引擎的 GPU 资源释放。 */
export function WorkbenchModelPreview({ open, onClose, file }: { open: boolean; onClose: () => void; file: ModelFile }) {
    const [container, setContainer] = useState<HTMLDivElement | null>(null);
    const resetView = useRef<(() => void) | null>(null);
    const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
    const [error, setError] = useState("");
    const [attempt, setAttempt] = useState(0);
    const userId = useUserStore((state) => state.user?.id);
    useEffect(() => {
        if (!open || !container) return;
        const abort = new AbortController();
        let active = true;
        let model: Object3D | undefined;
        let renderer: WebGLRenderer;
        setPhase("loading");
        setError("");
        try {
            renderer = new WebGLRenderer({ antialias: true, alpha: true });
        } catch {
            setPhase("error");
            setError("当前浏览器无法启动 3D 预览，请下载模型或在支持 WebGL 的浏览器打开。");
            return;
        }
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.domElement.style.width = "100%";
        renderer.domElement.style.height = "100%";
        container.appendChild(renderer.domElement);
        const scene = new Scene();
        scene.add(new HemisphereLight(0xffffff, 0x777777, 2));
        const light = new DirectionalLight(0xffffff, 3);
        light.position.set(3, 5, 4);
        scene.add(light);
        const camera = new PerspectiveCamera(40, 1, 0.01, 1000);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = false;
        const render = () => {
            if (active) renderer.render(scene, camera);
        };
        const resize = () => {
            const width = Math.max(container.clientWidth, 1);
            const height = Math.max(container.clientHeight, 1);
            renderer.setSize(width, height, false);
            camera.aspect = width / height;
            camera.updateProjectionMatrix();
            render();
        };
        controls.addEventListener("change", render);
        const observer = new ResizeObserver(resize);
        observer.observe(container);
        resize();
        const keyboard = (event: KeyboardEvent) => {
            if (!model || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-", "Home"].includes(event.key)) return;
            event.preventDefault();
            if (event.key === "Home") {
                resetView.current?.();
                return;
            }
            const spherical = new Spherical().setFromVector3(camera.position.clone().sub(controls.target));
            if (event.key === "ArrowLeft") spherical.theta -= 0.15;
            if (event.key === "ArrowRight") spherical.theta += 0.15;
            if (event.key === "ArrowUp") spherical.phi -= 0.15;
            if (event.key === "ArrowDown") spherical.phi += 0.15;
            if (event.key === "+" || event.key === "=") spherical.radius *= 0.9;
            if (event.key === "-") spherical.radius *= 1.1;
            spherical.makeSafe();
            spherical.radius = Math.max(controls.minDistance, Math.min(controls.maxDistance, spherical.radius));
            camera.position.copy(controls.target).add(new Vector3().setFromSpherical(spherical));
            controls.update();
            render();
        };
        const contextLost = (event: Event) => {
            event.preventDefault();
            if (active) {
                setPhase("error");
                setError("3D 预览已中断，请重新加载。");
            }
        };
        container.addEventListener("keydown", keyboard);
        renderer.domElement.addEventListener("webglcontextlost", contextLost);
        void (async () => {
            const blob = await getMediaBlob(file.storageKey, abort.signal);
            if (!blob) throw new Error("模型文件暂不可用，请重新加载或下载原文件。");
            const buffer = await blob.arrayBuffer();
            abort.signal.throwIfAborted();
            if (buffer.byteLength < 12 || new DataView(buffer).getUint32(0, true) !== 0x46546c67) throw new Error("此格式暂不支持页内预览，请下载模型或发送到画布。");
            const manager = new LoadingManager();
            // GLB 预览只读取文件内嵌资源，不允许模型引用未经授权的外部地址。
            manager.setURLModifier((url) => {
                if (url.startsWith("blob:") || url.startsWith("data:")) return url;
                throw new Error("模型包含外部资源，请下载完整模型后查看。");
            });
            const gltf = await new GLTFLoader(manager).parseAsync(buffer, "");
            if (!active) {
                disposePrevisObject3D(gltf.scene);
                return;
            }
            model = gltf.scene;
            const box = new Box3().setFromObject(model);
            if (box.isEmpty()) throw new Error("模型中没有可预览的几何内容。");
            const center = box.getCenter(new Vector3());
            const size = box.getSize(new Vector3()).length();
            if (!Number.isFinite(size) || size <= 0) throw new Error("模型尺寸无效，无法预览。");
            scene.add(model);
            controls.minDistance = size * 0.15;
            controls.maxDistance = size * 12;
            camera.near = size / 1000;
            camera.far = size * 100;
            camera.updateProjectionMatrix();
            resetView.current = () => {
                controls.target.copy(center);
                const distance = size / (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.min(camera.aspect, 1);
                camera.position.copy(center).add(new Vector3(1, 0.65, 1).normalize().multiplyScalar(distance * 1.2));
                controls.update();
                render();
            };
            resetView.current();
            setPhase("ready");
        })().catch((cause: unknown) => {
            if (!active) return;
            setError(cause instanceof Error && /^(模型|此格式)/.test(cause.message) ? cause.message : "模型读取失败，请重新加载或下载原文件。");
            setPhase("error");
        });
        return () => {
            active = false;
            abort.abort();
            resetView.current = null;
            observer.disconnect();
            container.removeEventListener("keydown", keyboard);
            renderer.domElement.removeEventListener("webglcontextlost", contextLost);
            controls.removeEventListener("change", render);
            controls.dispose();
            disposePrevisObject3D(model);
            renderer.dispose();
            renderer.forceContextLoss();
            renderer.domElement.remove();
        };
    }, [open, container, file.storageKey, attempt, userId]);

    return (
        <AppModal title={file.fileName || "3D 模型预览"} open={open} onCancel={onClose} width={800} footer={<Button onClick={onClose}>关闭</Button>}>
            <div className="space-y-3">
                {open && (
                    <div
                        ref={setContainer}
                        role="region"
                        tabIndex={0}
                        aria-label="3D 模型。方向键旋转，加减键缩放，Home 复位。"
                        className="overflow-hidden focus-visible:outline-2 focus-visible:outline-[var(--ring)]"
                        style={{ height: "min(58vh, 480px)", background: "var(--user-surface)", borderRadius: "var(--card-radius)" }}
                    />
                )}
                {phase === "loading" && <p role="status">正在加载模型…</p>}
                {phase === "error" && (
                    <div role="alert" className="space-y-2">
                        <p>{error}</p>
                        <Button onClick={() => setAttempt((value) => value + 1)}>重新加载</Button>
                    </div>
                )}
                {phase === "ready" && (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <p className="text-sm text-[var(--muted-foreground)]">拖动旋转，滚轮缩放；也可聚焦预览后使用方向键和加减键。</p>
                        <Button onClick={() => resetView.current?.()}>重置视角</Button>
                    </div>
                )}
            </div>
        </AppModal>
    );
}
