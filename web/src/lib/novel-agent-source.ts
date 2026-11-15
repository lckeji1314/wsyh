export const NOVEL_AGENT_SOURCE_PREFIX = "#novel-source:";

export type NovelAgentSource = {
    projectId: string;
    kind: "chapter" | "chapter_candidate" | "planning" | "plan_candidate" | "audit" | "story" | "reference" | "review";
    id: string;
    revision: number;
    target: {
        view: "body" | "planning" | "references" | "story" | "review";
        chapterId?: string;
        nodeId?: string;
        planSource?: "confirmed" | "draft";
        candidateId?: string;
        analysisId?: string;
        reportId?: string;
        issueId?: string;
        reviewItem?: string;
        referenceBookId?: string;
        referenceChapterId?: string;
        referenceEntryId?: string;
        referenceView?: "chapter" | "structure" | "stats";
    };
};

const targetKeys = ["view", "chapterId", "nodeId", "planSource", "candidateId", "analysisId", "reportId", "issueId", "reviewItem", "referenceBookId", "referenceChapterId", "referenceEntryId", "referenceView"];
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

export function isNovelAgentSource(value: unknown): value is NovelAgentSource {
    if (!record(value) || Object.keys(value).some((key) => !["projectId", "kind", "id", "revision", "target"].includes(key))) return false;
    if (!validId(value.projectId) || !validId(value.id) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1) return false;
    const target = value.target;
    if (!record(target) || Object.keys(target).some((key) => !targetKeys.includes(key))) return false;
    if (!["body", "planning", "references", "story", "review"].includes(String(target.view))) return false;
    if (Object.entries(target).some(([key, item]) => key !== "view" && !validId(item))) return false;
    if (target.referenceView !== undefined && !["chapter", "structure", "stats"].includes(String(target.referenceView))) return false;
    if (target.planSource !== undefined && !["confirmed", "draft"].includes(String(target.planSource))) return false;
    const only = (keys: string[]) => Object.keys(target).every((key) => keys.includes(key));
    if (value.kind === "chapter") return only(["view", "chapterId"]) && target.view === "body" && target.chapterId === value.id;
    if (value.kind === "chapter_candidate") return only(["view", "chapterId", "candidateId"]) && target.view === "body" && validId(target.chapterId) && target.candidateId === value.id;
    if (value.kind === "planning") return only(["view", "nodeId", "planSource"]) && target.view === "planning" && target.nodeId === value.id;
    if (value.kind === "plan_candidate") return only(["view", "nodeId", "candidateId"]) && target.view === "planning" && validId(target.nodeId) && target.candidateId === value.id;
    if (value.kind === "audit") return only(["view", "chapterId", "reportId"]) && target.view === "body" && validId(target.chapterId) && target.reportId === value.id;
    if (value.kind === "story") return only(["view", "chapterId", "analysisId"]) && target.view === "story" && validId(target.chapterId) && target.analysisId === value.id;
    if (value.kind === "reference")
        return (
            only(["view", "referenceBookId", "referenceChapterId", "referenceEntryId", "referenceView"]) &&
            target.view === "references" &&
            validId(target.referenceBookId) &&
            (target.referenceEntryId ?? target.referenceChapterId ?? target.referenceBookId) === value.id
        );
    if (value.kind !== "review" || target.reviewItem !== value.id || !only(["view", "chapterId", "nodeId", "candidateId", "analysisId", "reportId", "issueId", "reviewItem"])) return false;
    if (target.view === "body") return validId(target.chapterId);
    if (target.view === "planning") return validId(target.nodeId);
    if (target.view === "story") return validId(target.chapterId) && validId(target.analysisId);
    return target.view === "review";
}

export function parseNovelAgentSource(href: string | undefined): NovelAgentSource | null {
    if (!href?.startsWith(NOVEL_AGENT_SOURCE_PREFIX) || href.length > 8192) return null;
    const encoded = href.slice(NOVEL_AGENT_SOURCE_PREFIX.length);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    try {
        const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
        return isNovelAgentSource(value) ? value : null;
    } catch {
        return null;
    }
}

export function novelAgentSourceLabel(source: NovelAgentSource): string {
    const labels: Record<NovelAgentSource["kind"], string> = {
        chapter: "章节正文",
        chapter_candidate: "正文候选",
        planning: "大纲与设定",
        plan_candidate: "规划候选",
        audit: "审校报告",
        story: "故事账本",
        reference: "参考资料",
        review: "审阅事项",
    };
    return labels[source.kind];
}

/** Keep source receipts clickable without exposing their encoded payload in prose. */
export function rewriteNovelAgentSourceLinks(text: string): string {
    let fence: string | null = null;
    return text
        .split(/(\r?\n)/u)
        .map((line) => {
            const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
            if (marker) {
                if (!fence) fence = marker;
                else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
                return line;
            }
            if (fence) return line;
            return line.replace(
                /\[([^\]\r\n]*)\]\((#novel-source:[A-Za-z0-9_-]+)\)|`(#novel-source:[A-Za-z0-9_-]+)`|<(#novel-source:[A-Za-z0-9_-]+)>|(#novel-source:[A-Za-z0-9_-]+)/gu,
                (match, title: string | undefined, link: string | undefined, code: string | undefined, autolink: string | undefined, bare: string | undefined) => {
                    if (link && title && !title.includes(NOVEL_AGENT_SOURCE_PREFIX)) return match;
                    const href = link || code || autolink || bare;
                    const source = parseNovelAgentSource(href);
                    return `[${source ? novelAgentSourceLabel(source) : "小说资料来源"}](${href})`;
                },
            );
        })
        .join("");
}

export function novelAgentSources(result: unknown): Array<{ source: NovelAgentSource; sourceUrl: string; title: string }> {
    if (!record(result) || !Array.isArray(result.sources)) return [];
    const seen = new Set<string>();
    return result.sources.slice(0, 100).flatMap((item) => {
        if (!record(item) || typeof item.sourceUrl !== "string" || typeof item.title !== "string" || !item.title.trim()) return [];
        const source = parseNovelAgentSource(item.sourceUrl);
        if (!source || !isNovelAgentSource(item.source) || source.projectId !== item.source.projectId || source.kind !== item.source.kind || source.id !== item.source.id || source.revision !== item.source.revision) return [];
        const receiptSource = item.source;
        if (targetKeys.some((key) => source.target[key as keyof typeof source.target] !== receiptSource.target[key as keyof typeof source.target])) return [];
        if (seen.has(item.sourceUrl)) return [];
        seen.add(item.sourceUrl);
        return [{ source, sourceUrl: item.sourceUrl, title: item.title.slice(0, 300) }];
    });
}

/** Only known in-app query fields can be navigated to; source URLs never become browser destinations. */
export function novelAgentSourceParams(current: URLSearchParams, source: NovelAgentSource): URLSearchParams {
    const next = new URLSearchParams(current);
    for (const key of [
        "chapter",
        "node",
        "planSource",
        "agentSource",
        "kind",
        "start",
        "import",
        "source",
        "referenceView",
        "referenceChapter",
        "referenceEntry",
        "storyChapter",
        "storyRecord",
        "storyView",
        "storyPage",
        "storyItem",
        "storyEvidence",
        "candidate",
        "auditReport",
        "auditIssue",
        "from",
        "reviewItem",
    ])
        next.delete(key);
    const target = source.target;
    next.set("view", target.view);
    const encoded = btoa(Array.from(new TextEncoder().encode(JSON.stringify(source)), (byte) => String.fromCharCode(byte)).join(""))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    next.set("agentSource", NOVEL_AGENT_SOURCE_PREFIX + encoded);
    if (source.kind === "review") next.set("from", "review");
    const fields = {
        chapterId: target.view === "story" ? "storyChapter" : "chapter",
        nodeId: "node",
        planSource: "planSource",
        candidateId: "candidate",
        analysisId: "storyRecord",
        reportId: "auditReport",
        issueId: "auditIssue",
        reviewItem: "reviewItem",
        referenceBookId: "source",
        referenceChapterId: "referenceChapter",
        referenceEntryId: "referenceEntry",
        referenceView: "referenceView",
    };
    for (const [key, queryKey] of Object.entries(fields)) {
        const value = target[key as keyof typeof fields];
        if (value) next.set(queryKey, value);
    }
    return next;
}

export function activeNovelAgentSource(params: URLSearchParams, projectId: string): NovelAgentSource | null {
    const source = parseNovelAgentSource(params.get("agentSource") ?? undefined);
    if (!source || source.projectId !== projectId) return null;
    const expected = novelAgentSourceParams(new URLSearchParams(), source);
    for (const [key, value] of expected) {
        if (key === "agentSource") continue;
        if ((params.get(key) ?? (key === "view" ? "body" : null)) !== value) return null;
    }
    return source;
}
