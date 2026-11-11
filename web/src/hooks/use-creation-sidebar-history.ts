import { App } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";

import { getActiveUserScope } from "@/lib/user-scope";
import type { CreationConversation } from "@/pages/create/creation-types";
import { creationConversationHistoryItems, downloadCreationConversation, persistCreationHistoryChange } from "@/services/creation-conversation-history";
import { loadCreationConversations, removeCreationConversationSnapshot, updateCreationConversationSnapshot } from "@/services/creation-conversation-store";
import { readCreationConversationNavigation, readCreationConversationSnapshot, subscribeCreationConversationSnapshot, writeCreationConversationSnapshot } from "@/services/creation-conversation-snapshot";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";

export type CreationSidebarHistorySource = {
    conversations: CreationConversation[];
    activeId: string;
    canSelect: boolean;
    onNew: () => void;
    onSelect: (conversation: CreationConversation) => void;
    onRename: (conversation: CreationConversation, title: string) => void | Promise<void>;
    onTogglePin: (conversation: CreationConversation) => void | Promise<void>;
    onDelete: (conversation: CreationConversation) => void;
};

export function useCreationSidebarHistory(userId: string, source?: CreationSidebarHistorySource) {
    const { pathname } = useLocation();
    const { t } = useTranslation();
    const { message: toast, modal } = App.useApp();
    const hydrated = useUserStore((state) => state.hydrated);
    const userName = useUserStore((state) => state.user?.displayName);
    const assistantName = useAppearanceStore((state) => state.appearance.brandName);
    const sourceRef = useRef(source);
    sourceRef.current = source;
    const readSnapshot = useCallback(() => readCreationConversationSnapshot<CreationConversation>(userId), [userId]);
    const readNavigation = useCallback(() => readCreationConversationNavigation(userId), [userId]);
    const snapshot = useSyncExternalStore(subscribeCreationConversationSnapshot, readSnapshot, readSnapshot);
    const conversations = source?.conversations || snapshot;
    const navigation = useSyncExternalStore(subscribeCreationConversationSnapshot, readNavigation, readNavigation);
    const [attempt, setAttempt] = useState(0);
    const [failure, setFailure] = useState<{ userId: string; message: string } | null>(null);
    useEffect(() => {
        if (source || !hydrated || getActiveUserScope() !== userId) return;
        setFailure(null);
        if (readCreationConversationSnapshot(userId) !== null) return;
        let cancelled = false;
        void loadCreationConversations<CreationConversation>()
            .then((stored) => {
                if (cancelled || getActiveUserScope() !== userId) return;
                // 首页在等待期间可能已发布更新，不用迟到的磁盘快照覆盖它。
                if (readCreationConversationSnapshot(userId) === null) writeCreationConversationSnapshot(userId, stored || []);
            })
            .catch((error: unknown) => {
                if (!cancelled && getActiveUserScope() === userId) setFailure({ userId, message: error instanceof Error ? error.message : "读取创作对话失败" });
            });
        return () => {
            cancelled = true;
        };
    }, [userId, hydrated, attempt, source]);
    const error = !source && failure?.userId === userId ? failure.message : "";
    const home = pathname === "/" || pathname === "/create";
    const activeId = source?.activeId ?? (home ? navigation?.activeId || "" : "");
    const canSelect = source?.canSelect ?? (home ? Boolean(navigation?.canSelect) : true);
    const items = useMemo(() => creationConversationHistoryItems(conversations || [], activeId), [conversations, activeId, t]);
    const findConversation = (id: string) => {
        if (!hydrated || !userId || getActiveUserScope() !== userId) throw new Error(t("nav.sidebar.switchUnavailable"));
        const current = sourceRef.current?.conversations || readCreationConversationSnapshot<CreationConversation>(userId);
        const conversation = current?.find((item) => item.id === id);
        if (!conversation) throw new Error(t("create.history.noMatch"));
        return conversation;
    };
    const rename = async (id: string, title: string) => {
        const current = findConversation(id);
        const nextTitle = title.trim().slice(0, 120);
        if (!nextTitle || nextTitle === current.title.trim()) return;
        if (sourceRef.current) return await sourceRef.current.onRename(current, nextTitle);
        await persistCreationHistoryChange(userId, (stored) => {
            if (!stored.some((item) => item.id === id)) throw new Error(t("create.history.noMatch"));
            return updateCreationConversationSnapshot(stored, id, (item) => ({ ...item, title: nextTitle }));
        });
    };
    const togglePin = async (id: string) => {
        const current = findConversation(id);
        if (sourceRef.current) return await sourceRef.current.onTogglePin(current);
        await persistCreationHistoryChange(userId, (stored) => {
            if (!stored.some((item) => item.id === id)) throw new Error(t("create.history.noMatch"));
            return updateCreationConversationSnapshot(stored, id, (item) => ({ ...item, pinnedAt: item.pinnedAt ? undefined : new Date().toISOString() }));
        });
    };
    const exportConversation = (id: string) => {
        try {
            downloadCreationConversation(findConversation(id), assistantName, userName || t("create.message.you"));
            toast.success(t("create.history.exported"));
        } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : t("canvasB.common.exportFailed"));
        }
    };
    const deleteConversation = (id: string) => {
        let conversation: CreationConversation;
        try {
            conversation = findConversation(id);
            if (sourceRef.current) {
                sourceRef.current.onDelete(conversation);
                return;
            }
        } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : t("create.page.deleteFailed"));
            return;
        }
        const title = conversation.title.trim() || t("create.conversation.untitled");
        const label = title.length > 32 ? `${title.slice(0, 32)}...` : title;
        modal.confirm({
            className: "workspace-modal workspace-modal-compact",
            title: t("create.page.deleteTitle"),
            content: t("create.page.deleteContent", { title: label }),
            okText: t("create.history.delete"),
            okButtonProps: { danger: true },
            cancelText: t("create.page.deleteKeep"),
            onOk: async () => {
                try {
                    await persistCreationHistoryChange(userId, (stored) => removeCreationConversationSnapshot(stored, id));
                    if (getActiveUserScope() === userId) toast.success(t("create.page.deleted"));
                } catch (cause) {
                    if (getActiveUserScope() === userId) toast.error(cause instanceof Error ? cause.message : t("create.page.deleteFailed"));
                    throw cause;
                }
            },
        });
    };
    return {
        items,
        loading: !hydrated || (conversations === null && !error),
        error,
        refetch: () => setAttempt((value) => value + 1),
        activeId,
        canSelect,
        rename,
        togglePin,
        exportConversation,
        deleteConversation,
        onNew: source
            ? () => {
                  if (sourceRef.current?.canSelect && getActiveUserScope() === userId) sourceRef.current.onNew();
              }
            : undefined,
        onSelect: source
            ? (id: string) => {
                  if (sourceRef.current?.canSelect && getActiveUserScope() === userId) sourceRef.current.onSelect(findConversation(id));
              }
            : undefined,
    };
}
