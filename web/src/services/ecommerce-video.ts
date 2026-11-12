import { localForageStorageForScope } from "@/lib/localforage-storage";
import type { EcommerceVideoInput, EcommerceVideoQuote } from "./api/ecommerce-video";

export type PendingVideoSubmission = {
    projectId: string;
    input: EcommerceVideoInput;
    quote: EcommerceVideoQuote;
    keys: string[];
    next: number;
};

const pendingKey = (projectId: string) => `ecommerce-video-submission:${projectId}`;

export async function readPendingVideoSubmission(scope: string, projectId: string): Promise<PendingVideoSubmission | null> {
    if (!projectId) return null;
    const raw = await localForageStorageForScope(scope).getItem(pendingKey(projectId));
    if (!raw) return null;
    const value: PendingVideoSubmission = JSON.parse(raw);
    if (value.projectId !== projectId || !value.input?.modelSelection?.model || !Array.isArray(value.keys) || !value.keys.length || !Number.isInteger(value.next) || value.next < 0 || value.next > value.keys.length)
        throw new Error("视频提交记录无法读取，请先核对项目中的生成记录");
    return value;
}

export async function savePendingVideoSubmission(scope: string, projectId: string, pending: PendingVideoSubmission | null) {
    if (!projectId || (pending && pending.projectId !== projectId)) throw new Error("视频提交记录缺少对应项目");
    const storage = localForageStorageForScope(scope);
    if (pending) await storage.setItem(pendingKey(projectId), JSON.stringify(pending));
    else await storage.removeItem(pendingKey(projectId));
}
