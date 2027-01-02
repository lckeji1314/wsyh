import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { App, Button, Dropdown } from "antd";
import {
    ArrowLeft,
    Brush,
    CheckCheck,
    Clapperboard,
    FileDown,
    FileSpreadsheet,
    FileUp,
    Film,
    Inbox,
    LayoutDashboard,
    Package,
    Pause,
    Pencil,
    Play,
    RotateCcw,
    ScrollText,
    Settings,
    UsersRound,
    AudioLines,
    History,
    PanelsTopLeft,
    ListChecks,
} from "lucide-react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { dramaTextModelFor } from "@/lib/drama/model-choice";
import { dramaReviewInput } from "@/lib/drama/production-guards";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import {
    approveDramaEpisode,
    scheduleDramaShotDeletion,
    undoDramaShotDeletion,
    insertFirstDramaShot,
    type DramaEpisodeDetail,
    generateDramaSegments,
    getDramaEpisode,
    insertDramaShot,
    pauseDrama,
    reprocessDramaSegmentVideo,
    releaseDramaMedia,
    rescriptDramaEpisode,
    retryFailedDrama,
    startDrama,
    updateDramaSegment,
    updateDramaSegmentReferences,
    writeDramaSegmentPrompts,
    updateDramaShot,
    type DramaEpisodeRow,
    type DramaInboxItem,
    type DramaJob,
    type DramaModelChoice,
    type DramaRetryScope,
    type DramaSegment,
    type DramaShot,
    type DramaShotPatch,
} from "@/services/api/drama";

import { formatCount, formatDuration, sourceFormatOf, StagePips, STAGE_LABEL, STATUS_LABEL } from "./drama-shared";
import { CastPanel, SettingsPanel } from "./studio/panels";
import { InboxPanel } from "./studio/inbox-panel";
import { EpisodeDeleteModal } from "./studio/episode-delete-modal";
import { EpisodeRail } from "./studio/episode-rail";
import { EpisodeRenameModal } from "./studio/episode-rename-modal";
import { EpisodeRewriteModal, StoryboardCandidateModal, type EpisodeRewriteTarget } from "./studio/episode-rewrite-modal";
import { AddEpisodeModal, type EpisodePlacement } from "./studio/episode-source";
import { StudioOpening } from "./studio/studio-opening";
import { StudioGenesis } from "./studio/genesis";
import { SegmentDialog, type SegmentWorkspaceProps } from "./studio/segment-dialog";
import { DirectorBoard } from "./studio/director-board";
import { QueueBar } from "./studio/queue-bar";
import { ScriptView } from "./studio/script-view";
import { StudioSegmentFocus } from "./studio/segment-focus";
import { promptReady, segmentState } from "./studio/segment-parts";
import { Storyboard, type EpisodeEmpty } from "./studio/storyboard";
import { ProjectAssetAudit } from "./studio/project-asset-audit";
import { StudioInspector } from "./studio/studio-inspector";
import { PipelineBoard } from "./studio/pipeline-board";
import { QualityReview } from "./studio/quality-review";
import { BatchSettings } from "./studio/batch-settings";
import { StudioModelMenu } from "./studio/studio-model-menu";
import { dramaKeys, isTypingTarget, useDramaCast, useDramaEpisode, useDramaInvalidate, useDramaSummary, useOpenDramaCanvas } from "./studio/use-studio";
import { progressFillStyle } from "@/lib/progress-fill";
import { agentPageContextKey, dramaAgentViewLabels, type AgentPageContext } from "@/lib/agent-page-context";
import { useGlobalAgentStore } from "@/stores/use-global-agent-store";
import { ProjectOverview } from "./project-overview";
import "./drama.css";

type Tab = "board" | "script" | "final" | "voice";
type BoardLayout = "director" | "pipeline" | "grid";
type StudioView = "production" | "cast" | "inbox" | "settings";

const AssetImportModal = lazy(() => import("./studio/asset-import-modal").then((module) => ({ default: module.AssetImportModal })));
const AssetSpreadsheetImportModal = lazy(() => import("./studio/asset-spreadsheet-import-modal").then((module) => ({ default: module.AssetSpreadsheetImportModal })));
const FinalView = lazy(() => import("./studio/final-view").then((module) => ({ default: module.FinalView })));
const VoiceRoom = lazy(() => import("./studio/voice-room").then((module) => ({ default: module.VoiceRoom })));
const EpisodeHistory = lazy(() => import("./studio/episode-history").then((module) => ({ default: module.EpisodeHistory })));
const HistoryMediaModal = lazy(() => import("./studio/episode-history").then((module) => ({ default: module.HistoryMediaModal })));
const ShotArranger = lazy(() => import("./studio/shot-arranger").then((module) => ({ default: module.ShotArranger })));
const ContinuityDesk = lazy(() => import("./studio/continuity-desk").then((module) => ({ default: module.ContinuityDesk })));
const AssetPackageModal = lazy(() => import("./studio/asset-transfer").then((module) => ({ default: module.AssetPackageModal })));
const ChapterPickerModal = lazy(() => import("./studio/chapter-picker").then((module) => ({ default: module.ChapterPickerModal })));

// 提示条在单行里会截断说明，正文同时放进悬停提示。
const AWAITING_MEDIA_BANNER = {
    title: "剧本与视频提示词已就绪，还没有生成视频",
    text: "先看看剧情、镜头拆分、设定和各段视频提示词是否合适；可以改台词、动作、外观或直接改提示词，确认后再生成本集的参考图与段视频。",
};

function hasPartialMedia(episode: DramaEpisodeRow) {
    return episode.awaitingMedia && episode.stats.promptReady < episode.stats.segments;
}

export default function DramaStudioPage() {
    const { projectId = "", episodeId: routeEpisodeId = "" } = useParams();
    const navigate = useNavigate();
    const { message, modal, notification } = App.useApp();
    const [batchSettings, setBatchSettings] = useState(false);
    const [boardLayout, setBoardLayout] = useState<BoardLayout>(() => {
        const saved = localStorage.getItem("drama-board-layout");
        return saved === "grid" || saved === "pipeline" ? saved : "director";
    });
    const [searchParams, setSearchParams] = useSearchParams();
    const tab = (["board", "script", "final", "voice"].includes(searchParams.get("tab") || "") ? searchParams.get("tab") : "board") as Tab;
    const [tool, setTool] = useState<{ episodeId: string; mode: "history" | "arrange" | "continuity" | "historyMedia"; revision?: number; timelineFactIds?: string[] }>();
    const shotParam = searchParams.get("shot") || "";
    const view = (["cast", "inbox", "settings"].includes(searchParams.get("view") || "") ? searchParams.get("view") : "production") as StudioView;
    const castFocus = searchParams.get("cast") || "";
    const assetView = searchParams.get("assets") === "episodes" ? "episodes" : "library";
    const [renaming, setRenaming] = useState<DramaEpisodeRow | null>(null);
    const [rewriting, setRewriting] = useState<EpisodeRewriteTarget | null>(null);
    const [comparingEpisode, setComparingEpisode] = useState<string>();
    const [adding, setAdding] = useState(false);
    // 有值时“添加一集”弹窗插到这一集前后，否则追加到末尾。
    const [placement, setPlacement] = useState<EpisodePlacement>();
    const [deleting, setDeleting] = useState<DramaEpisodeRow | null>(null);
    const [pickingChapters, setPickingChapters] = useState(false);
    const [assetDialog, setAssetDialog] = useState<"export" | "import" | "import-spreadsheet" | null>(null);
    // 窄屏只显示一栏：集列表与制作区用分段切换（宽屏两栏并排，不受影响）。
    const [mobilePane, setMobilePane] = useState<"episodes" | "production">("production");
    const [finalRailCollapsed, setFinalRailCollapsed] = useState(false);
    const queryClient = useQueryClient();
    const invalidate = useDramaInvalidate(projectId);
    const handleAssetsChanged = useCallback(() => void invalidate(undefined, { assetsChanged: true }), [invalidate]);

    const summaryQuery = useDramaSummary(projectId);
    const summary = summaryQuery.data;
    const canvas = useOpenDramaCanvas(summary);
    const episodes = summary?.episodes || [];
    const fallbackEpisodeId = (episodes.find((episode) => episode.stage === "review") || episodes.find((episode) => episode.stage !== "done") || episodes[0])?.id || "";
    const episodeId = episodes.some((episode) => episode.id === routeEpisodeId) ? routeEpisodeId : fallbackEpisodeId;
    const isOverview = !routeEpisodeId && view === "production";
    const isFinal = !isOverview && view === "production" && tab === "final";
    const [agentLauncherHost, setAgentLauncherHost] = useState<HTMLSpanElement | null>(null);
    const episodeRow = episodes.find((episode) => episode.id === episodeId);
    const awaitingCount = summary?.workflow.awaitingMediaCount ?? 0;
    const running = summary?.production.status === "running";
    const episodeQuery = useDramaEpisode(projectId, routeEpisodeId && view === "production" ? episodeRow : undefined, Boolean(running || (summary?.jobCounts.running || 0) > 0));
    const rawDetail = episodeQuery.data?.episode.id === episodeId ? episodeQuery.data : undefined;
    const detail = useMemo(() => {
        if (!rawDetail?.shots.some((shot) => shot.deleteAfter)) return rawDetail;
        const shots = rawDetail.shots.filter((shot) => !shot.deleteAfter),
            indices = new Set(shots.map((shot) => shot.segmentIndex));
        return { ...rawDetail, shots, segments: rawDetail.segments.filter((segment) => indices.has(segment.index)) };
    }, [rawDetail]);
    // 审片时轮询可能带回另一稿。先提示用户重新核对，不能让原来的确认按钮批准新版。
    const reviewKey = detail?.reviewSnapshot && !detail.episode.rewriteReviewRequired && !detail.episode.historyMediaHeld ? JSON.stringify([detail.episode.revision, detail.reviewSnapshot, detail.episode.finalResourceId]) : undefined;
    const [seenReview, setSeenReview] = useState<{ episodeId: string; key: string }>();
    useEffect(() => {
        if (!reviewKey) return;
        setSeenReview((previous) => (previous?.episodeId === episodeId ? previous : { episodeId, key: reviewKey }));
    }, [episodeId, reviewKey]);
    const reviewChanged = Boolean(reviewKey && seenReview?.episodeId === episodeId && seenReview.key !== reviewKey);
    const needsCast = view === "cast" || view === "settings" || (view === "production" && !isOverview && (tab === "board" || tab === "voice" || tool?.mode === "continuity" || tool?.mode === "historyMedia"));
    const castQuery = useDramaCast(needsCast ? projectId : "", summary);
    const { cast, byId: castById } = castQuery;
    const shots = useMemo(() => detail?.shots || [], [detail]);
    const currentShot = shots.find((shot) => shot.id === shotParam);

    // 短剧制作台向全局助手发布当前页面的资源身份。正文始终由服务端读取，
    // 页面只冻结项目、集和镜头 ID，避免助手拿到切页前的旧脚本继续写入。
    const agentView = view === "production" ? (isOverview ? "overview" : tab === "voice" ? "script" : tab) : view;
    // 配音间复用剧本的助手上下文，界面仍显示当前所在的工序。
    const agentViewLabel = agentView === "script" && tab === "voice" ? "配音间" : dramaAgentViewLabels[agentView];
    const agentShot = routeEpisodeId && (agentView === "script" || agentView === "board") ? shotParam : "";
    const pageContext = useMemo<AgentPageContext | null>(() => {
        if (summary?.project.id !== projectId || (routeEpisodeId && routeEpisodeId !== episodeRow?.id) || (agentShot && currentShot?.id !== agentShot)) return null;
        return { kind: "drama", projectId, view: agentView, ...(routeEpisodeId ? { episodeId: routeEpisodeId } : {}), ...(agentShot ? { shotId: agentShot } : {}) };
    }, [summary?.project.id, projectId, agentView, routeEpisodeId, episodeRow?.id, agentShot, currentShot?.id]);
    useEffect(() => {
        const store = useGlobalAgentStore.getState();
        if (!pageContext) {
            if (store.page?.context.projectId === projectId) store.setPage(null);
            return;
        }
        store.setPage({
            context: pageContext,
            label: `${summary?.project.name} · ${agentViewLabel}${pageContext.episodeId ? ` · 第 ${episodeRow?.number} 集` : ""}${pageContext.shotId && currentShot ? ` · 镜头 ${currentShot.position + 1}` : ""}`,
            launcherHost: agentLauncherHost,
            navigate,
        });
        const publishedKey = agentPageContextKey(pageContext);
        return () => {
            const current = useGlobalAgentStore.getState().page?.context;
            if (agentPageContextKey(current) === publishedKey) useGlobalAgentStore.getState().setPage(null);
        };
    }, [agentLauncherHost, currentShot?.position, episodeRow?.number, pageContext, projectId, summary?.project.name, agentViewLabel, navigate]);

    const setParams = useCallback(
        (patch: Record<string, string | null>) => {
            const next = new URLSearchParams(searchParams);
            for (const [key, value] of Object.entries(patch)) {
                if (value) next.set(key, value);
                else next.delete(key);
            }
            setSearchParams(next, { replace: true });
        },
        [searchParams, setSearchParams],
    );
    const discussShot = useCallback(
        (shot: DramaShot) => {
            const context: AgentPageContext = { kind: "drama", view: "script", projectId, episodeId, shotId: shot.id };
            useGlobalAgentStore.getState().setPage({ context, label: `短剧 · 第 ${episodeRow?.number || "—"} 集 · 镜头 ${shot.position + 1}` });
            setParams({ tab: "script", shot: shot.id, segment: null });
            useGlobalAgentStore.getState().requestPrefill({
                text: `请优化当前短剧制作台的这个分镜。先读取最新镜头内容，再根据我的要求提出或执行修改。项目 ID：${projectId}；集 ID：${episodeId}；镜头 ID：${shot.id}。`,
                displayText: `讨论镜头 ${shot.position + 1}`,
            });
        },
        [episodeId, episodeRow?.number, projectId, setParams],
    );
    const selectEpisode = useCallback(
        (id: string) => {
            navigate({ pathname: `/projects/${projectId}/e/${id}`, search: tab === "board" ? "" : `?tab=${tab}` });
        },
        [navigate, projectId, tab],
    );
    const openStage = useCallback(
        (stage: "overview" | "script" | "assets" | "studio" | "final" | "voice") => {
            setMobilePane("production");
            if (stage === "overview") {
                navigate(`/projects/${projectId}`);
                return;
            }
            if (stage === "assets") {
                navigate({ pathname: episodeId ? `/projects/${projectId}/e/${episodeId}` : `/projects/${projectId}`, search: "?view=cast" });
                return;
            }
            if (!episodeId) return;
            if (stage === "script" || stage === "voice") {
                navigate({ pathname: `/projects/${projectId}/e/${episodeId}`, search: "?tab=" + stage });
                return;
            }
            if (stage === "final") {
                navigate({ pathname: `/projects/${projectId}/e/${episodeId}`, search: "?tab=final" });
                return;
            }
            navigate(`/projects/${projectId}/e/${episodeId}`);
        },
        [episodeId, navigate, projectId],
    );
    const segmentParam = searchParams.get("segment");
    const openSegmentIndex = segmentParam !== null && /^\d+$/.test(segmentParam) ? Number(segmentParam) : undefined;
    // 剧情段弹窗的打开状态放在地址里，刷新或从待处理跳转都能直接回到同一段、同一镜头。
    const openSegment = useCallback(
        (index: number | null, shotId?: string, target?: "prompt") => {
            setParams({ segment: index === null ? null : String(index), shot: index === null ? null : shotId || null, edit: target || null });
        },
        [setParams],
    );
    const openView = useCallback((next: StudioView, extra: Record<string, string | null> = {}) => setParams({ view: next === "production" ? null : next, cast: null, ...extra }), [setParams]);

    // [ / ] 切换上一集 / 下一集。
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key !== "[" && event.key !== "]") return;
            const index = episodes.findIndex((episode) => episode.id === episodeId);
            const next = episodes[index + (event.key === "]" ? 1 : -1)];
            if (next) selectEpisode(next.id);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [episodeId, episodes, selectEpisode]);

    const errorMessage = (error: unknown, fallback: string) => message.error(error instanceof Error ? error.message : fallback);
    const toggleRun = useMutation({
        mutationFn: () => (running ? pauseDrama(projectId) : startDrama(projectId)),
        onSuccess: () => {
            invalidate(episodeId);
            message.success(running ? "已暂停，正在运行的任务完成后停止" : "已继续制作");
        },
        onError: (error) => errorMessage(error, "操作失败"),
    });
    const startProduction = () => {
        if (summary?.production.status !== "paused" || !summary.production.settings.confirmBatch) return toggleRun.mutate();
        modal.confirm({
            title: "继续整个项目的制作？",
            content: "所有已放行的集都会继续生成并按用量计费。只想测试本集视频提示词时，请在分集菜单选择重写提示词。",
            okText: "继续整个项目",
            cancelText: "返回",
            onOk: () => toggleRun.mutateAsync(),
        });
    };
    const patchShot = useMutation({
        mutationFn: ({ shot, patch }: { shot: DramaShot; patch: DramaShotPatch }) => updateDramaShot(projectId, shot.id, { ...patch, expectedUpdatedAt: shot.updatedAt }),
        onSuccess: (_, { shot }) => {
            invalidate(shot.episodeId);
            message.success("分镜已保存；可安全同步的对白已更新到提示词");
        },
        onError: (error, { shot }) => {
            void invalidate(shot.episodeId);
            errorMessage(error, "分镜保存失败");
        },
    });
    const insertShot = useMutation({
        mutationFn: ({ shot, position }: { shot: DramaShot; position: "before" | "after" | "segment_after" }) => insertDramaShot(projectId, shot.id, position),
        onSuccess: ({ shot }) => {
            invalidate(shot.episodeId);
            if (episodeId === shot.episodeId) setParams({ shot: shot.id });
            message.success("已插入空镜头，原提示词已保留，请核对镜头内容");
        },
        onError: (error) => errorMessage(error, "插入失败"),
    });
    const removeShot = useMutation({
        mutationFn: (shot: DramaShot) => scheduleDramaShotDeletion(projectId, shot.id),
        onSuccess: ({ deleteAfter }, shot) => {
            queryClient.setQueryData<DramaEpisodeDetail>(dramaKeys.episode(projectId, shot.episodeId), (current) => current && { ...current, shots: current.shots.map((item) => (item.id === shot.id ? { ...item, deleteAfter } : item)) });
            void invalidate(shot.episodeId);
        },
        onError: (error) => errorMessage(error, "删除失败"),
    });
    const shownDeletions = useRef(new Map<string, string>());
    useEffect(() => {
        const shown = new Map<string, string>();
        for (const shot of rawDetail?.shots || []) {
            const deadline = shot.deleteAfter;
            if (!deadline || Date.parse(deadline) <= Date.now()) continue;
            shown.set(shot.id, deadline);
            if (shownDeletions.current.get(shot.id) === deadline) continue;
            const key = `delete-shot-${shot.id}`;
            notification.open({
                key,
                title: `已移除镜头 ${shot.sourceNumber || shot.position + 1}`,
                placement: "bottom",
                duration: Math.max(0.1, (Date.parse(deadline) - Date.now()) / 1000),
                pauseOnHover: false,
                actions: (
                    <Button
                        size="small"
                        onClick={async () => {
                            try {
                                await undoDramaShotDeletion(projectId, shot.id);
                                notification.destroy(key);
                                await invalidate(shot.episodeId);
                            } catch (error) {
                                message.error(error instanceof Error ? error.message : "撤销失败");
                            }
                        }}
                    >
                        撤销
                    </Button>
                ),
            });
        }
        shownDeletions.current = shown;
    }, [rawDetail?.shots, projectId, notification, invalidate, message]);
    const deleteShot = (shot: DramaShot) => {
        if (!summary?.production.settings.confirmDelete) return removeShot.mutate(shot);
        modal.confirm({ title: `删除镜头 ${shot.sourceNumber || shot.position + 1}？`, okText: "删除", cancelText: "取消", okButtonProps: { danger: true }, onOk: () => removeShot.mutateAsync(shot) });
    };
    const firstShot = useMutation({ mutationFn: () => insertFirstDramaShot(projectId, episodeId), onSuccess: () => invalidate(episodeId), onError: (err) => errorMessage(err, "新建分镜失败") });
    const saveSegment = useMutation({
        mutationFn: ({ segment, override }: { segment: DramaSegment; override: string }) => updateDramaSegment(projectId, episodeId, segment.index, override, segment.revision),
        onSuccess: async (_, { override }) => {
            await invalidate(episodeId);
            message.success(override ? "已保存完整视频提示词" : "已恢复模型撰写的版本");
        },
        onError: (error) => {
            errorMessage(error, "保存失败");
        },
    });
    const saveReferences = useMutation({
        mutationFn: ({ segment, patch }: { segment: DramaSegment; patch: Parameters<typeof updateDramaSegmentReferences>[3] }) => updateDramaSegmentReferences(projectId, episodeId, segment.index, patch),
        onSuccess: async (_, { patch }) => {
            // 二级菜单支持连续添加；等服务端选择刷新后再允许下一次修改。
            await invalidate(episodeId);
            if (!patch.mentionReference && !patch.prioritizeReference) message.success("已保存本段参考与音色选择");
        },
        onError: (error) => errorMessage(error, "保存失败"),
    });
    const writeSegment = useMutation({
        mutationFn: (indexes: number[]) => writeDramaSegmentPrompts(projectId, episodeId, indexes),
        onSuccess: (result) => {
            invalidate(episodeId);
            message.success(`已开始撰写 ${result.queued} 段视频提示词`);
        },
        onError: (error) => errorMessage(error, "操作失败"),
    });
    const repairPrompt = useMutation({
        mutationFn: ({ itemId, targetEpisodeId, segmentIndex }: { itemId: string; targetEpisodeId: string; segmentIndex: number }) => writeDramaSegmentPrompts(projectId, targetEpisodeId, [segmentIndex]),
        onSuccess: ({ queued }, { targetEpisodeId }) => {
            invalidate(targetEpisodeId);
            message.success(queued ? "此段提示词已加入重写队列" : "此段已有撰写任务");
        },
        onError: (error) => errorMessage(error, "提示词重写失败"),
    });
    const approve = useMutation({
        mutationFn: ({ targetId, input }: { targetId: string; input: Parameters<typeof approveDramaEpisode>[2] }) => approveDramaEpisode(projectId, targetId, input),
        onSuccess: (updated, { targetId, input }) => {
            queryClient.setQueryData(dramaKeys.episode(projectId, targetId), updated);
            message.success("storyboardDecision" in input ? "已返回原稿" : "useExistingPrompts" in input ? "已沿用本集现有提示词" : updated.episode.historyMediaHeld ? "已确认恢复稿，未自动生成视频" : "审阅已通过");
        },
        onSettled: (_, __, { targetId }) => invalidate(targetId),
        onError: (error) => errorMessage(error, "确认失败"),
    });
    const generateSegments = useMutation({
        mutationFn: async ({ targetId, segments, videoModel, expectedRevision }: { targetId: string; segments: number[] | "ready"; videoModel?: DramaModelChoice; expectedRevision?: number }) => {
            let indexes = segments;
            if (indexes === "ready") {
                const current = await queryClient.fetchQuery({ queryKey: dramaKeys.episode(projectId, targetId), queryFn: ({ signal }) => getDramaEpisode(projectId, targetId, signal), staleTime: 0 });
                indexes = current.segments.filter((segment) => !segment.videoResourceId && promptReady(segment) && (segment.videoStatus === "" || segment.videoStatus === "draft" || segment.videoStatus === "stale")).map((segment) => segment.index);
                if (!indexes.length) throw new Error("本集当前没有可生成的段，请刷新后查看提示词与视频状态");
            }
            return generateDramaSegments(projectId, targetId, { segments: indexes, expectedRevision, ...(videoModel && { videoModel }) });
        },
        onSuccess: (result, { targetId, segments }) => {
            invalidate(targetId);
            if (result.recovered || result.held) {
                const notice = [result.queued && `${result.queued} 段已加入生成队列`, result.recovered && `${result.recovered} 段正在取回原任务结果`, result.held && `${result.held} 段的受理状态待核对，已暂停重新生成`].filter(Boolean).join("，");
                if (result.held) message.warning(notice);
                else message.success(notice);
                return;
            }
            if (!result.queued) {
                message.info("当前没有新的段视频入队");
                return;
            }
            const label = segments === "ready" ? "已就绪的段" : segments.length > 1 ? `${segments.length} 段` : `第 ${segments[0] + 1} 段`;
            message.success(`${label}已加入队列，共 ${result.queued} 个段视频`);
        },
        onError: (error, { targetId }) => {
            void queryClient.invalidateQueries({ queryKey: dramaKeys.episode(projectId, targetId), exact: true });
            void queryClient.invalidateQueries({ queryKey: dramaKeys.summary(projectId), exact: true });
            errorMessage(error, "生成失败");
        },
    });
    const reprocessSegment = useMutation({
        mutationFn: (segmentIndex: number) => reprocessDramaSegmentVideo(projectId, episodeId, segmentIndex),
        onSuccess: (_, segmentIndex) => {
            invalidate(episodeId);
            message.success(`正在重新处理第 ${segmentIndex + 1} 段视频`);
        },
        onError: (error) => {
            invalidate(episodeId);
            errorMessage(error, "重新处理失败");
        },
    });
    const rescript = useMutation({
        mutationFn: () => rescriptDramaEpisode(projectId, episodeId),
        onSuccess: (next) => {
            queryClient.setQueryData(dramaKeys.episode(projectId, next.episode.id), next);
            invalidate(episodeId);
            setParams({ shot: null, segment: null });
            message.success(next.storyboardCandidate ? "分镜已解析，等待对比" : next.episode.rewriteReviewRequired ? "正在重写本集分镜，完成后可对比" : running ? "正在重新改编本集" : "已继续制作，正在重新改编本集");
        },
        onError: (error) => {
            invalidate(episodeId);
            errorMessage(error, "操作失败");
        },
    });
    const retry = useMutation({
        mutationFn: (scope: DramaRetryScope) => retryFailedDrama(projectId, scope),
        onSuccess: ({ casts, segments, held }, scope) => {
            if (held) message.warning(`有 ${held} 项尚需核实原任务，未重新提交。其余可恢复项目将从已有进度继续。`);
            else if (scope === "all") message.success("已提交全剧失败项，队列会从已有进度继续");
            else if (scope === "images" && casts) message.success(`已提交 ${casts} 张失败图片重试`);
            else if (scope === "videos" && segments) message.success(`已提交 ${segments} 个失败分镜视频重试`);
            else message.info("当前已没有这类失败项");
        },
        onError: (error) => errorMessage(error, "重试失败"),
        onSettled: () => invalidate(episodeId, { assetsChanged: true }),
    });
    // 手动模式：先看剧本、设定与段提示词，确认后再逐集或全部开始生成参考图与段视频。
    const release = useMutation({
        mutationFn: ({ target, episodeIds }: { target: "assets" | "episodes" | "all"; episodeIds?: string[] }) => releaseDramaMedia(projectId, target, episodeIds),
        onSuccess: (_, { target }) => {
            invalidate(episodeId);
            message.success(target === "assets" ? "开始生成角色、道具与场景参考图" : target === "all" ? "全部集开始生成参考图与段视频" : "本集开始生成参考图与段视频");
        },
        onError: (error) => errorMessage(error, "操作失败"),
    });
    const confirmReleaseAll = () =>
        !summary?.production.settings.confirmBatch
            ? release.mutate({ target: "all" })
            : modal.confirm({
                  title: `放行作品内全部 ${episodes.length} 集的媒体生成？`,
                  content: `当前 ${awaitingCount} 集在等放行。此操作也会放行仍在编写剧本的集，并生成所需的参考图与段视频，按实际用量计费。`,
                  okText: "全部开始",
                  cancelText: "再看看",
                  centered: true,
                  onOk: () => release.mutateAsync({ target: "all" }),
              });
    const busy =
        approve.isPending || rescript.isPending || generateSegments.isPending || release.isPending || patchShot.isPending || insertShot.isPending || removeShot.isPending || saveReferences.isPending || saveSegment.isPending || repairPrompt.isPending;
    const confirmEpisodeMedia = (target: DramaEpisodeRow) => {
        if (target.historyMediaHeld) {
            if (routeEpisodeId !== target.id || view !== "production") navigate(`/projects/${projectId}/e/${target.id}`);
            setTool({ mode: "historyMedia", episodeId: target.id, revision: target.revision });
            return;
        }
        const partial = hasPartialMedia(target);
        if (!summary?.production.settings.confirmBatch) return partial ? generateSegments.mutate({ targetId: target.id, segments: "ready" }) : release.mutate({ target: "episodes", episodeIds: [target.id] });
        return modal.confirm({
            title: partial ? `先生成第 ${target.number} 集已就绪的段视频？` : `开始生成第 ${target.number} 集？`,
            content: partial ? "会生成已就绪段的视频及所需参考图，按实际用量计费。需要上一段尾帧的段会按顺序等待。" : "会生成本集需要的参考图与段视频，按实际用量计费。",
            okText: partial ? "生成已就绪的段" : "开始生成",
            cancelText: "再看看",
            centered: true,
            onOk: () => (partial ? generateSegments.mutateAsync({ targetId: target.id, segments: "ready" }) : release.mutateAsync({ target: "episodes", episodeIds: [target.id] })),
        });
    };
    const pendingSampleId = summary?.production.settings.reviewMode === "sample" && !summary.production.sampleApproved ? episodes.find((episode) => episode.number === 1 && episode.stage === "done" && !episode.finalStale)?.id : undefined;
    const openReview = (targetId: string, segmentIndex?: number) => navigate({ pathname: `/projects/${projectId}/e/${targetId}`, search: segmentIndex != null ? `?segment=${segmentIndex}` : targetId === pendingSampleId ? "?tab=final" : "" });
    const handleNextAction = () => {
        const action = summary?.workflow.primaryAction;
        if (!action) return;
        switch (action.action) {
            case "start":
            case "resume":
                startProduction();
                return;
            case "release_media": {
                const target = episodes.find((episode) => episode.id === action.nextEpisodeId);
                if (target) confirmEpisodeMedia(target);
                return;
            }
            case "review":
                if (action.nextEpisodeId) openReview(action.nextEpisodeId, action.nextSegmentIndex);
                return;
            case "edit_final":
                navigate(`/projects/${projectId}/e/${action.nextEpisodeId}?tab=final`);
                return;
            case "retry_failed":
                retry.mutate("all");
                return;
            case "blocked":
                openView("inbox");
                return;
            default:
                return;
        }
    };

    const openInbox = (item: DramaInboxItem) => {
        if (item.kind === "media_ready") {
            const target = episodes.find((episode) => episode.awaitingMedia);
            if (target) navigate(`/projects/${projectId}/e/${target.id}`);
            return;
        }
        if (item.kind === "review" && item.episodeId) {
            openReview(item.episodeId, item.media === "prompt" ? item.segmentIndex : undefined);
            return;
        }
        if (item.kind === "episode_warning" && item.episodeId) {
            navigate(`/projects/${projectId}/e/${item.episodeId}?tab=script`);
            return;
        }
        if (item.castId) {
            openView("cast", { cast: item.castId, assets: null });
            return;
        }
        if (item.kind === "paused") {
            openView("settings");
            return;
        }
        if (item.episodeId) navigate({ pathname: `/projects/${projectId}/e/${item.episodeId}`, search: item.kind === "segment_failed" ? `?segment=${item.segmentIndex}` : "" });
    };
    const jumpToJob = (job: DramaJob) => {
        if (job.episodeId) navigate({ pathname: `/projects/${projectId}/e/${job.episodeId}`, search: "" });
    };

    // 直接打开草稿的制作台地址时回到创建页，草稿参数都在那里编辑。
    if (summary?.production.hasDraftForm) return <Navigate to={`/projects/new?draft=${encodeURIComponent(summary.project.id)}`} replace />;
    if (summaryQuery.isLoading) return <StudioOpening />;
    if (summaryQuery.isError || !summary)
        return (
            <WorkspacePage>
                <WorkspaceErrorState title="作品读取失败" description={summaryQuery.error?.message || "未能读取作品数据。"} actionLabel="重新读取" onRetry={() => void summaryQuery.refetch()} />
            </WorkspacePage>
        );

    const { production } = summary;
    const nextAction = summary.workflow.primaryAction;
    const runCommandLabel = production.status === "draft" ? "开始" : "继续";
    const runLabel = running ? "暂停" : `${runCommandLabel}制作`;
    let nextActionLabel = runLabel;
    let nextCommandLabel = runCommandLabel;
    let nextActionIcon = <Play className="size-4" />;
    switch (nextAction.action) {
        case "start":
            nextActionLabel = "开始制作";
            nextCommandLabel = "开始";
            break;
        case "resume":
            nextActionLabel = "继续整个项目的制作";
            nextCommandLabel = "继续全项目";
            break;
        case "release_media":
            nextActionLabel = nextAction.nextEpisodeNumber ? `生成第 ${nextAction.nextEpisodeNumber} 集` : "开始生成视频";
            nextCommandLabel = "生成";
            break;
        case "review":
            if (nextAction.nextSegmentIndex != null) {
                nextActionLabel = `核对第 ${nextAction.nextEpisodeNumber} 集第 ${nextAction.nextSegmentIndex + 1} 段`;
                nextCommandLabel = "核对";
            } else if (pendingSampleId && nextAction.nextEpisodeId === pendingSampleId) {
                nextActionLabel = "查看样片";
                nextCommandLabel = "样片";
            } else {
                nextActionLabel = `审阅第 ${nextAction.nextEpisodeNumber} 集`;
                nextCommandLabel = "审阅";
            }
            nextActionIcon = <CheckCheck className="size-4" />;
            break;
        case "edit_final":
            nextActionLabel = `查看第 ${nextAction.nextEpisodeNumber} 集成片`;
            nextCommandLabel = "合成";
            nextActionIcon = <Film className="size-4" />;
            break;
        case "retry_failed":
            nextActionLabel = "重试失败项";
            nextCommandLabel = "重试";
            nextActionIcon = <RotateCcw className="size-4" />;
            break;
        case "blocked":
            nextActionLabel = "查看待处理";
            nextCommandLabel = "处理";
            nextActionIcon = <Inbox className="size-4" />;
            break;
    }
    const nextActionBusy =
        nextAction.action === "start" || nextAction.action === "resume" ? toggleRun.isPending : nextAction.action === "release_media" ? release.isPending || generateSegments.isPending : nextAction.action === "retry_failed" ? retry.isPending : false;
    const showNextAction = nextAction.action !== "wait" && nextAction.action !== "complete";
    const doneEpisodes = episodes.filter((episode) => episode.stage === "done" && !episode.finalStale).length;
    const progress = episodes.length ? doneEpisodes / episodes.length : 0;
    const aspectRatio = production.settings.aspectRatio;
    const sampleReview = Boolean(pendingSampleId && detail?.episode.id === pendingSampleId && detail.episode.stage === "done" && !detail.episode.finalStale);
    const reviewInput = detail && dramaReviewInput(detail, sampleReview);
    const approveDisplayedVersion = () => {
        if (reviewKey && reviewChanged) {
            setSeenReview({ episodeId, key: reviewKey });
            return;
        }
        if (!reviewInput || !detail) {
            void invalidate(episodeId);
            message.warning("缺少当前版本的审阅信息，请刷新后重新核对");
            return;
        }
        approve.mutate({ targetId: detail.episode.id, input: reviewInput });
    };
    const rewriteReview = detail?.episode.rewriteReviewRequired === true;
    const restored = detail?.episode.historyMediaHeld === true;
    const pendingPrompts = detail?.segments.filter((segment) => !promptReady(segment)) ?? [];
    const allPromptsReady = Boolean(detail?.segments.length) && pendingPrompts.length === 0;
    const partialMedia = episodeRow && hasPartialMedia(episodeRow);
    const awaitingMediaBanner = restored
        ? { title: "恢复稿已确认，保留现有视频", text: "可单独重做受影响段，也可核对费用后重做整集。" }
        : partialMedia
          ? { title: "部分段的提示词已就绪", text: "可以先生成这些段的视频，其余提示词可继续撰写或重试。" }
          : AWAITING_MEDIA_BANNER;
    const canApproveRewrite = rewriteReview && allPromptsReady && (detail.episode.stage === "prompts" || detail.episode.stage === "review");
    const reviewing = sampleReview || canApproveRewrite || (!rewriteReview && production.settings.reviewMode === "every" && detail?.episode.stage === "review" && !detail.episode.approved && allPromptsReady);
    const rewritingScript = rewriteReview && detail.episode.stage === "script";
    const scriptWork = rewritingScript ? (detail.jobs.find((job) => job.kind === "script") ?? detail.scriptJob) : undefined;
    const scriptFailed = rewritingScript && scriptWork?.status === "failed";
    const boardLocked = Boolean(detail?.storyboardCandidate) || (rewritingScript && !scriptFailed);
    const canUseExistingPrompts = scriptFailed && Boolean(shots.length) && allPromptsReady && !detail.jobs.some((job) => job.kind === "segment_prompt");
    const promptToReview = pendingPrompts.find((segment) => segment.promptStatus !== "queued" && segment.promptStatus !== "running") ?? pendingPrompts[0];
    const promptReviewAction = promptToReview ? { label: `查看第 ${promptToReview.index + 1} 段提示词`, run: () => setParams({ tab: "board", segment: String(promptToReview.index), shot: null, edit: "prompt" }) } : undefined;
    const videoBlockedReason = rewriteReview ? (canApproveRewrite ? "请先确认本集新稿" : scriptFailed ? "请先处理本集分镜重写失败" : "本集文字重写完成并确认后可生成视频") : undefined;
    const reviewTab = sampleReview ? "final" : "board";
    const hasLocalAction =
        view === "production" &&
        nextAction.nextEpisodeId === routeEpisodeId &&
        ((nextAction.action === "release_media" && episodeRow?.awaitingMedia) || (nextAction.action === "review" && (reviewing || (nextAction.nextSegmentIndex === openSegmentIndex && openSegmentIndex != null))));
    const reviewBanner = reviewChanged
        ? { title: "审阅内容已经变化", text: "页面已显示最新版本，请重新核对。旧版本的确认不会用于新版本。" }
        : sampleReview
          ? { title: "第 1 集样片已完成，确认画风与角色形象", text: "观看样片，确认后继续制作其余各集。" }
          : restored
            ? { title: "恢复稿待确认", text: "可以只确认分镜与提示词。重做视频前可选择范围并核对预计费用。" }
            : rewriteReview
              ? { title: "本集重写稿已就绪，等待你的确认", text: "核对各段视频提示词，确认新稿后可以继续生成视频。" }
              : { title: "本集视频提示词已就绪，等待你的确认", text: "请核对各段提示词与参考图。你可以修改镜头脚本或提示词，确认后按作品设置生成各段视频。" };
    let rewriteProgress: { title: string; text: string; action?: { label: string; run: () => void } } | undefined;
    if (detail?.storyboardCandidate) {
        rewriteProgress = {
            title: "新分镜待选用",
            text: `当前 ${shots.length} 镜，新稿 ${detail.storyboardCandidate.shots.length} 镜。编辑前请先采用新分镜或保留原稿。`,
            action: { label: "对比新旧稿", run: () => setComparingEpisode(detail.episode.id) },
        };
    } else if (rewriteReview && !canApproveRewrite) {
        if (rewritingScript) {
            if (scriptFailed) {
                const continueText = production.settings.mediaMode === "manual" && !episodeRow?.mediaReleased ? "沿用后可手动开始生成视频。" : "沿用后，作品按当前设置继续制作。";
                rewriteProgress = {
                    title: "本集分镜重写失败",
                    text: [scriptWork?.error || detail.episode.error, canUseExistingPrompts ? continueText : "当前展示的是上一次的分镜和提示词。"].filter(Boolean).join(" "),
                    action: canUseExistingPrompts
                        ? { label: "沿用现有提示词", run: () => approve.mutate({ targetId: detail.episode.id, input: { useExistingPrompts: true, revision: detail.episode.revision } }) }
                        : (promptReviewAction ?? (!detail.segments.length && episodeRow ? { label: "重新提交分镜重写", run: () => setRewriting({ episode: episodeRow, scope: "storyboard_and_prompts" }) } : undefined)),
                };
            } else if (scriptWork?.status === "queued" || scriptWork?.status === "running") {
                rewriteProgress = {
                    title: scriptWork.status === "queued" ? "本集分镜重写排队中" : "正在重写本集分镜",
                    text: scriptWork.wait || (shots.length ? "新分镜就绪后可先对比，采用后再撰写各段提示词。" : "新分镜和各段提示词就绪后即可确认。"),
                };
            } else {
                rewriteProgress = {
                    title: "本集分镜重写尚未完成",
                    text: detail.episode.error || "当前展示的是上一次的分镜和提示词。",
                    action: episodeRow ? { label: "重新提交分镜重写", run: () => setRewriting({ episode: episodeRow, scope: "storyboard_and_prompts" }) } : undefined,
                };
            }
        } else if (promptToReview) {
            const status = promptToReview.promptStatus === "ready" ? "提示词缺少正文" : segmentState(promptToReview).label;
            rewriteProgress = {
                title: "本集提示词尚未全部就绪",
                text: `${detail.segments.length - pendingPrompts.length}/${detail.segments.length} 段已就绪。第 ${promptToReview.index + 1} 段 · ${status}`,
                action: promptReviewAction,
            };
        } else {
            rewriteProgress = { title: "本集重写尚未完成", text: detail.episode.error || "分镜与各段提示词就绪后即可确认。" };
        }
    }
    // 手动模式下流水线可能在“运行”却无事可做：明确告诉用户在等他放行。
    const waitingForMedia = awaitingCount > 0 && !(summary.jobCounts.running || summary.jobCounts.queued) && production.status === "running";
    // 本集还没有镜头时按真实状态说明：失败、暂停、未开始、排队都不能显示成“正在编写”。
    const episodeEmpty: EpisodeEmpty = detail?.episode.error
        ? {
              title: "本集剧本编写失败",
              text: "可以重新改编本集，也可以在待处理中查看失败原因。",
              active: false,
              action: (
                  <Button type="primary" loading={rescript.isPending} onClick={() => rescript.mutate()}>
                      重新改编本集
                  </Button>
              ),
          }
        : production.status === "paused"
          ? {
                title: "制作已暂停，本集剧本还没开始写",
                text: "继续制作后会立即为本集编写剧本与分镜。",
                active: false,
            }
          : production.status === "draft"
            ? { title: "制作还没开始", text: "点击右上角“开始制作”后按集编写剧本与分镜。", active: false }
            : detail?.episode.stage === "queued"
              ? { title: "排队等待改编", text: "同时只改编少量集，前面的集写完剧本后会自动开始本集。", active: false }
              : { title: "正在编写剧本与分镜", text: "剧本按剧情段切分，每段生成一个带对白和镜头切换的视频。", active: true };
    const sampleWaiting = production.settings.reviewMode === "sample" && !production.sampleApproved && episodeRow && episodeRow.number !== 1 && ["prompts", "review", "video"].includes(episodeRow.stage);
    const pipeline = tab === "board" && boardLayout === "pipeline" && !!detail?.shots.length;
    const director = tab === "board" && boardLayout === "director" && !!detail?.shots.length && !!detail.segments.length;
    const closeTool = () => setTool(undefined);
    const refreshBoard = () => {
        closeTool();
        setParams({ segment: null, shot: null, edit: null });
        void invalidate(episodeId, { assetsChanged: true });
    };
    const segmentWorkspace: SegmentWorkspaceProps = {
        castById,
        aspectRatio,
        busy: busy || boardLocked,
        boardLocked,
        videoBlockedReason,
        writing: writeSegment.isPending,
        onPatchShot: (shot, patch) => patchShot.mutate({ shot, patch }),
        onInsertShot: (shot, position) => insertShot.mutate({ shot, position }),
        onDeleteShot: deleteShot,
        onDiscussShot: discussShot,
        onSavePrompt: (segment, override) => saveSegment.mutateAsync({ segment, override }),
        onSaveReferences: (segment, patch) => saveReferences.mutateAsync({ segment, patch }),
        onWritePrompt: (segment) => writeSegment.mutate([segment.index]),
        onGenerate: (segment, videoModel) => generateSegments.mutate({ targetId: episodeId, segments: [segment.index], videoModel }),
        reprocessing: reprocessSegment.isPending,
        onReprocess: (segment) => reprocessSegment.mutate(segment.index),
        defaultVideoModel: production.settings.models.video,
        promptModel: dramaTextModelFor(production.settings.models, "promptText"),
        videoResolution: production.settings.videoResolution,
        onOpenCast: (id) => openView("cast", { cast: id, assets: null, segment: null, shot: null }),
        onOpenAssets: () => openView("cast", { assets: "episodes", segment: null, shot: null }),
        onOpenCanvas: (segment, target) => void canvas.open({ kind: "segment", episodeId, segmentIndex: segment.index }, target),
        canvasOpening: Boolean(canvas.opening?.startsWith("segment:")),
    };
    const boardViewControl = (
        <SegmentedControl<BoardLayout>
            size="sm"
            ariaLabel="片场视图"
            value={boardLayout}
            onChange={(value) => {
                setBoardLayout(value);
                localStorage.setItem("drama-board-layout", value);
            }}
            options={[
                { value: "director", label: "导演台" },
                { value: "pipeline", label: "流水线" },
                { value: "grid", label: "卡片网格" },
            ]}
        />
    );

    return (
        <WorkspacePage className="!overflow-hidden" fluid scroll={false}>
            <StudioSegmentFocus className="drama-root drama-studio" episodeId={episodeId} openIndex={openSegmentIndex}>
                <header className="drama-topbar">
                    <div className="drama-topbar-context">
                        <Link to="/projects" viewTransition className="drama-topbar-icon" aria-label="返回作品列表" title="返回作品列表">
                            <ArrowLeft className="size-4" />
                        </Link>
                        <div className="drama-topbar-title">
                            <h1 title={summary.project.name}>{summary.project.name}</h1>
                            {!isFinal &&
                                (waitingForMedia ? (
                                    <span className="drama-chip is-ready" title="剧本就绪 · 待生成视频">
                                        <span className="drama-dot" />
                                        <span>剧本就绪 · 待生成视频</span>
                                    </span>
                                ) : (
                                    <span className={`drama-chip is-${production.status}`} title={STATUS_LABEL[production.status]}>
                                        <span className="drama-dot" />
                                        <span>{STATUS_LABEL[production.status]}</span>
                                    </span>
                                ))}
                        </div>
                        {episodes.length && !isOverview && !isFinal ? (
                            <div className="drama-topbar-progress">
                                <span className="drama-meter" aria-label={`成片进度 ${Math.round(progress * 100)}%`}>
                                    <span style={progressFillStyle(progress * 100)} />
                                </span>
                                <span>
                                    {doneEpisodes}/{episodes.length} 集成片{production.planDone ? "" : " · 分集中"}
                                </span>
                                <span>· {formatCount(production.chapterCount)} 章原文</span>
                            </div>
                        ) : null}
                    </div>
                    <nav className="drama-stage-nav" aria-label="制作工序">
                        <button type="button" className="drama-stage-nav-item" aria-current={isOverview ? "page" : undefined} onClick={() => openStage("overview")}>
                            <LayoutDashboard className="size-3.5" />
                            总览
                        </button>
                        <button type="button" className="drama-stage-nav-item" disabled={!episodeId} aria-current={!isOverview && tab === "script" && view === "production" ? "page" : undefined} onClick={() => openStage("script")}>
                            <ScrollText className="size-3.5" />
                            剧本
                        </button>
                        <button type="button" className="drama-stage-nav-item" aria-current={!isOverview && view === "cast" ? "page" : undefined} onClick={() => openStage("assets")}>
                            <UsersRound className="size-3.5" />
                            资产
                        </button>
                        <button type="button" className="drama-stage-nav-item" disabled={!episodeId} aria-current={!isOverview && view === "production" && tab === "board" ? "page" : undefined} onClick={() => openStage("studio")}>
                            <Clapperboard className="size-3.5" />
                            片场
                        </button>
                        <button type="button" className="drama-stage-nav-item" disabled={!episodeId} aria-current={!isOverview && view === "production" && tab === "voice" ? "page" : undefined} onClick={() => openStage("voice")}>
                            <AudioLines className="size-3.5" /> 配音间
                        </button>
                        <button type="button" className="drama-stage-nav-item" disabled={!episodeId} aria-current={isFinal ? "page" : undefined} onClick={() => openStage("final")}>
                            <Film className="size-3.5" />
                            成片
                        </button>
                    </nav>
                    <div className="drama-topbar-controls">
                        <div className="drama-topbar-actions" role="group" aria-label="制作操作">
                            {!isFinal && (
                                <button
                                    type="button"
                                    className={`drama-topbar-icon drama-topbar-command drama-inbox-trigger${summary.inboxFailureCount ? " is-alert" : ""}`}
                                    onClick={() => openView("inbox")}
                                    aria-label={`待处理 ${summary.inboxCount} 项`}
                                    title={`待处理 ${summary.inboxCount} 项`}
                                    aria-current={view === "inbox" ? "page" : undefined}
                                >
                                    <span className="drama-inbox-icon" aria-hidden="true">
                                        <Inbox />
                                        {summary.inboxCount > 0 && <span className="drama-inbox-count">{summary.inboxCount > 99 ? "99+" : summary.inboxCount}</span>}
                                    </span>
                                    <span>待处理</span>
                                </button>
                            )}
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomRight"
                                menu={{
                                    items: [
                                        { key: "export", icon: <FileDown className="size-3.5" />, label: "一键打包全部资产", onClick: () => setAssetDialog("export") },
                                        { key: "import", icon: <FileUp className="size-3.5" />, label: "导入资产包", onClick: () => setAssetDialog("import") },
                                        { key: "import-spreadsheet", icon: <FileSpreadsheet className="size-3.5" />, label: "导入资产表格 (.xlsx)", onClick: () => setAssetDialog("import-spreadsheet") },
                                    ],
                                }}
                            >
                                <Button type="text" className="drama-topbar-icon drama-topbar-command" icon={<Package />} aria-label="资产包" title="资产包">
                                    资产包
                                </Button>
                            </Dropdown>
                            {!isFinal && (
                                <>
                                    <Button
                                        type="text"
                                        className="drama-topbar-icon drama-topbar-command"
                                        icon={<Brush />}
                                        loading={canvas.opening !== null}
                                        onClick={() => void canvas.open(episodeRow?.stats.segments ? { kind: "episode", episodeId: episodeRow.id } : undefined)}
                                        aria-label="精修画布"
                                        title="打开当前集的精修画布，按剧情段放入参考图和镜头表"
                                    >
                                        精修
                                    </Button>
                                    {showNextAction && !isOverview && !hasLocalAction && view !== "inbox" ? (
                                        <Button
                                            type="text"
                                            className="drama-topbar-icon drama-topbar-command"
                                            icon={nextActionIcon}
                                            loading={nextActionBusy}
                                            onClick={handleNextAction}
                                            aria-label={nextActionLabel}
                                            title={[nextActionLabel, nextAction.reason].filter(Boolean).join(" · ")}
                                        >
                                            {nextCommandLabel}
                                        </Button>
                                    ) : null}
                                    {running ? (
                                        <Button type="text" className="drama-topbar-icon drama-topbar-command" icon={<Pause />} loading={toggleRun.isPending} onClick={() => toggleRun.mutate()} aria-label="暂停" title="暂停">
                                            暂停
                                        </Button>
                                    ) : !showNextAction && production.status !== "completed" ? (
                                        <Button type="text" className="drama-topbar-icon drama-topbar-command" icon={<Play />} loading={toggleRun.isPending} onClick={startProduction} aria-label={runLabel} title={runLabel}>
                                            {production.status === "paused" ? "继续全项目" : runCommandLabel}
                                        </Button>
                                    ) : null}
                                </>
                            )}
                        </div>
                        <div className="drama-topbar-tools" role="group" aria-label="模型与工具">
                            <StudioModelMenu key={projectId} projectId={projectId} summary={summary} onChanged={() => invalidate(episodeId)} />
                            <span className="inline-flex empty:hidden" ref={setAgentLauncherHost} />
                            <button type="button" className="drama-batch-trigger" aria-label="批产设置" title="批产设置" onClick={() => setBatchSettings(true)}>
                                <Settings aria-hidden="true" />
                                <strong>批产设置</strong>
                                <small>
                                    重试 {production.settings.mediaRetries ?? 3} 次 · {production.settings.confirmBatch ? "需确认" : "免确认"}
                                </small>
                            </button>
                        </div>
                    </div>
                </header>

                {isOverview ? (
                    <ProjectOverview
                        summary={summary}
                        actionLabel={showNextAction ? nextActionLabel : undefined}
                        actionBusy={nextActionBusy}
                        onContinue={handleNextAction}
                        onOpenEpisode={(id, nextTab) => navigate({ pathname: `/projects/${projectId}/e/${id}`, search: nextTab && nextTab !== "board" ? `?tab=${nextTab}` : "" })}
                        onOpenStage={openStage}
                        onAuditAssets={() => openView("cast", { assets: "episodes" })}
                        onSettings={() => openView("settings")}
                        onAskAgent={(text) => pageContext && useGlobalAgentStore.getState().requestPrefill({ text, target: { canvasId: "", pageContext } })}
                        onOpenInbox={(item) => (item ? openInbox(item) : openView("inbox"))}
                        onRepairPrompt={(item) =>
                            item.episodeId &&
                            modal.confirm({
                                title: `重写${item.title}的提示词？`,
                                content: "将调用作品的文本模型，按实际用量计费。已有手写稿会保留供你比较。",
                                okText: "重写此段",
                                cancelText: "取消",
                                onOk: () => repairPrompt.mutateAsync({ itemId: item.id, targetEpisodeId: item.episodeId!, segmentIndex: item.segmentIndex }),
                            })
                        }
                        repairingPromptId={repairPrompt.isPending ? repairPrompt.variables?.itemId : undefined}
                    />
                ) : view === "cast" ? (
                    <section className="drama-assets-workspace" aria-label="项目资产">
                        <div className="drama-assets-workspace-head">
                            <SegmentedControl<"library" | "episodes">
                                ariaLabel="项目资产视图"
                                value={assetView}
                                onChange={(value) => setParams({ assets: value === "episodes" ? "episodes" : null, cast: null })}
                                options={[
                                    { label: "资产库", value: "library" },
                                    { label: "按集核查", value: "episodes" },
                                ]}
                            />
                            <span>人物、环境与道具统一管理，按分镜核对参考配置</span>
                        </div>
                        {castQuery.isLoading ? (
                            <WorkspaceLoadingState label="正在读取项目资产" />
                        ) : castQuery.isError ? (
                            <WorkspaceErrorState title="项目资产读取失败" description="当前无法核对资产配置，请重试。" onRetry={() => void castQuery.refetch()} />
                        ) : assetView === "episodes" ? (
                            <ProjectAssetAudit
                                projectId={projectId}
                                episodes={episodes}
                                cast={cast}
                                activeEpisodeId={episodeId}
                                onOpenCast={(id) => setParams({ assets: null, cast: id })}
                                onOpenSegment={(id, index) => navigate({ pathname: `/projects/${projectId}/e/${id}`, search: `?segment=${index}` })}
                            />
                        ) : (
                            <CastPanel
                                projectId={projectId}
                                cast={cast}
                                ratios={{ character: production.settings.assets.characterRatio }}
                                focusId={castFocus}
                                assetsPending={production.settings.mediaMode === "manual" && !production.assetsReleased}
                                releasing={release.isPending && release.variables?.target === "assets"}
                                onReleaseAssets={() => release.mutate({ target: "assets" })}
                                onFocus={(id) => setParams({ cast: id })}
                                onOpenInbox={() => openView("inbox")}
                                onChanged={handleAssetsChanged}
                                onOpenCanvas={(castId) => void canvas.open({ kind: "cast", castId })}
                                canvasOpening={canvas.opening?.startsWith("cast:") ? canvas.opening.slice("cast:".length) : undefined}
                            />
                        )}
                    </section>
                ) : view === "inbox" ? (
                    <InboxPanel
                        items={summary.inbox}
                        total={summary.inboxCount}
                        failureCount={summary.inboxFailureCount}
                        retryCounts={summary.inboxRetryCounts}
                        paused={production.status === "paused"}
                        retrying={retry.isPending ? retry.variables : undefined}
                        releasing={release.isPending}
                        onRetry={retry.mutate}
                        onOpen={openInbox}
                        onReleaseAll={confirmReleaseAll}
                    />
                ) : view === "settings" ? (
                    <SettingsPanel
                        key={projectId}
                        projectId={projectId}
                        production={production}
                        novel={(summary.project.sourceType || "novel") === "novel"}
                        episodeCount={episodes.length}
                        awaitingMediaCount={awaitingCount}
                        cast={cast}
                        onChanged={handleAssetsChanged}
                    />
                ) : !episodes.length ? (
                    <StudioGenesis summary={summary} />
                ) : (
                    <div
                        className={`drama-body ${tab !== "board" || !detail || boardLayout !== "grid" ? "is-inspector-hidden" : ""} ${pipeline ? "is-pipeline" : director ? "is-directing" : ""} ${openSegmentIndex !== undefined ? "is-covered" : ""} ${isFinal && finalRailCollapsed ? "is-rail-hidden" : ""}`}
                        data-mobile-pane={mobilePane}
                    >
                        <div className="drama-mobile-tabs">
                            <SegmentedControl<"episodes" | "production">
                                block
                                size="sm"
                                ariaLabel="切换集列表与制作区"
                                value={mobilePane}
                                onChange={setMobilePane}
                                options={[
                                    { label: `剧集 · ${episodes.length}`, value: "episodes" },
                                    { label: "制作", value: "production" },
                                ]}
                            />
                        </div>
                        <EpisodeRail
                            episodes={episodes}
                            currentId={episodeId}
                            planning={!production.planDone}
                            reservedChapters={production.reservedChapterCount}
                            onSelect={(id) => {
                                selectEpisode(id);
                                setMobilePane("production");
                            }}
                            onAdd={() => {
                                setPlacement(undefined);
                                setAdding(true);
                            }}
                            onInsert={(episode, position) => {
                                setPlacement({ anchorId: episode.id, anchorNumber: episode.number, position });
                                setAdding(true);
                            }}
                            onRename={setRenaming}
                            onRewrite={(episode, scope) => setRewriting({ episode, scope })}
                            onDelete={setDeleting}
                            onPickChapters={() => setPickingChapters(true)}
                        />
                        <main className="drama-main">
                            {episodeRow && !isFinal ? (
                                <div className="drama-ep-header">
                                    <div className="drama-ep-heading">
                                        <div className="drama-eyebrow">
                                            第 {episodeRow.number} 集 · {STAGE_LABEL[episodeRow.stage]}
                                        </div>
                                        <h2 title={episodeRow.title}>
                                            <span>{episodeRow.title}</span>
                                            <button type="button" className="drama-title-edit" aria-label="重命名本集" onClick={() => setRenaming(episodeRow)}>
                                                <Pencil className="size-3.5" />
                                            </button>
                                        </h2>
                                        <p>
                                            <span>{episodeRow.shotCount} 镜</span>
                                            {episodeRow.durationMs ? <span>{formatDuration(episodeRow.durationMs)}</span> : null}
                                            <StagePips episode={episodeRow} size="md" />
                                        </p>
                                    </div>
                                    <div className="drama-episode-tools">
                                        {tab === "board" && (
                                            <Button size="small" type="text" icon={<PanelsTopLeft size={15} />} disabled={busy || boardLocked || !detail?.shots.length || !detail.segments.length} onClick={() => setTool({ mode: "arrange", episodeId })}>
                                                分镜编排
                                            </Button>
                                        )}
                                        {detail && <QualityReview key={episodeId} projectId={projectId} detail={detail} onSegment={(index) => setParams({ tab: "board", segment: String(index), shot: null, edit: null })} />}
                                        <Button size="small" type="text" icon={<ListChecks size={15} />} disabled={!detail} onClick={() => setTool({ mode: "continuity", episodeId })}>
                                            连戏检查
                                        </Button>
                                        <Button size="small" type="text" icon={<History size={15} />} disabled={!detail} onClick={() => setTool({ mode: "history", episodeId })}>
                                            历史版本
                                        </Button>
                                        <Button
                                            size="small"
                                            icon={<Brush className="size-3.5" />}
                                            disabled={!episodeRow.stats.segments}
                                            loading={canvas.opening === `episode:${episodeRow.id}`}
                                            onClick={() => void canvas.open({ kind: "episode", episodeId: episodeRow.id })}
                                            title={episodeRow.stats.segments ? "把本集全部剧情段投送到精修画布" : "本集还没有剧情段"}
                                        >
                                            在画布中打开本集
                                        </Button>
                                    </div>
                                </div>
                            ) : null}
                            {!isFinal && (
                                <div className="drama-banners">
                                    {production.status === "paused" ? (
                                        <div className="drama-banner">
                                            <div className="drama-banner-text">
                                                <strong>制作已暂停</strong>
                                                <span title={production.pauseReason || undefined}>
                                                    {production.pauseReason || (rewriteReview ? "本集单独重写文字，其他制作任务仍暂停。" : "可选择剧情段生成视频或撰写提示词，也可在分集菜单重写本集文字。")}
                                                </span>
                                            </div>
                                        </div>
                                    ) : null}
                                    {episodeRow?.awaitingMedia && (!pipeline || restored) && !rewriteReview && !reviewing && nextAction.action !== "blocked" ? (
                                        <div className="drama-banner is-ready">
                                            <Clapperboard className="size-5 shrink-0 text-[var(--workspace-accent)]" />
                                            <div className="drama-banner-text" title={`${awaitingMediaBanner.title}\n${awaitingMediaBanner.text}`}>
                                                <strong>{awaitingMediaBanner.title}</strong>
                                                <span>{awaitingMediaBanner.text}</span>
                                            </div>
                                            <div className="flex shrink-0 gap-2">
                                                {tab !== "script" ? <Button onClick={() => setParams({ tab: "script" })}>看剧本与原文</Button> : null}
                                                <Button
                                                    type="primary"
                                                    icon={<Play className="size-4" />}
                                                    loading={partialMedia ? generateSegments.isPending : release.isPending && release.variables?.target === "episodes"}
                                                    onClick={() => confirmEpisodeMedia(episodeRow)}
                                                >
                                                    {restored ? "选择重做范围" : partialMedia ? "生成已就绪的段" : "生成本集视频"}
                                                </Button>
                                            </div>
                                        </div>
                                    ) : null}
                                    {reviewing ? (
                                        <div className="drama-banner is-info">
                                            <CheckCheck className="size-5 shrink-0 text-[var(--workspace-accent)]" />
                                            <div className="drama-banner-text" title={`${reviewBanner.title}\n${reviewBanner.text}`}>
                                                <strong>{reviewBanner.title}</strong>
                                                <span>{reviewBanner.text}</span>
                                            </div>
                                            <Button
                                                type="primary"
                                                disabled={!rewriteReview && nextAction.action === "blocked"}
                                                loading={approve.isPending}
                                                onClick={() => {
                                                    if (tab !== reviewTab) return setParams({ tab: reviewTab, segment: null, shot: null });
                                                    if (restored && !sampleReview) return setTool({ mode: "historyMedia", episodeId, revision: detail?.episode.revision });
                                                    approveDisplayedVersion();
                                                }}
                                            >
                                                {tab !== reviewTab
                                                    ? sampleReview
                                                        ? "观看样片"
                                                        : "核对分镜提示词"
                                                    : reviewChanged
                                                      ? "重新核对新版"
                                                      : sampleReview
                                                        ? "确认样片，继续全剧"
                                                        : restored
                                                          ? "确认恢复稿"
                                                          : rewriteReview
                                                            ? "确认本集新稿"
                                                            : "通过本集审阅"}
                                            </Button>
                                        </div>
                                    ) : null}
                                    {rewriteProgress ? (
                                        <div className={`drama-banner${scriptFailed ? " is-error" : " is-info"}`}>
                                            <div className="drama-banner-text" title={`${rewriteProgress.title}\n${rewriteProgress.text}`}>
                                                <strong>{rewriteProgress.title}</strong>
                                                <span>{rewriteProgress.text}</span>
                                            </div>
                                            {scriptFailed && detail?.canDiscardStoryboard ? (
                                                <Button disabled={busy} onClick={() => approve.mutate({ targetId: detail.episode.id, input: { storyboardDecision: "discard", revision: detail.episode.revision } })}>
                                                    返回原稿
                                                </Button>
                                            ) : null}
                                            {rewriteProgress.action ? (
                                                <Button type={canUseExistingPrompts ? "primary" : "default"} loading={approve.isPending} disabled={busy} onClick={rewriteProgress.action.run}>
                                                    {rewriteProgress.action.label}
                                                </Button>
                                            ) : null}
                                        </div>
                                    ) : null}
                                    {sampleWaiting ? (
                                        <div className="drama-banner is-info">
                                            <div className="drama-banner-text">
                                                <strong>剧本已就绪，等待样片确认</strong>
                                                <span>第 1 集样片确认后，即可生成本集的各段视频。</span>
                                            </div>
                                            <Button size="small" onClick={() => openReview(episodes[0].id)}>
                                                去看样片
                                            </Button>
                                        </div>
                                    ) : null}
                                    {detail?.episode.error && !rewritingScript ? (
                                        <div className="drama-banner is-error">
                                            <div className="drama-banner-text">
                                                <strong>本集遇到问题</strong>
                                                <span>{detail.episode.error}</span>
                                            </div>
                                            <button type="button" className="drama-text-action" onClick={() => openView("inbox")}>
                                                查看待处理
                                            </button>
                                        </div>
                                    ) : null}
                                </div>
                            )}
                            <div className={`drama-scroll thin-scrollbar${isFinal ? " drama-cut-host" : ""}`}>
                                {!detail ? (
                                    <WorkspaceLoadingState label="正在读取本集" rows={2} />
                                ) : tab === "board" ? (
                                    <>
                                        {!pipeline && !director && (
                                            <div className="drama-board-layout">
                                                {boardViewControl}
                                                {detail.episode.stage === "prompts" && !rawDetail?.shots.length && (
                                                    <Button size="small" loading={firstShot.isPending} onClick={() => firstShot.mutate()}>
                                                        新建分镜
                                                    </Button>
                                                )}
                                            </div>
                                        )}
                                        {director ? (
                                            <DirectorBoard
                                                key={episodeId}
                                                detail={detail}
                                                storyboard={production.settings.storyboard}
                                                workspace={segmentWorkspace}
                                                viewControl={boardViewControl}
                                                shotId={currentShot?.id}
                                                onSelect={(shot) => setParams({ shot: shot.id })}
                                                onOpen={openSegment}
                                            />
                                        ) : pipeline ? (
                                            <PipelineBoard
                                                key={episodeId}
                                                detail={detail}
                                                castById={castById}
                                                settings={production.settings}
                                                busy={busy || boardLocked}
                                                blocked={videoBlockedReason}
                                                onSettings={() => setBatchSettings(true)}
                                                viewControl={boardViewControl}
                                                onBatch={episodeRow?.awaitingMedia && !reviewing && !rewriteReview && nextAction.action !== "blocked" ? () => confirmEpisodeMedia(episodeRow) : undefined}
                                                actions={{
                                                    onOpen: openSegment,
                                                    onResolveTimeline: (timelineFactIds) => setTool({ mode: "continuity", episodeId, timelineFactIds }),
                                                    onWrite: (indexes) => writeSegment.mutate(indexes),
                                                    onPatch: (shot, patch) => patchShot.mutateAsync({ shot, patch }),
                                                    onDelete: deleteShot,
                                                    onInsert: (shot, position) => insertShot.mutate({ shot, position }),
                                                    onRecover: (index) => reprocessSegment.mutate(index),
                                                    onGenerate: (segments, videoModel) => {
                                                        const run = () => generateSegments.mutateAsync({ targetId: detail.episode.id, segments, videoModel });
                                                        if (production.settings.confirmBatch) modal.confirm({ title: `生成所选 ${segments.length} 段视频？`, onOk: run });
                                                        else generateSegments.mutate({ targetId: detail.episode.id, segments, videoModel });
                                                    },
                                                    onSave: (segment, override) => saveSegment.mutateAsync({ segment, override }),
                                                    onReferences: (segment, patch) => saveReferences.mutateAsync({ segment, patch }),
                                                }}
                                            />
                                        ) : (
                                            <Storyboard
                                                key={episodeId}
                                                shots={shots}
                                                segments={detail.segments}
                                                aspectRatio={aspectRatio}
                                                castById={castById}
                                                defaultVideoModel={production.settings.models.video}
                                                videoContinuity={production.settings.videoContinuity}
                                                videoResolution={production.settings.videoResolution}
                                                busy={busy || boardLocked}
                                                videoBlockedReason={videoBlockedReason}
                                                keyboardEnabled={openSegmentIndex === undefined && view === "production"}
                                                onOpen={openSegment}
                                                onGenerate={(segments, videoModel) => generateSegments.mutate({ targetId: detail.episode.id, segments, videoModel })}
                                                onReprocess={(index) => reprocessSegment.mutate(index)}
                                                reprocessing={reprocessSegment.isPending ? reprocessSegment.variables : undefined}
                                                onWritePrompts={(indexes) => writeSegment.mutate(indexes)}
                                                empty={episodeEmpty}
                                            />
                                        )}
                                    </>
                                ) : tab === "voice" ? (
                                    castQuery.isLoading ? (
                                        <WorkspaceLoadingState label="正在读取角色声音" />
                                    ) : castQuery.isError ? (
                                        <WorkspaceErrorState title="角色声音读取失败" description="请重试后再配音" onRetry={() => void castQuery.refetch()} />
                                    ) : (
                                        <Suspense fallback={<WorkspaceLoadingState label="正在打开配音间" />}>
                                            <VoiceRoom key={episodeId} detail={detail} projectId={projectId} cast={cast} onOpenFinal={() => openStage("final")} />
                                        </Suspense>
                                    )
                                ) : tab === "script" ? (
                                    <ScriptView
                                        projectId={projectId}
                                        detail={detail}
                                        storyboard={production.settings.storyboard}
                                        currentId={currentShot?.id || ""}
                                        busy={busy || boardLocked}
                                        boardLocked={boardLocked}
                                        onCurrent={(id) => setParams({ shot: id })}
                                        onRescript={() => (detail.episode.passthrough ? rescript.mutate() : episodeRow && setRewriting({ episode: episodeRow, scope: "storyboard_and_prompts" }))}
                                        onPatchShot={(shot, patch) => patchShot.mutate({ shot, patch })}
                                        onInsertShot={(shot, position) => insertShot.mutate({ shot, position })}
                                        onDeleteShot={deleteShot}
                                        onDiscussShot={discussShot}
                                        onSourceSaved={(again) => {
                                            invalidate(episodeId);
                                            if (again) rescript.mutate();
                                        }}
                                        empty={episodeEmpty}
                                    />
                                ) : (
                                    <Suspense fallback={<WorkspaceLoadingState label="正在打开成片工作区" />}>
                                        <FinalView
                                            key={episodeId}
                                            cast={cast}
                                            projectId={projectId}
                                            title={summary.project.name}
                                            detail={detail}
                                            aspectRatio={aspectRatio}
                                            onOpenStudio={() => openStage("studio")}
                                            sampleReview={sampleReview ? { approve: approveDisplayedVersion, pending: approve.isPending, blocked: nextAction.action === "blocked" || !reviewInput || reviewChanged } : undefined}
                                            onOpenSegment={(index) => setParams({ tab: null, segment: String(index), shot: null })}
                                            onFinalSaved={() => void invalidate(episodeId)}
                                            railCollapsed={finalRailCollapsed}
                                            onToggleRail={() => setFinalRailCollapsed((prev) => !prev)}
                                        />
                                    </Suspense>
                                )}
                            </div>
                        </main>
                        {tab === "board" && detail && boardLayout === "grid" ? (
                            <StudioInspector
                                detail={detail}
                                onEditPrompt={(segment) => openSegment(segment.index, undefined, "prompt")}
                                onOpenAssets={(castId) => openView("cast", { cast: castId || null, assets: castId ? null : "episodes", segment: null, shot: null })}
                            />
                        ) : null}
                        {tab === "board" && openSegmentIndex !== undefined && detail && (
                            <SegmentDialog
                                detail={detail}
                                segmentIndex={openSegmentIndex}
                                focusPrompt={searchParams.get("edit") === "prompt"}
                                shotId={currentShot?.id}
                                {...segmentWorkspace}
                                onClose={() => (director ? setParams({ segment: null, edit: null }) : openSegment(null))}
                                onNavigate={openSegment}
                            />
                        )}
                    </div>
                )}

                <QueueBar projectId={projectId} summary={summary} onOpenInbox={() => openView("inbox")} onJump={jumpToJob} />
                {batchSettings && (
                    <BatchSettings
                        projectId={projectId}
                        production={production}
                        onClose={() => setBatchSettings(false)}
                        onChanged={() => void invalidate(episodeId)}
                        onAdvanced={() => {
                            setBatchSettings(false);
                            openView("settings");
                        }}
                    />
                )}
                <AddEpisodeModal
                    defaultPassthrough={!!production.settings.passthrough}
                    open={adding}
                    projectId={projectId}
                    nextNumber={placement ? placement.anchorNumber + (placement.position === "after" ? 1 : 0) : (episodes[episodes.length - 1]?.number || 0) + 1}
                    placement={placement}
                    defaultFormat={sourceFormatOf((placement ? episodes.find((episode) => episode.id === placement.anchorId) : episodes[episodes.length - 1])?.sourceFormat)}
                    blockedReason={production.planDone ? undefined : `前面的章节还在分集规划，完成后才能${placement ? "插入" : "追加"}新的一集。`}
                    onClose={() => setAdding(false)}
                    onAdded={(id) => {
                        setAdding(false);
                        invalidate(id, { renumbered: Boolean(placement) });
                        selectEpisode(id);
                    }}
                />
                {tool && tool.episodeId === episodeId && detail && view === "production" && !isOverview && (
                    <Suspense fallback={<WorkspaceLoadingState label="正在打开制作工具" />}>
                        {tool.mode === "history" ? (
                            <EpisodeHistory projectId={projectId} detail={detail} onClose={closeTool} onRestored={refreshBoard} />
                        ) : tool.mode === "historyMedia" ? (
                            <HistoryMediaModal
                                key={detail.episode.id + ":" + detail.episode.revision}
                                detail={detail}
                                settings={production.settings}
                                cast={cast}
                                sampleWaiting={Boolean(sampleWaiting)}
                                busy={busy}
                                onClose={closeTool}
                                onConfirm={async (indexes) => {
                                    const { id, revision, approved, rewriteReviewRequired } = detail.episode;
                                    if (revision !== tool.revision) {
                                        message.warning("恢复稿已变化，请重新核对分镜和生成范围");
                                        closeTool();
                                        return;
                                    }
                                    let expectedRevision = revision;
                                    if (rewriteReviewRequired || (reviewing && !sampleReview && !approved)) {
                                        const { episode } = await approve.mutateAsync({ targetId: id, input: { revision } });
                                        if (episode.revision !== revision + 1 || !episode.approved || episode.rewriteReviewRequired || !episode.historyMediaHeld) {
                                            message.warning("本集状态已变化，未发起生成，请重新核对范围");
                                            closeTool();
                                            return;
                                        }
                                        expectedRevision = episode.revision;
                                    }
                                    if (indexes.length) await generateSegments.mutateAsync({ targetId: id, segments: indexes, expectedRevision });
                                    closeTool();
                                }}
                            />
                        ) : tool.mode === "arrange" ? (
                            <ShotArranger projectId={projectId} detail={detail} cast={cast} shotId={currentShot?.id} onClose={closeTool} onApplied={refreshBoard} />
                        ) : (
                            <ContinuityDesk
                                projectId={projectId}
                                timelineFactIds={tool.timelineFactIds}
                                episodes={episodes}
                                current={detail}
                                cast={cast}
                                castError={castQuery.isError}
                                castLoading={castQuery.isLoading}
                                onRetryCast={() => void castQuery.refetch()}
                                onClose={closeTool}
                                onLocate={(shot, arrange) => {
                                    if (arrange) setTool({ mode: "arrange", episodeId: shot.episodeId });
                                    else closeTool();
                                    setBoardLayout("director");
                                    setMobilePane("production");
                                    navigate({ pathname: `/projects/${projectId}/e/${shot.episodeId}`, search: "?shot=" + encodeURIComponent(shot.id) });
                                }}
                            />
                        )}
                    </Suspense>
                )}
                {renaming ? <EpisodeRenameModal key={renaming.id} projectId={projectId} episode={renaming} onClose={() => setRenaming(null)} /> : null}
                {comparingEpisode === episodeId && detail?.storyboardCandidate ? (
                    <StoryboardCandidateModal
                        key={episodeId}
                        projectId={projectId}
                        detail={detail}
                        onClose={() => setComparingEpisode(undefined)}
                        onDecided={() => {
                            setComparingEpisode(undefined);
                            setParams({ shot: null, segment: null, edit: null });
                            void invalidate(episodeId);
                        }}
                    />
                ) : null}
                {rewriting ? (
                    <EpisodeRewriteModal
                        key={`${rewriting.episode.id}:${rewriting.scope}`}
                        projectId={projectId}
                        target={rewriting}
                        settings={production.settings}
                        paused={production.status === "paused"}
                        onClose={() => setRewriting(null)}
                        onQueued={() => {
                            void invalidate(rewriting.episode.id);
                            if (rewriting.episode.id === episodeId) setParams({ shot: null, segment: null });
                            setRewriting(null);
                        }}
                    />
                ) : null}
                <EpisodeDeleteModal
                    projectId={projectId}
                    episode={deleting}
                    blockedReason={!production.planDone ? "前面的章节还在分集规划，完成后才能删除。" : episodes.length <= 1 ? "作品至少保留一集；不再需要这部作品时，可以在作品列表里删除整部作品。" : undefined}
                    onClose={() => setDeleting(null)}
                    onDeleted={(id) => {
                        setDeleting(null);
                        // 删掉当前集时停在原位置的下一集，没有下一集时回到上一集。
                        const index = episodes.findIndex((episode) => episode.id === id);
                        const neighbor = episodes[index + 1] || episodes[index - 1];
                        if (id === episodeId && neighbor) selectEpisode(neighbor.id);
                        invalidate(undefined, { renumbered: true, removedEpisodeId: id });
                    }}
                />
                <Suspense
                    fallback={
                        <span role="status" className="drama-dialog-loading">
                            正在打开面板…
                        </span>
                    }
                >
                    {pickingChapters ? (
                        <ChapterPickerModal
                            open={pickingChapters}
                            projectId={projectId}
                            defaultPerEpisode={production.settings.chaptersPerEpisode || 1}
                            blockedReason={production.planDone ? undefined : "前面的章节还在分集规划，完成后才能加入新的章节。"}
                            onClose={() => setPickingChapters(false)}
                            onProduced={(ids) => {
                                setPickingChapters(false);
                                invalidate(ids[0]);
                                if (ids[0]) selectEpisode(ids[0]);
                            }}
                        />
                    ) : null}
                    {assetDialog === "export" ? <AssetPackageModal open projectId={projectId} episodes={episodes} onClose={() => setAssetDialog(null)} /> : null}
                    {assetDialog === "import" ? <AssetImportModal open projectId={projectId} onClose={() => setAssetDialog(null)} /> : null}
                    {assetDialog === "import-spreadsheet" ? <AssetSpreadsheetImportModal key={projectId} open projectId={projectId} onClose={() => setAssetDialog(null)} /> : null}
                </Suspense>
            </StudioSegmentFocus>
        </WorkspacePage>
    );
}
