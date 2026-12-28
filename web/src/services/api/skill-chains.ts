import { creationRuns, type CreationGuard, type CreationRun, type CreationRunDetail, type CreationSubmission } from "./creation-runs";
import { http } from "./request";
import { withSkillLibraryAccess } from "./skills";

export type SkillChainStep = {
    skillId: string;
    versionId: string;
    path?: string;
    model: string;
    instruction?: string;
} & ({ channelId: string; logicalModelId?: never } | { channelId?: never; logicalModelId: string });

export type SkillChainRequest = {
    clientKey: string;
    canvasId?: string;
    prompt: string;
    steps: SkillChainStep[];
};

export type SkillChainPrepareRequest = CreationGuard & {
    /** 从 1 开始。前一阶段的结果由服务端读取。 */
    step: number;
    /** 仅在明确重试时提供上一份失败或取消的提交编号。 */
    retryOf?: string;
};

/** 只创建或恢复固定计划。调用方须为同一次操作复用 clientKey。 */
export function createSkillChain(input: SkillChainRequest, signal?: AbortSignal) {
    return withSkillLibraryAccess(() => http.post<CreationRunDetail>("/skill-chains", input, { signal }));
}

/** 只准备当前步骤的报价或取回已有回执，不代替用户审批，也不自动执行下一步。 */
export function prepareSkillChainStep(id: string, input: SkillChainPrepareRequest, signal?: AbortSignal) {
    return withSkillLibraryAccess(() => http.post<CreationSubmission>(`/skill-chains/${encodeURIComponent(id)}/prepare`, input, { signal }));
}

export const skillChains = {
    create: createSkillChain,
    prepare: prepareSkillChainStep,
    get: creationRuns.get,
    claim: creationRuns.claim,
    heartbeat: creationRuns.heartbeat,
    release: creationRuns.release,
    refreshQuote: creationRuns.refreshQuote,

    // 复用创建时保存的原始计划。停止接力不对已提交的任务发出取消请求。
    async setStatus(run: CreationRun, guard: CreationGuard, status: "paused" | "running" | "cancelled" | "completed", signal?: AbortSignal) {
        if (run.state.kind !== "skill-chain") throw new Error("请选择技能接力记录");
        return creationRuns.save(run.id, { ...guard, revision: run.revision, state: run.state, status }, signal);
    },

    /** 仅在用户核对当前步骤的费用并明确同意后调用。 */
    async approve(id: string, guard: CreationGuard, quote: CreationSubmission, signal?: AbortSignal) {
        if (quote.runId !== id || !quote.id || quote.revokedAt || quote.taskId) throw new Error("请重新核对本步骤报价");
        const { submissions } = await withSkillLibraryAccess(() => creationRuns.approve(id, { ...guard, submissionIds: [quote.id] }, signal));
        const approved = submissions.find((item) => item.runId === id && item.id === quote.id && item.approvedAt && !item.revokedAt);
        if (!approved || approved.quote.quoteHash !== quote.quote.quoteHash) throw new Error("本步骤审批回执与报价不一致，请重新读取接力记录");
        return approved;
    },

    async execute(id: string, guard: CreationGuard, approved: CreationSubmission, signal?: AbortSignal) {
        if (approved.runId !== id || !approved.id || !approved.approvedAt || approved.revokedAt) throw new Error("请先确认本步骤报价");
        return withSkillLibraryAccess(() => creationRuns.execute(id, { ...guard, submissionId: approved.id }, signal));
    },
};
