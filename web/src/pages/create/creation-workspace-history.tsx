// 创作页侧栏历史会话、导出与时间格式化。

import { conversationTimeFormatter, type CreationConversation, modeLabels } from "./creation-types";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";
import { App, Dropdown, Input } from "antd";
import { displayCreationPrompt } from "./creation-references";
import { ChevronRight, Clapperboard, Download, History, Image as ImageIcon, Layers, MessageSquareText, MoreHorizontal, Pencil, Pin, PinOff, Search, SquarePen, Trash2 } from "lucide-react";
import { conversationTimestamp } from "./creation-conversations";
import { formatMessageTime } from "./creation-workspace-messages";
import { useTranslation } from "react-i18next";
import { translate } from "@/i18n";

export function creationConversationBucket(updatedAt: string): "today" | "yesterday" | "week" | "earlier" {
    const at = new Date(updatedAt).getTime();
    if (!Number.isFinite(at)) return "earlier";
    const nowStart = new Date();
    nowStart.setHours(0, 0, 0, 0);
    const targetStart = new Date(at);
    targetStart.setHours(0, 0, 0, 0);
    const days = Math.round((nowStart.getTime() - targetStart.getTime()) / 86400000);
    if (days <= 0) return "today";
    if (days === 1) return "yesterday";
    if (days < 7) return "week";
    return "earlier";
}

export const creationBucketLabels: Record<"today" | "yesterday" | "week" | "earlier", string> = {
    get today() {
        return translate("create.history.today");
    },
    get yesterday() {
        return translate("create.history.yesterday");
    },
    get week() {
        return translate("create.history.week");
    },
    get earlier() {
        return translate("create.history.earlier");
    },
};

export function CreationHistorySidebar({
    collapsed,
    conversations,
    activeId,
    onNew,
    onExpand,
    onNavigate,
    onSelect,
    onDelete,
    onRename,
    onTogglePin,
}: {
    collapsed: boolean;
    conversations: CreationConversation[];
    activeId: string;
    onNew: () => void;
    onExpand: () => void;
    onNavigate: () => void;
    onSelect: (conversation: CreationConversation) => void;
    onDelete: (conversation: CreationConversation) => void;
    onRename: (conversation: CreationConversation, title: string) => void;
    onTogglePin: (conversation: CreationConversation) => void;
}) {
    const { t } = useTranslation();
    const contentId = useId();
    const [expanded, setExpanded] = useState(true);
    const [keyword, setKeyword] = useState("");
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
    const renameInputRef = useRef<HTMLInputElement>(null);
    const skipRenameCommitRef = useRef(false);

    const assistantName = useAppearanceStore((state) => state.appearance.brandName);
    const exportUser = useUserStore((state) => state.user);

    const { message: toast } = App.useApp();

    useEffect(() => {
        if (!collapsed) return;
        setRenamingId(null);
        setMenuOpenId(null);
    }, [collapsed]);

    const commitRename = (conversation: CreationConversation) => {
        const shouldSkip = skipRenameCommitRef.current;
        skipRenameCommitRef.current = false;
        const value = renameInputRef.current?.value.trim() || "";
        setRenamingId(null);
        if (shouldSkip || !value) return;
        const original = conversation.title.trim() || t("create.conversation.untitled");
        if (value === original) return;
        onRename(conversation, value);
    };

    const cancelRename = () => {
        skipRenameCommitRef.current = true;
        setRenamingId(null);
    };

    const beginRename = (conversation: CreationConversation) => {
        skipRenameCommitRef.current = false;
        setMenuOpenId(null);
        setRenamingId(conversation.id);
    };

    const indexedConversations = useMemo(
        () =>
            conversations.map((conversation) => {
                const modes = new Set(conversation.messages.map((message) => message.mode || "text"));
                const kind = modes.size > 1 ? "mixed" : modes.values().next().value || "text";
                const kindLabel = kind === "mixed" ? t("create.history.mixed") : modeLabels[kind];
                return {
                    conversation,
                    kind,
                    kindLabel,
                    group: conversation.pinnedAt ? "pinned" : creationConversationBucket(conversation.updatedAt),
                    searchable: [
                        conversation.title,
                        ...conversation.messages.flatMap((message) => [message.content, displayCreationPrompt(message.content, message.references || [])]),
                        kindLabel,
                        ...Array.from(modes, (mode) => modeLabels[mode]),
                        formatConversationTime(conversation.updatedAt),
                    ]
                        .filter(Boolean)
                        .join(" ")
                        .toLowerCase(),
                };
            }),
        [conversations, t],
    );
    const visibleConversations = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return query ? indexedConversations.filter((item) => item.searchable.includes(query)) : indexedConversations;
    }, [indexedConversations, keyword]);

    if (collapsed) {
        return (
            <button
                type="button"
                className="app-workspace-nav-link is-collapsed creation-history-collapsed flex w-full items-center justify-center"
                aria-label={t("create.history.expand")}
                title={t("create.history.title")}
                onClick={() => {
                    setExpanded(true);
                    onExpand();
                }}
            >
                <span className="app-workspace-nav-main flex min-w-0 items-center gap-2">
                    <span className="app-workspace-nav-icon" aria-hidden="true">
                        <History />
                    </span>
                    <span className="app-workspace-nav-title">{t("create.history.shortTitle")}</span>
                </span>
            </button>
        );
    }

    return (
        <section className="creation-history-sidebar" aria-label={t("create.history.title")}>
            <div className="creation-history-header">
                <button
                    type="button"
                    className={expanded ? "creation-history-toggle is-expanded" : "creation-history-toggle"}
                    aria-expanded={expanded}
                    aria-controls={contentId}
                    aria-label={t(expanded ? "create.history.collapse" : "create.history.expand")}
                    onClick={() => {
                        setExpanded((current) => !current);
                        setRenamingId(null);
                        setMenuOpenId(null);
                    }}
                >
                    <span>{t("create.history.title")}</span>
                    <ChevronRight aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="creation-history-new"
                    aria-label={t("create.history.new")}
                    title={t("create.history.new")}
                    onClick={() => {
                        setKeyword("");
                        setExpanded(true);
                        setRenamingId(null);
                        setMenuOpenId(null);
                        onNew();
                        onNavigate();
                    }}
                >
                    <SquarePen aria-hidden="true" />
                </button>
            </div>
            <div id={contentId} className="creation-history-content" hidden={!expanded}>
                {expanded ? (
                    <>
                        <Input
                            className="creation-history-search"
                            prefix={<Search aria-hidden="true" />}
                            allowClear
                            value={keyword}
                            onChange={(event) => {
                                setKeyword(event.target.value);
                                setRenamingId(null);
                                setMenuOpenId(null);
                            }}
                            placeholder={t("create.history.searchPlaceholder")}
                            aria-label={t("create.history.searchLabel")}
                        />
                        {visibleConversations.length ? (
                            <ul className="creation-history-list" aria-label={t("create.history.listLabel")}>
                                {visibleConversations.flatMap(({ conversation, kind, kindLabel, group }, index) => {
                                    const showGroupHead = index === 0 || group !== visibleConversations[index - 1].group;
                                    const active = conversation.id === activeId;
                                    const title = conversation.title.trim() || t("create.conversation.untitled");
                                    const HistoryTypeIcon = kind === "mixed" ? Layers : kind === "video" ? Clapperboard : kind === "image" ? ImageIcon : MessageSquareText;
                                    return [
                                        showGroupHead ? (
                                            <li key={`${conversation.id}-group`} className="creation-history-group-head">
                                                <h4>{group === "pinned" ? t("create.history.pinned") : creationBucketLabels[creationConversationBucket(conversation.updatedAt)]}</h4>
                                            </li>
                                        ) : null,
                                        <li key={conversation.id} className={active ? "is-active" : undefined}>
                                            {renamingId === conversation.id ? (
                                                <div className="creation-history-rename">
                                                    <input
                                                        ref={renameInputRef}
                                                        className="creation-history-rename-input"
                                                        defaultValue={conversation.title.trim() || t("create.conversation.untitled")}
                                                        aria-label={t("create.history.renameLabel")}
                                                        maxLength={120}
                                                        autoFocus
                                                        onFocus={(event) => event.currentTarget.select()}
                                                        onKeyDown={(event) => {
                                                            if (event.key === "Enter") {
                                                                if (event.nativeEvent.isComposing) return;
                                                                event.preventDefault();
                                                                event.currentTarget.blur();
                                                            } else if (event.key === "Escape") {
                                                                cancelRename();
                                                            }
                                                        }}
                                                        onBlur={() => commitRename(conversation)}
                                                    />
                                                </div>
                                            ) : (
                                                <div className={menuOpenId === conversation.id ? "creation-history-row is-menu-open" : "creation-history-row"}>
                                                    <button
                                                        type="button"
                                                        className="creation-history-item-main"
                                                        aria-current={active ? "page" : undefined}
                                                        onClick={() => {
                                                            setMenuOpenId(null);
                                                            onSelect(conversation);
                                                            onNavigate();
                                                        }}
                                                    >
                                                        <span className="creation-history-item-icon" title={kindLabel} aria-label={kindLabel} role="img">
                                                            <HistoryTypeIcon />
                                                        </span>
                                                        <span className="creation-history-item-text">
                                                            <strong className="creation-history-item-heading" title={title}>
                                                                {title}
                                                            </strong>
                                                        </span>
                                                        {conversation.pinnedAt ? <Pin className="creation-history-pin-mark" aria-label={t("create.history.pinned")} /> : null}
                                                    </button>
                                                    <Dropdown
                                                        trigger={["click"]}
                                                        placement="bottomRight"
                                                        open={menuOpenId === conversation.id}
                                                        onOpenChange={(open) => setMenuOpenId(open ? conversation.id : null)}
                                                        overlayClassName="creation-history-menu-overlay"
                                                        menu={{
                                                            items: [
                                                                { key: "pin", label: t(conversation.pinnedAt ? "create.history.unpin" : "create.history.pin"), icon: conversation.pinnedAt ? <PinOff /> : <Pin /> },
                                                                { key: "rename", label: t("create.history.rename"), icon: <Pencil /> },
                                                                { key: "export", label: t("create.history.export"), icon: <Download /> },
                                                                { key: "delete", label: t("create.history.delete"), danger: true, icon: <Trash2 /> },
                                                            ],
                                                            onClick: ({ key }) => {
                                                                setMenuOpenId(null);
                                                                if (key === "pin") {
                                                                    onTogglePin(conversation);
                                                                } else if (key === "rename") {
                                                                    beginRename(conversation);
                                                                } else if (key === "export") {
                                                                    downloadCreationConversation(conversation, assistantName, exportUser?.displayName || t("create.message.you"));
                                                                    toast.success(t("create.history.exported"));
                                                                } else if (key === "delete") {
                                                                    onDelete(conversation);
                                                                }
                                                            },
                                                        }}
                                                    >
                                                        <button
                                                            type="button"
                                                            className={menuOpenId === conversation.id ? "creation-history-more is-open" : "creation-history-more"}
                                                            aria-label={t("create.history.moreActions", { title })}
                                                            aria-haspopup="menu"
                                                            aria-expanded={menuOpenId === conversation.id}
                                                            onClick={(event) => event.preventDefault()}
                                                        >
                                                            <MoreHorizontal />
                                                        </button>
                                                    </Dropdown>
                                                </div>
                                            )}
                                        </li>,
                                    ];
                                })}
                            </ul>
                        ) : (
                            <div className="creation-history-empty" role="status">
                                {keyword.trim() ? t("create.history.noMatch") : t("create.history.empty")}
                            </div>
                        )}
                    </>
                ) : null}
            </div>
        </section>
    );
}

export function buildConversationExportMarkdown(conversation: CreationConversation, assistantName: string, userName: string) {
    const lines: string[] = [`# ${conversation.title.trim() || translate("create.conversation.untitled")}`, ""];
    for (const message of conversation.messages) {
        const stamp = formatMessageTime(message.createdAt);
        const modeTag = message.mode && message.mode !== "text" ? (message.mode === "image" ? `[${translate("create.message.imageGeneration")}] ` : `[${translate("create.message.videoGeneration")}] `) : "";
        const speaker = message.role === "user" ? userName || translate("create.history.exportMe") : assistantName;
        if (message.role === "user") {
            const prompt = displayCreationPrompt(message.content, message.references || []).trim();
            if (!prompt) continue;
            lines.push(`## ${speaker} · ${stamp}`, "", prompt, "");
        } else {
            const body = (message.content || "").trim();
            if (body) lines.push(`## ${speaker} · ${stamp}`, "", `${modeTag}${body}`, "");
            else if (message.resultUrls?.length) lines.push(`## ${speaker} · ${stamp}`, "", `${modeTag}${translate("create.history.exportGenerated")}`, "");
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
    anchor.href = url;
    anchor.download = `${safeTitle}.md`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
}

export function formatConversationTime(value: string) {
    const timestamp = conversationTimestamp(value);
    if (!timestamp) return translate("time.unknown");
    return conversationTimeFormatter.format(timestamp);
}
