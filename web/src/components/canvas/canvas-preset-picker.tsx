import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Popover } from "antd";
import { skipToken, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookmarkPlus, LayoutTemplate, Search } from "lucide-react";

import { IconButton } from "@/components/ui/base/buttons";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { usePopoverAnchorAlign } from "@/hooks/use-popover-anchor-align";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { CANVAS_BUILTIN_PRESETS, type CanvasPromptPreset } from "@/lib/prompts";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, isUserSessionInvalidated } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { ApiError } from "@/services/api/request";
import { loadAssetLibraryPage, localSavedRemotePendingMessage, saveRemoteAssetsNow } from "@/services/user-data-sync";
import { flushAssetStorePersistence, useAssetStore, type TextAsset } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";
import type { CanvasGenerationMode } from "@/types/canvas";
import { splitMentionText } from "./canvas-mention-editable";
import "./canvas-preset-picker.css";

export type { CanvasPromptPreset };

type PresetContentProps = {
    mode: CanvasGenerationMode;
    skillReferences?: CanvasResourceReference[];
    references?: CanvasResourceReference[];
    currentPrompt?: string;
    onSelect: (preset: CanvasPromptPreset) => void;
};

type PresetTab = "recommended" | "mine";
const presetTabs = [
    { value: "recommended", label: "推荐" },
    { value: "mine", label: "我的" },
] satisfies { value: PresetTab; label: string }[];

// 素材库只存明文。保留可读的引用分工，避免在另一张画布误绑同序号素材。
function asTemplateText(value: string, references: CanvasResourceReference[] = []) {
    return splitMentionText(value, references)
        .map((part) => (part.type === "mention" ? "【" + part.reference.label + "】" : part.text))
        .join("")
        .replace(/@\[(?:tool|skill|node|asset|attachment):[^\]]+\]/gu, "【待替换引用】")
        .replace(/@((?:图片|视频|音频|文本|角色|绘图)\d+)/gu, "【$1】");
}

function PresetRows({ items, onSelect }: { items: CanvasPromptPreset[]; onSelect: PresetContentProps["onSelect"] }) {
    return items.map((preset) => (
        <button key={preset.id} type="button" className="canvas-preset-picker-option" onClick={() => onSelect(preset)}>
            <span className="canvas-preset-picker-name">
                <span className="truncate">{preset.name}</span>
                {preset.source === "skill" && <span className="canvas-preset-picker-skill">技能</span>}
            </span>
            <span className="canvas-preset-picker-description">{preset.description}</span>
        </button>
    ));
}

// 同一账号在不同节点、画布之间共用待同步的 ID。正文只从当前账号素材库读取，退出后跟随查询缓存清空。
const pendingPresetsKey = (userId: string) => ["canvas-pending-presets", userId] as const;

function PersonalPresets({ userId, query, mode, onSelect }: Pick<PresetContentProps, "mode" | "onSelect"> & { userId: string; query: string }) {
    const queryClient = useQueryClient();
    const { data: localIds } = useQuery<string[]>({ queryKey: pendingPresetsKey(userId), queryFn: skipToken, gcTime: Infinity });
    const search = useDebouncedValue(query.trim(), 220);
    const result = useInfiniteQuery({
        queryKey: ["asset-library", userId, "canvas-prompt-presets", search],
        initialPageParam: 1,
        queryFn: ({ signal, pageParam }) => loadAssetLibraryPage({ page: pageParam, pageSize: 30, status: "active", kind: "text", query: search, signal }),
        getNextPageParam: (page) => (page.hasMore ? page.page + 1 : undefined),
        staleTime: 0,
        gcTime: 0,
        retry: false,
    });
    const error = result.error;
    const denied =
        isUserSessionInvalidated() ||
        getActiveUserScope() !== userId ||
        (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.code === 401 || error.code === 403 || error.reason === "unauthorized" || error.reason === "forbidden"));
    const offline = result.isPaused || result.isError;
    const local = useAssetStore((state) => (state.hydrated && !denied && (offline || localIds?.length) ? state.assets : undefined));
    useEffect(() => {
        if (!localIds?.length || !local || denied) return;
        const pending = new Set(localIds);
        for (const page of result.data?.pages || []) {
            for (const asset of page.assets) pending.delete(asset.id);
        }
        const remaining = local.filter((asset) => pending.has(asset.id) && asset.kind === "text" && asset.status !== "archived").map((asset) => asset.id);
        if (remaining.length !== localIds.length) queryClient.setQueryData<string[]>(pendingPresetsKey(userId), (ids) => (ids === localIds ? remaining : ids));
    }, [denied, local, localIds, queryClient, result.data, userId]);
    const items = useMemo(() => {
        const assets = new Map<string, TextAsset>();
        if (denied) return [];
        const term = search.toLocaleLowerCase();
        for (const asset of local || []) {
            if (asset.kind !== "text" || asset.status === "archived" || (!offline && !localIds?.includes(asset.id))) continue;
            if (term && ![asset.title, asset.data.content, ...asset.tags].some((value) => value.toLocaleLowerCase().includes(term))) continue;
            assets.set(asset.id, asset);
        }
        for (const page of result.data?.pages || []) {
            for (const asset of page.assets) {
                if (asset.kind === "text" && asset.status !== "archived") assets.set(asset.id, asset);
            }
        }
        return Array.from(assets.values(), (asset): CanvasPromptPreset => {
            const prompt = asTemplateText(asset.data.content);
            return { id: asset.id, name: asset.title, description: prompt, prompt, modes: [mode], source: "personal" };
        }).filter((preset) => preset.prompt.trim());
    }, [denied, local, localIds, mode, offline, result.data, search]);

    if (denied)
        return (
            <p className="canvas-preset-picker-status" role="alert">
                当前账号无法读取个人素材
            </p>
        );
    if (search !== query.trim() || (result.isPending && !offline && !items.length))
        return (
            <p className="canvas-preset-picker-status" role="status">
                正在读取文本素材…
            </p>
        );
    return (
        <>
            {offline && (
                <div className="canvas-preset-picker-status" role="status">
                    {items.length ? "暂时只能查看缓存的文本素材" : "暂时无法读取文本素材"}
                    <button type="button" className="canvas-preset-picker-action" disabled={result.isFetching} onClick={() => void result.refetch()}>
                        重试
                    </button>
                </div>
            )}
            {!items.length && !offline && (
                <p className="canvas-preset-picker-status" role="status">
                    {search ? "没有匹配的文本素材" : "保存当前提示词，即可在其他画布使用"}
                </p>
            )}
            <PresetRows items={items} onSelect={onSelect} />
            {result.hasNextPage && !offline && (
                <button type="button" className="canvas-preset-picker-action w-full" disabled={result.isFetching} onClick={() => void result.fetchNextPage()}>
                    {result.isFetchingNextPage ? "正在加载…" : "加载更多"}
                </button>
            )}
        </>
    );
}

function PresetMenu({ mode, skillReferences = [], references = [], currentPrompt = "", onSelect, userId, onEscape }: PresetContentProps & { userId?: string; onEscape: () => void }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [tab, setTab] = useState<PresetTab>("recommended");
    const [query, setQuery] = useState("");
    const [draft, setDraft] = useState<{ title: string; content: string; hasMentions: boolean }>();
    const [saving, setSaving] = useState(false);
    const [failure, setFailure] = useState("");
    const pendingAssetId = useRef<string | null>(null);
    const input = currentPrompt.replace(/(^|\s)\/[\p{L}\p{N}_-]*$/u, "$1").trim();
    const presets = useMemo(() => {
        const skills = skillReferences.flatMap((reference): CanvasPromptPreset[] => {
            if (!reference.skill) return [];
            return [
                {
                    id: "skill:" + reference.skill.skillId,
                    name: reference.skill.skillName,
                    description: reference.skill.description || reference.skill.instruction || "已加入技能",
                    prompt: "@" + reference.skill.skillName + " ",
                    modes: ["text", "image", "video", "audio"],
                    source: "skill",
                },
            ];
        });
        const normalized = query.trim().toLowerCase();
        return [...CANVAS_BUILTIN_PRESETS.filter((preset) => preset.modes.includes(mode)), ...skills].filter((preset) => !normalized || (preset.name + " " + preset.description).toLowerCase().includes(normalized));
    }, [mode, query, skillReferences]);

    const startSaving = () => {
        const content = asTemplateText(input, references);
        pendingAssetId.current = null;
        setFailure("");
        setDraft({ title: Array.from(content.split("\n")[0]).slice(0, 24).join(""), content, hasMentions: content !== input });
    };
    const save = async () => {
        const title = draft?.title.trim();
        const content = draft?.content.trim();
        if (saving || !title || !content || !userId) return;
        setSaving(true);
        setFailure("");
        try {
            const session = captureUserSession();
            if (session.scope !== userId || useUserStore.getState().user?.id !== userId) throw new Error("账号已切换，请重新选择画布");
            const store = useAssetStore.getState();
            if (!store.hydrated) throw new Error("素材库正在加载，请稍后重试");
            const data = { content: asTemplateText(content) };
            if (pendingAssetId.current && store.assets.some((item) => item.id === pendingAssetId.current)) {
                store.updateAsset(pendingAssetId.current, { title, data });
            } else {
                pendingAssetId.current = store.addAsset({ kind: "text", title, data, coverUrl: "", tags: ["提示词"], category: "other", status: "confirmed", source: "画布", metadata: { source: "manual" } });
            }
            const id = pendingAssetId.current;
            await flushAssetStorePersistence();
            assertCurrentUserSession(session);
            try {
                await saveRemoteAssetsNow();
                assertCurrentUserSession(session);
                message.success("已保存到我的文本素材");
            } catch (error) {
                assertCurrentUserSession(session);
                queryClient.setQueryData<string[]>(pendingPresetsKey(userId), (ids = []) => [...ids, id]);
                message.warning(localSavedRemotePendingMessage("提示词已保存到本机", error));
            }
            for (const prefix of ["asset-library", "asset-picker", "canvas-workspace-assets"]) void queryClient.invalidateQueries({ queryKey: [prefix, userId] });
            setDraft(undefined);
            setQuery("");
            setTab("mine");
        } catch (error) {
            setFailure(error instanceof Error ? error.message : "保存失败，请重试");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div
            className="canvas-preset-picker-menu"
            role="dialog"
            aria-label="提示词模板"
            data-canvas-no-zoom
            data-canvas-no-drag
            data-canvas-wheel-scroll
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (draft) {
                    if (!saving) setDraft(undefined);
                } else onEscape();
            }}
        >
            {draft ? (
                <form
                    className="canvas-preset-picker-form"
                    onSubmit={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void save();
                    }}
                >
                    <header>
                        <IconButton icon={ArrowLeft} aria-label="返回模板列表" size="sm" disabled={saving} onClick={() => setDraft(undefined)} />
                        <strong>保存到我的文本素材</strong>
                    </header>
                    <label>
                        名称
                        <input autoFocus value={draft.title} disabled={saving} maxLength={80} onFocus={(event) => event.target.select()} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
                    </label>
                    <label>
                        提示词
                        <textarea rows={5} className="thin-scrollbar" value={draft.content} disabled={saving} onChange={(event) => setDraft({ ...draft, content: event.target.value })} />
                    </label>
                    {draft.hasMentions && <p>引用已转为占位文字，套用后可重新指定素材。</p>}
                    {failure && <p role="alert">{failure}</p>}
                    <Button type="primary" htmlType="submit" loading={saving} disabled={!draft.title.trim() || !draft.content.trim()}>
                        保存
                    </Button>
                </form>
            ) : (
                <>
                    {userId && (
                        <div className="canvas-preset-picker-bar">
                            <SegmentedControl<PresetTab>
                                size="sm"
                                ariaLabel="模板来源"
                                options={presetTabs}
                                value={tab}
                                onChange={(next) => {
                                    setTab(next);
                                    setQuery("");
                                }}
                            />
                            <button type="button" className="canvas-preset-picker-action" disabled={!input} onClick={startSaving} title={input ? "保存当前提示词为文本素材" : "请先填写提示词"}>
                                <BookmarkPlus aria-hidden className="size-3.5" />
                                保存当前
                            </button>
                        </div>
                    )}
                    <Input
                        className="canvas-preset-picker-search"
                        variant="borderless"
                        autoFocus
                        allowClear
                        size="small"
                        prefix={<Search className="size-3.5" aria-hidden />}
                        placeholder={tab === "mine" ? "搜索文本素材" : "搜索预设或已加入技能"}
                        aria-label={tab === "mine" ? "搜索文本素材" : "搜索预设或已加入技能"}
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                    />
                    <div className="canvas-preset-picker-results thin-scrollbar" data-canvas-wheel-scroll>
                        {tab === "mine" && userId ? (
                            <PersonalPresets mode={mode} userId={userId} query={query} onSelect={onSelect} />
                        ) : presets.length ? (
                            <PresetRows items={presets} onSelect={onSelect} />
                        ) : (
                            <p className="canvas-preset-picker-status" role="status">
                                没有匹配的预设或技能
                            </p>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}

export function CanvasPresetPicker({
    open,
    onOpenChange,
    onSelect,
    compact = false,
    dense = false,
    appearance = "default",
    ...content
}: PresetContentProps & {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    compact?: boolean;
    dense?: boolean;
    appearance?: "default" | "quiet";
}) {
    const userId = useUserStore((state) => (state.hydrated && state.user?.status === "active" ? state.user.id : undefined));
    const personal = !workspaceTeamId && userId && userId === getActiveUserScope() && !isUserSessionInvalidated() ? userId : undefined;
    const [internalOpen, setInternalOpen] = useState(false);
    const actualOpen = open ?? internalOpen;
    const popoverRef = usePopoverAnchorAlign(actualOpen);
    const setOpen = (next: boolean) => {
        setInternalOpen(next);
        onOpenChange?.(next);
    };
    const label = appearance === "quiet" ? "提示词模板" : "预设";
    return (
        <Popover
            ref={popoverRef}
            open={actualOpen}
            onOpenChange={setOpen}
            trigger="click"
            placement="bottomLeft"
            autoAdjustOverflow={false}
            align={{ overflow: { adjustX: false, adjustY: false, shiftX: true, shiftY: true } }}
            getPopupContainer={(trigger) => trigger.closest<HTMLElement>(".ant-modal") ?? document.body}
            arrow={false}
            destroyOnHidden
            content={
                <PresetMenu
                    key={personal}
                    {...content}
                    userId={personal}
                    onSelect={(preset) => {
                        onSelect(preset);
                        setOpen(false);
                    }}
                    onEscape={() => {
                        setOpen(false);
                        popoverRef.current?.nativeElement?.focus();
                    }}
                />
            }
            classNames={{ root: "canvas-preset-picker-popover", container: "canvas-composer-popover-surface", content: "canvas-composer-popover-content" }}
        >
            <button
                type="button"
                className={"canvas-preset-picker-trigger" + (appearance === "quiet" ? " canvas-node-composer-header-action" : "")}
                data-compact={compact || undefined}
                title={label}
                aria-label={appearance === "quiet" ? label : "打开提示词预设"}
                aria-haspopup="dialog"
                aria-expanded={actualOpen}
            >
                <LayoutTemplate className={dense ? "size-3" : "size-3.5"} aria-hidden />
                {compact ? null : <span className="canvas-preset-picker-label">{label}</span>}
            </button>
        </Popover>
    );
}
