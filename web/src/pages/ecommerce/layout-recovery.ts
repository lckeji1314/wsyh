import { localForageStorageForScope } from "@/lib/localforage-storage";
import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import type { EcommerceDeliveryTarget, EcommerceDeliverable } from "@/services/api/ecommerce-delivery";
import type { LayoutOptions } from "./layout-engine";

export type LayoutIdentity = EcommerceDeliveryTarget & {
    projectId: string;
    sourceResourceId: string;
};

export type LayoutSelection = {
    projectRevision?: number;
    expectedVersion: number;
    previousDeliverableId: string;
    expectedSelectionRevision: number;
};

// Store only small text, control values and receipts. Approval is never restored.
export type LayoutCheckpoint = {
    operationId: string;
    selection: LayoutSelection;
    options: LayoutOptions;
    pngDigest?: string;
    resourceId?: string;
    assetId?: string;
};

export function layoutDraftKey(scope: string, target: LayoutIdentity, facts: string, sourceVersion: string) {
    return sha256Hex(JSON.stringify(["layout-v1", scope, target.projectId, target.roundId, target.imageId, target.taskId, target.outputIndex, target.sourceResourceId, facts, sourceVersion])).then((hash) => "ecommerce-layout:" + hash);
}

export function sameLayoutTarget(item: EcommerceDeliverable, target: LayoutIdentity) {
    return (
        item.projectId === target.projectId &&
        item.taskId === target.taskId &&
        item.imageId === target.imageId &&
        (item.roundId ?? "") === target.roundId &&
        (item.outputIndex ?? 0) === target.outputIndex &&
        item.sourceResourceId === target.sourceResourceId
    );
}

function canonical(options: LayoutOptions) {
    const { copy, font, position, size, anchor } = options;
    return { copy, font, position, size, ...(anchor ? { anchor: { x: anchor.x, y: anchor.y, line: anchor.line } } : {}) };
}

export function layoutRecoveryState(pending: LayoutCheckpoint | undefined, selection: LayoutSelection, versions: EcommerceDeliverable[]) {
    if (!pending) return "empty";
    const receipt = versions.find((row) => row.operationId === pending.operationId);
    if (receipt) {
        if (receipt.assetId !== pending.assetId || receipt.resourceId !== pending.resourceId || JSON.stringify(canonical(receipt.layout)) !== JSON.stringify(canonical(pending.options))) throw new Error("本机回执与已保存的排版不一致，请核对成品记录");
        return receipt.adopted ? "saved" : "superseded";
    }
    const previous = pending.selection;
    if (
        previous.expectedVersion !== selection.expectedVersion ||
        previous.expectedSelectionRevision !== selection.expectedSelectionRevision ||
        previous.previousDeliverableId !== selection.previousDeliverableId ||
        previous.projectRevision !== selection.projectRevision
    )
        return "conflict";
    return "restore";
}

function validId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

function encode(key: string, row: LayoutCheckpoint) {
    const { options, selection, operationId, pngDigest, resourceId, assetId } = row;
    if (
        !validId(operationId) ||
        !selection ||
        !options ||
        typeof options.copy !== "string" ||
        options.copy.length > 32000 ||
        !["top", "bottom"].includes(options.position) ||
        !["sans", "serif"].includes(options.font) ||
        !Number.isSafeInteger(options.size) ||
        options.size < 0 ||
        (options.anchor && (!Number.isSafeInteger(options.anchor.line) || options.anchor.line < 1 || ![options.anchor.x, options.anchor.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1))) ||
        !Number.isSafeInteger(selection.expectedVersion) ||
        selection.expectedVersion < 0 ||
        !Number.isSafeInteger(selection.expectedSelectionRevision) ||
        selection.expectedSelectionRevision < 0 ||
        typeof selection.previousDeliverableId !== "string" ||
        (selection.projectRevision !== undefined && (!Number.isSafeInteger(selection.projectRevision) || selection.projectRevision < 1)) ||
        (pngDigest !== undefined && !/^[a-f0-9]{64}$/.test(pngDigest)) ||
        (resourceId !== undefined && (!validId(resourceId) || !pngDigest)) ||
        (assetId !== undefined && (!validId(assetId) || !resourceId))
    )
        throw new Error("本机排版草稿或保存回执不完整，请核对成品记录");
    return JSON.stringify({ key, operationId, selection, options: canonical(options), pngDigest, resourceId, assetId });
}

type Storage = ReturnType<typeof localForageStorageForScope>;

// Per-key ordering also covers closing the editor and reopening it while a write is pending.
// A tab with stale local state must not erase or replace another tab's newer draft.
const pendingWrites = new Map<string, Promise<void>>();

export async function openLayoutDraft(session: UserSessionSnapshot, key: string, storage: Storage = localForageStorageForScope(session.scope)) {
    await pendingWrites.get(key);
    assertCurrentUserSession(session);
    let raw = await storage.getItem(key);
    assertCurrentUserSession(session);
    let checkpoint: LayoutCheckpoint | undefined;
    if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed || parsed.key !== key || encode(key, parsed) !== raw) throw new Error("本机草稿版本或关联信息有误，请核对原作品");
        checkpoint = parsed;
    }
    const commit = async (next: string | null) => {
        assertCurrentUserSession(session);
        const work = async () => {
            if ((await storage.getItem(key)) !== raw) throw new Error("其他窗口已更改本机草稿，请关闭后重新打开核对");
            assertCurrentUserSession(session);
            if (next === null) await storage.removeItem(key);
            else await storage.setItem(key, next);
            assertCurrentUserSession(session);
            if ((await storage.getItem(key)) !== next) throw new Error("本机排版草稿尚未保存，请检查浏览器存储空间");
            raw = next;
        };
        const locks = globalThis.navigator?.locks;
        if (locks) await locks.request(key, work);
        else await work();
    };
    const enqueue = (row: LayoutCheckpoint | undefined) => {
        const next = row ? encode(key, row) : null;
        const action = (pendingWrites.get(key) ?? Promise.resolve()).then(() => commit(next));
        const finished = action
            .catch(() => undefined)
            .finally(() => {
                if (pendingWrites.get(key) === finished) pendingWrites.delete(key);
            });
        pendingWrites.set(key, finished);
        return action;
    };
    return { checkpoint, write: async (row: LayoutCheckpoint) => enqueue(row), clear: () => enqueue(undefined) };
}
