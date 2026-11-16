import { http } from "./request";

export type InspirationVisibility = "private" | "public";

export type InspirationReference = {
    kind: "image" | "video" | "audio";
    url: string;
};

export type UserInspirationInput = {
    title: string;
    description: string;
    image: string;
    mode: "text" | "image" | "video";
    prompt: string;
    promptZh?: string;
    category?: string;
    tags?: string[];
    ratio?: string;
    references?: InspirationReference[];
    visibility?: InspirationVisibility;
    /** 同一作者创建或导入条目的稳定标识，用于重试去重。 */
    clientId?: string;
};

export type UserInspiration = Omit<UserInspirationInput, "visibility" | "clientId"> & {
    id: string;
    ownerId: string;
    visibility: InspirationVisibility;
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
