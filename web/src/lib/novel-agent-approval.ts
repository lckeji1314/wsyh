import type { AgentNovelToolName, AgentPreparedNovel, AgentRun } from "@/services/api/agent";
import type { NovelAuditCheck, NovelWritingOperation } from "@/services/api/novel";
import type { AgentNovelContext } from "@/stores/use-global-agent-store";

export const NOVEL_CANDIDATE_TOOL = "generate_novel_chapter_candidate";
export const novelAgentToolLabels: Record<AgentNovelToolName, string> = {
    generate_novel_chapter_candidate: "正文候选",
    generate_novel_plan_candidate: "规划候选",
    revise_novel_chapter_candidate: "选区改写候选",
    audit_novel_chapter: "章节审校",
    extract_novel_story_state: "提取故事记录",
};
export const novelAuditCheckLabels: Record<NovelAuditCheck, string> = { outline: "大纲一致性", character: "人物一致性", knowledge: "人物知情", timeline: "时间线", foreshadow: "伏笔", repetition: "重复内容", style: "语言风格" };
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && Number(value) >= min;
const selectionValid = (value: unknown): value is NonNullable<NovelWritingOperation["selection"]> =>
    record(value) && integer(value.from) && integer(value.to, Number(value.from) + 1) && typeof value.text === "string" && value.text.length === Number(value.to) - Number(value.from);
const sameSelection = (left: NovelWritingOperation["selection"], right: NovelWritingOperation["selection"]) => Boolean(left && right && left.from === right.from && left.to === right.to && left.text === right.text);
export const isNovelAgentTool = (name: unknown): name is AgentNovelToolName => typeof name === "string" && Object.prototype.hasOwnProperty.call(novelAgentToolLabels, name);

export function isNovelAgentApproval(detail: unknown): boolean {
    if (!record(detail)) return false;
    const call = record(detail.call) ? detail.call : null;
    const fn = call && record(call.function) ? call.function : null;
    return isNovelAgentTool(fn?.name ?? detail.toolName);
}

export type NovelAgentApprovalTarget = {
    toolName: AgentNovelToolName;
    chapterId?: string;
    nodeId?: string;
    revision: number;
    instruction: string;
    maxOutputTokens: number;
    scope?: string[];
    checks?: NovelAuditCheck[];
    kind?: "rewrite" | "expand" | "shorten";
    auditRef?: { reportId: string; issueId: string };
};

export function novelAgentApprovalTarget(detail: unknown): NovelAgentApprovalTarget | null {
    if (!isNovelAgentApproval(detail) || !record(detail)) return null;
    const call = record(detail.call) ? detail.call : null;
    const fn = call && record(call.function) ? call.function : null;
    const toolName = fn?.name ?? detail.toolName;
    if (!isNovelAgentTool(toolName)) return null;
    try {
        const raw = fn?.arguments ?? detail.arguments;
        const args: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!record(args) || !integer(args.revision, 1)) return null;
        const plan = toolName === "generate_novel_plan_candidate";
        const report = toolName === "audit_novel_chapter" || toolName === "extract_novel_story_state";
        if (plan ? !id(args.nodeId) : !id(args.chapterId)) return null;
        const instruction = report ? "" : args.instruction;
        if (typeof instruction !== "string" || (!report && !instruction.trim()) || Array.from(instruction).length > 4000) return null;
        const limit = args.maxOutputTokens === undefined || args.maxOutputTokens === 0 ? 4096 : args.maxOutputTokens;
        if (!integer(limit, 64) || limit > 32768) return null;
        if (args.scope !== undefined && (!Array.isArray(args.scope) || args.scope.some((field) => !id(field)))) return null;
        if (toolName === "audit_novel_chapter" && args.checks !== undefined && (!Array.isArray(args.checks) || args.checks.some((check) => !Object.prototype.hasOwnProperty.call(novelAuditCheckLabels, String(check))))) return null;
        if (toolName === "revise_novel_chapter_candidate") {
            if (!["rewrite", "expand", "shorten"].includes(String(args.kind))) return null;
            if (args.auditRef !== undefined && (!record(args.auditRef) || !id(args.auditRef.reportId) || !id(args.auditRef.issueId))) return null;
        }
        return {
            toolName,
            ...(plan ? { nodeId: args.nodeId as string } : { chapterId: args.chapterId as string }),
            revision: args.revision,
            instruction,
            maxOutputTokens: limit,
            ...(plan ? { scope: (args.scope ?? []) as string[] } : {}),
            ...(toolName === "audit_novel_chapter" ? { checks: Array.isArray(args.checks) && args.checks.length ? (args.checks as NovelAuditCheck[]) : (Object.keys(novelAuditCheckLabels) as NovelAuditCheck[]) } : {}),
            ...(toolName === "revise_novel_chapter_candidate" ? { kind: args.kind as "rewrite" | "expand" | "shorten", auditRef: args.auditRef as NovelAgentApprovalTarget["auditRef"] } : {}),
        };
    } catch {
        return null;
    }
}

export function preparedNovelApproval(detail: unknown): AgentPreparedNovel | null {
    if (!record(detail) || !record(detail.preparedNovel)) return null;
    const value = detail.preparedNovel;
    const target = novelAgentApprovalTarget(detail);
    if (
        !target ||
        value.version !== 2 ||
        value.toolName !== target.toolName ||
        typeof value.hash !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.hash) ||
        !id(value.generationId) ||
        !id(value.projectId) ||
        value.revision !== target.revision ||
        (value.instruction ?? "") !== target.instruction ||
        value.maxOutputTokens !== target.maxOutputTokens ||
        !integer(value.inputCharacters) ||
        !integer(value.budgetMicrocredits) ||
        typeof value.budgetSupported !== "boolean" ||
        !record(value.model) ||
        !Array.isArray(value.references) ||
        !record(value.quote)
    )
        return null;
    if (target.nodeId ? value.nodeId !== target.nodeId || typeof value.nodeTitle !== "string" || JSON.stringify(value.scope ?? []) !== JSON.stringify(target.scope ?? []) : value.chapterId !== target.chapterId || typeof value.chapterTitle !== "string")
        return null;
    if (target.toolName === "revise_novel_chapter_candidate" && !selectionValid(value.selection)) return null;
    if (target.toolName === "audit_novel_chapter") {
        if (JSON.stringify(value.checks) !== JSON.stringify(target.checks) || typeof value.sourcesHash !== "string" || !value.sourcesHash || !Array.isArray(value.coverage)) return null;
        if (value.coverage.some((item) => !record(item) || typeof item.check !== "string" || !["checked", "limited", "not_checked"].includes(String(item.status)) || typeof item.reason !== "string")) return null;
    }
    const model = value.model;
    if ((!id(model.logicalModelId) && !(id(model.channelId) && id(model.modelKey))) || ["logicalModelId", "channelId", "modelKey", "label", "priceLabel"].some((key) => model[key] !== undefined && typeof model[key] !== "string")) return null;
    const quote = value.quote;
    if (
        !id(quote.id) ||
        !integer(quote.amountMicrocredits) ||
        !integer(quote.priceVersion) ||
        !integer(quote.priceTierVersion) ||
        typeof quote.billingMode !== "string" ||
        typeof quote.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(quote.expiresAt))
    )
        return null;
    if (value.references.some((item) => !record(item) || typeof item.kind !== "string" || typeof item.id !== "string" || typeof item.title !== "string" || !integer(item.characters) || (item.revision !== undefined && !integer(item.revision, 1))))
        return null;
    return value as AgentPreparedNovel;
}

export function novelAgentApprovalBlockedReason(context: AgentNovelContext | null, run: AgentRun | null | undefined, target: NovelAgentApprovalTarget | null, prepared?: AgentPreparedNovel | null): string | undefined {
    if (!run?.novelProjectId || !target || context?.projectId !== run.novelProjectId || (prepared && prepared.projectId !== run.novelProjectId)) return "审批目标不可用，请在原作品中重新提出要求。";
    if (target.nodeId) {
        if (run.novelContext?.planNodeId !== target.nodeId || context.planState?.nodeId !== target.nodeId) return "请打开本次审批的规划，读取编辑状态后再确认。";
        if (context.planState.saving) return "规划正在保存或更新，请完成后再预览。";
        if (context.planState.dirty) return "规划有未保存修改，请先保存，再重新提出要求。";
        if (context.planState.revision !== target.revision) return "规划版本已变化，请基于最新规划重新提出要求。";
    } else {
        if (!context.chapterState || run.novelChapterId !== target.chapterId || context.chapterId !== target.chapterId || context.chapterState.chapterId !== target.chapterId) return "请打开本次审批的章节，读取编辑状态后再确认。";
        if (context.chapterState.saving) return "章节正在保存或更新，请完成后再预览。";
        if (context.chapterState.dirty) return "当前编辑内容有未保存修改，请先保存，再重新提出要求。";
        if (context.chapterState.revision !== target.revision) return "正文版本已变化，请基于最新正文重新提出要求。";
        if (target.toolName === "revise_novel_chapter_candidate" && (!sameSelection(context.chapterState.selection, run.novelContext?.selection) || (prepared && !sameSelection(prepared.selection, run.novelContext?.selection))))
            return "选区已变化，请重新选择原文并提出改写要求。";
    }
    return undefined;
}
