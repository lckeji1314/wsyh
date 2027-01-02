import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { AnimationClip } from "three";
import type { PrevisObject, PrevisRig, PrevisScene, PrevisVec3 } from "@/types/previs";
import type { PrevisTransaction } from "@/lib/canvas/previs/previs-gesture-transaction";
import { measurePrevis } from "@/lib/canvas/previs/previs-performance";
import { previsModelClips } from "@/lib/canvas/previs/previs-model-paths";
import { touchPrevisScene } from "@/lib/canvas/previs/previs-scene";

type Ready = { source: PrevisObject; rig: PrevisRig; animations: AnimationClip[]; size?: PrevisVec3 };

export function mergePrevisModelMetadata(scene: PrevisScene, pending: ReadonlyMap<string, Ready>): PrevisScene {
    let changed = false;
    const objects = scene.objects.map((item) => {
        const loaded = pending.get(item.id);
        if (!loaded) return item;
        const { source, rig, animations, size } = loaded;
        // 即便对象 id 未变，换模后的旧请求也不能写入新模型。
        if (item.kind !== source.kind || item.assetId !== source.assetId || item.storageKey !== source.storageKey || item.url !== source.url || item.libraryId !== source.libraryId || item.modelScene !== source.modelScene) return item;
        const motionClips = item.motionClips?.length ? item.motionClips : previsModelClips(item.libraryId, animations);
        const modelSize = item.libraryId ? item.modelSize : size;
        if ((item.motionClips?.length ?? 0) === motionClips.length && JSON.stringify(item.rig) === JSON.stringify(rig) && JSON.stringify(modelSize) === JSON.stringify(item.modelSize)) return item;
        changed = true;
        return { ...item, rig, motionClips, modelSize };
    });
    return changed ? { ...scene, objects } : scene;
}

/** 一帧内的加载回调合为一次保存。滑杆手势尚未结束时，不能把临时值发布到项目。 */
export function usePrevisModelMetadata(sceneId: string | undefined, draft: RefObject<PrevisScene | null>, staged: RefObject<PrevisTransaction | null>, publish: (scene: PrevisScene) => void) {
    const pending = useRef(new Map<string, Ready>());
    const frame = useRef<number | null>(null);
    const sourceIndex = useRef<{ objects: PrevisObject[]; byId: Map<string, PrevisObject> } | null>(null);
    const flush = useCallback(
        function run() {
            if (frame.current !== null) cancelAnimationFrame(frame.current);
            frame.current = null;
            if (!pending.current.size) return;
            if (staged.current?.active()) {
                frame.current = requestAnimationFrame(run);
                return;
            }
            const current = draft.current;
            const changes = pending.current;
            pending.current = new Map();
            sourceIndex.current = null;
            if (!current || current.id !== sceneId) return;
            const next = measurePrevis("metadata", () => mergePrevisModelMetadata(current, changes));
            if (next !== current) publish(touchPrevisScene(next));
        },
        [draft, publish, staged, sceneId],
    );

    const ready = useCallback(
        (id: string, rig: PrevisRig, animations: AnimationClip[], size?: PrevisVec3) => {
            const scene = draft.current;
            if (!scene || scene.id !== sceneId) return;
            const objects = scene.objects;
            if (sourceIndex.current?.objects !== objects) sourceIndex.current = { objects, byId: new Map(objects.map((item) => [item.id, item])) };
            const source = sourceIndex.current.byId.get(id);
            if (!source) return;
            pending.current.set(id, { source, rig, animations, size });
            if (frame.current === null) frame.current = requestAnimationFrame(flush);
        },
        [draft, sceneId, flush],
    );
    useEffect(
        () => () => {
            if (frame.current !== null) cancelAnimationFrame(frame.current);
            frame.current = null;
            sourceIndex.current = null;
            pending.current.clear();
        },
        [sceneId],
    );
    return { ready, flush };
}
