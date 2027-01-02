import { compactApiParams, http } from "./request";

export type DramaFactPredicate = "identity" | "look" | "relationship" | "state" | "owner" | "location" | "time" | "season" | "weather" | "position" | "action" | "knowledge" | "audience" | "thread" | "payoff" | "timeline";

export type DramaFactDraft = {
    episodeId: string;
    shotId?: string;
    subjectId?: string;
    predicate: DramaFactPredicate;
    value: string;
    storyOrder: number;
    untilOrder?: number;
    topic?: string;
    status: "confirmed" | "withdrawn" | "candidate";
    reason?: string;
    sourceHash?: string;
    expectedEpisodeRevision?: number;
};

export type DramaFact = DramaFactDraft & {
    id: string;
    revision: number;
    origin: "human" | "derived";
    sourceHash: string;
    sourceText: string;
    sourceStale: boolean;
    currentSourceHash: string;
    currentSourceText: string;
    episodeNumber: number;
    shotNumber: number;
    subjectName: string;
    updatedAt?: string;
};

export type DramaStoryIssue = {
    code: string;
    message: string;
    suggestion: string;
    episodeId: string;
    shotId?: string;
    factIds: string[];
    fromShotNumber?: number;
    untilShotNumber?: number;
    openingOnly?: boolean;
    severity: "warning" | "block";
};

export type DramaStoryBoard = { facts: DramaFact[]; issues: DramaStoryIssue[]; truncated: boolean };

const factsPath = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}/facts`;

export function getDramaStory(projectId: string, episodeId: string, signal: AbortSignal) {
    return http.get<DramaStoryBoard>(factsPath(projectId), { params: compactApiParams({ episodeId }), signal });
}

export function getDramaFactHistory(projectId: string, id: string, signal: AbortSignal) {
    return http.get<{ facts: DramaFact[] }>(`${factsPath(projectId)}/${encodeURIComponent(id)}/history`, { signal });
}

export function saveDramaFact(projectId: string, draft: DramaFactDraft, original?: DramaFact) {
    if (!original?.id) return http.post<DramaFact>(factsPath(projectId), draft);
    return http.patch<DramaFact>(`${factsPath(projectId)}/${encodeURIComponent(original.id)}`, { ...draft, expectedRevision: original.revision });
}
