import { productionLabel } from "@/lib/drama/production-labels";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Progress, Switch } from "antd";
import { Download, RefreshCw } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { useResourceMediaRefresh } from "@/hooks/use-resource-access-revision";
import { createClientUUID } from "@/lib/client-id";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { assertCurrentUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import type { DramaEpisodeDetail } from "@/services/api/drama";
import { getDramaRender, updateDramaRender, type DramaRenderAction, type DramaRenderState } from "@/services/api/drama-render";
import { downloadResource, downloadText, srtToVtt, useResourceMediaUrl } from "../drama-shared";

const labels: Record<DramaRenderState["status"], string> = {
    idle: "尚未合成",
    queued: "正在排队",
    running: "正在合成",
    failed: "合成失败",
    succeeded: "候选片已就绪",
    stale: "素材已更新，需重新合成",
    cancelled: "合成已取消",
};

function isActive(state?: DramaRenderState) {
    return state?.status === "queued" || state?.status === "running";
}

export function EpisodeSubtitles({ srt }: { srt?: string }) {
    const [track, setTrack] = useState<{ srt: string; url: string }>();
    useEffect(() => {
        if (!srt?.trim()) return;
        const url = URL.createObjectURL(new Blob([srtToVtt(srt)], { type: "text/vtt;charset=utf-8" }));
        setTrack({ srt, url });
        return () => URL.revokeObjectURL(url);
    }, [srt]);
    return track && track.srt === srt ? <track key={track.url} kind="subtitles" label="本集字幕" srcLang="zh" src={track.url} default /> : null;
}

export function DramaRenderDialog({
    projectId,
    episode,
    title,
    session,
    hasDraft,
    onClose,
    onAdopt,
}: {
    projectId: string;
    episode: DramaEpisodeDetail["episode"];
    title: string;
    session: UserSessionSnapshot;
    hasDraft: boolean;
    onClose: () => void;
    onAdopt: () => void;
}) {
    const { message } = App.useApp();
    const client = useQueryClient();
    const key = [...dramaKeys.episode(projectId, episode.id), "render", session.scope, episode.revision] as const;
    const query = useQuery({
        queryKey: key,
        queryFn: ({ signal }) => {
            assertCurrentUserSession(session);
            return getDramaRender(projectId, episode.id, AbortSignal.any([signal, session.signal]));
        },
        retry: false,
        refetchOnMount: "always",
        refetchInterval: ({ state: { data, status } }) => (status === "error" ? false : isActive(data) ? 2500 : data?.auto && (data.status === "idle" || data.status === "stale") ? 6000 : false),
    });
    const state = query.data;
    const active = isActive(state);
    const candidateId = state?.status === "succeeded" || state?.status === "stale" ? state.resourceId : undefined;
    const adopted = state?.status === "succeeded" && !!candidateId && candidateId === episode.finalResourceId && !episode.finalStale;
    const preview = useResourceMediaUrl(candidateId, "playback");
    const video = useRef<HTMLVideoElement>(null);
    useResourceMediaRefresh(() => video.current, candidateId || episode.id);
    const file = `${title}-第${episode.number}集-后台合成`;
    const previous = useRef<{ fingerprint: string; operationId: string } | null>(null);
    const mutation = useMutation({
        retry: false,
        mutationFn: async ({ action, target }: { action: DramaRenderAction; target: DramaRenderState }) => {
            assertCurrentUserSession(session);
            if (target.revision !== episode.revision || !target.snapshot) throw new Error("本集版本已变化，请刷新后核对。");
            // 网络中断后用同一个操作号重试，避免再次提交同一份合成计划。
            const fingerprint = JSON.stringify([episode.id, action, target.revision, target.snapshot, target.taskId]);
            if (previous.current?.fingerprint !== fingerprint) previous.current = { fingerprint, operationId: createClientUUID() };
            const input = { action, snapshot: target.snapshot, expectedRevision: target.revision, operationId: previous.current.operationId };
            await client.cancelQueries({ queryKey: key });
            return updateDramaRender(projectId, episode.id, input, session.signal);
        },
        onSuccess: (next, { action }) => {
            if (session.signal.aborted) return;
            previous.current = null;
            client.setQueryData(key, next);
            if (action === "adopt") {
                void message.success("候选片已保存为本集成片");
                onAdopt();
            }
        },
        onError: () => {
            if (!session.signal.aborted) void client.invalidateQueries({ queryKey: dramaKeys.episode(projectId, episode.id) });
        },
    });
    const outdated = state && (state.revision !== episode.revision || !state.snapshot);
    const disabled = mutation.isPending || !!outdated || query.isError || !query.isFetchedAfterMount;
    const run = (action: DramaRenderAction) => {
        if (state && !disabled) mutation.mutate({ action, target: state });
    };
    return (
        <AppModal
            open
            centered
            title={`第 ${episode.number} 集 · ${productionLabel("render")}`}
            rootClassName="drama-root"
            width="min(620px, calc(100vw - 24px))"
            footer={null}
            onCancel={mutation.isPending ? undefined : onClose}
            closable={!mutation.isPending}
        >
            <div className="grid max-h-[72dvh] gap-4 overflow-y-auto text-sm">
                <p className="text-foreground/70">按服务器上的剧情段顺序拼接，带已采用配音的段将静音原声，其余段保留原声。字幕单独导出为 SRT。{hasDraft ? "本机剪辑稿已保留，" : ""}后台不应用本机剪点、变速、特效或本地音轨，需要这些效果请用本机导出。</p>
                {query.isPending && <span role="status">正在读取本集素材…</span>}
                {(query.error || outdated) && (
                    <div className="flex flex-wrap items-center justify-between gap-2" role="alert">
                        <span>{query.error?.message || "剧集已更新，请重新核对后操作。"}</span>
                        <Button size="small" icon={<RefreshCw />} loading={query.isFetching} onClick={() => void client.invalidateQueries({ queryKey: dramaKeys.episode(projectId, episode.id) })}>
                            刷新
                        </Button>
                    </div>
                )}
                {state && (
                    <>
                        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border py-3">
                            <div className="grid min-w-0 flex-1 gap-1">
                                <strong>{episode.number === 1 ? "自动生成首集样片" : "自动生成候选片"}</strong>
                                <span className="text-xs text-foreground/60">在制作运行时开启。素材就绪后后台合成，关闭页面也会继续。请审片后手动采用。</span>
                            </div>
                            <Switch aria-label="自动生成候选片" checked={state.auto} disabled={disabled} onChange={(enabled) => run(enabled ? "enable" : "disable")} />
                        </div>
                        <div className="grid gap-1" role="status">
                            <div className="flex flex-wrap justify-between gap-2">
                                <strong>{adopted ? "已保存为本集成片" : labels[state.status]}</strong>
                                <span className="text-foreground/65">已采用 {state.voiceCount} 句配音</span>
                            </div>
                            {active && typeof state.progress === "number" && <Progress percent={state.progress} size="small" />}
                            {state.reason && <span className="break-words text-foreground/70">{state.reason}</span>}
                        </div>
                        {candidateId && preview && (
                            <video
                                key={candidateId}
                                ref={video}
                                className="max-h-[36dvh] w-full bg-[var(--media-surface)]"
                                aria-label="后台候选片"
                                src={preview}
                                controls
                                playsInline
                                preload="metadata"
                                onError={() => void message.error("候选片暂时无法播放，请下载后查看。")}
                            >
                                <EpisodeSubtitles srt={state.subtitleSrt} />
                            </video>
                        )}
                        {mutation.error && (
                            <p role="alert" className="text-[var(--status-error)]">
                                {mutation.error.message}
                            </p>
                        )}
                        <div className="flex flex-wrap justify-end gap-2">
                            {candidateId && (
                                <Button icon={<Download />} onClick={() => void downloadResource(candidateId, `${file}.mp4`).catch((error) => message.error(error.message))}>
                                    下载视频
                                </Button>
                            )}
                            {candidateId && state.subtitleSrt && <Button onClick={() => downloadText(state.subtitleSrt!, `${file}.srt`, "application/x-subrip")}>下载字幕 SRT</Button>}
                            {active ? (
                                <Button disabled={disabled} onClick={() => run("cancel")}>
                                    {state.auto ? "取消并停用自动合成" : "取消合成"}
                                </Button>
                            ) : candidateId && state.status === "succeeded" ? (
                                !adopted && (
                                    <Button type="primary" disabled={disabled} onClick={() => run("adopt")}>
                                        保存为本集成片
                                    </Button>
                                )
                            ) : (
                                <Button type="primary" disabled={disabled || !state.ready} onClick={() => run("start")}>
                                    生成候选片
                                </Button>
                            )}
                        </div>
                    </>
                )}
            </div>
        </AppModal>
    );
}
