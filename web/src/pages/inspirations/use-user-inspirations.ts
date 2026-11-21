import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { createUserInspiration, deleteUserInspiration, getUserInspiration, listUserInspirations, updateUserInspiration, type UserInspiration, type UserInspirationInput } from "@/services/api/inspirations";
import { parseInspirationPayload, useInspirationStore } from "@/stores/use-inspiration-store";
import { useUserStore } from "@/stores/use-user-store";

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

    function remember(entry: UserInspiration) {
        if (!isCurrent()) return;
        queryClient.setQueryData<UserInspiration[]>(queryKey, (current = []) => [entry, ...current.filter((item) => item.id !== entry.id)]);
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
            if (!item?.ownerId) {
                const fields = ["title", "description", "image", "mode", "prompt", "promptZh", "category", "ratio"] as const;
                const changed = fields.some((key) => (entry[key] ?? "") !== (input[key] ?? "").trim()) || entry.visibility !== (input.visibility ?? "private") || JSON.stringify(entry.tags ?? []) !== JSON.stringify([...new Set(input.tags ?? [])]);
                if (changed || JSON.stringify(entry.references ?? []) !== JSON.stringify(input.references ?? [])) {
                    entry = await updateUserInspiration(entry.id, input);
                    assertCurrent();
                }
            }
            remember(entry);
            return entry;
        });
    }

    async function remove(id: string) {
        return mutate(async () => {
            await deleteUserInspiration(id);
            assertCurrent();
            queryClient.setQueryData<UserInspiration[]>(queryKey, (current = []) => current.filter((item) => item.id !== id));
        });
    }

    async function detail(item: CreationInspiration) {
        if (!item.ownerId) return item;
        assertCurrentReader();
        const entry = await getUserInspiration(catalogIdOf(item));
        assertCurrentReader();
        remember(entry);
        return entry;
    }

    async function importFile(text: string) {
        return mutate(async () => {
            const payload = parseInspirationPayload(text);
            const scope = assertCurrent();
            const importedIds = new Map<string, string>();
            try {
                for (const { id, ...draft } of payload.entries) {
                    assertCurrent();
                    try {
                        const entry = await createUserInspiration({ ...draft, visibility: "private", clientId: `import:${id}` });
                        assertCurrent();
                        remember(entry);
                        importedIds.set(id, entry.id);
                    } catch (error) {
                        throw new Error(`已保存 ${importedIds.size} 条；“${draft.title}”导入失败：${error instanceof Error ? error.message : "请稍后重试"}。可重新导入文件重试。`);
                    }
                }
            } finally {
                if (isCurrent()) useInspirationStore.getState().importPreferences(payload, importedIds, scope);
            }
            return { saved: importedIds.size, skipped: payload.skipped };
        });
    }

    return { query, busy, isCurrent, save, remove, detail, importFile };
}
