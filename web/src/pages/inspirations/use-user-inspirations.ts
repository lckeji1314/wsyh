import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import {
    createUserInspiration,
    deleteUserInspiration,
    getUserInspiration,
    listUserInspirations,
    updateUserInspiration,
    type InspirationReference,
    type UserInspiration,
    type UserInspirationInput,
    type UserInspirationSummary,
} from "@/services/api/inspirations";
import { useUserStore } from "@/stores/use-user-store";

function sameReferences(left: InspirationReference[] | undefined, right: InspirationReference[] | undefined) {
    const key = (reference: InspirationReference) => `${reference.kind}:${reference.resourceId ?? reference.url.trim()}`;
    const a = (left ?? []).map(key);
    const b = (right ?? []).map(key);
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 幂等创建返回旧条目时，判断这次提交是否已经完整保存。 */
function sameDraft(entry: UserInspiration, input: UserInspirationInput) {
    if (entry.title !== input.title.trim() || entry.mode !== input.mode || (entry.category ?? "") !== (input.category ?? "").trim()) return false;
    // Canvas snapshots and image covers are derived by the server. Comparing
    // those fields with an omitted input would submit a second revision.
    if (input.mode === "canvas") {
        return (
            entry.canvasId === input.canvasId &&
            (entry.coverResourceId ?? "") === (input.coverResourceId ?? "") &&
            (input.coverResourceId ? true : !(input.image || "").trim() || entry.image === input.image?.trim()) &&
            (entry.workResourceId ?? "") === (input.workResourceId ?? "") &&
            (input.workResourceId ? true : !(input.workUrl || "").trim() || entry.workUrl === input.workUrl?.trim())
        );
    }
    return (
        entry.prompt === (input.prompt || "").trim() &&
        (input.mode === "image" || ((entry.coverResourceId ?? "") === (input.coverResourceId ?? "") && (input.coverResourceId ? true : !(input.image || "").trim() || entry.image === input.image?.trim()))) &&
        (entry.workResourceId ?? "") === (input.workResourceId ?? "") &&
        (input.workResourceId ? true : entry.workUrl === (input.workUrl || "").trim()) &&
        sameReferences(entry.references, input.references)
    );
}

/** 服务端内容只留在当前账号或游客的查询缓存。 */
export function useUserInspirations(userId: string | undefined, enabled: boolean) {
    const queryClient = useQueryClient();
    const queryKey = ["user-inspirations", userId ?? "guest"] as const;
    const mounted = useRef(true);
    const inFlight = useRef(false);
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const isCurrent = useCallback(() => mounted.current && useUserStore.getState().hydrated && useUserStore.getState().user?.id === userId, [userId]);
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) => listUserInspirations(signal),
        enabled,
        staleTime: 0,
        gcTime: 0,
        refetchOnWindowFocus: "always",
    });

    function assertCurrentReader() {
        if (!isCurrent()) throw new Error("登录状态已变化，请重新打开灵感后操作");
    }

    function assertCurrent() {
        assertCurrentReader();
        if (!userId) throw new Error("请先登录后再保存灵感");
        return userId;
    }

    function remember(entry: UserInspiration, allowInsert = false) {
        if (!isCurrent()) return;
        const summary: UserInspirationSummary = {
            id: entry.id,
            ownerId: entry.ownerId,
            author: entry.author,
            title: entry.title,
            category: entry.category,
            mode: entry.mode,
            image: entry.image,
            workUrl: entry.workUrl,
            workKind: entry.workKind,
            hasCanvas: Boolean(entry.canvasId),
            hasReferences: Boolean(entry.references?.length),
            status: entry.status,
            revision: entry.revision,
        };
        queryClient.setQueryData<UserInspirationSummary[]>(queryKey, (current = []) => {
            const index = current.findIndex((item) => item.id === entry.id);
            if (index < 0) return allowInsert ? [summary, ...current] : current;
            if (current[index].revision > entry.revision) return current;
            return current.map((item, position) => (position === index ? summary : item));
        });
    }

    async function mutate<T>(operation: () => Promise<T>): Promise<T> {
        assertCurrent();
        if (inFlight.current) throw new Error("正在保存灵感，请稍候");
        inFlight.current = true;
        setBusy(true);
        try {
            await queryClient.cancelQueries({ queryKey });
            assertCurrent();
            return await operation();
        } finally {
            inFlight.current = false;
            if (isCurrent()) {
                setBusy(false);
                void queryClient.invalidateQueries({ queryKey });
            }
        }
    }

    async function save(input: UserInspirationInput, item?: CreationInspiration | null) {
        return mutate(async () => {
            let entry = item?.ownerId ? await updateUserInspiration(catalogIdOf(item), input) : await createUserInspiration(input);
            assertCurrent();
            // 首次响应丢失后，用户可能改过草稿再重试；幂等创建返回旧条目时仍须保存这次明确提交的内容。
            if (!item?.ownerId && !sameDraft(entry, input)) {
                entry = await updateUserInspiration(entry.id, { ...input, revision: entry.revision });
                assertCurrent();
            }
            remember(entry, !item?.ownerId);
            return entry;
        });
    }

    async function remove(id: string) {
        return mutate(async () => {
            await deleteUserInspiration(id);
            assertCurrent();
            queryClient.setQueryData<UserInspirationSummary[]>(queryKey, (current = []) => current.filter((item) => item.id !== id));
        });
    }

    async function detail(item: CreationInspiration, signal?: AbortSignal) {
        if (!item.ownerId) return item;
        assertCurrentReader();
        const entry = await getUserInspiration(catalogIdOf(item), signal);
        assertCurrentReader();
        if (entry.revision !== item.revision || entry.status !== item.status) throw new Error("灵感已更新，请重新打开");
        return { ...item, ...entry };
    }

    return { query, busy, isCurrent, save, remove, detail };
}
