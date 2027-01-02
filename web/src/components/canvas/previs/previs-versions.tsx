import { App, Button, Input } from "antd";
import { ChevronDown, History } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Select } from "@/components/ui/base/select";
import { applyPrevisVersion, createPrevisVersion, loadPrevisVersions, PREVIS_VERSION_LIMIT, type PrevisVersion, type PrevisVersionSources } from "@/lib/canvas/previs/previs-scene-versions";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { useAssetStore } from "@/stores/use-asset-store";
import type { CanvasNodeData } from "@/types/canvas";
import type { PrevisScene } from "@/types/previs";

type Props = {
    scene: PrevisScene;
    canvasId?: string;
    imageNodes?: CanvasNodeData[];
    onApply: (next: PrevisScene) => void;
};

async function restoreSources(scene: PrevisScene, imageNodes: CanvasNodeData[]) {
    const library = new Set<string>();
    if (scene.objects.some((o) => o.libraryId)) {
        const { PREVIS_MODEL_ITEMS } = await import("@/lib/canvas/previs/previs-model-library");
        for (const item of PREVIS_MODEL_ITEMS) library.add(item.id);
    }
    const images: PrevisVersionSources["images"] = new Map();
    const referenced = new Set(scene.objects.flatMap((o) => [o.sourceNodeId, o.characterBinding?.referenceNodeId]));
    referenced.add(scene.environment?.sourceNodeId);
    for (const node of imageNodes) {
        if (!referenced.has(node.id)) continue;
        const storageKey = node.metadata?.storageKey;
        let url = node.metadata?.content;
        if (storageKey && (!url || url === storageKey)) {
            const { resolveImageUrl } = await import("@/services/image-storage");
            url = await resolveImageUrl(storageKey);
        }
        if (url) images.set(node.id, { url, storageKey });
    }
    const models: PrevisVersionSources["models"] = new Map();
    for (const asset of useAssetStore.getState().assets) {
        if (asset.kind === "model") models.set(asset.id, asset.data);
    }
    return { library, models, images };
}

export function PrevisVersions(props: Props) {
    const [open, setOpen] = useState(false);
    const scope = getActiveUserScope();
    return (
        <section className="previs-inspector-group">
            <button type="button" className="previs-inspector-group__title w-full" aria-expanded={open} onClick={() => setOpen(!open)}>
                <span className="flex items-center gap-1">
                    <History className="size-3.5" />
                    场景版本与机位
                </span>
                <span className="previs-inspector-group__hint flex items-center gap-1">
                    本机
                    <ChevronDown className={open ? "size-3.5 rotate-180" : "size-3.5"} />
                </span>
            </button>
            {open && (props.canvasId ? <VersionLibrary {...props} key={JSON.stringify([scope, props.canvasId, props.scene.id])} canvasId={props.canvasId} /> : <small>在项目画布中打开后可保存版本。</small>)}
        </section>
    );
}

function VersionLibrary({ scene, canvasId, imageNodes = [], onApply }: Props & { canvasId: string }) {
    const { message } = App.useApp();
    const [name, setName] = useState("");
    const [history, setHistory] = useState<PrevisVersion[]>([]);
    const [selected, setSelected] = useState<string>();
    const [busy, setBusy] = useState(true);
    const [failure, setFailure] = useState("");
    const [owner] = useState(() => captureUserSession(true));
    const live = useRef(false);
    const latest = useRef(scene);
    latest.current = scene;
    const entry = history.find((item) => item.id === selected) ?? history[0];
    const sceneId = scene.id;
    useEffect(() => {
        let cancelled = false;
        live.current = true;
        const invalidate = () => {
            setHistory([]);
            setFailure("账号已切换，请重新打开世界引擎");
            live.current = false;
        };
        owner.signal.addEventListener("abort", invalidate);
        void loadPrevisVersions(owner, canvasId, sceneId)
            .then((items) => {
                if (!cancelled && live.current) setHistory(items);
            })
            .catch((error) => {
                if (!cancelled) setFailure(error instanceof Error ? error.message : "本机版本读取失败");
            })
            .finally(() => {
                if (!cancelled) setBusy(false);
            });
        return () => {
            cancelled = true;
            live.current = false;
            owner.signal.removeEventListener("abort", invalidate);
        };
    }, [owner, canvasId, sceneId]);

    const run = async (mode: "scene" | "camera" | "restore") => {
        if (!live.current || busy) return;
        setBusy(true);
        try {
            assertCurrentUserSession(owner);
            if (mode === "restore") {
                if (!entry) return;
                const sources = entry.kind === "scene" ? await restoreSources(entry.scene, imageNodes) : undefined;
                assertCurrentUserSession(owner);
                if (!live.current) return;
                if (latest.current !== scene) throw new Error("场景已变化，请核对后重试");
                onApply(applyPrevisVersion(scene, entry, sources));
                message.success(entry.kind === "scene" ? "版本已恢复，可撤销" : "已为当前镜头创建独立机位，可撤销");
                return;
            }
            const snapshot = createPrevisVersion(scene, mode, name);
            const updated = await loadPrevisVersions(owner, canvasId, scene.id, snapshot);
            if (!live.current) return;
            setHistory(updated);
            setSelected(snapshot.id);
            setName("");
            message.success("已保存到本机");
        } catch (error) {
            if (live.current) message.error(error instanceof Error ? error.message : "本机版本操作失败");
        } finally {
            if (live.current) setBusy(false);
        }
    };

    if (failure)
        return (
            <p role="alert" className="text-xs">
                {failure}
            </p>
        );
    return (
        <div aria-busy={busy} className="previs-inspector-group__body text-xs">
            <Input size="small" value={name} maxLength={48} aria-label="版本或机位名称" placeholder="名称，留空沿用原名" onChange={(event) => setName(event.target.value)} />
            <div className="grid grid-cols-2 gap-2">
                <Button size="small" disabled={busy} onClick={() => void run("scene")}>
                    保存场景版本
                </Button>
                <Button size="small" disabled={busy} onClick={() => void run("camera")}>
                    保存拍摄机位
                </Button>
            </div>
            <span className="previs-inspector-group__hint">本场景仅在此浏览器保留最近 {PREVIS_VERSION_LIMIT} 份，合计不超过 4 MB。</span>
            {entry && (
                <>
                    <Select
                        size="small"
                        className="w-full"
                        aria-label="选择本机版本"
                        value={entry.id}
                        disabled={busy}
                        onChange={(id: string) => setSelected(id)}
                        options={history.map((item) => ({ value: item.id, label: `${item.kind === "scene" ? "场景" : "机位"} · ${item.name}` }))}
                    />
                    <span className="previs-inspector-group__hint">{new Date(entry.savedAt).toLocaleString()}</span>
                    {entry.kind === "scene" ? (
                        <p>
                            对象 {scene.objects.length} → {entry.scene.objects.length} · 机位 {scene.cameras.length} → {entry.scene.cameras.length} · 镜头 {scene.shots.length} → {entry.scene.shots.length}。恢复会替换本场景内容，保留现有镜头的回写配对。
                        </p>
                    ) : (
                        <p>
                            {entry.camera.focalLength} mm · {entry.camera.keyframes.length} 个关键帧 · {entry.camera.moves?.length ?? 0} 段运镜。按原时标套用，其他镜头不变。
                        </p>
                    )}
                    <Button size="small" disabled={busy} onClick={() => void run("restore")}>
                        {entry.kind === "scene" ? "恢复此版本" : "套用到当前镜头"}
                    </Button>
                </>
            )}
        </div>
    );
}
