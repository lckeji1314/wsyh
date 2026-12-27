import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import localforage from "localforage";

import { apiClient } from "@/services/api/request";
import { materializeGenerationTaskAssets } from "@/services/project-asset-sync";
import { initializeRemoteUserDataSession, resetRemoteUserDataSync } from "@/services/user-data-sync";
import { createProviderNeutralGenerationTaskEffectStore } from "@/services/provider-neutral-generation-effects";
import { ASSET_STORE_KEY, flushAssetStorePersistence, generationAssetId, useAssetStore, withAssetStorePersistenceSuppressed, type VideoAsset } from "@/stores/use-asset-store";
import { applyMaterializedGenerationTaskResultToNodes, generationTaskOutputsApplied } from "@/lib/canvas/canvas-generation-task-sync";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const originalAdapter = apiClient.defaults.adapter;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalGetItem = localforage.getItem;
const originalSetItem = localforage.setItem;
const originalRemoveItem = localforage.removeItem;

const scope = "generation-asset-recovery";
let storageValues = new Map<string, unknown>();
const asset = (id: string): VideoAsset => ({
    id,
    kind: "video",
    title: "生成视频",
    coverUrl: "",
    tags: ["生成"],
    createdAt: "2026-09-21T00:00:00.000Z",
    updatedAt: "2026-09-21T00:00:00.000Z",
    metadata: { source: "generation-task", generationEffectKey: "materialize:task-recovery:0", taskId: "task-recovery", outputIndex: 0 },
    data: { url: "/api/resources/video-recovered/file", storageKey: "resource:video-recovered", width: 1280, height: 720, bytes: 100, mimeType: "video/mp4" },
});

const task = {
    id: "task-recovery",
    type: "canvas_video",
    status: "succeeded" as const,
    prompt: "恢复结果",
    attempts: 1,
    createdAt: "2026-09-21T00:00:00.000Z",
    updatedAt: "2026-09-21T00:00:01.000Z",
    outputs: [{ outputIndex: 0, mediaType: "video" as const }],
    resultJson: JSON.stringify({ video: { dataUrl: "/api/resources/video-recovered/file", storageKey: "resource:video-recovered", width: 1280, height: 720, bytes: 100, mimeType: "video/mp4" } }),
};

function scopeStorageKey(name: string) {
    return `${name}:user:${scope}`;
}

function installStorage() {
    storageValues = new Map<string, unknown>();
    const localStorageValues = new Map<string, string>([["yingce:active-user-scope", scope]]);
    localforage.getItem = (async (key: string) => storageValues.get(key) ?? null) as typeof localforage.getItem;
    localforage.setItem = (async (key: string, value: unknown) => {
        storageValues.set(key, value);
        return value;
    }) as typeof localforage.setItem;
    localforage.removeItem = (async (key: string) => {
        storageValues.delete(key);
    }) as typeof localforage.removeItem;
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
            localStorage: {
                getItem: (key: string) => localStorageValues.get(key) ?? null,
                setItem: (key: string, value: string) => localStorageValues.set(key, value),
                removeItem: (key: string) => localStorageValues.delete(key),
            },
            setTimeout,
            clearTimeout,
        },
    });
}

beforeEach(async () => {
    installStorage();
    storageValues.set(scopeStorageKey(ASSET_STORE_KEY), JSON.stringify({ state: { assets: [] }, version: 0, storageRevision: 0, tombstones: { assets: {} } }));
    withAssetStorePersistenceSuppressed(() => useAssetStore.setState({ assets: [] }));
    await flushAssetStorePersistence();
    await initializeRemoteUserDataSession("recovery-user");
    const effectStore = createProviderNeutralGenerationTaskEffectStore();
    const effectKey = "materialize:task-recovery:0";
    const claim = await effectStore.claim(effectKey, task.id);
    if (claim.status !== "claimed") throw new Error("预期能创建已完成物化effect");
    await effectStore.complete(effectKey, task.id, { materializedAssetId: "asset-recovered" }, claim.binding);
});

afterEach(async () => {
    resetRemoteUserDataSync();
    apiClient.defaults.adapter = originalAdapter;
    withAssetStorePersistenceSuppressed(() => useAssetStore.setState({ assets: [] }));
    await flushAssetStorePersistence();
    localforage.getItem = originalGetItem;
    localforage.setItem = originalSetItem;
    localforage.removeItem = originalRemoveItem;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete (globalThis as { window?: unknown }).window;
});

describe("已完成生成资产恢复", () => {
    test("3D 模型复用物化流程，重复恢复保持同一素材与文件信息", async () => {
        const modelTask = {
            ...task,
            id: "task-model-recovery",
            type: "canvas_model",
            operation: "image_to_model",
            prompt: "",
            outputs: undefined,
            resultJson: JSON.stringify({ mode: "model", models: [{ url: "/api/resources/model-recovered/file", storageKey: "resource:model-recovered", bytes: 512, mimeType: "model/gltf-binary", fileName: "character.glb" }] }),
        };
        apiClient.defaults.adapter = async (config) => {
            if (config.url === "/resources/access") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ access: { url: "https://media.example.test/character.glb", delivery: "origin" } }] }, msg: "ok" } };
            if (config.url === "/assets/batch") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { assets: [] }, msg: "ok" } };
            return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: {}, msg: "ok" } };
        };
        const first = await materializeGenerationTaskAssets(modelTask);
        const second = await materializeGenerationTaskAssets(modelTask);
        const id = await generationAssetId(`materialize:${modelTask.id}:0`);
        expect(first.outputs).toEqual(second.outputs);
        expect(first.outputs?.[0]).toMatchObject({ mediaType: "model", materializedAssetId: id });
        expect(useAssetStore.getState().assets.filter((item) => item.id === id)).toHaveLength(1);
        expect(useAssetStore.getState().assets.find((item) => item.id === id)).toMatchObject({ kind: "model", data: { storageKey: "resource:model-recovered", bytes: 512, mimeType: "model/gltf-binary", fileName: "character.glb" } });
        const node: CanvasNodeData = { id: "model-node", type: CanvasNodeType.Model, title: "角色", position: { x: 12, y: 34 }, width: 400, height: 260, metadata: { status: "loading", taskId: modelTask.id, modelOperation: "image_to_model" } };
        const restored = await applyMaterializedGenerationTaskResultToNodes([node], first, first.outputs![0], `model-node:${modelTask.id}`, node.id);
        expect(restored.node?.metadata).toMatchObject({ status: "success", assetId: id, storageKey: "resource:model-recovered", fileName: "character.glb", modelOperation: "image_to_model" });
        expect(generationTaskOutputsApplied(restored.node!, first, restored.nodes)).toBe(true);
    });

    test("3D 模型缺少持久资源时不登记成功素材", async () => {
        const modelTask = {
            ...task,
            id: "task-model-incomplete",
            type: "canvas_model",
            outputs: undefined,
            resultJson: JSON.stringify({ mode: "model", models: [{ url: "https://media.example.test/expired.glb", bytes: 512, mimeType: "model/gltf-binary", fileName: "expired.glb" }] }),
        };
        await expect(materializeGenerationTaskAssets(modelTask)).rejects.toThrow("生成模型缺少完整的持久资源信息");
        expect(useAssetStore.getState().assets).toEqual([]);
    });

    test("all audio tracks and mixed text survive materialization and canvas recovery", async () => {
        apiClient.defaults.adapter = async (config) => {
            if (config.url === "/resources/access") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ access: { url: "https://media.example.test/audio.mp3", delivery: "origin" } }] }, msg: "ok" } };
            return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: {}, msg: "ok" } };
        };
        const audioTask = {
            ...task,
            id: "audio-multi",
            type: "canvas_audio",
            inputJson: JSON.stringify({ mode: "audio", config: { channelId: "cangyuan", interfaceType: "music" } }),
            providerRequestId: "upstream-job",
            outputs: [0, 1].map((outputIndex) => ({ outputIndex, mediaType: "audio" as const })),
            resultJson: JSON.stringify({
                mode: "audio",
                output: "mixed",
                text: "歌词正文",
                metadata: { job_id: "upstream-job" },
                audios: [0, 1].map((index) => ({ dataUrl: "https://media.example.test/audio.mp3", storageKey: `resource:audio-multi-${index}`, name: `歌曲 ${index + 1}`, mimeType: "audio/mpeg", metadata: { audio_id: `track-${index}` } })),
            }),
        };
        const materialized = await materializeGenerationTaskAssets(audioTask);
        expect(materialized.outputs).toHaveLength(2);
        expect(new Set(materialized.outputs!.map((output) => output.materializedAssetId)).size).toBe(2);
        const node: CanvasNodeData = { id: "audio-root", type: CanvasNodeType.Audio, title: "歌曲", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { taskId: audioTask.id, status: "loading" } };
        const applied = await applyMaterializedGenerationTaskResultToNodes([node], materialized, materialized.outputs![0]!, "attach-audio", node.id);
        expect(applied.nodes.filter((item) => item.type === CanvasNodeType.Audio)).toHaveLength(2);
        expect(applied.nodes.filter((item) => item.type === CanvasNodeType.Text).map((item) => item.metadata?.content)).toEqual(["歌词正文"]);
        expect(applied.nodes[0].metadata?.audioProviderMetadata).toMatchObject({ audio_id: "track-0", providerRequestId: "upstream-job", channelId: "cangyuan" });
        expect(applied.nodes[1].metadata?.audioProviderMetadata).toMatchObject({ audio_id: "track-1" });
        expect(generationTaskOutputsApplied(applied.node!, materialized, applied.nodes)).toBe(true);
        const again = await applyMaterializedGenerationTaskResultToNodes(applied.nodes, materialized, materialized.outputs![0]!, "attach-audio", node.id);
        expect(again.nodes).toHaveLength(3);
        expect(
            useAssetStore
                .getState()
                .assets.filter((item) => item.kind === "audio")
                .map((item) => item.metadata?.audioProviderMetadata),
        ).toHaveLength(2);
    });
    test("完成effect中的资产ID尚未加载时，定点查询并用于真实画布结果投影", async () => {
        const requests: string[] = [];
        apiClient.defaults.adapter = async (config) => {
            requests.push(config.url || "");
            if (config.url === "/assets/batch") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { assets: [asset("asset-recovered")] }, msg: "ok" } };
            if (config.url === "/resources/access") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ access: { url: "https://media.example.test/video.mp4", delivery: "origin" } }] }, msg: "ok" } };
            throw new Error(`Unexpected request: ${config.method} ${config.url}`);
        };
        const materialized = await materializeGenerationTaskAssets(task);
        const node: CanvasNodeData = { id: "node-recovery", type: CanvasNodeType.Video, title: "镜头", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { taskId: task.id, status: "loading" } };
        const applied = await applyMaterializedGenerationTaskResultToNodes([node], materialized, materialized.outputs![0]!, "attach-node:task-recovery:node-recovery:0", node.id);
        expect(requests).toEqual(["/assets/batch", "/resources/access"]);
        expect(applied.node?.metadata).toMatchObject({ assetId: "asset-recovered", storageKey: "resource:video-recovered", content: "https://media.example.test/video.mp4", status: "success" });
        expect(useAssetStore.getState().assets.map((item) => item.id)).toEqual(["asset-recovered"]);
    });

    test("本地删除墓碑优先于远端同ID记录，不请求也不复活素材", async () => {
        storageValues.set(scopeStorageKey(ASSET_STORE_KEY), JSON.stringify({ state: { assets: [] }, version: 0, storageRevision: 4, tombstones: { assets: { "asset-recovered": 5 } } }));
        let requests = 0;
        apiClient.defaults.adapter = async (config) => {
            requests += 1;
            return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { assets: [asset("asset-recovered")] }, msg: "ok" } };
        };
        await expect(materializeGenerationTaskAssets(task)).rejects.toThrow("生成任务输出素材已被用户删除");
        expect(requests).toBe(0);
        expect(useAssetStore.getState().assets).toEqual([]);
    });

    test("远端查询没有来历不明的物化资产时报缺失，不随机创建素材", async () => {
        let requests = 0;
        apiClient.defaults.adapter = async (config) => {
            requests += 1;
            return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { assets: [] }, msg: "ok" } };
        };
        await expect(materializeGenerationTaskAssets(task)).rejects.toThrow("生成任务输出素材不存在");
        expect(requests).toBe(1);
        expect(useAssetStore.getState().assets).toEqual([]);
    });

    test("物化记录完成但素材从未落库时，按同一 effectKey 重新登记同 ID 素材", async () => {
        const reTask = { ...task, id: "task-rematerialize" };
        const effectKey = `materialize:${reTask.id}:0`;
        const derivedId = await generationAssetId(effectKey);
        const effectStore = createProviderNeutralGenerationTaskEffectStore();
        const claim = await effectStore.claim(effectKey, reTask.id);
        if (claim.status !== "claimed") throw new Error("预期能重建物化effect");
        await effectStore.complete(effectKey, reTask.id, { materializedAssetId: derivedId }, claim.binding);
        apiClient.defaults.adapter = async (config) => {
            if (config.url === "/assets/batch") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { assets: [] }, msg: "ok" } };
            if (config.url === "/resources/access") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ access: { url: "https://media.example.test/video.mp4", delivery: "origin" } }] }, msg: "ok" } };
            return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: {}, msg: "ok" } };
        };
        const materialized = await materializeGenerationTaskAssets(reTask);
        expect(materialized.outputs?.[0]?.materializedAssetId).toBe(derivedId);
        expect(useAssetStore.getState().assets.map((item) => item.id)).toContain(derivedId);
    });

    test("局域网 HTTP 访问（没有 crypto.subtle）时，生成结果仍登记同一素材 ID 并写回画布节点", async () => {
        const lanTask = { ...task, id: "task-lan-http" };
        const secureId = await generationAssetId(`materialize:${lanTask.id}:0`);
        apiClient.defaults.adapter = async (config) => {
            if (config.url === "/assets/batch") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { assets: [] }, msg: "ok" } };
            if (config.url === "/resources/access") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ access: { url: "https://media.example.test/video.mp4", delivery: "origin" } }] }, msg: "ok" } };
            return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: {}, msg: "ok" } };
        };
        // 非安全上下文里 crypto 只剩 getRandomValues，subtle 与 randomUUID 都不存在。
        const secureCrypto = globalThis.crypto;
        globalThis.crypto = { getRandomValues: secureCrypto.getRandomValues.bind(secureCrypto) } as Crypto;
        try {
            const materialized = await materializeGenerationTaskAssets(lanTask);
            const node: CanvasNodeData = { id: "node-lan-http", type: CanvasNodeType.Video, title: "镜头", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { taskId: lanTask.id, status: "loading" } };
            const applied = await applyMaterializedGenerationTaskResultToNodes([node], materialized, materialized.outputs![0]!, "attach-node:task-lan-http:node-lan-http:0", node.id);
            expect(applied.node?.metadata).toMatchObject({ assetId: secureId, status: "success" });
        } finally {
            globalThis.crypto = secureCrypto;
        }
    });
});
