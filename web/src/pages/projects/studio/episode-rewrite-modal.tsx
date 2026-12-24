import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button } from "antd";

import { AppModal } from "@/components/ui/product/app-modal";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { dramaChoiceKey, dramaTextModelFor } from "@/lib/drama/model-choice";
import { useSkillLibraryAccess } from "@/lib/skill-access";
import { approveDramaEpisode, getDramaEpisode, rewriteDramaEpisode, type DramaEpisodeDetail, type DramaEpisodeRow, type DramaRewriteStep, type DramaSettings, type DramaShot, type RewriteDramaEpisodeInput } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";
import { DramaModelPicker } from "../drama-model-picker";
import { formatDuration } from "../drama-shared";
import { PromptSkillField } from "../prompt-skill";

export type EpisodeRewriteTarget = { episode: DramaEpisodeRow; scope: RewriteDramaEpisodeInput["scope"] };

function defaultStep(settings: DramaSettings, step: "script" | "prompt"): DramaRewriteStep {
    return { model: dramaTextModelFor(settings.models, step === "script" ? "scriptText" : "promptText"), skill: settings[step === "script" ? "scriptSkill" : "promptSkill"] };
}

function RewriteStepFields({ step, value, onChange, disabled }: { step: "script" | "prompt"; value: DramaRewriteStep; onChange: (value: DramaRewriteStep) => void; disabled: boolean }) {
    const canUseSkills = useSkillLibraryAccess();
    return (
        <fieldset className="min-w-0 rounded-[var(--radius-md)] border border-border px-3 pb-3" disabled={disabled}>
            <legend className="px-1 text-sm font-medium">{step === "script" ? "分镜拆分" : "视频提示词"}</legend>
            <div className="grid gap-3 sm:grid-cols-2">
                <div className="drama-step-field">
                    <span className="drama-step-caption">文本模型</span>
                    <DramaModelPicker capability="text" size="sm" value={value.model} onChange={(model) => onChange({ ...value, model })} />
                </div>
                <div className="drama-step-field">
                    <span className="drama-step-caption">写作技能</span>
                    {canUseSkills ? <PromptSkillField compact step={step} value={value.skill || undefined} onChange={(skill) => onChange({ ...value, skill })} /> : <span className="drama-step-note">内置规则</span>}
                </div>
            </div>
        </fieldset>
    );
}

export function EpisodeRewriteModal({ projectId, target, settings, paused, onClose, onQueued }: { projectId: string; target: EpisodeRewriteTarget; settings: DramaSettings; paused: boolean; onClose: () => void; onQueued: () => void }) {
    const { episode, scope } = target;
    const full = scope === "storyboard_and_prompts";
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const canUseSkills = useSkillLibraryAccess();
    const [script, setScript] = useState(() => defaultStep(settings, "script"));
    const [prompt, setPrompt] = useState(() => defaultStep(settings, "prompt"));
    const detail = useQuery({ queryKey: dramaKeys.episode(projectId, episode.id), queryFn: ({ signal }) => getDramaEpisode(projectId, episode.id, signal) });
    const rewrite = useMutation({
        mutationFn: (input: RewriteDramaEpisodeInput) => rewriteDramaEpisode(projectId, episode.id, input),
        onSuccess: (next) => {
            queryClient.setQueryData(dramaKeys.episode(projectId, episode.id), next);
            message.success(`已提交第 ${episode.number} 集${full ? "分镜与视频提示词" : "视频提示词"}重写`);
            onQueued();
        },
        onError: (error) => {
            if (error instanceof ApiError && error.status === 409) void detail.refetch();
        },
    });
    const source = detail.data;
    const count = source?.segments.length ?? 0;
    const canSubmit = Boolean(source && !source.storyboardCandidate && !detail.isError && !detail.isFetching && !rewrite.isPending && dramaChoiceKey(prompt.model) && (full ? dramaChoiceKey(script.model) : count > 0));
    const error = rewrite.error || detail.error;
    return (
        <AppModal
            open
            centered
            width={640}
            rootClassName="drama-root"
            title={full ? "重做分镜及视频提示词" : "仅重写本集视频提示词"}
            okText="确认重写"
            cancelText="取消"
            confirmLoading={rewrite.isPending}
            okButtonProps={{ disabled: !canSubmit }}
            cancelButtonProps={{ disabled: rewrite.isPending }}
            closable={!rewrite.isPending}
            onCancel={() => {
                if (!rewrite.isPending) onClose();
            }}
            onOk={() => {
                if (!canSubmit || !source) return;
                const base = { revision: source.episode.revision, prompt: { model: prompt.model, skill: canUseSkills && prompt.skill ? prompt.skill : null } };
                rewrite.mutate(scope === "prompts" ? { ...base, scope } : { ...base, scope, script: { model: script.model, skill: canUseSkills && script.skill ? script.skill : null } });
            }}
        >
            <div className="flex flex-col gap-3 text-sm">
                <strong>
                    第 {episode.number} 集 · {episode.title}
                </strong>
                {source ? (
                    <p className="text-muted-foreground">
                        {full ? `当前 ${source.shots.length} 镜、${count} 段。已有分镜时，新分镜生成后先对比，采用后再替换本集镜头、剧情段及段内编辑，并按新分段撰写提示词。` : `保留分镜与手写稿，为 ${count} 段分别重写 AI 版提示词。已有段视频保留供对照。`}
                    </p>
                ) : detail.isPending ? (
                    <p role="status">正在读取本集分镜…</p>
                ) : null}
                {source?.storyboardCandidate ? <p role="status">请先打开本集，对比并处理已有的新分镜。</p> : null}
                {paused && source?.segments.some((segment) => segment.videoStatus === "queued") ? (
                    <p className="text-muted-foreground">{full ? "采用新分镜后才会撤出本集尚未派发的旧视频任务。" : "提交重写会撤出本集尚未派发的旧视频任务。"}已派发的任务请等其结束后再提交。</p>
                ) : null}
                <p className="text-muted-foreground">模型和技能仅用于本集这次重写，文本按实际用量计费。新稿完成后，在制作台确认，再生成视频。</p>
                {full ? <RewriteStepFields step="script" value={script} onChange={setScript} disabled={rewrite.isPending} /> : null}
                <RewriteStepFields step="prompt" value={prompt} onChange={setPrompt} disabled={rewrite.isPending} />
                {source && !full && !count ? <p role="status">本集还没有分段，请先生成分镜。</p> : null}
                {error ? (
                    <p className="text-destructive" role="alert">
                        {error.message}
                    </p>
                ) : null}
                {detail.isError ? (
                    <Button size="small" className="self-start" loading={detail.isFetching} onClick={() => void detail.refetch()}>
                        重新读取本集
                    </Button>
                ) : null}
            </div>
        </AppModal>
    );
}

function ComparedShot({ shot }: { shot?: DramaShot }) {
    if (!shot) return <div className="p-4 text-xs text-muted-foreground">此处无镜头</div>;
    return (
        <div className="min-w-0 space-y-2 p-3 text-sm leading-relaxed [overflow-wrap:anywhere] sm:p-4">
            <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono text-xs tabular-nums text-muted-foreground">{String(shot.position + 1).padStart(2, "0")}</span>
                <strong>{shot.scene || shot.segmentTitle || `第 ${shot.segmentIndex + 1} 段`}</strong>
                <span className="text-xs text-muted-foreground">{[shot.shotSize, shot.camera, `${shot.durationMs / 1000} 秒`].filter(Boolean).join(" · ")}</span>
            </div>
            {shot.action ? <p className="whitespace-pre-wrap">{shot.action}</p> : null}
            {shot.dialogue ? (
                <p className="rounded-md bg-muted/60 px-2 py-1 whitespace-pre-wrap">
                    {shot.speaker ? <b>{shot.speaker}　</b> : null}
                    {shot.dialogue}
                </p>
            ) : null}
            {shot.videoPrompt || shot.imagePrompt ? (
                <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer">画面与运镜提示词</summary>
                    <p className="mt-1 whitespace-pre-wrap">{[shot.imagePrompt, shot.videoPrompt].filter(Boolean).join("\n")}</p>
                </details>
            ) : null}
        </div>
    );
}

export function StoryboardCandidateModal({ projectId, detail, onClose, onDecided }: { projectId: string; detail: DramaEpisodeDetail; onClose: () => void; onDecided: () => void }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const { episode, storyboardCandidate: candidate, shots } = detail;
    const decision = useMutation({
        mutationFn: (storyboardDecision: "accept" | "discard") => approveDramaEpisode(projectId, episode.id, { storyboardDecision, revision: episode.revision }),
        onSuccess: (next, choice) => {
            queryClient.setQueryData(dramaKeys.episode(projectId, episode.id), next);
            message.success(choice === "discard" ? "已保留原分镜和段内编辑" : episode.passthrough ? "已采用新分镜，请核对提示词" : "已采用新分镜，正在撰写各段提示词");
            onDecided();
        },
        onError: (error) => {
            if (error instanceof ApiError && error.status === 409) void queryClient.invalidateQueries({ queryKey: dramaKeys.episode(projectId, episode.id) });
        },
    });
    if (!candidate) return null;
    const edited = detail.segments.filter((segment) => segment.custom).length;
    const videos = detail.segments.filter((segment) => segment.videoResourceId).length;
    return (
        <AppModal
            open
            centered
            rootClassName="drama-root"
            width="min(1000px, calc(100vw - 24px))"
            title={`第 ${episode.number} 集 · 对比分镜`}
            closable={!decision.isPending}
            onCancel={() => {
                if (!decision.isPending) onClose();
            }}
            footer={
                <div className="flex flex-wrap justify-end gap-2">
                    <Button type="text" disabled={decision.isPending} onClick={onClose}>
                        稍后决定
                    </Button>
                    <Button loading={decision.isPending && decision.variables === "discard"} disabled={decision.isPending} onClick={() => decision.mutate("discard")}>
                        保留原分镜
                    </Button>
                    <Button type="primary" loading={decision.isPending && decision.variables === "accept"} disabled={decision.isPending} onClick={() => decision.mutate("accept")}>
                        采用新分镜
                    </Button>
                </div>
            }
        >
            <div className="flex max-h-[65dvh] flex-col gap-3">
                <p className="text-sm text-muted-foreground">
                    按镜头顺序对照。采用后将替换原分镜和段内编辑{edited ? `，包括 ${edited} 段自定义提示词` : ""}
                    {videos ? `，${videos} 段已有视频不会带入新稿` : ""}。{episode.passthrough ? "按原文导入镜头和提示词。" : "采用后按新分段撰写提示词，文本按实际用量计费。"}保留原分镜将放弃本次新稿。
                </p>
                <div className="grid grid-cols-2 divide-x divide-border overflow-hidden rounded-[var(--radius-md)] border border-border bg-surface-secondary text-sm">
                    <strong className="px-3 py-2">
                        原分镜 · {shots.length} 镜 · {formatDuration(episode.durationMs)}
                    </strong>
                    <strong className="bg-surface-active px-3 py-2">
                        新分镜 · {candidate.shots.length} 镜 · {formatDuration(candidate.durationMs)}
                    </strong>
                </div>
                <div className="thin-scrollbar min-h-0 divide-y divide-border overflow-y-auto overscroll-contain" role="region" aria-label="分镜逐镜对比" tabIndex={0}>
                    {Array.from({ length: Math.max(shots.length, candidate.shots.length) }, (_, index) => (
                        <div key={index} className="grid grid-cols-2 divide-x divide-border">
                            <ComparedShot shot={shots[index]} />
                            <ComparedShot shot={candidate.shots[index]} />
                        </div>
                    ))}
                </div>
                {decision.error ? (
                    <p className="text-sm text-destructive" role="alert">
                        {decision.error.message}
                    </p>
                ) : null}
            </div>
        </AppModal>
    );
}
