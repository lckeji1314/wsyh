import type { PrevisScene, PrevisShot } from "../../../types/previs";
import { getActiveUserScope } from "../../user-scope";
import { sha256Hex } from "../../sha256";

// 只缓存本机预览，不创建画布节点或替换用户回写的构图。相同画面版本可跨挂载复用。
const cardPreviews = new Map<string, { sceneId: string; image: Blob }>();
const cardSubscribers = new Map<string, Set<() => void>>();
const cardPreviewKey = (scene: PrevisScene, shotId: string) => JSON.stringify([getActiveUserScope(), scene.id, scene.updatedAt, shotId]);

export function getPrevisCardPreview(scene: PrevisScene, shotId: string) {
    return cardPreviews.get(cardPreviewKey(scene, shotId))?.image;
}

export function setPrevisCardPreview(scene: PrevisScene, shotId: string, image: Blob) {
    if (!image.size || !scene.shots.some((shot) => shot.id === shotId)) return;
    const key = cardPreviewKey(scene, shotId);
    cardPreviews.delete(key);
    cardPreviews.set(key, { sceneId: scene.id, image });
    if (cardPreviews.size > 96) {
        const oldest = cardPreviews.keys().next().value!;
        const evicted = cardPreviews.get(oldest)!;
        cardPreviews.delete(oldest);
        if (evicted.sceneId !== scene.id) cardSubscribers.get(evicted.sceneId)?.forEach((notify) => notify());
    }
    cardSubscribers.get(scene.id)?.forEach((notify) => notify());
}

export function subscribePrevisCardPreview(sceneId: string, listener: () => void) {
    const listeners = cardSubscribers.get(sceneId) ?? new Set<() => void>();
    listeners.add(listener);
    cardSubscribers.set(sceneId, listeners);
    return () => {
        listeners.delete(listener);
        if (!listeners.size) cardSubscribers.delete(sceneId);
    };
}

/** 预览来源的判定结果。image 之外都不渲染 <img>。 */
export type PrevisPreviewSource = { kind: "image"; url: string; storageKey?: string } | { kind: "loading" } | { kind: "empty" };

/** 读取画布节点正文和持久化资源键；刷新后正文可能被清理，但 storageKey 仍可恢复预览。 */
export type PrevisNodeContentReader = (nodeId: string | undefined) => string | { content?: string; storageKey?: string } | undefined;

function usableContent(read: PrevisNodeContentReader, nodeId: string | undefined) {
    if (!nodeId) return null;
    const value = read(nodeId);
    if (!value) return null;
    const content = (typeof value === "string" ? value : value.content)?.trim() || "";
    const storageKey = typeof value === "string" ? undefined : value.storageKey;
    if (!content && !storageKey) return null;
    return { url: content, storageKey };
}

/** 取当前镜头：优先 metadata 指定，其次场景第一个。 */
export function resolvePrevisActiveShot(scene: PrevisScene | null, shotId: string | undefined): PrevisShot | undefined {
    if (!scene) return undefined;
    return scene.shots?.find((item) => item.id === shotId) || scene.shots?.[0];
}

/**
 * 预览来源优先级（严格自上而下）：
 * 1. node.metadata.previsPreviewNodeId 指向的画布节点正文
 * 2. 当前 PrevisShot.previewNodeId 指向的画布节点正文（补 metadata 丢失）
 * 3. scene 为 null：场景尚在准备（loading）
 * 4. 其余：诚实空态
 * 不改动任何 scene/node 状态，只做读取判定。
 */
export function resolvePrevisPreviewSource(input: { scene: PrevisScene | null; shot: PrevisShot | undefined; previewNodeId: string | undefined; readNodeContent: PrevisNodeContentReader }): PrevisPreviewSource {
    const fromMetadata = usableContent(input.readNodeContent, input.previewNodeId);
    if (fromMetadata) return { kind: "image", ...fromMetadata };
    const fromShot = usableContent(input.readNodeContent, input.shot?.previewNodeId);
    if (fromShot) return { kind: "image", ...fromShot };
    if (!input.scene) return { kind: "loading" };
    return { kind: "empty" };
}

/**
 * 加载失败的门控：记录「失败的那个 URL」而不是布尔标记。
 * 语义边界：新给出的坏 URL 仍会先渲染一次，浏览器随后才发出 onError —— 无法避免这一帧。
 * 本门控保证的是：同一个已失败的 URL 不会被反复渲染，且换成另一个 URL 时自动重试，
 * 无需外部手动清理标记。
 */
export function gatePrevisPreviewFailure(source: PrevisPreviewSource, failedUrl: string | null): PrevisPreviewSource {
    if (source.kind !== "image" || !failedUrl) return source;
    const sourceKey = source.url || source.storageKey || "";
    return sourceKey === failedUrl ? { kind: "empty" } : source;
}

export type PrevisPreviewRequest = {
    canvasId?: string;
    sceneId?: string;
    shotId?: string;
    previewRequestId?: string;
    duration?: number;
    fps?: number;
    runId?: string;
    callId?: string;
    snapshotHash?: string;
    candidateKey?: string;
    output?: "clay_video" | "beauty_video" | "review";
    subjectId?: string;
    partnerId?: string;
};

/** 用后端 request id 去重；旧事件没有 request id 时退回到稳定的请求参数组合。 */
export function previsPreviewRequestKey(request: PrevisPreviewRequest) {
    if (request.runId && request.callId) return JSON.stringify([request.runId, request.callId, request.snapshotHash]);
    const requestId = request.previewRequestId?.trim();
    if (requestId) return `id:${requestId}`;
    return ["fallback", request.canvasId?.trim() || "", request.sceneId?.trim() || "", request.shotId?.trim() || "", Number.isFinite(request.duration) ? String(request.duration) : "", Number.isFinite(request.fps) ? String(request.fps) : ""].join(":");
}

/** Agent 事件只有命中当前画布、场景和活动镜头时才允许触发浏览器录制。 */
export function isPrevisPreviewRequestForWorkbench(input: { request: PrevisPreviewRequest; canvasId?: string; sceneId?: string; activeShotId?: string }) {
    const requestSceneId = input.request.sceneId?.trim();
    if (!requestSceneId || requestSceneId !== input.sceneId) return false;
    const requestCanvasId = input.request.canvasId?.trim();
    if (input.canvasId && requestCanvasId !== input.canvasId) return false;
    const requestShotId = input.request.shotId?.trim();
    if (requestShotId && requestShotId !== input.activeShotId) return false;
    return true;
}

export type AgentPrevisEvidence = {
    endFrame?: { time: number; camera: { position: number[]; target: number[]; focalLength: number }; actors: Array<{ id: string; position: number[]; rotation: number[]; visible: boolean }> };
    sourceNodeId?: string;
    imageNodeId?: string;
    videoNodeId?: string;
    imageResourceId?: string;
    videoResourceId?: string;
    risks?: Array<{ start: number; end: number; message: string }>;
    suggestions?: Array<{ name: string; position: number[]; target: number[]; focalLength: number; reason: string; shotSize: string }>;
    assetCount?: number;
};

export type AgentPrevisReceipt = AgentPrevisEvidence & {
    phase: "claim" | "complete" | "failed";
    claimId: string;
    snapshotHash: string;
};

type AgentPrevisDispatch = {
    runId: string;
    callId: string;
    result: Record<string, unknown>;
    isCurrent: () => boolean;
    send: (runId: string, input: { callId: string; action: "previs"; message: string; previs: AgentPrevisReceipt }) => Promise<{ accepted: boolean }>;
};

type PendingCapture = {
    retryAt: number;
    request: PrevisPreviewRequest;
    current: () => boolean;
    controller: AbortController;
    executing: boolean;
    send: (phase: AgentPrevisReceipt["phase"], message: string, evidence?: AgentPrevisEvidence) => Promise<void>;
};

const pendingCaptures = new Map<string, PendingCapture>();
const authorizedCaptures = new WeakMap<AbortSignal, PendingCapture>();

// Delivery is driven by the run's persisted pending observation. Keep only a
// small in-page dispatch window so opening a matching workbench later works.
export function dispatchAgentPrevis({ runId, callId, result, isCurrent, send }: AgentPrevisDispatch) {
    if (!runId || !callId || result.status !== "requested" || result.execution !== "browser_previs_viewport" || !isCurrent()) return;
    const { canvasId, sceneId, shotId, output, snapshotHash, candidateKey, duration, fps } = result;
    if (typeof candidateKey !== "string" || !/^[a-f0-9]{32}$/.test(candidateKey)) return;
    if (typeof canvasId !== "string" || !canvasId || typeof sceneId !== "string" || !sceneId || typeof shotId !== "string" || !shotId) return;
    if (typeof snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(snapshotHash) || typeof duration !== "number" || typeof fps !== "number") return;
    if (output !== "clay_video" && output !== "beauty_video" && output !== "review") return;
    const scope = getActiveUserScope();
    const request: PrevisPreviewRequest = Object.freeze({
        runId,
        callId,
        canvasId,
        sceneId,
        shotId,
        output,
        snapshotHash,
        candidateKey,
        duration,
        fps,
        previewRequestId: callId,
        subjectId: typeof result.subjectId === "string" ? result.subjectId : undefined,
        partnerId: typeof result.partnerId === "string" ? result.partnerId : undefined,
    });
    const key = previsPreviewRequestKey(request);
    if (pendingCaptures.has(key) || pendingCaptures.size >= 16) return;
    const claimId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const current = () => scope === getActiveUserScope() && isCurrent();
    const entry: PendingCapture = {
        retryAt: 0,
        request,
        current,
        executing: false,
        controller: new AbortController(),
        async send(phase, message, evidence) {
            if (!current()) throw new Error("账号或会话已切换，已停止世界引擎回写");
            const ack = await send(runId, { callId, action: "previs", message, previs: { ...evidence, phase, claimId, snapshotHash } });
            if (!ack.accepted || !current()) throw new Error("预演请求已失效，请重新核对");
        },
    };
    pendingCaptures.set(key, entry);
    const end = Date.now() + 10 * 60_000;
    const tick = () => {
        if (pendingCaptures.get(key) !== entry || !current() || Date.now() >= end) {
            window.clearInterval(timer);
            entry.controller.abort();
            if (pendingCaptures.get(key) === entry) pendingCaptures.delete(key);
            return;
        }
        if (!entry.executing && Date.now() >= entry.retryAt) window.dispatchEvent(new CustomEvent("previs:preview-requested", { detail: request }));
    };
    const timer = window.setInterval(tick, 2500);
    tick();
}

// A claim covers a single browser tab. Recheck before capturing and before
// publishing the candidates so a reclaimed request cannot be applied twice.
export async function revalidateAgentPrevis(signal: AbortSignal) {
    signal.throwIfAborted();
    const entry = authorizedCaptures.get(signal);
    if (!entry?.current()) throw new Error("预演请求已失效");
    await entry.send("claim", "正在核对镜头并准备视口");
    signal.throwIfAborted();
}

export async function executeAgentPrevis(request: PrevisPreviewRequest, scene: PrevisScene, operation: (signal: AbortSignal) => Promise<AgentPrevisEvidence>) {
    const key = previsPreviewRequestKey(request);
    const entry = pendingCaptures.get(key);
    if (!entry || entry.executing || entry.request !== request || !entry.current()) return;
    const { signal } = entry.controller;
    entry.executing = true;
    authorizedCaptures.set(signal, entry);
    let claimed = false;
    let waitForClaim = false;
    let timer: number | undefined;
    try {
        await revalidateAgentPrevis(signal);
        claimed = true;
        const shot = scene.shots.find((item) => item.id === request.shotId);
        if (scene.id !== request.sceneId || !shot || request.duration !== shot.duration || request.fps !== shot.fps) throw new Error("镜头时长或帧率与预演请求不同，请重新读取场景");
        // Match Go's map serialization, including escaping HTML characters.
        const json = JSON.stringify(scene, (_, value) =>
            value && typeof value === "object" && !Array.isArray(value)
                ? Object.fromEntries(
                      Object.keys(value)
                          .sort()
                          .map((k) => [k, value[k]]),
                  )
                : value,
        ).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
        if ((await sha256Hex(json)) !== request.snapshotHash) throw new Error("镜头存在本地修改，先完成同步再重新预演");
        timer = window.setInterval(() => {
            void revalidateAgentPrevis(signal).catch(() => entry.controller.abort());
        }, 20_000);
        const evidence = await operation(signal);
        // Upload and canvas synchronization are separate operations. Retry
        // only the evidence, never capture or write another pair of nodes.
        for (let attempt = 0; ; attempt++) {
            signal.throwIfAborted();
            try {
                await entry.send("complete", "世界引擎请求已处理，等待核对", evidence);
                break;
            } catch (error) {
                if (attempt >= 10 || !entry.current() || (error as { reason?: string })?.reason !== "previs_sync_pending") throw error;
                await new Promise((resolve) => window.setTimeout(resolve, 3000));
            }
        }
    } catch (error) {
        if (!claimed && entry.current() && (error as { reason?: string })?.reason === "previs_claim_held") {
            // The owning tab may disconnect before acknowledging its work.
            // Wait out the lease, then check the server before doing anything.
            entry.retryAt = Date.now() + 71_000;
            waitForClaim = true;
            return;
        }
        if (claimed && entry.current()) {
            await entry.send("failed", "本次预演未获可靠回执，请核对镜头与云端同步状态").catch(() => undefined);
        }
        throw error;
    } finally {
        if (timer !== undefined) window.clearInterval(timer);
        authorizedCaptures.delete(signal);
        if (waitForClaim) entry.executing = false;
        else {
            if (pendingCaptures.get(key) === entry) pendingCaptures.delete(key);
            entry.controller.abort();
        }
    }
}
