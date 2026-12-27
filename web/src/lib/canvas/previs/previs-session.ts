import type { PrevisScene, PrevisShot } from "../../../types/previs";

/**
 * 打开期间本地 draft 是唯一权威：只有 scene id 变化（或首次挂载）才重建会话。
 * 同 id 的父级镜像回流绝不能重新 clone / 清历史 / 重置播放头。
 */
export function shouldReinitializePrevisSession(input: { initializedSceneId: string | null; nextSceneId: string | null }) {
    const { initializedSceneId, nextSceneId } = input;
    if (!nextSceneId) return false;
    return initializedSceneId !== nextSceneId;
}

/** 以 id upsert，调用方必须传入「当前最新」数组，避免旧闭包覆盖并发保存。 */
export function upsertPrevisSceneById(scenes: PrevisScene[], scene: PrevisScene): PrevisScene[] {
    return scenes.some((item) => item.id === scene.id) ? scenes.map((item) => (item.id === scene.id ? scene : item)) : [...scenes, scene];
}

/**
 * 输出上传可能跨越数秒。只把生成出的预览引用合并到最新场景，绝不拿输出开始时的
 * scene 快照覆盖期间发生的标题、对象、关键帧或镜头编辑。
 */
export function mergePrevisOutputPreview(scene: PrevisScene, input: { sceneId: string; shotId: string; previewNodeId: string; videoNodeId?: string }) {
    if (scene.id !== input.sceneId || !scene.shots.some((shot) => shot.id === input.shotId)) return null;
    return {
        ...scene,
        shots: scene.shots.map((shot) => {
            if (shot.id !== input.shotId) return shot;
            const composition = input.videoNodeId ? { imageNodeId: input.previewNodeId, videoNodeId: input.videoNodeId } : shot.composition;
            return { ...shot, previewNodeId: input.previewNodeId, composition, depthNodeId: undefined, normalNodeId: undefined };
        }),
    };
}

/** 工作台的草稿与撤销历史只拥有镜头内容，不得覆盖异步回写后由画布维护的节点引用。 */
export function retainPrevisOutputNodes(draft: PrevisScene, saved: PrevisScene | undefined): PrevisScene {
    if (!saved || saved.id !== draft.id || saved === draft) return draft;
    const byId = new Map(saved.shots.map((shot) => [shot.id, shot]));
    let changed = false;
    const shots = draft.shots.map((shot): PrevisShot => {
        const stored = byId.get(shot.id);
        if (!stored || (shot.previewNodeId === stored.previewNodeId && shot.composition === stored.composition)) return shot;
        changed = true;
        return { ...shot, previewNodeId: stored.previewNodeId, composition: stored.composition };
    });
    return changed ? { ...draft, shots } : draft;
}

/** 长截图/录制结束前，场景引用与活动镜头必须仍是操作开始时的快照。 */
export function isPrevisOutputSnapshotCurrent(scene: PrevisScene | null, expected: { scene: PrevisScene; shotId: string }) {
    if (scene !== expected.scene) return false;
    const activeShot = scene.shots.find((shot) => shot.id === scene.activeShotId) || scene.shots[0];
    return activeShot?.id === expected.shotId;
}
