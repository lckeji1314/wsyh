import { nanoid } from "nanoid";

import { localForageStorageForScope } from "@/lib/localforage-storage";
import { assertCurrentUserSession, isUserScopedPersistenceSuppressed, scopedStorageKey, type UserSessionSnapshot } from "@/lib/user-scope";
import type { PrevisCamera, PrevisObject, PrevisScene } from "@/types/previs";
import { isPrevisStandardActor } from "./previs-mannequin";
import { previsLibraryModelUrl } from "./previs-model-paths";
import { isPrevisPathKeyframe } from "./previs-motion-path";
import { uniquePrevisName } from "./previs-scene";

export type PrevisVersion = {
    id: string;
    name: string;
    savedAt: number;
    sceneId: string;
} & ({ kind: "scene"; scene: PrevisScene } | { kind: "camera"; camera: PrevisCamera });

export const PREVIS_VERSION_LIMIT = 12;
const BYTE_LIMIT = 4 * 1024 * 1024;

export function previsVersionKey(canvasId: string, sceneId: string) {
    if (!canvasId.trim() || !sceneId.trim()) throw new Error("请先打开画布和场景");
    return `previs:versions:1:${encodeURIComponent(canvasId)}:${encodeURIComponent(sceneId)}`;
}

// 版本不属于画布文档。仅保留资源身份，恢复时向当前账号的素材库和画布重新取址。
function serialize(value: unknown) {
    return JSON.stringify(value, (key, item) => {
        if (key === "url") return undefined;
        if (
            item instanceof Blob ||
            item instanceof ArrayBuffer ||
            ArrayBuffer.isView(item) ||
            (typeof item === "string" && (/(?:data:[\w.+-]+\/[^,\s]*,|blob:https?:|https?:\/\/[^\s]+[?@])/i.test(item) || (key === "storageKey" && /[?#]|:\/\//.test(item))))
        )
            throw new Error("版本中含临时地址或内嵌文件，请先将资源保存到素材库");
        return item;
    });
}

export function createPrevisVersion(scene: PrevisScene, kind: PrevisVersion["kind"], name: string): PrevisVersion {
    const shot = scene.shots.find((item) => item.id === scene.activeShotId);
    const camera = scene.cameras.find((item) => item.id === shot?.cameraId);
    if (!scene.id || !shot || !camera) throw new Error("当前镜头没有有效的拍摄机位");
    const base = { id: nanoid(), sceneId: scene.id, savedAt: Date.now(), name: name.trim().slice(0, 48) || (kind === "camera" ? camera.name : scene.title) };
    if (kind === "camera") return JSON.parse(serialize({ ...base, kind, camera }));
    const transient = scene.objects.find((o) => o.url && !o.libraryId && !o.assetId && !o.storageKey && !o.sourceNodeId && !isPrevisStandardActor(o));
    if (transient || (scene.environment?.url && !scene.environment.sourceNodeId && !scene.environment.storageKey)) {
        throw new Error("存在没有持久引用的模型或背景，请先用画布或素材库中的资源替换");
    }
    const shots = scene.shots.map(({ previewNodeId, composition, depthNodeId, normalNodeId, ...shot }) => shot);
    return JSON.parse(serialize({ ...base, kind, scene: { ...scene, shots } }));
}

export function appendPrevisVersion(history: PrevisVersion[], entry: PrevisVersion) {
    const entries = [entry, ...history.filter((prev) => prev.sceneId === entry.sceneId && prev.id !== entry.id)].slice(0, PREVIS_VERSION_LIMIT);
    const encoder = new TextEncoder();
    let size = 2;
    for (let i = 0; i < entries.length; i++) {
        size += encoder.encode(serialize(entries[i])).byteLength + (i ? 1 : 0);
        if (size > BYTE_LIMIT) {
            if (!i) throw new Error("场景版本超过 4 MB，请减少对象或单独保存机位");
            return entries.slice(0, i);
        }
    }
    return entries;
}

export async function loadPrevisVersions(session: UserSessionSnapshot, canvasId: string, sceneId: string, add?: PrevisVersion): Promise<PrevisVersion[]> {
    assertCurrentUserSession(session);
    if (!session.userId || session.userId === "guest") throw new Error("请登录后查看本机版本");
    const key = previsVersionKey(canvasId, sceneId);
    const storage = localForageStorageForScope(session.scope);
    async function update() {
        assertCurrentUserSession(session);
        const raw = await storage.getItem(key);
        assertCurrentUserSession(session);
        const records: PrevisVersion[] = raw ? JSON.parse(raw) : [];
        if (
            !Array.isArray(records) ||
            records.some((item) => !item?.id || item.sceneId !== sceneId || typeof item.name !== "string" || !Number.isFinite(item.savedAt) || (item.kind === "scene" ? item.scene?.id !== sceneId : item.kind !== "camera" || !item.camera?.id))
        ) {
            throw new Error("本机版本索引损坏，已保留原记录");
        }
        if (!add) return records;
        if (add.sceneId !== sceneId || isUserScopedPersistenceSuppressed()) throw new Error("当前场景不能保存版本，请稍后重试");
        const next = appendPrevisVersion(records, add);
        const encoded = serialize(next);
        await storage.setItem(key, encoded);
        assertCurrentUserSession(session);
        if ((await storage.getItem(key)) !== encoded) throw new Error("本机写入未确认，请重新打开版本列表");
        assertCurrentUserSession(session);
        return next;
    }
    // 同一画布的多个标签页在锁内重读后追加，避免后一次写入抹掉另一个标签页的版本。
    if (add && typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(scopedStorageKey(key, session.scope), { signal: session.signal }, update);
    return update();
}

function verifyTargets(camera: PrevisCamera, objects: Set<string>) {
    if ((camera.focusSubjectId && !objects.has(camera.focusSubjectId)) || camera.moves?.some((move) => move.subjectId && !objects.has(move.subjectId))) throw new Error("跟拍或对焦目标已移除，无法套用机位");
}

export function duplicatePrevisCamera(camera: PrevisCamera, scene: PrevisScene, name: string): PrevisCamera {
    const id = nanoid();
    const copy = structuredClone(camera);
    copy.id = id;
    copy.name = uniquePrevisName(
        scene.cameras.map((item) => item.name),
        name,
    );
    for (const frame of copy.keyframes) frame.id = isPrevisPathKeyframe(frame, camera.id) ? id + frame.id.slice(camera.id.length) : nanoid();
    for (const move of copy.moves ?? []) move.id = nanoid();
    return copy;
}

export type PrevisVersionSources = {
    library: Set<string>;
    images: Map<string, { url?: string; storageKey?: string }>;
    models: Map<string, { url?: string; storageKey?: string }>;
};

function currentResource<T extends { storageKey?: string; url?: string }>(saved: T, source: { storageKey?: string; url?: string } | undefined, name: string): T {
    if (!source || (!source.url && !source.storageKey) || (saved.storageKey && source.storageKey !== saved.storageKey)) throw new Error(`「${name}」引用的资源已移除或更换，请先恢复原素材`);
    return { ...saved, storageKey: source.storageKey, url: source.url || source.storageKey };
}

export function applyPrevisVersion(current: PrevisScene, entry: PrevisVersion, sources?: PrevisVersionSources): PrevisScene {
    if (entry.sceneId !== current.id) throw new Error("版本不属于当前场景");
    if (entry.kind === "camera") {
        if (!current.shots.some((item) => item.id === current.activeShotId)) throw new Error("目标镜头已移除");
        verifyTargets(entry.camera, new Set(current.objects.map((item) => item.id)));
        const camera = duplicatePrevisCamera(entry.camera, current, entry.name);
        return { ...current, cameras: [...current.cameras, camera], shots: current.shots.map((shot) => (shot.id === current.activeShotId ? { ...shot, cameraId: camera.id } : shot)) };
    }
    const scene: PrevisScene = JSON.parse(serialize(entry.scene));
    if (scene.version !== 1 || scene.id !== current.id || !scene.shots.some((shot) => shot.id === scene.activeShotId) || scene.shots.some((shot) => !scene.cameras.some((camera) => camera.id === shot.cameraId))) throw new Error("本机版本缺少镜头或摄影机");
    if (scene.dramaSource?.signature !== current.dramaSource?.signature) throw new Error("剧情段已更新，请保留当前分镜，或只套用机位方案");
    const ids = new Set(scene.objects.map((o) => o.id));
    for (const camera of scene.cameras) verifyTargets(camera, ids);
    const existing = new Map(current.objects.map((o) => [o.id, o]));
    scene.objects = scene.objects.map((o): PrevisObject => {
        if (o.binding && !ids.has(o.binding.parentId)) throw new Error(`「${o.name}」缺少绑定对象`);
        if (o.activeMotionClipId && !o.motionClips?.some((clip) => clip.id === o.activeMotionClipId)) throw new Error(`「${o.name}」缺少动作片段`);
        if (o.characterBinding && !sources?.images.has(o.characterBinding.referenceNodeId)) throw new Error(`「${o.name}」缺少角色参考图`);
        if (o.libraryId) {
            if (!previsLibraryModelUrl(o.libraryId) || !sources?.library.has(o.libraryId)) throw new Error(`内置模型「${o.name}」已不可用`);
            return o;
        }
        if (o.kind === "billboard") return currentResource(o, o.sourceNodeId ? sources?.images.get(o.sourceNodeId) : existing.get(o.id), o.name);
        if (o.kind === "model" || (o.kind === "actor" && (o.storageKey || o.assetId))) return currentResource(o, o.assetId ? sources?.models.get(o.assetId) : existing.get(o.id), o.name);
        return o;
    });
    if (scene.environment?.mode === "panorama") {
        const env = scene.environment;
        scene.environment = currentResource(env, env.sourceNodeId ? sources?.images.get(env.sourceNodeId) : current.environment, "全景背景");
    }
    // 镜头的媒体归画布管理，只合入当前的配对。删除后又恢复的镜头不得复活失效节点。
    const liveShots = new Map(current.shots.map((shot) => [shot.id, shot]));
    scene.shots = scene.shots.map((shot) => {
        const live = liveShots.get(shot.id);
        return { ...shot, previewNodeId: live?.previewNodeId, composition: live?.composition, depthNodeId: live?.depthNodeId, normalNodeId: live?.normalNodeId };
    });
    return { ...scene, dramaSource: current.dramaSource, createdAt: current.createdAt, updatedAt: current.updatedAt };
}
