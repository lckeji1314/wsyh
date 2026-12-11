import type { PublicCanvasShare } from "./canvas-share";
import { compactApiParams, http } from "./request";
import { resolveResourceAccessURL } from "./resources";

export type InspirationReferenceKind = "image" | "video" | "audio";

export type InspirationReference = {
    kind: InspirationReferenceKind;
    /** 外链地址；由已上传素材引用时可为空。 */
    url: string;
    /** 已上传/资产库素材的资源标识；服务端按此返回存储展示地址。 */
    resourceId?: string;
};

export type InspirationCanvas = {
    id: string;
    title: string;
    revision: number;
};

export type InspirationReviewStatus = "pending" | "approved" | "rejected";
export type InspirationAuthor = { id: string; name: string; avatarUrl?: string };

export type UserInspirationInput = {
    title: string;
    /** 外链封面；使用 coverResourceId 时留空。 */
    image?: string;
    coverResourceId?: string;
    /** 外链作品地址；使用 workResourceId 时留空。 */
    workUrl?: string;
    workResourceId?: string;
    mode: "image" | "video" | "canvas";
    prompt?: string;
    category?: string;
    references?: InspirationReference[];
    /** 提交时冻结为本次审核的画布快照。 */
    canvasId?: string;
    /** 同一作者创建条目的稳定标识，用于重试去重。 */
    clientId?: string;
    /** 编辑时提交当前读取的修订号。 */
    revision?: number;
};

export type UserInspiration = Omit<UserInspirationInput, "clientId" | "mode" | "image" | "workUrl" | "prompt" | "revision"> & {
    id: string;
    ownerId: string;
    author: InspirationAuthor;
    mode: "image" | "video" | "canvas" | "text";
    image: string;
    workUrl: string;
    workKind?: "image" | "video";
    workFromCanvas?: boolean;
    coverFromCanvas?: boolean;
    prompt: string;
    canvas?: InspirationCanvas;
    canvasPrepared: boolean;
    status: InspirationReviewStatus;
    revision: number;
    reviewNote?: string;
    reviewedAt?: string;
    reviewedBy?: string;
    createdAt: string;
    updatedAt: string;
};

export type UserInspirationSummary = Pick<UserInspiration, "id" | "ownerId" | "title" | "category" | "mode" | "image" | "workUrl" | "workKind" | "status" | "revision" | "author"> & {
    hasCanvas: boolean;
    hasReferences: boolean;
};

export type UserInspirationDetail = Pick<UserInspiration, "revision" | "status" | "prompt" | "references" | "canvasId" | "canvas" | "canvasPrepared" | "reviewNote" | "coverResourceId" | "workResourceId" | "workFromCanvas" | "coverFromCanvas">;

function inspirationMedia(entry: UserInspiration): UserInspiration {
    return {
        ...entry,
        image: resolveResourceAccessURL(entry.image),
        workUrl: resolveResourceAccessURL(entry.workUrl),
        author: { ...entry.author, avatarUrl: entry.author.avatarUrl ? resolveResourceAccessURL(entry.author.avatarUrl) : undefined },
        references: entry.references?.map((reference) => ({ ...reference, url: resolveResourceAccessURL(reference.url) })),
    };
}

export type InspirationQuery = { page?: number; pageSize?: number; q?: string; category?: string; feed?: "recommended" | "latest" | "featured" | "favorites"; media?: "all" | "image" | "video" | "canvas"; favoriteIds?: string[] };
export type InspirationPage = { entries: UserInspirationSummary[]; page: number; pageSize: number; hasMore: boolean };
export async function listUserInspirations(signal?: AbortSignal, params: InspirationQuery = {}): Promise<InspirationPage> {
    const page = params.feed === "favorites" ? await http.post<InspirationPage>("/inspirations/query", params, { signal }) : await http.get<InspirationPage>("/inspirations", { params: compactApiParams(params), signal });
    return {
        ...page,
        entries: page.entries.map((entry) => ({
            ...entry,
            image: resolveResourceAccessURL(entry.image),
            workUrl: resolveResourceAccessURL(entry.workUrl),
            author: { ...entry.author, avatarUrl: entry.author.avatarUrl ? resolveResourceAccessURL(entry.author.avatarUrl) : undefined },
        })),
    };
}

export function getUserInspiration(id: string, signal?: AbortSignal) {
    return http.get<UserInspirationDetail>(`/inspirations/${encodeURIComponent(id)}`, { signal }).then((entry) => ({
        ...entry,
        references: entry.references?.map((reference) => ({ ...reference, url: resolveResourceAccessURL(reference.url) })),
    }));
}

export function getUserInspirationPreview(id: string, signal?: AbortSignal) {
    return http.get<UserInspiration>(`/inspirations/${encodeURIComponent(id)}/preview`, { signal }).then(inspirationMedia);
}

export function createUserInspiration(input: UserInspirationInput, signal?: AbortSignal) {
    return http.post<UserInspiration>("/inspirations", input, { signal }).then(inspirationMedia);
}

export function updateUserInspiration(id: string, input: UserInspirationInput, signal?: AbortSignal) {
    return http.put<UserInspiration>(`/inspirations/${encodeURIComponent(id)}`, input, { signal }).then(inspirationMedia);
}

export function deleteUserInspiration(id: string, signal?: AbortSignal) {
    return http.delete<{ ok: boolean }>(`/inspirations/${encodeURIComponent(id)}`, { signal });
}

export type AdminInspirationPage = { entries: UserInspiration[]; total: number; page: number; pageSize: number };

export function listAdminInspirations(params: { status?: InspirationReviewStatus; q?: string; page: number; pageSize: number }, signal?: AbortSignal) {
    return http.get<AdminInspirationPage>("/admin/inspirations", { params: compactApiParams(params), signal }).then((result) => ({ ...result, entries: result.entries.map(inspirationMedia) }));
}

export function getAdminInspiration(id: string, signal?: AbortSignal) {
    return http.get<{ entry: UserInspiration }>(`/admin/inspirations/${encodeURIComponent(id)}`, { signal }).then((result) => inspirationMedia(result.entry));
}

export function reviewAdminInspiration(id: string, input: { revision: number; approved: boolean; note: string }) {
    return http.post<{ entry: UserInspiration }>(`/admin/inspirations/${encodeURIComponent(id)}/review`, input).then((result) => inspirationMedia(result.entry));
}

export function prepareAdminInspirationCanvas(id: string, revision: number) {
    return http.post<{ entry: UserInspiration }>(`/admin/inspirations/${encodeURIComponent(id)}/prepare-canvas`, { revision }).then((result) => inspirationMedia(result.entry));
}

export function getInspirationCanvas(id: string, revision: number, signal?: AbortSignal) {
    return http.get<PublicCanvasShare>(`/inspirations/${encodeURIComponent(id)}/canvas`, { params: { revision }, signal }).then((result) => ({
        ...result,
        project: JSON.parse(JSON.stringify(result.project, (_key, value) => (typeof value === "string" && value.startsWith("/api/") ? resolveResourceAccessURL(value) : value))) as PublicCanvasShare["project"],
    }));
}

export function copyInspirationCanvas(id: string, revision: number) {
    return http.post<{ project: { id: string; title: string } }>(`/inspirations/${encodeURIComponent(id)}/canvas/copy`, { revision }).then((result) => result.project);
}
