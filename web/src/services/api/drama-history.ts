import { compactApiParams, http } from "@/services/api/request";
import type { DramaShot } from "@/services/api/drama";

export type DramaRevision = {
    id: string;
    kind: "source" | "storyboard";
    number: number;
    label: string;
    origin: "manual" | "automatic" | "restored";
    createdAt: string;
    shotCount: number;
    segmentCount: number;
    durationMs: number;
    wordCount: number;
    fingerprint: string;
};

export type HistorySegment = {
    id: string;
    segmentIndex: number;
    videoPrompt: string;
    videoPromptOverride: string;
    videoModelJson: string;
    referenceImagesJson: string;
    referenceCastIdsJson: string;
    audioCastIdsJson: string;
    referenceOrderJson: string;
    videoResourceId?: string;
    tailFrameResourceId?: string;
    revision: number;
};

export type HistoryContent = {
    title?: string;
    sourceText?: string;
    shots?: DramaShot[];
    segments?: HistorySegment[];
    casts?: { id: string; name: string; imageResourceId?: string; voiceResourceId?: string }[];
};

type DramaHistory = { revision: number; baseHash: string; current: HistoryContent; versions: DramaRevision[]; affectedEpisodes: number[] };
export type HistoryScope = { projectId: string; episodeId: string; chapterId?: string };
type HistoryWrite = Pick<DramaHistory, "revision" | "baseHash"> & { label?: string; sourceShotId?: string; targetShotId?: string };

const path = ({ projectId, episodeId }: HistoryScope) => `/dramas/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/history`;

export function getDramaHistory(scope: HistoryScope, signal: AbortSignal) {
    return http.get<DramaHistory>(path(scope), { params: compactApiParams({ chapterId: scope.chapterId }), signal });
}
export function getDramaRevision(scope: HistoryScope, id: string, signal: AbortSignal) {
    return http.get<HistoryContent>(`${path(scope)}/${encodeURIComponent(id)}`, { params: compactApiParams({ chapterId: scope.chapterId }), signal });
}
export function saveDramaRevision(scope: HistoryScope, request: HistoryWrite) {
    return http.post<DramaRevision>(path(scope), { ...request, chapterId: scope.chapterId });
}
export function restoreDramaRevision(scope: HistoryScope, id: string, request: HistoryWrite) {
    return http.post<DramaRevision>(`${path(scope)}/${encodeURIComponent(id)}/restore`, { ...request, chapterId: scope.chapterId });
}
