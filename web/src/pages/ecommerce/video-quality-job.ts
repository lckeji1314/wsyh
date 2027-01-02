import { localForageStorageForScope } from "@/lib/localforage-storage";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { modelCompatibilityError } from "@/lib/model-selection";
import { validateSource } from "@/lib/remake/analyze";
import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { getEcommerceProject, projectDraft, projectPlan } from "@/services/api/ecommerce";
import { videoQualityRequest, validVideoQualityQuote, type EcommerceVideoQualityTarget, type VideoQualityAction } from "@/services/api/ecommerce-video-quality";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { analyzeRemakeMedia } from "@/services/api/remake-media";
import { refreshResource, resourceStorageKey } from "@/services/api/resources";
import { queryGenerationTask, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import { workbenchTaskOutputs } from "../workbench/workbench-batches";
import { handoffIdentity } from "./handoff-identity";
import { parseVideoQuality, requiredVideoQualityPhotos, videoQualityFacts, videoQualityPrompt, videoQualityReferences, videoQualityVersion, type VideoQualityInput, type VideoQualityReport } from "./video-quality";

export type VideoReviewContext = Pick<VideoQualityInput, "draft" | "plan" | "script"> & { planningModel: string };
export type ReviewVideo = { resourceId: string; taskId?: string; index?: number; name: string };
type ReviewSelection = VideoReviewContext & { projectId: string; video: ReviewVideo; skuId?: string };
// Retained exclusively to read a pre-upgrade receipt. New operations have no client-side billing key.
function legacyIdentity(input: ReviewSelection) {
    const { draft, skuId, projectId, video, planningModel } = input;
    return JSON.stringify([videoQualityVersion, projectId, video.resourceId, video.taskId, video.index, planningModel, skuId, videoQualityFacts(input), videoQualityReferences(draft, skuId).map((r) => [r.role, r.resourceId])]);
}

function productIdentity(input: Pick<VideoQualityInput, "draft" | "plan" | "skuId">) {
    const { draft, plan, skuId } = input;
    return JSON.stringify([skuId, draft.region, videoQualityFacts({ draft, plan, skuId }), videoQualityReferences(draft, skuId).map((ref) => [ref.role, ref.resourceId, ref.view])]);
}
export function videoReviewIdentity(input: ReviewSelection) {
    return JSON.stringify([videoQualityVersion, input.projectId, input.video.resourceId, input.planningModel, productIdentity(input), videoQualityFacts(input).脚本目标]);
}

async function waitForPoll(signal: AbortSignal, delay: number) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, delay);
        signal.addEventListener("abort", stop, { once: true });
    });
}

function readReport(raw: string, input: VideoQualityInput): { report: VideoQualityReport; responseIssue?: string } {
    try {
        return { report: parseVideoQuality(raw, input) };
    } catch {
        return { responseIssue: "模型未返回能核实的成片证据，已保留任务回执。请人工回看或到任务中心核对。", report: { status: "unknown", firstProductMs: null, firstBrandMs: null, exposureMs: null, checks: [] } };
    }
}

type Receipt = { operationId: string; taskId?: string; reviewedAt?: number };
function checkLegacyTask(task: GenerationTask, projectId: string, receipt: Receipt, signature: string) {
    const metadata = JSON.parse(task.inputJson || "{}")?.metadata;
    if (
        !receipt.operationId ||
        !receipt.taskId ||
        task.id !== receipt.taskId ||
        task.type !== "canvas_text" ||
        task.projectId !== projectId ||
        metadata?.source !== "ecommerce-agent" ||
        metadata.stage !== "video-script" ||
        metadata.ecommerceProjectId !== projectId ||
        metadata.ecommerceVideoReview !== signature ||
        metadata.nodeId !== "video-review-" + signature.slice(0, 40) ||
        metadata.clientOperationId !== receipt.operationId
    )
        throw new Error("旧检查与当前版本不一致，请先核对任务中心");
}

// 离线复核只复用已存标准帧或按用户选择取证，不准备生成请求、模型报价或审批。
export async function prepareVideoEvidence(selection: ReviewSelection, callerSignal: AbortSignal, progress: (message: string) => void) {
    const session = captureUserSession();
    const signal = AbortSignal.any([callerSignal, session.signal]);
    const { draft, projectId, video, skuId, script } = selection;
    if (workspaceTeamId || !session.userId || session.userId === "guest" || !projectId || !video.resourceId || !skuId) throw new Error("请先保存商品并选择款式和成片");
    if (video.taskId && (!Number.isSafeInteger(video.index) || video.index! < 0)) throw new Error("请选择明确的成片版本");
    progress("正在核对已存商品资料");
    const project = await getEcommerceProject(projectId, { history: "active" });
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    const saved = projectDraft(project);
    if (project.id !== projectId || !Number.isSafeInteger(project.revision) || project.revision < 1 || handoffIdentity(saved) !== handoffIdentity(draft)) throw new Error("商品、款式或参考图已变更，请先保存或重新打开");
    requiredVideoQualityPhotos(saved, skuId, 2);
    // 单帧核验和成品质检都按服务端 shots-v2 的缓存身份校验来源。
    const media = await analyzeRemakeMedia(video.resourceId, { analysisMode: "standard", signal, cancelOnAbort: false, extractAudio: false, onProgress: progress });
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    validateSource({ kind: "video", name: video.name, resourceId: video.resourceId }, media);
    return {
        media,
        product: {
            projectRevision: project.revision,
            roundId: project.activeRoundId || "",
            ...(video.taskId ? { taskId: video.taskId, outputIndex: video.index } : {}),
            script: script ? { goal: script.goal, shots: script.shots.map(({ goal, description, voiceover }) => ({ goal, description, voiceover })) } : undefined,
        },
    };
}

// 只在用户主动准备检查时读取原片、取证和询价。新建付费任务仅在确认报价之后执行。
export async function prepareVideoReview(base: AiConfig, selection: ReviewSelection, callerSignal: AbortSignal, progress: (text: string) => void) {
    const session = captureUserSession();
    const signal = AbortSignal.any([callerSignal, session.signal]);
    const { draft, planningModel: model, video, projectId, skuId } = selection;
    const check = () => {
        signal.throwIfAborted();
        assertCurrentUserSession(session);
    };
    check();
    if (workspaceTeamId || !session.userId || session.userId === "guest" || !projectId || !video.resourceId) throw new Error("请在个人空间打开已保存的商品和视频");
    if (draft.skus.length && !draft.skus.some((sku) => skuId && sku.id === skuId)) throw new Error("请选择要核对的 SKU");
    const config: AiConfig = { ...base, model, textModel: model, taskWorkflowProvider: "model", count: "1", systemPrompt: "" };
    const caps = model && modelCapabilityConfigFor(config, model).text?.references;
    if (!caps || !caps.maxVideos) throw new Error("当前策划模型不支持视频理解，无法判断成片质量。请联系管理员选择支持视频的模型");
    progress("正在核对成片和商品图");
    if (video.taskId) {
        const source = await queryGenerationTask(video.taskId, { signal });
        check();
        if (source.id !== video.taskId || source.projectId !== projectId || source.status !== "succeeded" || !workbenchTaskOutputs(source, "video").some((v) => v.index === video.index && v.resourceId === video.resourceId))
            throw new Error("该视频与当前商品的生成版本不一致，请重新打开作品");
    }
    const project = await getEcommerceProject(projectId, { history: "active" });
    check();
    if (project.id !== projectId || !Number.isSafeInteger(project.revision) || project.revision < 1) throw new Error("商品版本无效，请先保存再检查");
    const saved = projectDraft(project);
    const plan = selection.plan ? projectPlan(project, "restore") : null;
    if (productIdentity(selection) !== productIdentity({ draft: saved, skuId, plan })) throw new Error("当前商品、SKU、参考图或已确认资料与服务端不符，请先保存或重新打开商品");
    const photos = requiredVideoQualityPhotos(saved, skuId, caps.maxImages || 0);

    const resource = await refreshResource(video.resourceId);
    check();
    if (resource.id !== video.resourceId || resource.userId !== session.userId || resource.kind !== "video" || resource.status !== "ready" || !resource.size) throw new Error("成片不可用，请重新选择已同步的视频");
    if (caps.maxVideoBytes && resource.size > caps.maxVideoBytes) throw new Error("成片超过当前模型可读大小，无法判断。请选择较小的成片");
    const references = await Promise.all(photos.map((ref) => refreshResource(ref.resourceId)));
    check();
    if (references.some((r, i) => r.id !== photos[i].resourceId || r.userId !== session.userId || r.kind !== "image" || r.status !== "ready")) throw new Error("商品对照图不可用，请检查原图或 SKU");
    const spec = { capability: "text" as const, operation: "text", input: { textCount: 1, videoCount: 1, imageCount: photos.length, referenceImageCount: photos.length, audioCount: 0, characterCount: 0 } };
    const unsupported = modelCompatibilityError(config, model, spec);
    if (unsupported) throw new Error(unsupported);
    const media = await analyzeRemakeMedia(resource.id, { analysisMode: "standard", signal, cancelOnAbort: false, extractAudio: false, onProgress: progress });
    check();
    validateSource({ kind: "video", name: video.name, resourceId: resource.id }, media);
    if (
        (resource.durationMs && Math.abs(resource.durationMs - media.durationMs) > 500) ||
        typeof media.hasAudio !== "boolean" ||
        !Array.isArray(media.silences) ||
        media.silences.some((s) => !Number.isSafeInteger(s.startMs) || !Number.isSafeInteger(s.endMs) || s.startMs < 0 || s.startMs >= s.endMs || s.endMs > media.durationMs)
    )
        throw new Error("成片时长或音轨证据异常，请重新取证");
    const input: VideoQualityInput = { draft, skuId, media, imageCount: photos.length, plan: selection.plan, script: selection.script };
    const prompt = videoQualityPrompt(input);
    // Server composes and validates the canonical prompt. The local one only locates pre-upgrade receipts.
    const prepared = await prepareBackendGenerationTask({
        projectId,
        config,
        prompt,
        signal,
        mode: "text",
        streamText: false,
        referenceVideos: [{ id: resource.id, storageKey: resourceStorageKey(resource.id), type: resource.mimeType, url: "", name: "待检查成片", bytes: resource.size, durationMs: media.durationMs, width: media.width, height: media.height }],
        referenceImages: photos.map(({ resourceId, role }) => ({ id: resourceId, storageKey: resourceStorageKey(resourceId), type: "image/*", dataUrl: "", name: role })),
    });
    check();
    // Keep browser-specific settings and credentials out of the signed business input.
    const route = prepared.input?.config as { channelId?: string; channelModelKey?: string; model?: string } | undefined;
    if (prepared.provider || (!prepared.logicalModelId && !route?.channelId)) throw new Error("请选择后台配置的商品视频策划模型");
    const target: EcommerceVideoQualityTarget = {
        projectRevision: project.revision,
        roundId: project.activeRoundId || "",
        policyVersion: videoQualityVersion,
        skuId,
        script: selection.script ? { goal: selection.script.goal, shots: selection.script.shots.map(({ goal, description, voiceover }) => ({ goal, description, voiceover })) } : undefined,
        resourceId: resource.id,
        ...(video.taskId ? { taskId: video.taskId, outputIndex: video.index } : {}),
        request: {
            projectId,
            type: "canvas_text",
            operation: "text",
            model: prepared.model,
            logicalModelId: prepared.logicalModelId,
            prompt: "",
            input: {
                mode: "text",
                config: { channelId: route?.channelId, model: route?.model, channelModelKey: route?.channelModelKey },
                metadata: { source: "ecommerce-agent", stage: "video-script", ecommerceProjectId: projectId },
                referenceVideos: prepared.input?.referenceVideos,
                referenceImages: prepared.input?.referenceImages,
            },
        },
    };
    const send = async (action: VideoQualityAction) => {
        check();
        const view = await videoQualityRequest(projectId, target, action, signal);
        check();
        return view;
    };
    progress("正在查询服务端的成片检查记录");
    let current = await send({ action: "status" });
    let legacy: Receipt | undefined;
    let signature = "";
    if (current.status === "idle" || current.status === "quoted") {
        signature = await sha256Hex(JSON.stringify([session.scope, legacyIdentity(selection), [resource, ...references].map((r) => [r.id, r.etag, r.size]), prompt]));
        const raw = await localForageStorageForScope(session.scope).getItem("ecommerce-video-review:" + signature);
        check();
        if (raw) {
            const old: Receipt = JSON.parse(raw);
            if (!old?.taskId || !old.operationId) throw new Error("发现没有明确回执的旧版检查，请先到任务中心核对");
            const previous = await queryGenerationTask(old.taskId, { signal });
            check();
            checkLegacyTask(previous, projectId, old, signature);
            if (previous.status === "failed" || previous.status === "cancelled") {
                if (previous.billing?.status !== "refunded" || previous.providerCancelStatus === "requested" || previous.providerCancelStatus === "uncertain") throw new Error("旧版检查取消或退费尚未确认，请先核对任务中心");
            } else legacy = old;
        }
    }
    if (!legacy && (current.status === "idle" || current.status === "failed" || current.status === "cancelled")) {
        progress("正在核对检查费用");
        current = await send({ action: "quote" });
    }
    if (!legacy && ["failed", "cancelled", "unavailable", "idle"].includes(current.status)) throw new Error(current.message || "无法准备本次成片检查，请重新核对商品资料和任务中心");
    const quote = !legacy && validVideoQualityQuote(current) ? current : undefined;
    return {
        media,
        photos,
        quote,
        evidence: handoffIdentity(draft) === handoffIdentity(saved) ? { media, product: { projectRevision: target.projectRevision, roundId: target.roundId, taskId: target.taskId, outputIndex: target.outputIndex, script: target.script } } : undefined,
        async run() {
            check();
            if (legacy?.taskId) {
                progress("正在读取旧版检查回执");
                const completed = await waitForGenerationTask(legacy.taskId, { signal });
                check();
                checkLegacyTask(completed, projectId, legacy, signature);
                return { ...readReport(parseBackendGenerationResult(completed).text || "", input), taskId: completed.id, reviewedAt: legacy.reviewedAt, legacy: true, markReviewed: undefined, actualMicrocredits: undefined };
            }
            let view = current;
            if (quote) {
                if (Date.parse(quote.expiresAt) <= Date.now()) throw new Error("检查报价已过期，请重新核对费用");
                progress("正在核对检查版本并提交");
                try {
                    view = await send({ action: "submit", quoteKey: quote.quoteKey, maxChargeMicrocredits: quote.amountMicrocredits });
                } catch (cause) {
                    // A timeout may follow a successful commit. Only read the original receipt.
                    check();
                    progress("正在确认原检查是否已受理");
                    const receipt = await send({ action: "status" }).catch(() => undefined);
                    check();
                    if (!receipt?.taskId || receipt.reviewId !== quote.reviewId) throw cause;
                    view = receipt;
                }
                if (view.reviewId !== quote.reviewId) throw new Error("报价对应的检查版本已变化，请重新查询");
                window.dispatchEvent(new CustomEvent("wallet:updated"));
            }
            const { taskId, reviewId } = view;
            if (!taskId || !reviewId) throw new Error("未取得明确检查回执，请重新查询");
            const wasPending = view.status === "queued" || view.status === "running";
            let delay = 1800;
            while (view.status === "queued" || view.status === "running") {
                progress(view.status === "queued" ? "检查已排队，关闭后可通过原视频重新读取" : "正在核对成片，关闭后可通过原视频重新读取");
                await waitForPoll(signal, delay);
                view = await send({ action: "status" });
                if (view.taskId !== taskId || view.reviewId !== reviewId) throw new Error("检查版本发生变化，请重新读取");
                delay = Math.min(5000, delay + 600);
            }
            if (wasPending) window.dispatchEvent(new CustomEvent("wallet:updated"));
            if (view.status !== "succeeded") throw new Error(view.message || "检查未完成，请先核对任务和费用");
            return {
                ...readReport(view.reportText || "", input),
                taskId,
                reviewedAt: view.reviewedAt,
                legacy: false,
                actualMicrocredits: view.actualMicrocredits,
                async markReviewed() {
                    const receipt = await send({ action: "decision", reviewId });
                    if (receipt.taskId !== taskId || !receipt.reviewedAt) throw new Error("人工复核回执与成片版本不一致");
                    return receipt.reviewedAt;
                },
            };
        },
    };
}
export type VideoReviewJob = Awaited<ReturnType<typeof prepareVideoReview>>;
export type VideoReviewResult = Awaited<ReturnType<VideoReviewJob["run"]>>;
