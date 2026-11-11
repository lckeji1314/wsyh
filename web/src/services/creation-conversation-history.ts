import { currentLocale, translate } from "@/i18n";
import { displayCanvasResourceMentions } from "@/lib/canvas/canvas-resource-references";
import { getActiveUserScope } from "@/lib/user-scope";
import type { CreationConversation, CreationMode } from "@/pages/create/creation-types";
import { readCreationConversationNavigation, readCreationConversationSnapshot, writeCreationConversationSnapshot } from "./creation-conversation-snapshot";
import { saveCreationConversations } from "./creation-conversation-store";

const pendingWrites = new Map<string, Promise<void>>();

export function persistCreationHistoryChange(scope: string, update: (conversations: CreationConversation[]) => CreationConversation[]) {
    // 所有跨页操作顺序读取最新快照，避免两次整表保存互相覆盖。
    const operation = (pendingWrites.get(scope) || Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
            if (getActiveUserScope() !== scope || readCreationConversationNavigation(scope)) throw new Error("对话状态已变化，请重新操作");
            const current = readCreationConversationSnapshot<CreationConversation>(scope);
            if (!current) throw new Error("创作对话尚未加载");
            const next = update(current);
            await saveCreationConversations(next);
            if (getActiveUserScope() !== scope) return;
            if (readCreationConversationSnapshot(scope) !== current) throw new Error("对话状态已变化，请重新操作");
            writeCreationConversationSnapshot(scope, next);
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
                if (candidate === "video" || candidate === "image" || candidate === "text") {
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
        const modeTag = message.mode && message.mode !== "text" ? (message.mode === "image" ? `[${translate("create.message.imageGeneration")}] ` : `[${translate("create.message.videoGeneration")}] `) : "";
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
