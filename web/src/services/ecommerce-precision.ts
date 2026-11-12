import { localForageStorageForScope } from "@/lib/localforage-storage";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { getActiveUserScope } from "@/lib/user-scope";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { resourceStorageKey } from "@/services/api/resources";
import { ApiError } from "@/services/api/request";
import type { SkillSourceRef } from "@/services/api/skill-sources";
import { createGenerationTask, isGenerationTaskTerminalError, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";

export type PrecisionReference = { resourceId: string; kind: "image"; slotKey?: string; role?: "reference" };
export type PrecisionInput = {
    toolId: string;
    presetId?: string;
    prompt: string;
    count: number;
    parameters: Record<string, unknown>;
    references: PrecisionReference[];
    skillRefs: SkillSourceRef[];
};
export type PrecisionImagePlan = {
    index: number;
    intent: string;
    composition: string;
    copy: string;
    prompt: string;
    references: PrecisionReference[];
};

/** 只缓存创作意图和任务回执，不保存渠道配置或密钥。 */
export type PrecisionJob = {
    id: string;
    projectId: string;
    createdAt: string;
    input: PrecisionInput;
    modelSelection: string;
    toolName: string;
    target: { route: "workbench" | "tasks"; model: string; logicalModelId?: string; channelId?: string };
    generationOptions: Required<Pick<AiConfig, "size" | "quality" | "imageResolution" | "imageParameters" | "transparentBackground" | "systemPrompt">>;
    planningTaskId?: string;
    planningSubmitted?: boolean;
    images?: PrecisionImagePlan[];
    receipts: Record<number, string>;
    submittingIndex?: number;
};

const CHECKPOINT_KEY = "ecommerce-precision-pending";
export async function readPrecisionJob(scope: string, projectId: string): Promise<PrecisionJob | null> {
    if (!projectId) return null;
    const raw = await localForageStorageForScope(scope).getItem(`${CHECKPOINT_KEY}:${projectId}`);
    if (!raw) return null;
    const job: PrecisionJob = JSON.parse(raw);
    if (!job.id || job.projectId !== projectId || !job.input?.toolId || !Array.isArray(job.input.references) || !job.target?.model || !job.generationOptions || !job.receipts) throw new Error("工具创作记录无法读取，请从任务中心核对已提交任务");
    return job;
}

export async function savePrecisionJob(scope: string, projectId: string, job: PrecisionJob | null) {
    if (!projectId || (job && job.projectId !== projectId)) throw new Error("工具创作记录缺少对应项目");
    const storage = localForageStorageForScope(scope);
    if (job) await storage.setItem(`${CHECKPOINT_KEY}:${projectId}`, JSON.stringify(job));
    else await storage.removeItem(`${CHECKPOINT_KEY}:${projectId}`);
}

export function parsePrecisionPlan(task: GenerationTask, input: PrecisionInput): PrecisionImagePlan[] {
    const result = JSON.parse(task.resultJson || "{}");
    const parsed = JSON.parse(result.text || "{}");
    if (!Array.isArray(parsed.images) || parsed.images.length !== input.count) throw new Error("逐张方案数量不完整，未提交图片生成");
    const seen = new Set<string>();
    const images = parsed.images as PrecisionImagePlan[];
    images.forEach((image, index) => {
        const prompt = typeof image.prompt === "string" ? image.prompt.trim() : "";
        const key = prompt.replace(/\s+/g, " ");
        if (
            image.index !== index + 1 ||
            !prompt ||
            seen.has(key) ||
            typeof image.intent !== "string" ||
            !image.intent.trim() ||
            typeof image.composition !== "string" ||
            !image.composition.trim() ||
            typeof image.copy !== "string" ||
            !Array.isArray(image.references)
        ) {
            throw new Error("逐张方案缺少独立提示词或构图，未提交图片生成");
        }
        seen.add(key);
        if (image.references.some((ref) => (ref.role !== undefined && ref.role !== "reference") || !input.references.some((source) => source.resourceId === ref.resourceId && source.slotKey === ref.slotKey && ref.kind === "image"))) {
            throw new Error("逐张方案引用了未提供的素材，未提交图片生成");
        }
    });
    return images;
}

export async function planPrecisionImages(options: { job: PrecisionJob; scope: string; config: AiConfig; planningModel: string; signal: AbortSignal; onChange: (job: PrecisionJob) => void; onStatus: (status: string) => void }): Promise<PrecisionJob> {
    let job = options.job;
    const assertActive = () => {
        if (options.signal.aborted || getActiveUserScope() !== options.scope) throw new DOMException("已停止当前页面处理", "AbortError");
    };
    const persist = async () => {
        await savePrecisionJob(options.scope, job.projectId, job);
        options.onChange(job);
    };
    assertActive();
    if (job.images) return job;
    if (!job.planningTaskId) {
        if (job.planningSubmitted) throw new Error("分析任务回执尚未确认，请先到任务中心核对，避免重复生成");
        const profile = modelCapabilityConfigFor(options.config, options.planningModel).text;
        if (!options.planningModel || !profile || profile.references.maxImages < Math.max(1, job.input.references.length)) throw new Error("后台分析模型不能读取当前参考图，请减少素材或联系管理员调整模型");
        const task = await prepareBackendGenerationTask({
            projectId: job.projectId,
            mode: "text",
            prompt: job.input.prompt || "根据所选工具和参考素材逐张创作",
            config: { ...options.config, model: options.planningModel },
            streamText: false,
            referenceImages: job.input.references.map((ref, index) => ({ id: ref.resourceId, name: `${ref.slotKey || "参考图"} ${index + 1}`, type: "image/*", dataUrl: "", storageKey: resourceStorageKey(ref.resourceId) })),
            metadata: { source: "ecommerce-agent", stage: "precision-planning", ecommerceProjectId: job.projectId, precision: job.input },
        });
        assertActive();
        job = { ...job, planningSubmitted: true };
        await persist();
        let receipt: GenerationTask;
        let submitted = false;
        try {
            assertActive();
            submitted = true;
            receipt = await createGenerationTask(task);
        } catch (error) {
            if (!submitted || (error instanceof ApiError && error.status && error.status < 500)) {
                job = { ...job, planningSubmitted: false };
                await persist();
            }
            throw error;
        }
        job = { ...job, planningTaskId: receipt.id };
        await persist();
    }
    assertActive();
    options.onStatus("正在识别素材并逐张优化画面");
    if (!job.planningTaskId) throw new Error("分析任务缺少回执，未提交图片生成");
    let task: GenerationTask;
    try {
        task = await waitForGenerationTask(job.planningTaskId, { signal: options.signal, useTextEvents: true });
    } catch (error) {
        if (isGenerationTaskTerminalError(error)) throw new Error(`分析任务${error.task.status === "cancelled" ? "已取消" : "失败"}：${error.message}。请先点击“结束处理”，再重新发起工具创作。`);
        throw error;
    }
    assertActive();
    job = { ...job, images: parsePrecisionPlan(task, job.input) };
    await persist();
    return job;
}

export function precisionImagePrompt(image: PrecisionImagePlan) {
    return [image.prompt.trim(), `构图：${image.composition.trim()}`, image.copy.trim() ? `画面文案：${image.copy.trim()}` : "画面不添加文案"].join("\n\n");
}
