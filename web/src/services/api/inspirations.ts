import { http } from "./request";

export type InspirationReferenceKind = "image" | "video" | "audio";

export type InspirationReference = {
    kind: InspirationReferenceKind;
    /** 外链地址；由已上传素材引用时可为空。 */
    url: string;
    /** 已上传/资产库素材的资源标识；服务端按此重新签名公开地址。 */
    resourceId?: string;
};

export type InspirationCanvas = {
    id: string;
    title: string;
    token: string;
};

export type UserInspirationInput = {
    title: string;
    description: string;
    /** 外链封面；使用 coverResourceId 时留空。 */
    image: string;
    coverResourceId?: string;
    /** 外链作品地址；使用 workResourceId 时留空。 */
    workUrl: string;
    workResourceId?: string;
    mode: "text" | "image" | "video";
    prompt: string;
    category?: string;
    references?: InspirationReference[];
    /** 可选的项目画布，发布时会创建只读公开分享。 */
    canvasId?: string;
    /** 同一作者创建条目的稳定标识，用于重试去重。 */
    clientId?: string;
};

export type UserInspiration = Omit<UserInspirationInput, "clientId"> & {
    id: string;
    ownerId: string;
    canvas?: InspirationCanvas;
    createdAt: string;
    updatedAt: string;
};

export async function listUserInspirations(signal?: AbortSignal): Promise<UserInspiration[]> {
    return (await http.get<{ entries: UserInspiration[] }>("/inspirations", { signal })).entries;
}

export function getUserInspiration(id: string, signal?: AbortSignal) {
    return http.get<UserInspiration>(`/inspirations/${encodeURIComponent(id)}`, { signal });
}

export function createUserInspiration(input: UserInspirationInput, signal?: AbortSignal) {
    return http.post<UserInspiration>("/inspirations", input, { signal });
}

export function updateUserInspiration(id: string, input: UserInspirationInput, signal?: AbortSignal) {
    return http.put<UserInspiration>(`/inspirations/${encodeURIComponent(id)}`, input, { signal });
}

export function deleteUserInspiration(id: string, signal?: AbortSignal) {
    return http.delete<{ ok: boolean }>(`/inspirations/${encodeURIComponent(id)}`, { signal });
}
