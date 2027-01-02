import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Aperture, ArrowLeft, Camera, ImagePlus, Palette, Plus, Search, Star, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useMediaQuery } from "@/hooks/use-media-query";
import { FEED_TABS, SUB_TAB_TAGS, toAbsoluteUrl } from "@/lib/canvas/canvas-tool-presentation";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { createTool, deleteTool, listTools, setToolFavorite, type ToolScope, type ToolSummary } from "@/services/api/tools";
import { uploadImage } from "@/services/image-storage";
import { useUserStore } from "@/stores/use-user-store";
import { CanvasToolPopover } from "./canvas-tool-popover";
import "./canvas-tool-picker-popover.css";

const icons = { style: Palette, effect: Aperture, motion: Camera };
type PickerType = keyof typeof icons;

export type CanvasToolPickerProps = {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    activeLabel?: string;
    scope?: ToolScope;
    tag?: string;
    onSelect: (toolId: number, label: string) => void;
    onClear?: (toolId?: number) => void;
};

type PickerProps = CanvasToolPickerProps & { type: PickerType; label: string; activeToolIds: number[] };

export function CanvasToolPickerPopover({ open, onOpenChange, label, type, activeToolIds, onSelect, onClear, ...options }: PickerProps) {
    const { t } = useTranslation();
    const userId = useUserStore((state) => state.user?.id);
    const trigger = useRef<HTMLButtonElement>(null);
    const [lastScope, setLastScope] = useState(options.scope);
    const [internalOpen, setInternalOpen] = useState(false);
    const visible = open ?? internalOpen;
    const change = (next: boolean) => {
        setInternalOpen(next);
        onOpenChange?.(next);
    };
    const close = () => {
        change(false);
        trigger.current?.focus({ preventScroll: true });
    };
    const choose = (id: number, name: string) => {
        if (type === "motion" && activeToolIds.includes(id) && onClear) onClear(id);
        else onSelect(id, name);
        close();
    };
    const count = activeToolIds.length;
    const Icon = icons[type];
    const summary = count > 1 ? `${label} +${count - 1}` : label;
    const clearLabel = count > 1 ? `清除全部 ${count} 个运镜` : t(`canvasA.toolPicker.${type}.remove`);
    const title = count ? t(`canvasA.toolPicker.${type}.withLabel`, { label: summary }) : t(`canvasA.toolPicker.${type}.select`);
    if (workspaceTeamId || !userId) return null;

    return (
        <span className="canvas-tool-trigger" onPointerDown={(event) => event.stopPropagation()}>
            <CanvasToolPopover
                label={t(`canvasA.toolPicker.${type}.select`)}
                open={visible}
                onOpenChange={change}
                content={visible && <ToolLibrary {...options} key={userId} userId={userId} scope={lastScope} setFeed={setLastScope} type={type} activeToolIds={activeToolIds} onSelect={choose} onClear={onClear} />}
            >
                <button
                    ref={trigger}
                    type="button"
                    className="canvas-node-composer-header-action canvas-node-fixed-chip"
                    title={title}
                    aria-label={title}
                    aria-expanded={visible}
                    aria-haspopup="dialog"
                    onKeyDown={(event) => {
                        if (event.key !== "ArrowDown" && event.key !== "Escape") return;
                        event.stopPropagation();
                        event.preventDefault();
                        change(event.key === "ArrowDown");
                    }}
                >
                    <Icon aria-hidden />
                    <span className="truncate">{label}</span>
                    {count > 1 && <span className="tabular-nums">+{count - 1}</span>}
                </button>
            </CanvasToolPopover>
            {count > 0 && onClear && (
                <button
                    type="button"
                    title={clearLabel}
                    aria-label={clearLabel}
                    className="canvas-node-composer-header-action canvas-tool-clear"
                    onClick={() => {
                        onClear();
                        close();
                    }}
                >
                    <X aria-hidden />
                </button>
            )}
        </span>
    );
}

type ToolAction = { action: "create"; label: string; prompt: string; tag?: string; file?: File } | { action: "favorite" | "delete"; tool: ToolSummary };

async function mutateTool(userId: string, type: PickerType, input: ToolAction) {
    const session = captureUserSession();
    if (!userId || userId !== session.userId) throw new Error("账号已切换，请重新打开工具");
    if (input.action === "create") {
        let cover: string | undefined;
        if (input.file) {
            const image = await uploadImage(input.file);
            assertCurrentUserSession(session);
            const id = resourceIdFromStorageKey(image.storageKey);
            if (image.pendingRemoteUpload || !id) throw new Error(image.remoteUploadError || "封面尚未上传到云端，请重试");
            cover = resourceFileUrl(id);
        }
        const tool = await createTool({ type, label: input.label, prompt: input.prompt, tag: input.tag || undefined, cover, visibility: "private" });
        assertCurrentUserSession(session);
        if (!tool.id || tool.type !== type || tool.ownerId !== userId) throw new Error("未能确认新建工具，请刷新后重试");
        return tool;
    }
    const { tool } = input;
    if (!tool.id || tool.type !== type) throw new Error("工具已变化，请重新选择");
    if (input.action === "delete") {
        if (tool.source !== "user" || tool.ownerId !== userId) throw new Error("只能删除自己创建的工具");
        const result = await deleteTool(tool.id);
        if (!result.deleted) throw new Error("工具未删除，请刷新后重试");
    } else {
        await setToolFavorite(tool.id, !tool.favorited);
    }
    assertCurrentUserSession(session);
    return null;
}

type LibraryProps = Omit<PickerProps, "open" | "onOpenChange" | "label"> & { userId: string; setFeed: (value: ToolScope) => void };

function ToolLibrary({ userId, type, scope: feed = "public", setFeed, tag = "", activeToolIds, onSelect, onClear }: LibraryProps) {
    const { t } = useTranslation();
    const client = useQueryClient();
    const [category, setCategory] = useState(tag);
    const [input, setInput] = useState("");
    const [view, setView] = useState<"browse" | "create" | ToolSummary>("browse");
    const search = useDebouncedValue(input.trim(), 220);
    const title = t(`canvasA.toolPicker.${type}.short`);
    const tags = type === "effect" ? [] : SUB_TAB_TAGS[type];
    const searchBox = useRef<HTMLInputElement>(null);
    const addButton = useRef<HTMLButtonElement>(null);
    const previousView = useRef<typeof view | null>(null);
    const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
    const results = useInfiniteQuery({
        queryKey: ["canvas-tools", userId, type, feed, category, search],
        initialPageParam: 1,
        queryFn: ({ signal, pageParam }) => listTools({ page: pageParam, pageSize: 40, scope: feed, type, tag: category || undefined, search: search || undefined }, { signal }),
        getNextPageParam: (last, _, page) => (last.hasMore ? page + 1 : undefined),
        retry: false,
    });
    const byId = new Map<number, ToolSummary>();
    for (const page of results.data?.pages ?? []) {
        for (const tool of page.tools) byId.set(tool.id, tool);
    }
    const tools = [...byId.values()];
    const mutation = useMutation({
        mutationFn: (action: ToolAction) => mutateTool(userId, type, action),
        // 所有页签均以用户自己的列表结果回显收藏状态。
        onSuccess: () => client.invalidateQueries({ queryKey: ["canvas-tools", userId] }),
    });
    const busy = mutation.isPending;
    const transition = (target: typeof view) => {
        mutation.reset();
        setView(target);
    };
    useEffect(() => {
        const prev = previousView.current;
        previousView.current = view;
        if (view !== "browse") return;
        if (prev === "create") {
            addButton.current?.focus({ preventScroll: true });
            return;
        }
        searchBox.current?.focus({ preventScroll: true });
    }, [view]);
    const error = mutation.isError && (
        <p role="alert" className="canvas-tool-error">
            {mutation.error.message || "操作未完成，请重试"}
        </p>
    );
    const empty = search || category ? t(`canvasA.toolPicker.${type}.noMatch`) : feed === "favorites" ? `还没有收藏的${title}` : feed === "custom" ? `还没有自定义${title}` : t(`canvasA.toolPicker.${type}.empty`);

    return (
        <div
            data-canvas-no-zoom
            data-canvas-wheel-scroll
            className="canvas-node-toolbar-menu canvas-node-toolbar-menu-style"
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
                if (event.key === "Escape" && view !== "browse" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (!busy) transition("browse");
                }
                if (event.key !== "Escape" || event.defaultPrevented) event.stopPropagation();
            }}
        >
            <div className="canvas-node-toolbar-menu-stack canvas-tool-picker">
                {view === "create" ? (
                    <ToolEditor
                        title={title}
                        tags={tags}
                        defaultTag={category}
                        busy={busy}
                        onCancel={() => transition("browse")}
                        onSave={(action) =>
                            mutation.mutate(action, {
                                onSuccess: (tool) => {
                                    if (tool) {
                                        setFeed("custom");
                                        if (category && tool.tag !== category) setCategory(tool.tag || "");
                                        onSelect(tool.id, tool.label);
                                    }
                                },
                            })
                        }
                    />
                ) : view !== "browse" ? (
                    <div className="canvas-tool-review">
                        <strong>删除「{view.label}」？</strong>
                        <p>删除后无法恢复。其他草稿中引用此工具的位置需要重新选择。</p>
                        <div className="canvas-tool-actions">
                            <button type="button" autoFocus disabled={busy} onClick={() => transition("browse")}>
                                {t("common.cancel")}
                            </button>
                            <button
                                type="button"
                                className="canvas-tool-danger"
                                disabled={busy}
                                onClick={() =>
                                    mutation.mutate(
                                        { action: "delete", tool: view },
                                        {
                                            onSuccess: () => {
                                                if (activeToolIds.includes(view.id)) onClear?.(view.id);
                                                transition("browse");
                                            },
                                        },
                                    )
                                }
                            >
                                {busy ? "正在删除…" : "确认删除"}
                            </button>
                        </div>
                    </div>
                ) : (
                    <>
                        <div className="canvas-tool-heading">
                            <div className="canvas-tool-feeds" role="group" aria-label="工具来源">
                                {FEED_TABS.map((item) => (
                                    <button key={item.id} type="button" aria-pressed={feed === item.id} onClick={() => setFeed(item.id)}>
                                        {item.label}
                                    </button>
                                ))}
                            </div>
                            <div className="canvas-tool-search">
                                <Search aria-hidden />
                                <input
                                    ref={searchBox}
                                    aria-label={t(`canvasA.toolPicker.${type}.search`)}
                                    value={input}
                                    placeholder={type === "effect" ? t("canvasA.toolPicker.effect.search") : t("canvasA.toolPicker.searchPlaceholder")}
                                    onChange={(event) => setInput(event.target.value)}
                                />
                                {input && (
                                    <button
                                        type="button"
                                        aria-label={t("canvasA.toolPicker.clearSearch")}
                                        onClick={() => {
                                            setInput("");
                                            searchBox.current?.focus();
                                        }}
                                    >
                                        <X aria-hidden />
                                    </button>
                                )}
                            </div>
                            <button ref={addButton} type="button" disabled={busy} className="canvas-tool-add" title={`新建${title}`} aria-label={`新建${title}`} onClick={() => transition("create")}>
                                <Plus aria-hidden />
                            </button>
                        </div>
                        {!!tags.length && (
                            <div className="canvas-tool-tags" role="group" aria-label={`${title}分类`}>
                                {[{ id: "", label: t("canvasA.toolPicker.all") }, ...tags].map((item) => (
                                    <button type="button" key={item.id} aria-pressed={category === item.id} onClick={() => setCategory(item.id)}>
                                        {item.label}
                                    </button>
                                ))}
                            </div>
                        )}
                        {results.isPending ? (
                            <div className="canvas-tool-state" role="status">
                                正在加载{title}…
                            </div>
                        ) : results.isError && !results.data ? (
                            <div className="canvas-tool-state" role="alert">
                                {t(`canvasA.toolPicker.${type}.loadFailed`)}
                                <button type="button" onClick={() => void results.refetch()}>
                                    {t("common.retry")}
                                </button>
                            </div>
                        ) : !tools.length ? (
                            <div className="canvas-tool-state" role="status">
                                {empty}
                                {!search && !category && (feed === "custom" || (type === "effect" && feed === "public")) && (
                                    <button type="button" onClick={() => transition("create")} disabled={busy}>
                                        <Plus aria-hidden /> 新建自定义{title}
                                    </button>
                                )}
                            </div>
                        ) : (
                            <div key={`${feed}/${category}/${search}`} className="canvas-tool-scroll thin-scrollbar" data-canvas-wheel-scroll>
                                <ul className="canvas-tool-grid" aria-label={t(`canvasA.toolPicker.${type}.list`)}>
                                    {tools.map((tool) => (
                                        <li key={tool.id}>
                                            <ToolChoice type={type} tool={tool} selected={activeToolIds.includes(tool.id)} reduceMotion={reduceMotion} onSelect={onSelect} />
                                            <button
                                                type="button"
                                                disabled={busy}
                                                className="canvas-tool-star"
                                                aria-pressed={tool.favorited}
                                                aria-label={`${tool.favorited ? "取消收藏" : "收藏"}${tool.label}`}
                                                title={tool.favorited ? "取消收藏" : "收藏"}
                                                onClick={() => mutation.mutate({ action: "favorite", tool })}
                                            >
                                                <Star aria-hidden fill={tool.favorited ? "currentColor" : "none"} />
                                            </button>
                                            {tool.source === "user" && tool.ownerId === userId && (
                                                <button type="button" className="canvas-tool-delete" aria-label={`删除${tool.label}`} title="删除" disabled={busy} onClick={() => transition(tool)}>
                                                    <Trash2 aria-hidden />
                                                </button>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                                {results.hasNextPage && (
                                    <button type="button" className="canvas-tool-more" disabled={results.isFetchingNextPage} onClick={() => void results.fetchNextPage()}>
                                        {results.isFetchNextPageError ? t("common.retry") : t("canvasA.toolPicker.loadMore")}
                                    </button>
                                )}
                            </div>
                        )}
                    </>
                )}
                {error}
            </div>
        </div>
    );
}

function ToolEditor({
    title,
    tags,
    defaultTag,
    busy,
    onCancel,
    onSave,
}: {
    title: string;
    tags: ReadonlyArray<{ id: string; label: string }>;
    defaultTag: string;
    busy: boolean;
    onCancel: () => void;
    onSave: (action: Extract<ToolAction, { action: "create" }>) => void;
}) {
    const { t } = useTranslation();
    const [name, setName] = useState("");
    const [selectedTag, setSelectedTag] = useState(defaultTag);
    const [prompt, setPrompt] = useState("");
    const [file, setFile] = useState<File>();
    const fileInput = useRef<HTMLInputElement>(null);
    return (
        <form
            className="canvas-tool-editor"
            onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (busy || !name.trim() || !prompt.trim()) return;
                onSave({ action: "create", label: name.trim(), prompt: prompt.trim(), tag: selectedTag || undefined, file });
            }}
        >
            <div className="canvas-tool-actions">
                <button type="button" onClick={onCancel} disabled={busy}>
                    <ArrowLeft aria-hidden /> 返回
                </button>
                <strong>新建自定义{title}</strong>
            </div>
            <label>
                名称
                <input required autoFocus value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
            </label>
            {tags.length > 0 && (
                <label>
                    分类
                    <select value={selectedTag} disabled={busy} onChange={(event) => setSelectedTag(event.target.value)}>
                        <option value="">{t("canvasA.toolPicker.all")}</option>
                        {tags.map((item) => (
                            <option key={item.id} value={item.id}>
                                {item.label}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            <label>
                提示词
                <textarea required rows={4} value={prompt} disabled={busy} data-canvas-wheel-scroll onChange={(event) => setPrompt(event.target.value)} />
            </label>
            <div className="canvas-tool-actions">
                <input
                    hidden
                    type="file"
                    ref={fileInput}
                    accept="image/*"
                    onChange={(event) => {
                        const image = event.target.files?.[0];
                        if (image) setFile(image);
                        event.target.value = "";
                    }}
                />
                <button type="button" className="canvas-tool-cover" onClick={() => fileInput.current?.click()} disabled={busy}>
                    <ImagePlus aria-hidden />
                    <span className="truncate">{file?.name || "上传封面（可选）"}</span>
                </button>
                {file && (
                    <button type="button" disabled={busy} aria-label="移除封面" onClick={() => setFile(undefined)}>
                        <X aria-hidden />
                    </button>
                )}
                <button type="submit" className="canvas-tool-primary" disabled={busy || !name.trim() || !prompt.trim()}>
                    {busy ? "正在保存…" : t("common.save")}
                </button>
            </div>
        </form>
    );
}

function ToolChoice({ type, tool, selected, reduceMotion, onSelect }: Pick<PickerProps, "type" | "onSelect"> & { tool: ToolSummary; selected: boolean; reduceMotion: boolean }) {
    const Icon = icons[type];
    const [preview, setPreview] = useState(false);
    const [badImage, setBadImage] = useState(false);
    const [badVideo, setBadVideo] = useState(false);
    const cover = toAbsoluteUrl(tool.cover);
    const video = type !== "style" && toAbsoluteUrl(tool.mediaUrl);
    return (
        <button
            type="button"
            className="canvas-tool-choice"
            aria-pressed={selected}
            title={tool.desc || tool.label}
            onClick={() => onSelect(tool.id, tool.label)}
            onPointerEnter={(event) => setPreview(event.pointerType === "mouse")}
            onPointerLeave={() => setPreview(false)}
            onFocus={(event) => setPreview(event.currentTarget.matches(":focus-visible"))}
            onBlur={() => setPreview(false)}
        >
            <span className="canvas-tool-preview">
                {cover && !badImage ? <img src={cover} loading="lazy" decoding="async" alt="" onError={() => setBadImage(true)} /> : <Icon aria-hidden />}
                {video && !reduceMotion && preview && !badVideo && <video src={video} poster={cover || undefined} playsInline autoPlay loop muted aria-hidden onError={() => setBadVideo(true)} />}
            </span>
            <span className="truncate">{tool.label}</span>
        </button>
    );
}
