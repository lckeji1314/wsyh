import type { AgentNovelRunContext } from "@/services/api/agent";
import type { AgentNovelContext } from "@/stores/use-global-agent-store";

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const ids = (value: unknown) => Array.isArray(value) && value.every(id);

export function isNovelAgentRunContext(value: unknown): value is AgentNovelRunContext {
    if (!record(value)) return false;
    if (Object.keys(value).some((key) => !["view", "chapterId", "chapterRevision", "planNodeId", "planRevision", "selection", "writingContext"].includes(key))) return false;
    if (value.view !== undefined && !["body", "planning", "story", "references", "review"].includes(String(value.view))) return false;
    if (value.chapterId !== undefined && !id(value.chapterId)) return false;
    if (value.chapterRevision !== undefined && (!id(value.chapterId) || !revision(value.chapterRevision))) return false;
    if (value.planNodeId !== undefined && !id(value.planNodeId)) return false;
    if (value.planRevision !== undefined && (!id(value.planNodeId) || !revision(value.planRevision))) return false;
    if (value.selection !== undefined) {
        const selection = value.selection;
        if (
            !id(value.chapterId) ||
            !revision(value.chapterRevision) ||
            !record(selection) ||
            !Number.isSafeInteger(selection.from) ||
            !Number.isSafeInteger(selection.to) ||
            Number(selection.from) < 0 ||
            Number(selection.to) <= Number(selection.from) ||
            typeof selection.text !== "string" ||
            selection.text.length !== Number(selection.to) - Number(selection.from)
        )
            return false;
    }
    if (value.writingContext !== undefined) {
        const context = value.writingContext;
        if (
            !record(context) ||
            typeof context.currentChapter !== "boolean" ||
            !ids(context.previousChapterIds) ||
            !ids(context.summaryChapterIds) ||
            !ids(context.characterIds) ||
            !Array.isArray(context.worldFields) ||
            context.worldFields.some((field) => !["coreWorldview", "powerSystem", "locations", "timeline"].includes(String(field))) ||
            !Array.isArray(context.snippets)
        )
            return false;
        if (context.snippets.some((item) => !record(item) || !id(item.id) || typeof item.title !== "string" || typeof item.content !== "string")) return false;
        if (context.planNodeIds !== undefined && !ids(context.planNodeIds)) return false;
        if (context.useDraftRefs !== undefined && (!Array.isArray(context.useDraftRefs) || context.useDraftRefs.some((item) => !record(item) || !id(item.id) || !revision(item.revision)))) return false;
        if (context.storyRefs !== undefined && (!Array.isArray(context.storyRefs) || context.storyRefs.some((item) => !record(item) || !id(item.analysisId) || !revision(item.revision)))) return false;
        if (
            context.referenceRefs !== undefined &&
            (!Array.isArray(context.referenceRefs) ||
                context.referenceRefs.some(
                    (item) => !record(item) || !id(item.entryId) || !revision(item.revision) || !["method", "style", "rhythm", "structure", "character"].includes(String(item.mode)) || (item.purpose !== undefined && typeof item.purpose !== "string"),
                ))
        )
            return false;
    }
    return true;
}

export function snapshotNovelAgentContext(context: AgentNovelContext | null): AgentNovelRunContext | undefined {
    if (!context) return undefined;
    const chapter = context.chapterState?.chapterId === context.chapterId ? context.chapterState : undefined;
    return JSON.parse(
        JSON.stringify({
            view: context.view,
            chapterId: context.chapterId,
            chapterRevision: chapter?.revision,
            planNodeId: context.planState?.nodeId,
            planRevision: context.planState?.revision,
            selection: chapter && !chapter.dirty && !chapter.saving ? chapter.selection : undefined,
            writingContext: context.writingContext ? { ...context.writingContext, ...(context.planState ? { referenceRefs: context.writingContext.referenceRefs ?? context.planState.referenceRefs } : {}) } : undefined,
        }),
    ) as AgentNovelRunContext;
}

/** Go omits empty optional reference arrays; compare their contents independently of JSON field order. */
export function novelAgentContextKey(context: AgentNovelRunContext | undefined): string {
    if (!context) return "";
    const writing = context.writingContext;
    return JSON.stringify([
        context.view ?? null,
        context.chapterId ?? null,
        context.chapterRevision ?? null,
        context.planNodeId ?? null,
        context.planRevision ?? null,
        context.selection ? [context.selection.from, context.selection.to, context.selection.text] : null,
        writing?.currentChapter ?? false,
        writing?.previousChapterIds ?? [],
        writing?.summaryChapterIds ?? [],
        writing?.characterIds ?? [],
        writing?.worldFields ?? [],
        (writing?.snippets ?? []).map((item) => [item.id, item.title, item.content]),
        writing?.planNodeIds ?? [],
        (writing?.useDraftRefs ?? []).map((item) => [item.id, item.revision]),
        (writing?.referenceRefs ?? []).map((item) => [item.entryId, item.revision, item.mode, item.purpose ?? ""]),
        (writing?.storyRefs ?? []).map((item) => [item.analysisId, item.revision]),
    ]);
}
