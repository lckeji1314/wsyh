import { audioCapabilityForConfig, audioParameterValuesForConfig } from "@/lib/audio-generation";
import { audioParameterIssue, type AudioParameter } from "@/lib/audio-parameters";
import { modelCompatibilityError } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { logicalModelIDForConfig, resolveModelRequestConfig, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { generationResultAudios, parseBackendGenerationResult, prepareBackendGenerationTask } from "./api/generation-task";
import { waitForGenerationTask, type CreateTaskInput } from "./api/task-center";
import { generationTaskMaterializedStorageKeys, materializeGenerationTaskAssets } from "./project-asset-sync";
import { TTS_PROTOCOLS, voiceQuoteSummary } from "./voice-generation";

export type MusicPlan = { config: AiConfig; prompt: string; signature: string; issue: string; durationSeconds?: number };
const excludedProtocols = new Set<string>([...TTS_PROTOCOLS, "evolink-seed-audio", "runninghub-workflow-audio"]);

export function musicModels(config: AiConfig) {
    if (workspaceTeamId) return [];
    return selectableModelsByCapability(config, "audio").filter((model) => {
        const request = resolveModelRequestConfig(config, model);
        if (!request.channelId || excludedProtocols.has(request.interfaceType || "")) return false;
        const audio = audioCapabilityForConfig(config, model);
        if (!audio || !["audio", "mixed"].includes(audio.output) || audio.references.minAudios) return false;
        const fields = audio.parameters || [];
        const task = fields.find((field) => field.name === "task_type");
        const instrumental = fields.find((field) => field.name === "instrumental");
        if (task && (task.type !== "string" || !(task.values?.length ? task.values.includes("text_to_music") : task.default === "text_to_music"))) return false;
        if (instrumental && (instrumental.type !== "boolean" || audioParameterIssue(instrumental, true))) return false;
        return Boolean(task || instrumental) && !fields.some((field) => field.name === "lyrics" && field.required);
    });
}

// 优先选能覆盖成片的最短规格。成片超过模型上限时由合成端循环补足。
function musicSeconds(field: AudioParameter, ms: number) {
    const target = ms / 1000;
    if (field.type !== "number" && field.type !== "integer") return;
    if (field.values?.length) {
        const options = field.values.filter((value): value is number => typeof value === "number" && value > 0 && !audioParameterIssue(field, value)).sort((a, b) => a - b);
        return options.find((value) => value >= target) ?? options.at(-1);
    }
    const min = field.min ?? 0;
    const step = field.step || 1;
    const desired = Math.ceil((target - min) / step);
    const limit = Math.floor(((field.max ?? Infinity) - min) / step);
    return Number((min + step * Math.max(0, Math.min(desired, limit))).toFixed(6));
}

export function musicPlan(base: AiConfig, model: string, description: string, durationMs: number): MusicPlan {
    const prompt = description.trim();
    const config: AiConfig = { ...base, model, audioModel: model, taskWorkflowProvider: "model", count: "1", audioMode: "auto", audioParameters: "{}" };
    const invalid = (issue: string) => ({ config, prompt, issue, signature: "" });
    if (workspaceTeamId) return invalid("团队空间暂不支持生成背景音乐");
    if (!musicModels(base).includes(model)) return invalid("请选择支持按描述作曲的系统音乐模型");
    if (!prompt) return invalid("请填写音乐描述");
    if (!Number.isFinite(durationMs) || durationMs <= 0) return invalid("请先确认视频时长");
    const fields = audioCapabilityForConfig(config)!.parameters!;
    const params = audioParameterValuesForConfig(config, model, false);
    let durationSeconds: number | undefined;
    for (const field of fields) {
        if (field.name === "task_type") params.task_type = "text_to_music";
        if (field.name === "instrumental") params.instrumental = true;
        if (field.name === "style_text") params.style_text = prompt.slice(0, field.maxLength);
        if (field.name === "title" && field.required && !params.title) params.title = prompt.slice(0, field.maxLength || 80);
        if (field.name === "lyrics" && params.lyrics) return invalid("当前模型预设含歌词，请选择纯音乐模型");
        if (field.name === "duration" || field.name === "lyria_duration") {
            durationSeconds = musicSeconds(field, durationMs);
            if (!durationSeconds) return invalid("当前音乐模型没有可用的时长规格");
            params[field.name] = durationSeconds;
        }
    }
    if (durationSeconds && fields.some((field) => field.name === "suno_preview")) params.suno_preview = true;
    for (const field of fields) {
        const issue = audioParameterIssue(field, params[field.name]);
        if (issue) return invalid(issue);
    }
    config.audioParameters = JSON.stringify(params);
    const issue = modelCompatibilityError(config, model, { capability: "audio", input: { textCount: 1, imageCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 } });
    const signature = JSON.stringify([model, logicalModelIDForConfig(config), resolveModelRequestConfig(config, model).interfaceType, prompt, params]);
    return { config, prompt, signature, issue, durationSeconds };
}

export async function quoteMusic(plan: MusicPlan, signal: AbortSignal) {
    if (plan.issue) throw new Error(plan.issue);
    const { unknown, units, total } = await voiceQuoteSummary([plan], signal, true);
    if (unknown) throw new Error("未取得背景音乐报价，请稍后重试");
    return units.length ? units[0] + "，按实际生成时长结算" : "预计消耗 " + total / 1_000_000 + " 积分";
}

export async function prepareMusicTask(plan: MusicPlan, projectId: string, operationId: string, signal: AbortSignal): Promise<CreateTaskInput> {
    if (plan.issue) throw new Error(plan.issue);
    if (!projectId.trim() || !operationId.trim()) throw new Error("缺少商品项目或配乐操作编号");
    const metadata = { source: "ecommerce-agent", stage: "video-music", ecommerceProjectId: projectId, clientOperationId: operationId };
    const task = await prepareBackendGenerationTask({ mode: "audio", projectId, prompt: plan.prompt, config: plan.config, signal, metadata });
    // 仅发送参与本次作曲的系统模型和已报价参数，避免重复提交受全局配置变化影响。
    const { channelId, model, count, audioMode, audioParameters } = task.input?.config as Record<string, unknown>;
    return { ...task, idempotencyKey: operationId, input: { ...task.input, metadata, config: { channelId, model, count, audioMode, audioParameters } } };
}

export async function finishMusicTask(taskId: string, projectId: string, operationId: string, signal: AbortSignal) {
    const session = captureUserSession();
    const task = await waitForGenerationTask(taskId, { signal });
    assertCurrentUserSession(session);
    const metadata = JSON.parse(task.inputJson || "{}").metadata;
    if (
        task.id !== taskId ||
        task.projectId !== projectId ||
        task.type !== "canvas_audio" ||
        metadata?.source !== "ecommerce-agent" ||
        metadata?.stage !== "video-music" ||
        metadata?.ecommerceProjectId !== projectId ||
        metadata?.clientOperationId !== operationId
    )
        throw new Error("背景音乐任务与当前商品不符");
    const tracks = generationResultAudios(parseBackendGenerationResult(task));
    if (!tracks.length) throw new Error("任务未返回音乐，请在任务中心核实");
    const materialized = await materializeGenerationTaskAssets(task, signal);
    assertCurrentUserSession(session);
    return tracks.map((track, index) => {
        const output = materialized.outputs?.find((item) => item.outputIndex === index && item.mediaType === "audio");
        const storageKey = (output && generationTaskMaterializedStorageKeys({ ...materialized, outputs: [output] })[0]) || track.storageKey;
        if (!storageKey || /^(?:https?:|blob:|data:)/i.test(storageKey)) throw new Error("背景音乐尚未保存，请重新取回结果");
        return { storageKey, durationMs: track.durationMs };
    });
}
