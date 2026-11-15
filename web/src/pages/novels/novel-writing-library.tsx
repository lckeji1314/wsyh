import { useEffect, useRef, useState } from "react";
import { App, Button, Input, InputNumber, Select, Tag } from "antd";
import { Bookmark, Pencil, Plus, Save, Search, Star, Trash2 } from "lucide-react";
import localforage from "localforage";

import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { scopedStorageKey } from "@/lib/user-scope";
import { useUserStore } from "@/stores/use-user-store";
import type { NovelWritingOperation } from "@/services/api/novel";
import { defaultWritingOperation, writingModeLabels, writingOperationLabels } from "./novel-writing-assistant";

export type NovelWritingMethod = {
    kind: Exclude<NovelWritingOperation["kind"], "complete">;
    applicationMode: Exclude<NovelWritingOperation["applicationMode"], "insert">;
    maxOutputTokens: number;
};
export type NovelWritingPreset = { title: string; instruction: string; method?: NovelWritingMethod };
type LibraryEntry = {
    id: string;
    kind: "snippet" | "preset";
    title: string;
    content: string;
    updatedAt: number;
    tags: string[];
    favorite: boolean;
    // null marks damaged settings; only a missing method means instruction-only.
    method?: NovelWritingMethod | null;
};
type NovelWritingLibraryProps = {
    selectionText: string;
    instructionText?: string;
    currentMethod?: NovelWritingMethod;
    onInsert: (text: string) => boolean;
    onReference: (snippet: { id: string; title: string; content: string }) => boolean;
    onPreset: (preset: NovelWritingPreset) => boolean;
    onPendingChange: (pending: boolean) => void;
    disabled?: boolean;
};

const libraryStore = localforage.createInstance({ name: "yingce", storeName: "novel_writing_library", driver: localforage.INDEXEDDB });
const methodKinds = Object.keys(writingOperationLabels).filter((kind) => kind !== "complete") as NovelWritingMethod["kind"][];
const proseModes: NovelWritingMethod["applicationMode"][] = ["replace_chapter", "replace_selection", "append"];
const normalizeTags = (tags: string[]) => [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];

function readMethod(value: unknown): NovelWritingMethod | null {
    if (!value || typeof value !== "object") return null;
    const method = value as Record<string, unknown>;
    if (!methodKinds.includes(method.kind as NovelWritingMethod["kind"]) || !Number.isInteger(method.maxOutputTokens) || (Number(method.maxOutputTokens) !== 0 && Number(method.maxOutputTokens) < 64) || Number(method.maxOutputTokens) > 1000000)
        return null;
    if (method.kind === "summarize" ? method.applicationMode !== "summary" : !proseModes.includes(method.applicationMode as NovelWritingMethod["applicationMode"])) return null;
    return { kind: method.kind as NovelWritingMethod["kind"], applicationMode: method.applicationMode as NovelWritingMethod["applicationMode"], maxOutputTokens: method.maxOutputTokens as number };
}

function readEntry(value: unknown): LibraryEntry | null {
    if (!value || typeof value !== "object") return null;
    const entry = value as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id || (entry.kind !== "snippet" && entry.kind !== "preset") || typeof entry.title !== "string" || typeof entry.content !== "string" || typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt))
        return null;
    return {
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        content: entry.content,
        updatedAt: entry.updatedAt,
        tags: normalizeTags(Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === "string") : []),
        favorite: entry.favorite === true,
        ...(entry.kind === "preset" && Object.hasOwn(entry, "method") ? { method: readMethod(entry.method) } : {}),
    };
}

export function NovelWritingLibrary(props: NovelWritingLibraryProps) {
    const userId = useUserStore((state) => state.user?.id);
    // Remount on account changes, including an open drawer or an outstanding local write.
    return userId ? <WritingLibrary key={userId} userId={userId} {...props} /> : null;
}

function WritingLibrary({ userId, selectionText, instructionText = "", currentMethod, onInsert, onReference, onPreset, onPendingChange, disabled }: NovelWritingLibraryProps & { userId: string }) {
    const { message, modal } = App.useApp();
    const [open, setOpen] = useState(false);
    const [kind, setKind] = useState<LibraryEntry["kind"]>("snippet");
    const [entries, setEntries] = useState<LibraryEntry[]>([]);
    const [selectedId, setSelectedId] = useState<string>();
    const [editing, setEditing] = useState<LibraryEntry | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(false);
    const [search, setSearch] = useState("");
    const [tagFilter, setTagFilter] = useState<string>();
    const [favoritesOnly, setFavoritesOnly] = useState(false);
    const [sort, setSort] = useState<"recent" | "favorites" | "name">("recent");
    const mounted = useRef(true);
    const pending = useRef(false);
    const confirming = useRef(false);
    const sequence = useRef(0);
    const editingBaseline = useRef("");
    const categoryEntries = entries.filter((entry) => entry.kind === kind);
    const tagOptions = [...new Set(categoryEntries.flatMap((entry) => entry.tags))].sort((left, right) => left.localeCompare(right, "zh-CN"));
    const keywords = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const visible = categoryEntries
        .filter((entry) => {
            const text = `${entry.title}\n${entry.content}\n${entry.tags.join(" ")}`.toLocaleLowerCase();
            return (!favoritesOnly || entry.favorite) && (!tagFilter || entry.tags.includes(tagFilter)) && keywords.every((word) => text.includes(word));
        })
        .sort((left, right) => {
            if (sort === "favorites" && left.favorite !== right.favorite) return Number(right.favorite) - Number(left.favorite);
            if (sort === "name") return left.title.localeCompare(right.title, "zh-CN") || right.updatedAt - left.updatedAt;
            return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id);
        });
    const selected = visible.find((entry) => entry.id === selectedId) ?? visible[0];
    const filtered = Boolean(search.trim() || tagFilter || favoritesOnly);
    const editingDirty = Boolean(editing && (editing.updatedAt ? JSON.stringify(editing) !== editingBaseline.current : editing.title.trim() || editing.content.trim() || editing.tags.length || editing.favorite || editing.method));
    const active = () => mounted.current && useUserStore.getState().user?.id === userId;
    const keyFor = (id: string) => scopedStorageKey(id, userId);

    useEffect(() => {
        onPendingChange(busy || editingDirty);
    }, [busy, editingDirty, onPendingChange]);
    useEffect(() => () => onPendingChange(false), [onPendingChange]);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            sequence.current += 1;
        };
    }, []);
    useEffect(() => {
        if (!open) return;
        const request = ++sequence.current;
        setLoading(true);
        setError(null);
        const records: LibraryEntry[] = [];
        void libraryStore
            .iterate<unknown, void>((value, key) => {
                const entry = readEntry(value);
                if (entry && key === scopedStorageKey(entry.id, userId)) records.push(entry);
            })
            .then(() => {
                if (mounted.current && sequence.current === request) setEntries(records);
            })
            .catch((cause) => {
                if (mounted.current && sequence.current === request) setError(cause instanceof Error ? cause.message : "无法读取本机片段库。");
            })
            .finally(() => {
                if (mounted.current && sequence.current === request) setLoading(false);
            });
        return () => {
            sequence.current += 1;
        };
    }, [open, userId]);

    const startNew = (fromSelection = false) => {
        setError(null);
        setEditing({
            id: crypto.randomUUID(),
            kind,
            title: "",
            content: kind === "snippet" && fromSelection ? selectionText : kind === "preset" ? instructionText : "",
            updatedAt: 0,
            tags: [],
            favorite: false,
            ...(kind === "preset" && currentMethod ? { method: readMethod(currentMethod) } : {}),
        });
    };
    const save = async () => {
        if (!editing || pending.current || !active()) return;
        const limit = editing.kind === "preset" ? 4000 : 20000;
        if (!editing.title.trim() || !editing.content.trim()) {
            setError("请填写名称和内容。");
            return;
        }
        if (Array.from(editing.title.trim()).length > 80) {
            setError("名称不能超过 80 字。");
            return;
        }
        const tags = normalizeTags(editing.tags);
        if (tags.length > 8 || tags.some((tag) => Array.from(tag).length > 20)) {
            setError("最多添加 8 个用途标签，每个标签不超过 20 字。");
            return;
        }
        if (editing.kind === "preset" && Object.hasOwn(editing, "method") && !readMethod(editing.method)) {
            setError("请重新选择写作方法，并填写有效的整数输出上限；留空跟随模型。");
            return;
        }
        if (Array.from(editing.content).length > limit) {
            setError(`内容不能超过 ${limit.toLocaleString()} 字。`);
            return;
        }
        if (!editing.updatedAt && entries.length >= 200) {
            setError("片段和预设合计最多保存 200 条，请先整理已有条目。");
            return;
        }
        pending.current = true;
        setBusy(true);
        setError(null);
        try {
            const existing = await libraryStore.getItem<LibraryEntry>(keyFor(editing.id));
            if (!active()) return;
            if ((editing.updatedAt && existing?.updatedAt !== editing.updatedAt) || (!editing.updatedAt && existing)) throw new Error("该条目已在其他窗口修改，请重新打开片段库后编辑。");
            const entry: LibraryEntry = {
                id: editing.id,
                kind: editing.kind,
                title: editing.title.trim(),
                content: editing.content,
                tags,
                favorite: editing.favorite,
                updatedAt: Math.max(Date.now(), editing.updatedAt + 1),
                ...(editing.kind === "preset" && editing.method ? { method: readMethod(editing.method) } : {}),
            };
            await libraryStore.setItem(keyFor(entry.id), entry);
            if (!active()) return;
            setEntries((current) => [entry, ...current.filter((item) => item.id !== entry.id)]);
            setSelectedId(entry.id);
            setSearch("");
            setTagFilter(undefined);
            setFavoritesOnly(false);
            setEditing(null);
            message.success("已保存在此浏览器");
        } catch (cause) {
            if (active()) setError(cause instanceof Error ? cause.message : "本机保存失败，请重试。");
        } finally {
            pending.current = false;
            if (active()) setBusy(false);
        }
    };
    const toggleFavorite = async (entry: LibraryEntry) => {
        if (pending.current || !active()) return;
        pending.current = true;
        setBusy(true);
        setError(null);
        try {
            const existing = readEntry(await libraryStore.getItem(keyFor(entry.id)));
            if (!active()) return;
            if (!existing || existing.updatedAt !== entry.updatedAt) throw new Error("该条目已在其他窗口修改，请重新打开片段库后重试。");
            const next = { ...existing, favorite: !entry.favorite, updatedAt: Math.max(Date.now(), entry.updatedAt + 1) };
            await libraryStore.setItem(keyFor(entry.id), next);
            if (active()) setEntries((current) => current.map((item) => (item.id === entry.id ? next : item)));
        } catch (cause) {
            if (active()) setError(cause instanceof Error ? cause.message : "收藏保存失败，请重试。");
        } finally {
            pending.current = false;
            if (active()) setBusy(false);
        }
    };
    const remove = async (entry: LibraryEntry) => {
        if (pending.current || !active()) return;
        const confirmed = await modal.confirm({ title: `删除“${entry.title}”？`, content: "此浏览器保存的该条目将被删除。", okText: "删除", cancelText: "取消", okButtonProps: { danger: true } });
        if (!confirmed || !active() || pending.current) return;
        pending.current = true;
        setBusy(true);
        setError(null);
        try {
            const existing = readEntry(await libraryStore.getItem(keyFor(entry.id)));
            if (!active()) return;
            if (!existing || existing.updatedAt !== entry.updatedAt) throw new Error("该条目已在其他窗口修改，请重新打开片段库后重试。");
            await libraryStore.removeItem(keyFor(entry.id));
            if (active()) setEntries((current) => current.filter((item) => item.id !== entry.id));
        } catch (cause) {
            if (active()) setError(cause instanceof Error ? cause.message : "删除失败，请重试。");
        } finally {
            pending.current = false;
            if (active()) setBusy(false);
        }
    };
    const endEditing = async (closeDrawer: boolean) => {
        if (pending.current || confirming.current || !active()) return;
        if (editingDirty) {
            confirming.current = true;
            let confirmed: boolean;
            try {
                confirmed = await modal.confirm({ title: "放弃未保存的条目？", okText: closeDrawer ? "放弃并关闭" : "放弃编辑", cancelText: "继续编辑" });
            } finally {
                confirming.current = false;
            }
            if (!confirmed || !active() || pending.current) return;
        }
        setEditing(null);
        setError(null);
        if (closeDrawer) setOpen(false);
    };

    return (
        <>
            <Button icon={<Bookmark className="size-4" />} disabled={disabled} onClick={() => setOpen(true)}>
                片段与预设
            </Button>
            <AppDrawer title="片段与预设" open={open} onClose={() => void endEditing(true)} size={480} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}>
                <div className="flex min-w-0 flex-col gap-4">
                    <p className="text-body text-muted-foreground">仅保存在此浏览器，按账号隔离。</p>
                    {error ? (
                        <Callout tone="error" role="alert">
                            {error}
                        </Callout>
                    ) : null}
                    {editing ? (
                        <>
                            <h3 className="text-body font-medium">
                                {editing.updatedAt ? "编辑" : "新增"}
                                {editing.kind === "snippet" ? "片段" : "预设"}
                            </h3>
                            <label className="flex flex-col gap-2 text-body">
                                名称
                                <Input aria-label="条目名称" value={editing.title} maxLength={80} disabled={busy} onChange={(event) => setEditing({ ...editing, title: event.target.value })} />
                            </label>
                            <label className="flex min-w-0 flex-col gap-2 text-body">
                                用途标签
                                <Select
                                    aria-label="用途标签"
                                    mode="tags"
                                    maxCount={8}
                                    value={editing.tags}
                                    disabled={busy}
                                    options={tagOptions.map((tag) => ({ value: tag, label: tag }))}
                                    onChange={(tags: string[]) => setEditing({ ...editing, tags })}
                                    placeholder="输入标签后按回车，如人物、对话"
                                />
                            </label>
                            {editing.kind === "preset" ? (
                                <>
                                    <label className="flex min-w-0 flex-col gap-2 text-body">
                                        写作方法
                                        <Select
                                            aria-label="预设写作方法"
                                            value={editing.method === null ? "invalid" : (editing.method?.kind ?? "instruction")}
                                            disabled={busy}
                                            options={[
                                                ...(editing.method === null ? [{ value: "invalid", label: "方法设置无效，请重新选择", disabled: true }] : []),
                                                { value: "instruction", label: "仅填写作要求" },
                                                ...methodKinds.map((value) => ({ value, label: writingOperationLabels[value] })),
                                            ]}
                                            onChange={(value: NovelWritingMethod["kind"] | "instruction" | "invalid") => {
                                                if (value === "invalid") return;
                                                const { method: previous, ...entry } = editing;
                                                if (value === "instruction") setEditing(entry);
                                                else {
                                                    const defaults = defaultWritingOperation(value);
                                                    setEditing({
                                                        ...entry,
                                                        method: {
                                                            kind: value,
                                                            applicationMode: value === "summarize" ? "summary" : previous && proseModes.includes(previous.applicationMode) ? previous.applicationMode : "replace_chapter",
                                                            maxOutputTokens: previous?.maxOutputTokens ?? defaults.maxOutputTokens ?? 0,
                                                        },
                                                    });
                                                }
                                            }}
                                        />
                                    </label>
                                    {editing.method ? (
                                        <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
                                            <label className="flex min-w-0 flex-col gap-2 text-body">
                                                采用方式
                                                <Select
                                                    aria-label="预设采用方式"
                                                    disabled={busy || editing.method.kind === "summarize"}
                                                    value={editing.method.applicationMode}
                                                    options={(editing.method.kind === "summarize" ? ["summary" as const] : proseModes).map((value) => ({ value, label: writingModeLabels[value] }))}
                                                    onChange={(applicationMode: NovelWritingMethod["applicationMode"]) => setEditing({ ...editing, method: { ...editing.method!, applicationMode } })}
                                                />
                                            </label>
                                            <label className="flex min-w-0 flex-col gap-2 text-body">
                                                输出上限（Token）
                                                <InputNumber
                                                    aria-label="预设输出 Token 上限"
                                                    style={{ width: "100%" }}
                                                    min={64}
                                                    max={1000000}
                                                    precision={0}
                                                    disabled={busy}
                                                    value={editing.method.maxOutputTokens || null}
                                                    placeholder="跟随模型最大输出"
                                                    onChange={(value) => setEditing({ ...editing, method: { ...editing.method!, maxOutputTokens: value ?? 0 } })}
                                                />
                                            </label>
                                        </div>
                                    ) : null}
                                </>
                            ) : null}
                            <label className="flex flex-col gap-2 text-body">
                                {editing.kind === "snippet" ? "片段内容" : "写作指令"}
                                <Input.TextArea
                                    aria-label={editing.kind === "snippet" ? "片段内容" : "写作指令"}
                                    value={editing.content}
                                    rows={8}
                                    disabled={busy}
                                    maxLength={editing.kind === "snippet" ? 40000 : 8000}
                                    onChange={(event) => setEditing({ ...editing, content: event.target.value })}
                                />
                            </label>
                            {editing.kind === "preset" ? <p className="text-body text-muted-foreground">使用时填入写作助手，可继续修改后生成。选区按当前正文重新选择。</p> : null}
                            <div className="flex flex-wrap justify-end gap-2">
                                <Button disabled={busy} onClick={() => void endEditing(false)}>
                                    取消
                                </Button>
                                <Button type="primary" icon={<Save className="size-4" />} loading={busy} onClick={() => void save()}>
                                    保存{editing.kind === "snippet" ? "片段" : "预设"}
                                </Button>
                            </div>
                        </>
                    ) : (
                        <>
                            <SegmentedControl
                                ariaLabel="资料类型"
                                value={kind}
                                onChange={(value) => {
                                    setKind(value);
                                    setSelectedId(undefined);
                                    setTagFilter(undefined);
                                }}
                                options={[
                                    { value: "snippet", label: "片段" },
                                    { value: "preset", label: "写作预设" },
                                ]}
                                block
                            />
                            <label className="flex min-w-0 flex-col gap-2 text-body">
                                检索资料
                                <Input aria-label="检索片段与预设" prefix={<Search className="size-4" />} allowClear value={search} disabled={busy || loading} onChange={(event) => setSearch(event.target.value)} placeholder="搜索名称、内容或标签" />
                            </label>
                            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                                <label className="flex min-w-0 flex-col gap-2 text-body">
                                    用途
                                    <Select
                                        aria-label="按用途筛选"
                                        allowClear
                                        showSearch
                                        optionFilterProp="label"
                                        value={tagFilter}
                                        disabled={busy || loading}
                                        placeholder="全部用途"
                                        options={tagOptions.map((tag) => ({ value: tag, label: tag }))}
                                        onChange={setTagFilter}
                                    />
                                </label>
                                <label className="flex min-w-0 flex-col gap-2 text-body">
                                    排序
                                    <Select
                                        aria-label="资料排序"
                                        value={sort}
                                        disabled={busy || loading}
                                        onChange={setSort}
                                        options={[
                                            { value: "recent", label: "最近更新" },
                                            { value: "favorites", label: "收藏优先" },
                                            { value: "name", label: "名称" },
                                        ]}
                                    />
                                </label>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <Button
                                    aria-pressed={favoritesOnly}
                                    data-active={favoritesOnly}
                                    icon={<Star className="size-4" fill={favoritesOnly ? "currentColor" : "none"} />}
                                    disabled={busy || loading}
                                    onClick={() => setFavoritesOnly((value) => !value)}
                                >
                                    仅看收藏
                                </Button>
                                <Button icon={<Plus className="size-4" />} disabled={busy || loading} onClick={() => startNew()}>
                                    新增{kind === "snippet" ? "片段" : "预设"}
                                </Button>
                                {kind === "snippet" ? (
                                    <Button disabled={!selectionText.trim() || busy || loading} onClick={() => startNew(true)}>
                                        保存当前选区
                                    </Button>
                                ) : null}
                            </div>
                            <Select
                                aria-label={kind === "snippet" ? "选择片段" : "选择预设"}
                                value={selected?.id}
                                onChange={setSelectedId}
                                loading={loading}
                                disabled={busy}
                                placeholder={loading ? "正在读取…" : "选择条目"}
                                options={visible.map((entry) => ({ value: entry.id, label: `${entry.favorite ? "已收藏 · " : ""}${entry.title}` }))}
                            />
                            {selected && !loading ? (
                                <>
                                    {selected.tags.length ? (
                                        <div className="flex flex-wrap gap-2" aria-label="条目用途标签">
                                            {selected.tags.map((tag) => (
                                                <Tag key={tag} className="m-0 max-w-full whitespace-normal break-words">
                                                    {tag}
                                                </Tag>
                                            ))}
                                        </div>
                                    ) : null}
                                    {selected.kind === "preset" ? (
                                        selected.method === null ? (
                                            <Callout tone="error" role="alert">
                                                此预设的方法设置无效，请编辑后重新选择写作方法。
                                            </Callout>
                                        ) : (
                                            <p className="text-body text-muted-foreground">
                                                {selected.method
                                                    ? `${writingOperationLabels[selected.method.kind]} · ${writingModeLabels[selected.method.applicationMode]} · ${selected.method.maxOutputTokens ? `最多 ${selected.method.maxOutputTokens.toLocaleString()} Token` : "跟随模型最大输出"}`
                                                    : "仅填写作要求"}
                                            </p>
                                        )
                                    ) : null}
                                    <Input.TextArea aria-label="资料内容" value={selected.content} readOnly rows={8} />
                                    <div className="flex flex-wrap gap-2">
                                        <Button
                                            aria-pressed={selected.favorite}
                                            data-active={selected.favorite}
                                            icon={<Star className="size-4" fill={selected.favorite ? "currentColor" : "none"} />}
                                            disabled={busy}
                                            onClick={() => void toggleFavorite(selected)}
                                        >
                                            {selected.favorite ? "取消收藏" : "收藏"}
                                        </Button>
                                        <Button
                                            icon={<Pencil className="size-4" />}
                                            disabled={busy}
                                            onClick={() => {
                                                editingBaseline.current = JSON.stringify(selected);
                                                setEditing({ ...selected });
                                                setError(null);
                                            }}
                                        >
                                            编辑
                                        </Button>
                                        <Button danger icon={<Trash2 className="size-4" />} disabled={busy} onClick={() => void remove(selected)}>
                                            删除
                                        </Button>
                                    </div>
                                    <div className="flex flex-wrap justify-end gap-2">
                                        {kind === "snippet" ? (
                                            <>
                                                <Button
                                                    disabled={busy || disabled}
                                                    onClick={() => {
                                                        if (active() && onReference({ id: selected.id, title: selected.title, content: selected.content })) setOpen(false);
                                                    }}
                                                >
                                                    作为参考
                                                </Button>
                                                <Button
                                                    type="primary"
                                                    disabled={busy || disabled}
                                                    onClick={() => {
                                                        if (active() && onInsert(selected.content)) setOpen(false);
                                                    }}
                                                >
                                                    插入正文
                                                </Button>
                                            </>
                                        ) : (
                                            <Button
                                                type="primary"
                                                disabled={busy || disabled || selected.method === null}
                                                onClick={() => {
                                                    if (selected.method === null) return;
                                                    if (active() && onPreset({ title: selected.title, instruction: selected.content, ...(selected.method ? { method: readMethod(selected.method)! } : {}) })) setOpen(false);
                                                }}
                                            >
                                                填入写作助手
                                            </Button>
                                        )}
                                    </div>
                                </>
                            ) : !loading ? (
                                <EmptyState
                                    icon={Bookmark}
                                    title={filtered ? "没有匹配的条目" : kind === "snippet" ? "还没有片段" : "还没有写作预设"}
                                    description={filtered ? "试试其他关键词，或清除筛选查看全部条目。" : kind === "snippet" ? "保存选中的文字，之后可以插入正文或作为生成参考。" : "保存常用写作要求和方法，之后可在当前章节再次使用。"}
                                    action={
                                        filtered ? (
                                            <Button
                                                onClick={() => {
                                                    setSearch("");
                                                    setTagFilter(undefined);
                                                    setFavoritesOnly(false);
                                                }}
                                            >
                                                清除筛选
                                            </Button>
                                        ) : undefined
                                    }
                                />
                            ) : null}
                        </>
                    )}
                </div>
            </AppDrawer>
        </>
    );
}
