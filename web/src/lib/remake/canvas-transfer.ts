import { createClientId } from "@/lib/client-id";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { getResource, resourceFileUrl, resourceStorageKey, type RemoteResource } from "@/services/api/resources";
import { getCanvasSyncStatus } from "@/services/api/user-data";
import { canvasDraftNavigationState, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useUserStore } from "@/stores/use-user-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { fitImageNodeSize } from "@/lib/canvas/canvas-node-size";
import { cinematicStoryboardColumns, createCanvasNode, createStoryboardRow } from "@/lib/canvas/canvas-project-domain";
import { bindingForConnectedNode, storyboardComposerContent } from "@/lib/canvas/canvas-storyboard-materializer";
import { writeCanvasNodePrompt } from "@/lib/canvas/canvas-node-prompt";
import type { RemakeShot } from "./types";

type TransferItem = {
    title: string;
    prompt: string;
    resourceId?: string;
    kind?: "image" | "video" | "audio";
    durationMs?: number;
    shot?: RemakeShot;
};

type TransferReference = Required<Pick<TransferItem, "title" | "resourceId" | "kind">>;
type TransferInput = { canvasId?: string; name: string; items: TransferItem[]; references?: TransferReference[] };
type Transfer = TransferInput & { canvasId: string; requestId: string; createdAt: number };

export const REMAKE_QUERY = "remakeImport";

function storageKey(id: string) {
    return `yingce:remake-import:${id}`;
}

function requirePersonalSession() {
    const session = captureUserSession();
    const { hydrated, user } = useUserStore.getState();
    if (!hydrated || !user?.id || user.id !== session.scope || workspaceTeamId) throw new Error("请在已登录的个人空间打开画布");
    return session;
}

// 只缓存转交内容里的素材编号。媒体地址和尺寸由当前账号重新解析，避免携带临时链接或在账号间复用。
async function resolveMedia(input: Pick<TransferInput, "items" | "references">, session: UserSessionSnapshot, signal?: AbortSignal) {
    const items = [...(input.references ?? []), ...input.items];
    const ids = [...new Set(items.flatMap((item) => (item.resourceId ? [item.resourceId] : [])))];
    const media = new Map<string, RemoteResource>();
    for (let i = 0; i < ids.length; i += 6) {
        signal?.throwIfAborted();
        assertCurrentUserSession(session);
        await Promise.all(
            ids.slice(i, i + 6).map(async (id) => {
                if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("媒体编号无效，请重新选择素材");
                const resource = await getResource(id);
                if (resource.id !== id || resource.userId !== session.userId || resource.status !== "ready" || !["image", "video", "audio"].includes(resource.kind)) {
                    throw new Error("有素材尚未就绪或无权使用，请核对后再转入画布");
                }
                media.set(id, resource);
            }),
        );
    }
    signal?.throwIfAborted();
    assertCurrentUserSession(session);
    for (const item of items) {
        if (item.resourceId && item.kind && media.get(item.resourceId)?.kind !== item.kind) throw new Error(`「${item.title}」的素材类型与实际内容不符`);
    }
    return media;
}

function mediaId(value: string) {
    return value.trim().replace(/^resource:(?:\/\/)?/, "");
}

export async function sendRemakeToCanvas(input: TransferInput) {
    const session = requirePersonalSession();
    const target = input.canvasId?.trim();
    if (target && !/^[\w-]+$/.test(target)) throw new Error("画布编号无效");
    if (target && !useCanvasStore.getState().getDraftProject(target)) await getCanvasSyncStatus(target, session.signal);
    const items = input.items.map(({ title, prompt, resourceId, kind, durationMs, shot }) => ({
        title: title.trim(),
        prompt: prompt.trim(),
        resourceId: resourceId ? mediaId(resourceId) : undefined,
        kind,
        durationMs,
        shot,
    }));
    if (!items.length || items.some((item) => !item.prompt && !item.resourceId)) throw new Error("请选择有提示词或媒体的内容");
    const references = input.references?.map(({ title, resourceId, kind }) => ({ title: title.trim(), resourceId: mediaId(resourceId), kind }));
    if (references?.some((ref) => !ref.resourceId)) throw new Error("改编参考素材缺失，请重新选择");
    await resolveMedia({ items, references }, session);
    const transfer: Transfer = { requestId: createClientId(), canvasId: target || createClientId(), name: input.name.trim() || "复刻创作", items, references, createdAt: Date.now() };
    const storage = localForageStorageForScope(session.scope);
    const key = storageKey(transfer.requestId);
    const value = JSON.stringify(transfer);
    await storage.setItem(key, value);
    if ((await storage.getItem(key)) !== value) throw new Error("无法保存画布转交内容，请检查浏览器存储");
    assertCurrentUserSession(session);
    if (!target) useCanvasStore.getState().createDraftProject(transfer.name, transfer.canvasId);
    return {
        path: `/canvas/${encodeURIComponent(transfer.canvasId)}?${REMAKE_QUERY}=${transfer.requestId}`,
        state: canvasDraftNavigationState(transfer.canvasId),
    };
}

export async function loadRemakeTransfer(canvasId: string, requestId: string, signal: AbortSignal) {
    const session = requirePersonalSession();
    const storage = localForageStorageForScope(session.scope);
    if (!/^[\w-]{21}$/.test(requestId)) throw new Error("转交编号无效");
    const key = storageKey(requestId);
    const value = await storage.getItem(key);
    if (!value) throw new Error("转交内容已导入或找不到，请从复刻页面重新选择");
    const transfer: Transfer = JSON.parse(value);
    if (transfer.canvasId !== canvasId || transfer.requestId !== requestId || !transfer.items?.length) throw new Error("转交内容与此画布不匹配");
    if (Date.now() - transfer.createdAt > 24 * 60 * 60 * 1000) {
        await storage.removeItem(key);
        throw new Error("转交已过期，请从复刻页面重新选择");
    }
    const media = await resolveMedia(transfer, session, signal);
    return { transfer, media, session, consume: () => storage.removeItem(key) };
}

function referenceNode(resource: RemoteResource, title: string, id: string, x: number, y: number) {
    const type = resource.kind === "video" ? CanvasNodeType.Video : resource.kind === "audio" ? CanvasNodeType.Audio : CanvasNodeType.Image;
    const node = createCanvasNode(
        type,
        { x, y },
        {
            content: resourceFileUrl(resource.id),
            storageKey: resourceStorageKey(resource.id),
            naturalWidth: resource.width,
            naturalHeight: resource.height,
            durationMs: resource.durationMs,
            mimeType: resource.mimeType,
            bytes: resource.size,
            status: "success",
            manualTitle: true,
        },
    );
    const size = type !== CanvasNodeType.Audio && resource.width && resource.height ? fitImageNodeSize(resource.width, resource.height, 460, 340) : node;
    return { ...node, id, title, position: { x, y }, width: size.width, height: size.height };
}

// 每次转交使用稳定的节点、行和连线编号。刷新、同步重试时交给现有 applyCanvasImport 去重。
export function buildRemakeImport(transfer: Transfer, media: Map<string, RemoteResource>, current: CanvasNodeData[], canvasSource?: CanvasNodeData) {
    const { requestId, items, name } = transfer;
    const origin = current.reduce((end, node) => Math.max(end, node.position.x + node.width), 0) + 140;
    const nodes: CanvasNodeData[] = [];
    const connections: CanvasConnection[] = [];
    const timeline = items.some((item) => item.shot || item.kind === "video" || (item.resourceId && media.get(item.resourceId)?.kind === "video") || (item.kind !== "audio" && item.durationMs));
    const scriptId = `${requestId}-script`;
    // 整体改编素材排在每镜案例之前。同一图片承担多个用途时保留各用途，但只占一个输入位置。
    const shared = new Map<string, Set<string>>();
    for (const { resourceId, title } of transfer.references ?? []) {
        const roles = shared.get(resourceId) ?? new Set<string>();
        roles.add(title || "改编参考");
        shared.set(resourceId, roles);
    }
    const sources = new Map<string, CanvasNodeData>();
    let mediaY = 120;
    const insertSource = (id: string, title: string) => {
        if (sources.has(id)) return;
        const resource = media.get(id);
        if (!resource) throw new Error(`「${title}」的素材不可用，请重新选择`);
        const node = referenceNode(resource, title, `${requestId}-media-${sources.size}`, origin, mediaY);
        sources.set(id, node);
        nodes.push(node);
        mediaY += node.height + 110;
    };
    shared.forEach((titles, id) => insertSource(id, Array.from(titles).join("、")));
    const context = canvasSource ? [canvasSource] : [...sources.values()];
    const imageReferences = context.filter((node) => node.type === CanvasNodeType.Image);
    items.forEach((item, index) => {
        if (item.resourceId) insertSource(item.resourceId, `${item.title || "镜头 " + (index + 1)} · 参考`);
    });
    const sourceWidth = nodes.reduce((width, node) => Math.max(width, node.width), 0);
    const targetX = origin + (sourceWidth ? sourceWidth + 160 : 0);
    let y = 120;
    const rows = items.flatMap((item, index) => {
        const prefix = `${requestId}-${index}`;
        const title = item.title || `镜头 ${index + 1}`;
        const resource = item.resourceId && media.get(item.resourceId);
        const source = resource && !shared.has(resource.id) ? sources.get(resource.id) : undefined;
        if (!timeline) {
            const image = (resource && resource.kind === "image") || item.kind === "image";
            const draft = createCanvasNode(image ? CanvasNodeType.Image : CanvasNodeType.Text, { x: 0, y: 0 }, image ? {} : { content: item.prompt, status: "success" });
            draft.id = `${prefix}-draft`;
            draft.title = title;
            draft.position = { x: targetX, y };
            if (item.prompt) {
                const inputs = image ? [...imageReferences, ...(source ? [source] : [])] : [];
                const prompt = storyboardComposerContent(
                    item.prompt,
                    inputs.map((node) => node.id),
                    inputs,
                );
                nodes.push(image ? writeCanvasNodePrompt(draft, prompt) : draft);
                if (!image && canvasSource) connections.push({ id: `${prefix}-source`, fromNodeId: canvasSource.id, toNodeId: draft.id });
                inputs.forEach((node, i) => connections.push({ id: `${prefix}-edge-${i}`, fromNodeId: node.id, toNodeId: draft.id }));
            }
            y += Math.max(source?.height ?? 0, draft.height) + 120;
            return [];
        }
        const shot = item.shot;
        const duration = item.durationMs ?? shot?.durationMs ?? (shot ? shot.endMs - shot.startMs : resource ? resource.durationMs : undefined);
        const binding = source && bindingForConnectedNode(source);
        const row = createStoryboardRow(index + 1, {
            id: `${prefix}-row`,
            ...(duration && duration > 0 ? { durationSeconds: duration / 1000 } : {}),
            sourceStartMs: shot?.startMs,
            sourceEndMs: shot?.endMs,
            plotDescription: shot?.facts || title,
            dialogue: shot?.copy || "",
            motion: shot?.motion || "",
            performanceBlocking: shot?.action || "",
            lightingAndAtmosphere: shot?.light || "",
            audioEffects: shot?.sound || "",
            timeBeats: shot?.rhythm || "",
            videoMotionPrompt: item.prompt,
            imageGenerationPrompt: shot?.firstPrompt || "",
            continuityOut: shot?.lastPrompt || "",
            assetBindings: binding ? [binding] : [],
        });
        if (source) {
            connections.push({ id: `${prefix}-edge`, fromNodeId: source.id, toNodeId: scriptId, toHandleId: `row:${row.id}`, relation: "storyboard-asset-reference", storyboardRowId: row.id });
        }
        return [row];
    });
    if (rows.length) {
        const referenceNodeIds = context.map((node) => node.id);
        referenceNodeIds.forEach((fromNodeId, i) => connections.push({ id: `${requestId}-context-${i}`, fromNodeId, toNodeId: scriptId, toHandleId: "storyboard:context", relation: "storyboard-asset-reference" }));
        const script = createCanvasNode(
            CanvasNodeType.Script,
            { x: 0, y: 0 },
            {
                storyboard: { rows, visibleColumns: cinematicStoryboardColumns(["plotDescription", "imageGenerationPrompt", "audioEffects"]), referenceNodeIds },
                workflowKind: "storyboard",
                workflowTitle: name,
                status: "idle",
            },
        );
        script.position = { x: targetX, y: 120 };
        script.id = scriptId;
        script.title = name;
        nodes.push(script);
    }
    if (!nodes.length) throw new Error("没有可转入的复刻内容");
    return { nodes, connections, focusId: rows.length ? scriptId : nodes.find((node) => node.id.endsWith("-draft"))?.id || nodes[0].id };
}
