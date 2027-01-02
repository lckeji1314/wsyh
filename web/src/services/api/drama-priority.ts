import { http } from "@/services/api/request";

export type DramaRank = "priority" | "normal" | "idle";

export type DramaPriorityTarget = { jobId: string; updatedAt: string };

export type DramaPriorityPlan = {
    items: (DramaPriorityTarget & { label: string; rank: DramaRank; aged: boolean })[];
    total: number;
};

const jobsPath = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}/jobs`;

export function getDramaPriority(projectId: string, jobId: string, signal?: AbortSignal) {
    return http.get<DramaPriorityPlan>(`${jobsPath(projectId)}/${encodeURIComponent(jobId)}/priority`, { signal });
}

export function setDramaPriority(projectId: string, jobs: DramaPriorityTarget[], rank: DramaRank) {
    return http.patch<{ count: number }>(`${jobsPath(projectId)}/priority`, { jobs: jobs.map(({ jobId, updatedAt }) => ({ jobId, updatedAt })), rank });
}
