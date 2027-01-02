import type { RemakeMediaAnalysis, RemakeMediaShot } from "@/services/api/remake-media";
import type { DigitalHumanProfile } from "@/lib/digital-human/profile";
import type { ThinkingRequest } from "@/lib/text-thinking";

export type RemakeKind = "image" | "video" | "text";
export type RemakeSource = { kind: RemakeKind; resourceId?: string; text?: string; name: string };
export type RemakeShot = {
    id: string;
    startMs: number;
    endMs: number;
    durationMs?: number;
    title: string;
    prompt: string;
    facts?: string;
    /** 仅记录本批实际附件范围与可用音轨，独立于后台抽出的全部关键帧。 */
    analysisEvidence?: string;
    uncertainty?: string;
    motion?: string;
    action?: string;
    subject?: string;
    scene?: string;
    props?: string;
    light?: string;
    sound?: string;
    copy?: string;
    rhythm?: string;
    firstPrompt?: string;
    lastPrompt?: string;
    firstResourceId?: string;
    middleResourceId?: string;
    lastResourceId?: string;
    editedFrames?: RemakeMediaShot;
};
export type RemakePlan = {
    kind: RemakeKind;
    summary: string;
    prompt: string;
    shots: RemakeShot[];
    style?: string;
    continuity?: string;
    copy?: string;
    hook?: string;
    uncertainty?: string;
};
export type RemakeTemplate = { kind: RemakeKind; plan: RemakePlan; slots: string[]; origin?: "commerce" | "remake" };
export type AnalysisOptions = {
    mode: "smart" | "full" | "custom";
    modules: string[];
    goal: string;
    model: string;
    thinkingLevel?: ThinkingRequest;
};
export type RemakeDraft = {
    source: RemakeSource;
    evidence?: RemakeMediaAnalysis;
    original: RemakePlan;
    plan: RemakePlan;
    options?: AnalysisOptions;
    persona?: DigitalHumanProfile;
    replacements?: { subjectResourceId?: string; productResourceId?: string; sceneResourceId?: string; styleResourceId?: string };
};
