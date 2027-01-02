import { localForageStorageForScope } from "@/lib/localforage-storage";
import { sha256Hex } from "@/lib/sha256";
import { ApiError } from "./api/request";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";

// Store only the operation ID. The server owns both the authorized scope and
// the task records. A lost HTTP response can be replayed with the same key.
export async function withQueueReceipt<T>(identity: unknown, operation: string, signal: AbortSignal | undefined, submit: (key: string) => Promise<T>): Promise<T> {
    const session = captureUserSession();
    const check = () => {
        assertCurrentUserSession(session);
        signal?.throwIfAborted();
    };
    check();
    const key = "commerce-queue-pending:" + (await sha256Hex(JSON.stringify(identity)));
    const storage = localForageStorageForScope(session.scope);
    const existing = await storage.getItem(key);
    check();
    const id = existing || operation;
    if (!id.trim() || id.length > 128) throw new Error("提交回执异常，请先核对队列记录");
    if (!existing) await storage.setItem(key, id);
    check();
    const result = await submit(id).catch(async (error) => {
        check();
        if (error instanceof ApiError && error.details?.taskCreated !== true && [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status ?? 0) && (await storage.getItem(key)) === id) {
            await storage.removeItem(key);
        }
        throw error;
    });
    check();
    if ((await storage.getItem(key)) === id) await storage.removeItem(key);
    check();
    return result;
}
