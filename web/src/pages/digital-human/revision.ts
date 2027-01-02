import type { PerformanceData, Production, Segment } from "./production";

export const reviewCategories = ["人物外观", "发型与服装", "背景与光线", "动作与手势", "口型与节奏"];
export type Assessment = { result: "ok" | "redo"; timeMs: number };
export type ShotReview = {
    imageResourceId?: string;
    videoResourceId: string;
    ratings: Record<string, Assessment>;
    notes: string;
};

export function savedReview(segment: Segment, imageId?: string): ShotReview | undefined {
    const review = segment.review;
    if (!review || !segment.resourceId || review.videoResourceId !== segment.resourceId || review.imageResourceId !== imageId || typeof review.notes !== "string" || !review.ratings) return;
    const ratings: ShotReview["ratings"] = {};
    for (const category of reviewCategories) {
        const value = review.ratings[category];
        if (value && (value.result === "ok" || value.result === "redo") && Number.isSafeInteger(value.timeMs) && value.timeMs >= 0) ratings[category] = value;
    }
    return { ...review, ratings };
}

export type Revision = {
    mode: "review" | "voice";
    sourceId: string;
    sourceVersion: number;
    index: number;
    previousResourceId: string;
    previousText: string;
};

export type ShotEdit = { index: number; version: number; kind: "text" | "retake" | "review"; value: string };

// 只重置目标段。未修改段沿用已生成的素材和回执，返修意见与试听对照留在作品内。
export function revisedPerformance(record: Production, edit: ShotEdit): PerformanceData | undefined {
    const { data } = record;
    const { index, version, kind } = edit;
    const shot = data.segments[index];
    if (version !== record.version || !shot || shot.state === "pending") return;
    const { person, direction, pauseMs, productResourceId, productConsent, audioResourceId } = shot;
    const text = kind === "text" ? edit.value.trim() : shot.text;
    if ((!text && data.format !== "drive") || (kind === "review" && !edit.value.trim())) return;
    const next: Segment = { state: "ready", text, person, direction: kind === "review" ? edit.value.trim() : direction, pauseMs, productResourceId, productConsent, audioResourceId };
    const mode = data.format === "audio" ? "voice" : kind === "review" ? "review" : undefined;
    let revision: Revision | undefined;
    if (mode && shot.resourceId && shot.state === "done") {
        revision = { mode, index, sourceId: record.id, sourceVersion: version, previousResourceId: shot.resourceId, previousText: shot.text };
    } else if (shot.state !== "done" && data.revision?.index === index) {
        revision = data.revision;
    }
    return { ...data, revision, segments: data.segments.map((item, i) => (i === index ? next : item)) };
}
