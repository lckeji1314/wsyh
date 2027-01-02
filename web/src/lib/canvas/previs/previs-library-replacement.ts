import type { PrevisObject } from "@/types/previs";
import type { PrevisLibraryItem } from "./previs-model-library";

/** 复用原对象 ID，保留跟拍、变换关键帧、编组及各镜头指向它的引用。 */
export function planPrevisLibraryReplacement(objects: PrevisObject[], selectedId: string, from: PrevisLibraryItem, to: PrevisLibraryItem, batch: boolean) {
    const sameSource = (item: PrevisObject) => item.kind === "model" && item.libraryId === from.id;
    const matches = objects.filter(sameSource);
    const targets = batch ? matches : matches.filter((item) => item.id === selectedId);
    const ids = new Set(targets.map((item) => item.id));

    function validate(current: PrevisObject[]) {
        if (!selectedId || !ids.has(selectedId) || ids.size !== targets.length) return "请重新选择场景中的模型。";
        if (from.id === to.id) return "请选择其他模型。";
        if (Boolean(from.scene) !== Boolean(to.scene)) return "单件模型与整套布景的落点规则不同，请选择同类型素材。";
        const affected = current.filter((item) => ids.has(item.id));
        if (affected.length !== targets.length || new Set(affected.map((item) => item.id)).size !== ids.size || affected.some((item) => !sameSource(item)) || (batch && current.some((item) => sameSource(item) && !ids.has(item.id)))) {
            return "场景中的模型已变化，请重新预览。";
        }
        if (affected.some((item) => item.assetId || item.url || item.storageKey || item.sourceNodeId || item.characterBinding)) return "包含个人素材或画布引用，请保留原模型。";
        if (affected.some((item) => item.binding) || current.some((item) => item.binding && ids.has(item.binding.parentId))) return "包含已绑定的模型，请先解除绑定。";
        if (
            from.clips ||
            affected.some(
                (item) =>
                    item.rig?.status === "ready" ||
                    item.activeMotionClipId ||
                    item.motionClips?.length ||
                    item.boneTracks?.length ||
                    item.motions?.length ||
                    Object.keys(item.boneOverrides ?? {}).length ||
                    Object.keys(item.initialBoneRotations ?? {}).length,
            )
        ) {
            return "包含骨骼或动作数据，请单独添加新模型。";
        }
        return "";
    }

    return {
        count: matches.length,
        targets,
        error: validate(objects),
        apply(current: PrevisObject[], createTarget: () => PrevisObject) {
            if (validate(current)) return null;
            return current.map((item) => {
                if (!ids.has(item.id)) return item;
                // 每个目标独立创建动作片段，避免多个实例共享片段 ID 或可变数组。
                const replacement = createTarget();
                return {
                    ...item,
                    name: item.name === from.name ? to.name : item.name,
                    libraryId: to.id,
                    modelScene: to.scene,
                    modelSize: [...to.size] as PrevisObject["modelSize"],
                    rig: undefined,
                    motionClips: replacement.motionClips,
                    activeMotionClipId: replacement.activeMotionClipId,
                };
            });
        },
    };
}
