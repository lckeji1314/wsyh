import { currentLocale, translate } from "@/i18n";
import { displayCanvasResourceMentions } from "@/lib/canvas/canvas-resource-references";
import { getActiveUserScope } from "@/lib/user-scope";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import type { CreationConversation, CreationMode } from "@/pages/create/creation-types";
import { isCreationMode } from "@/lib/creation-mode";
import { readCreationConversationNavigation, readCreationConversationSnapshot, writeCreationConversationSnapshot } from "./creation-conversation-snapshot";
import { loadCreationConversations } from "./creation-conversation-store";
import { creationHistoryAPI } from "./api/creation-history";
import { CreationHistorySync, CREATION_HISTORY_SYNC_KEY, type HistorySyncStatus } from "./creation-history-sync";
import { creationHistoryMedia, restoreHistoryMedia } from "./creation-history-media";

const pendingWrites = new Map<string, Promise<void>>();
const cacheWrites = new Map<string, Promise<void>>();

export async function readCreationHistoryCache(scope: string) {
    await cacheWrites.get(scope)?.catch(() => undefined);
    return await localForageStorageForScope(scope).getItem(CREATION_HISTORY_SYNC_KEY);
}

export function writeCreationHistoryCache(scope: string, value: string) {
    const operation = (cacheWrites.get(scope) || Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
            if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
            await localForageStorageForScope(scope).setItem(CREATION_HISTORY_SYNC_KEY, value);
        });
    cacheWrites.set(scope, operation);
    void operation
        .finally(() => {
            if (cacheWrites.get(scope) === operation) cacheWrites.delete(scope);
        })
        .catch(() => undefined);
    return operation;
}

export function persistCreationHistoryChange(scope: string, update: (conversations: CreationConversation[]) => CreationConversation[]) {
    // 所有跨页操作顺序读取最新快照，避免两次整表保存互相覆盖。
    const operation = (pendingWrites.get(scope) || Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
            if (getActiveUserScope() !== scope || readCreationConversationNavigation(scope)) throw new Error("对话状态已变化，请重新操作");
            const current = readCreationConversationSnapshot<CreationConversation>(scope);
            if (!current) throw new Error("创作对话尚未加载");
            const controller = new AbortController();
            const active = () => getActiveUserScope() === scope;
            let status: HistorySyncStatus = { phase: "local" };
            const display = (items: CreationConversation[]) => {
                if (active())
                    writeCreationConversationSnapshot(
                        scope,
                        items.map((item) => ({ ...item, messages: item.messages.map(restoreHistoryMedia) })),
                    );
            };
            const session = new CreationHistorySync({
                read: () => readCreationHistoryCache(scope),
                readLegacy: () => loadCreationConversations<CreationConversation>(scope),
                write: (value) => writeCreationHistoryCache(scope, value),
                api: creationHistoryAPI(scope, controller.signal),
                prepare: creationHistoryMedia(scope, controller.signal, active),
                cloud: true,
                active,
                onChange: display,
                onStatus: (next) => {
                    status = next;
                },
            });
            try {
                const loaded = await session.load();
                if (!active() || readCreationConversationNavigation(scope) || readCreationConversationSnapshot(scope) !== current) throw new Error("对话状态已变化，请重新操作");
                const next = update(loaded);
                const removed = loaded.filter((item) => !next.some((candidate) => candidate.id === item.id));
                for (const item of removed) await session.remove(item.id, next);
                if (!removed.length) await session.save(next);
                display(next);
                // A newly mounted page waits for this write and takes over cloud synchronization.
                if (!readCreationConversationNavigation(scope)) await session.sync();
                const finished: HistorySyncStatus = status;
                if (finished.phase === "error" || finished.phase === "conflict") throw new Error(finished.message || "创作历史尚未同步，请回到创作页查看同步状态");
            } finally {
                controller.abort();
                session.dispose();
            }
        });
    pendingWrites.set(scope, operation);
    void operation
        .finally(() => {
            if (pendingWrites.get(scope) === operation) pendingWrites.delete(scope);
        })
        .catch(() => undefined);
    return operation;
}

export async function waitForCreationHistoryWrites(scope: string) {
    let pending = pendingWrites.get(scope);
    while (pending) {
        await pending.catch(() => undefined);
        pending = pendingWrites.get(scope);
    }
    await cacheWrites.get(scope)?.catch(() => undefined);
}

function formatConversationTime(value: string) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Intl.DateTimeFormat(currentLocale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(timestamp) : "";
}

export function creationConversationHistoryItems(conversations: CreationConversation[], activeId: string) {
    return conversations
        .filter((conversation) => conversation.messages.length > 0 || conversation.id === activeId || Boolean(conversation.pinnedAt))
        .map((conversation) => {
            let mode: CreationMode = "text";
            for (let index = conversation.messages.length - 1; index >= 0; index--) {
                const candidate = conversation.messages[index].mode;
                if (isCreationMode(candidate)) {
                    mode = candidate;
                    break;
                }
            }
            const modes = new Set(conversation.messages.map((message) => message.mode || "text"));
            return {
                id: conversation.id,
                title: conversation.title,
                updatedAt: conversation.updatedAt,
                pinnedAt: conversation.pinnedAt,
                mode,
                searchable: [
                    conversation.title,
                    ...conversation.messages.flatMap((message) => [message.content, displayCanvasResourceMentions(message.content, message.references || [])]),
                    ...Array.from(modes, (value) => translate(`create.mode.${value}`)),
                    modes.size > 1 ? translate("create.history.mixed") : "",
                    formatConversationTime(conversation.updatedAt),
                ]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase(),
            };
        })
        .sort((left, right) => Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt)) || (Date.parse(right.pinnedAt || right.updatedAt) || 0) - (Date.parse(left.pinnedAt || left.updatedAt) || 0) || left.id.localeCompare(right.id));
}

export function buildConversationExportMarkdown(conversation: CreationConversation, assistantName: string, userName: string) {
    const lines: string[] = [`# ${conversation.title.trim() || translate("create.conversation.untitled")}`, ""];
    for (const message of conversation.messages) {
        const stamp = formatConversationTime(message.createdAt);
        const modeTag =
            message.mode && message.mode !== "text" ? `[${message.mode === "audio" ? "音频创作" : message.mode === "model" ? "3D 模型" : translate(message.mode === "image" ? "create.message.imageGeneration" : "create.message.videoGeneration")}] ` : "";
        const speaker = message.role === "user" ? userName || translate("create.history.exportMe") : assistantName;
        if (message.role === "user") {
            const prompt = displayCanvasResourceMentions(message.content, message.references || []).trim();
            if (!prompt) continue;
            lines.push(`## ${speaker} · ${stamp}`, "", prompt, "");
        } else {
            const body = (message.content || "").trim();
            if (body) lines.push(`## ${speaker} · ${stamp}`, "", `${modeTag}${body}`, "");
            else if (message.resultUrls?.length || message.resultStorageKeys?.length) lines.push(`## ${speaker} · ${stamp}`, "", `${modeTag}${translate("create.history.exportGenerated")}`, "");
            else continue;
            if (message.reasoning?.trim()) lines.push(`> ${translate("create.history.exportReasoning")}`, message.reasoning.trim(), "");
        }
    }
    return lines.join("\n").trim() + "\n";
}

export function downloadCreationConversation(conversation: CreationConversation, assistantName: string, userName: string) {
    const untitled = translate("create.conversation.untitled");
    const safeTitle = (conversation.title.trim() || untitled).replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) || untitled;
    const blob = new Blob([buildConversationExportMarkdown(conversation, assistantName, userName)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    try {
        anchor.href = url;
        anchor.download = `${safeTitle}.md`;
        document.body.appendChild(anchor);
        anchor.click();
    } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
    }
}
