import { http } from "@/services/api/request";
import type { CreateTaskInput } from "@/services/api/task-center";
import type { WorkbenchExecutionMode } from "@/services/api/workbench";
import type { CreateAgentRunInput } from "@/services/api/agent";

export type WorkbenchDefinition = {
    id: string;
    executionMode: Exclude<WorkbenchExecutionMode, "direct">;
    label: string;
    description: string;
    version: number;
    available: boolean;
    unavailableReason?: string;
    renderIssue?: string;
    narrationRequirements?: { operation: string; output: string; protocolIds: string[] };
};
export type WorkbenchShot = {
    id: string;
    title: string;
    visualPrompt: string;
    sourceObservation?: string;
    imageGenerationPrompt?: string;
    videoMotionPrompt?: string;
    camera?: string;
    shotSize?: string;
    lightingAndAtmosphere?: string;
    performanceBlocking?: string;
    motion?: string;
    timeBeats?: string;
    continuityOut?: string;
    negativePrompt?: string;
    continuityFromShotId?: string;
    narration: string;
    durationSeconds: number;
    referenceResourceIds: string[];
    videoReferenceMode?: "frames";
    sourceResourceId?: string;
    sourceStartMs?: number;
    sourceEndMs?: number;
    keyframeMs?: number;
};
export type WorkbenchRunPlan = { title: string; shots: WorkbenchShot[] };
export type WorkbenchRunInput = { prompt: string; referenceResourceIds: string[]; referenceAspects: string[] };
export type WorkbenchRun = {
    id: string;
    toolId: string;
    toolVersion: number;
    definitionId: string;
    title: string;
    ecommerceProjectId?: string;
    ecommerceProjectRevision?: number;
    ecommerceRoundId?: string;
    canvasId?: string;
    agentRunId?: string;
    revision: number;
    planVersion: number;
    approvedPlanVersion: number;
    status: string;
    input: WorkbenchRunInput;
    plan: WorkbenchRunPlan;
    createdAt: string;
    updatedAt: string;
};
export type WorkbenchRunStep = {
    id: string;
    runId: string;
    kind: string;
    shotId?: string;
    planVersion: number;
    status: "prepared" | "submitted" | "succeeded" | "failed" | "save_failed" | "stale" | "cancelled";
    model: string;
    taskId?: string;
    error?: string;
    expiresAt: string;
    createdAt: string;
    updatedAt: string;
    quote: { amountMicrocredits: number; billingMode: string; estimated: boolean; expiresAt: string };
    result?: Record<string, unknown>;
    reusable: boolean;
    applicable: boolean;
    adopted: boolean;
    settledMicrocredits?: number;
};
export type WorkbenchRunDetail = { run: WorkbenchRun; steps: WorkbenchRunStep[] };
export type CreateWorkbenchRunInput = WorkbenchRunInput & { clientKey: string; toolId: string; title: string; ecommerceProjectId?: string; ecommerceProjectRevision?: number; ecommerceRoundId?: string };
export type PrepareWorkbenchRunStepsInput = { revision: number; clientKey: string; kind: "analysis" | "image" | "video" | "audio" | "render"; shotIds?: string[]; request: CreateTaskInput };

const runPath = (id: string) => `/workbench/runs/${encodeURIComponent(id)}`;
export function listWorkbenchDefinitions(signal?: AbortSignal) {
    return http.get<{ definitions: WorkbenchDefinition[] }>("/workbench/definitions", { signal });
}
export function listWorkbenchRuns(signal?: AbortSignal, ecommerceProjectId?: string) {
    return http.get<{ runs: WorkbenchRun[] }>("/workbench/runs", { signal, params: ecommerceProjectId ? { ecommerceProjectId } : undefined });
}
export function getWorkbenchRun(id: string, signal?: AbortSignal) {
    return http.get<WorkbenchRunDetail>(runPath(id), { signal });
}
export function createWorkbenchRun(input: CreateWorkbenchRunInput) {
    return http.post<WorkbenchRunDetail>("/workbench/runs", input);
}
export function saveWorkbenchRunPlan(id: string, revision: number, plan: WorkbenchRunPlan) {
    return http.patch<WorkbenchRunDetail>(`${runPath(id)}/plan`, { revision, plan });
}
export function approveWorkbenchRunPlan(id: string, revision: number) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/plan/approve`, { revision });
}
export function prepareWorkbenchRunSteps(id: string, input: PrepareWorkbenchRunStepsInput) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/steps/prepare`, input);
}
export function approveWorkbenchRunStep(id: string, stepId: string, revision: number) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/steps/${encodeURIComponent(stepId)}/approve`, { revision });
}
export function adoptWorkbenchRunStep(id: string, stepId: string, revision: number) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/steps/${encodeURIComponent(stepId)}/adopt`, { revision });
}
export function cancelWorkbenchRun(id: string, revision: number) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/cancel`, { revision });
}
export function resumeWorkbenchRun(id: string, revision: number) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/resume`, { revision });
}
export function prepareWorkbenchAgent(id: string, input: { revision: number; clientKey: string; request: Pick<CreateAgentRunInput, "logicalModelId" | "channelId" | "channelModelKey" | "reasoningMode" | "budget"> }) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/agent/prepare`, input);
}
export function importWorkbenchAgentPlan(id: string, revision: number) {
    return http.post<WorkbenchRunDetail>(`${runPath(id)}/agent/import`, { revision });
}
