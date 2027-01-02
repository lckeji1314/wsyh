import { http } from "@/services/api/request";

export type DramaCosts = {
    budgetMicrocredits: number;
    chargedMicrocredits: number;
    heldMicrocredits: number;
    committedMicrocredits: number;
    legacyCanvasCount: number;
    rows: {
        source: "canvas" | "pipeline";
        capability: string;
        model: string;
        taskCount: number;
        chargedMicrocredits: number;
        heldMicrocredits: number;
    }[];
    pendingQuote?: {
        quoteRevision: string;
        externalApproval?: boolean;
        model: string;
        capability: string;
        previousMicrocredits: number;
        amountMicrocredits: number;
    };
};

const costsPath = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}/costs`;

export function getDramaCosts(projectId: string, signal?: AbortSignal) {
    return http.get<DramaCosts>(costsPath(projectId), { signal });
}

export function acceptDramaQuote(projectId: string, quoteRevision: string) {
    return http.post<DramaCosts>(`${costsPath(projectId)}/accept`, { quoteRevision });
}
