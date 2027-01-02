import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, App, Button, Input, InputNumber, Popconfirm, Progress, Segmented, Spin, Switch } from "antd";
import { ArrowLeft, ArrowRight, Clapperboard, Download, History, Pause, Play, RefreshCw, X } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import { probeMediaUrlDurationMs } from "@/lib/media-metadata";
import { MAX_VIDEO_SERIES_SECONDS, planVideoSeries } from "@/lib/video-series";
import { modelPromptLengthError } from "@/lib/model-selection";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { refreshResource, resourceFileUrl, resourceStorageKey, resolveResourceVariantUrl } from "@/services/api/resources";
import { ApiError } from "@/services/api/request";
import { controlVideoSeries, getVideoSeries, listVideoSeries, quoteNarrationRetake, quoteVideoSeries, type VideoSeriesMode, type VideoSeriesPlan, type VideoSeriesSeed, type VideoSeriesSource, type VideoSeriesView } from "@/services/api/video-series";
import { downloadBrowserMedia, startBrowserDownload } from "@/services/browser-download";
import { modelOptionName, modelSelectionLabel } from "@/stores/config-model-options";
import { type AiConfig, logicalModelIDForConfig, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig } from "@/stores/use-config-store";
import "./video-series.css";

type EntryProps = {
    source: VideoSeriesSource;
    projectId?: string;
    buildSeed?: () => VideoSeriesSeed | Promise<VideoSeriesSeed>;
    label?: string;
    disabled?: boolean;
    compact?: boolean;
    historyOnly?: boolean;
};
type Editor = {
    seed: VideoSeriesSeed;
    seconds: number | null;
    custom: boolean;
    mode: VideoSeriesMode;
    merge: boolean;
    prompts: Record<number, string>;
    audioReminder?: boolean;
};
type Operation = "quote" | "retake" | Parameters<typeof controlVideoSeries>[1];

const presets = [30, 45, 60];
const pageSize = 20;
const quoteExpiresAt = (record: VideoSeriesView) => Date.parse(record.updatedAt) + 30 * 60 * 1000;
const isExpired = (record: VideoSeriesView) => record.status === "quoted" && quoteExpiresAt(record) <= Date.now();

// 后台只清理未执行过的首份报价。任何续作、已提交或已出片的记录必须沿用原 ID 重新核价。
function replaceableQuote(record: VideoSeriesView) {
    const { state, plan } = record;
    return (
        !plan.narration &&
        record.version === 1 &&
        isExpired(record) &&
        !state.mergeTaskId &&
        !state.outputResourceId &&
        plan.parts.length > 0 &&
        state.parts.length === plan.parts.length &&
        state.parts.every((part) => part.status === "waiting" && !part.taskId && !part.resourceId && !part.tailResourceId)
    );
}

function latestRecord(selected?: VideoSeriesView, polled?: VideoSeriesView) {
    return selected && polled && selected.id === polled.id && polled.version >= selected.version ? polled : selected;
}
const modes = { smart: "智能衔接", continuous: "连续续拍", independent: "独立分镜" };
const statuses = { quoted: "待确认", running: "制作中", paused: "已暂停", failed: "制作失败", done: "已完成", cancelling: "取消中", cancelled: "已取消" };
const inProgress = (row?: VideoSeriesView) => row?.status === "running" || row?.status === "cancelling";
const canCancel = (row: VideoSeriesView) => !!row.plan.narration && ["running", "paused", "failed", "quoted"].includes(row.status);
const canResume = (row: VideoSeriesView) => row.status === "paused" || row.status === "failed" || (!!row.plan.narration && row.status === "cancelled");
function narrationConsentIssue(record: VideoSeriesView) {
    const n = record.plan.narration;
    if (!n) return "";
    if (record.state.consentWithdrawn) return "授权已撤回";
    if (!n.consent) return "尚未确认授权";
    if (n.validUntil) {
        const until = Date.parse(n.validUntil);
        if (!Number.isFinite(until)) return "授权截止时间无效";
        if (until <= Date.now()) return "授权已到期";
    }
    return "";
}
function canRevoke(record: VideoSeriesView) {
    return record.plan.source === "digital-human" && !!record.plan.narration && !record.state.consentWithdrawn && ["running", "quoted", "paused", "failed", "cancelled", "done"].includes(record.status);
}
function canRetake(record: VideoSeriesView) {
    return (
        record.plan.source === "digital-human" &&
        !!record.plan.narration &&
        !narrationConsentIssue(record) &&
        (record.status === "done" || record.status === "failed") &&
        record.plan.parts.length > 0 &&
        record.state.parts.length === record.plan.parts.length &&
        record.state.parts.every((part) => part.status === "done" && !!part.resourceId && !!part.taskId)
    );
}
// 新报价只能替换选中的一个片段。沿用的素材、配音和完整计划不可被自动改为重新生成。
function checkRetakeQuote(previous: VideoSeriesView, next: VideoSeriesView, index: number) {
    if (
        next.id === previous.id ||
        next.status !== "quoted" ||
        !next.plan.narration ||
        next.plan.narration.fingerprint !== previous.plan.narration?.fingerprint ||
        next.state.parts.length !== previous.state.parts.length ||
        !validQuote(next) ||
        next.state.parts.some((part, i) => (i === index ? part.status !== "waiting" || !!part.taskId || !!part.resourceId : part.status !== "done" || part.resourceId !== previous.state.parts[i].resourceId))
    )
        throw new Error("重做报价与所选片段不符，请刷新原记录后核对。");
}
const clipStates = { waiting: "待制作", running: "生成中", failed: "失败", done: "已完成" };
const costFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const validCost = (value: number) => Number.isSafeInteger(value) && value >= 0;
const cost = (value: number) => (validCost(value) ? costFormatter.format(value / 1_000_000) + " 积分" : "暂无报价");
const secondsLabel = (ms: number) => ms / 1000 + " 秒";
const planDuration = (plan: VideoSeriesPlan) => (plan.narration ? secondsLabel(Math.ceil((plan.narration.totalSamples * 1000) / plan.narration.sampleRate)) : plan.totalSeconds + " 秒");
const errorText = (e: unknown) => (e instanceof Error ? e.message : "操作失败，请刷新后重试");

function remainingSeconds(seed: VideoSeriesSeed) {
    const baseMs = seed.baseResourceId ? (seed.baseDurationMs ?? 0) : 0;
    return Math.max(0, Math.floor((MAX_VIDEO_SERIES_SECONDS * 1000 - baseMs) / 1000));
}

function audioSeconds(seed: VideoSeriesSeed) {
    return seed.blocks.reduce((sum, block) => (block.references?.some((ref) => ref.kind === "audio") ? sum + Math.ceil(block.seconds ?? 0) : sum), 0);
}

// 本地读数只用于限制输入。报价和提交仍由服务端检查原片实际时长。
async function originalDuration(id: string, userId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const resource = await refreshResource(id);
    signal.throwIfAborted();
    if (resource.id !== id || resource.userId !== userId || resource.kind !== "video" || resource.status !== "ready") throw new Error("续拍原片不可用，请重新选择。");
    // 上传登记的时长可能被取整。仅用播放文件实测值限制输入，探测失败时交给后端核实。
    const url = new URL(resourceFileUrl(id), window.location.href);
    if (url.origin !== window.location.origin) return undefined;
    return probeMediaUrlDurationMs(url.href, "video", signal);
}

function edit(seed: VideoSeriesSeed): Editor {
    const limit = remainingSeconds(seed);
    const voice = audioSeconds(seed);
    let seconds: number | null = seed.totalSeconds ?? (voice || 30);
    // 只缩短默认目标，绝不把配音对应的时长静默压到剩余秒数。
    if (seed.blocks.some((block) => block.references?.some((ref) => ref.kind === "audio"))) seconds = Math.max(seconds, voice);
    else if (!limit) seconds = null;
    else if (seconds === 30) seconds = Math.min(seconds, limit);
    return { seed: { ...seed, blocks: seed.blocks.length ? seed.blocks : [{ text: "" }] }, seconds, custom: seconds == null || !presets.includes(seconds), mode: "smart", merge: true, prompts: {} };
}

// 只按原来的渠道或逻辑模型标识恢复。名称相同的其他渠道无法代替已停用的模型。
function currentModel(config: AiConfig, plan: VideoSeriesPlan) {
    return selectableModelsByCapability(config, "video").find((model) => {
        const channel = resolveModelChannel(config, model);
        if (channel.scope !== "system" || modelOptionName(model) !== plan.model) return false;
        const logical = logicalModelIDForConfig({ ...config, model });
        return plan.logicalModelId ? logical === plan.logicalModelId : !logical && !!plan.channelId && channel.id === plan.channelId;
    });
}

function continuation(config: AiConfig, plan: VideoSeriesPlan, resourceId: string, index: number): Editor {
    const model = currentModel(config, plan);
    if (!model) throw new Error("原模型或渠道当前不可用，请刷新模型目录，或返回创作页重新选择。");
    const part = plan.parts[index];
    const saved = plan.source === "digital-human" ? plan.performance : undefined;
    // 记录续拍没有新授权音轨，保留人物设定并转为自由表演。旧片台词不作为新段的提示词。
    const performance = saved?.format === "drive" ? { ...saved, format: "act" as const } : saved;
    // 续拍沿用作品规格和人物绑定。起始画面来自所选作品，旧音轨、首尾帧、动作素材和已播台词不再重复输入。
    const seed: VideoSeriesSeed = {
        source: plan.source,
        projectId: plan.projectId,
        config,
        model,
        ratio: plan.ratio,
        resolution: plan.resolution,
        generateAudio: part?.generateAudio ?? plan.generateAudio,
        personaId: plan.personaId,
        personaVersion: plan.personaVersion,
        performance,
        prefix: performance?.prompt,
        spoken: performance?.format === "speak",
        title: plan.title.replace(/ · 续拍$/, "").slice(0, 72) + " · 续拍",
        baseResourceId: resourceId,
        // 仍采用本段的普通商品图或定妆照；原首尾帧、动作视频、配音不跨段复播。
        blocks: [{ text: "", references: part?.references?.filter((ref) => ref.kind === "image" && ref.role !== "first_frame" && ref.role !== "last_frame") }],
    };
    return { ...edit(seed), audioReminder: saved?.format === "drive" || !!part?.references?.some((ref) => ref.kind === "audio") || seed.generateAudio === false };
}

function prepare(editor: Omit<Editor, "prompts" | "custom">): { plan?: VideoSeriesPlan; issue?: string } {
    const limit = remainingSeconds(editor.seed);
    if (!limit) return { issue: "原片剩余可追加时长不足 1 秒，请选择更短的原片。" };
    const voice = audioSeconds(editor.seed);
    if (voice > limit) return { issue: "已有配音超出可用时长，请先调整配音。" };
    if (voice && editor.seconds != null && editor.seconds < voice) return { issue: "需至少保留 " + voice + " 秒才能完整播放配音。" };
    if (!Number.isSafeInteger(editor.seconds) || editor.seconds == null || editor.seconds < 1 || editor.seconds > limit) return { issue: "请输入 1 至 " + limit + " 之间的整数秒数。" };
    if (editor.seed.blocks.some((block) => !block.text.trim() && !block.references?.some((ref) => ref.kind === "audio"))) return { issue: editor.seed.baseResourceId ? "请填写原片结束后要拍摄的内容。" : "请补充每段要生成的内容。" };
    try {
        const plan = planVideoSeries(editor.seed, editor.seconds, editor.mode, editor.merge);
        return { plan };
    } catch (e) {
        return { issue: errorText(e) };
    }
}

function EditorFields({ editor, change, busy }: { editor: Editor; change: (editor: Editor) => void; busy: boolean }) {
    const { seed, seconds, custom, mode, merge } = editor;
    const limit = remainingSeconds(seed);
    const minimum = Math.max(1, audioSeconds(seed));
    const adjusted = Object.keys(editor.prompts).length > 0;
    const disabled = busy || adjusted;
    function update(patch: Partial<Editor>) {
        change({ ...editor, ...patch });
    }
    return (
        <div className="vsd-stack">
            <div className="vsd-group">
                <strong>{seed.baseResourceId ? "新增时长" : "目标时长"}</strong>
                <p>{seed.baseResourceId ? (seed.baseDurationMs ? "原片 " + secondsLabel(seed.baseDurationMs) + " · 最多追加 " + limit + " 秒" : "原片时长将在报价前核对") : "最长 " + MAX_VIDEO_SERIES_SECONDS + " 秒"}</p>
                <Segmented<number>
                    block
                    aria-label="长视频时长"
                    disabled={disabled || minimum > limit}
                    options={[...presets.map((value) => ({ label: value + " 秒", value, disabled: value > limit || value < minimum })), { value: 0, label: "自定义" }]}
                    value={custom ? 0 : (seconds ?? 0)}
                    onChange={(v) => update({ custom: !v, seconds: v || seconds })}
                />
                {custom && limit > 0 && (
                    <InputNumber<number>
                        aria-label="自定义秒数"
                        placeholder={"1–" + limit}
                        disabled={disabled || minimum > limit}
                        value={seconds}
                        min={1}
                        max={limit}
                        step={1}
                        suffix="秒"
                        changeOnBlur={false}
                        onInput={(text) => update({ seconds: /^\d+$/.test(text) ? Number(text) : null })}
                        onChange={(v) => update({ seconds: v })}
                    />
                )}
            </div>
            <div className="vsd-group">
                <strong>分段方式</strong>
                <Segmented block aria-label="分段方式" value={mode} options={Object.entries(modes).map(([value, label]) => ({ value, label }))} disabled={disabled} onChange={(v) => update({ mode: v as VideoSeriesMode })} />
                <p>{mode === "continuous" ? "取上段尾帧衔接动作，部分渠道仅将其用作开场参考。" : mode === "smart" ? "结合分镜、参考素材和模型能力安排衔接，独立段会重新起镜。" : "每段按自己的提示和参考素材重新起镜，不沿用上一段尾帧。"}</p>
            </div>
            <div className="vsd-group">
                <div className="vsd-row">
                    <strong>自动合并</strong>
                    <Switch checked={merge} aria-label="自动合并" disabled={disabled} onChange={(v) => update({ merge: v })} />
                </div>
                <p>{merge ? (seed.baseResourceId ? "新片段接在原片之后，合并为新作品，保留原片。" : "分段完成后按取用时长合成一条视频。") : "仅保留各段原始视频，不自动裁剪、拼接。"}</p>
            </div>
            {adjusted && (
                <Popconfirm title="放弃已微调的分段提示词？" onConfirm={() => update({ prompts: {} })} disabled={busy} okText="重新规划" cancelText="保留微调">
                    <Button disabled={busy}>放弃微调并重新规划</Button>
                </Popconfirm>
            )}
            {seed.prefix && (
                <details>
                    <summary>沿用的创作设定</summary>
                    <p className="vsd-copy">{seed.prefix}</p>
                </details>
            )}
            {editor.audioReminder && <Alert type="info" showIcon title="不会复用上一段配音。需要新配音时，请回到原创作页配置后再续拍。" />}
            {seed.blocks.map((block, i) => {
                const name = seed.blocks.length > 1 ? "分镜 " + (i + 1) : seed.baseResourceId ? "续拍内容" : seed.spoken ? "台词" : "长视频描述";
                return (
                    <div key={i} className="vsd-group">
                        <div className="vsd-row">
                            <strong>{name}</strong>
                            {block.seconds != null && <small>原定 {block.seconds} 秒</small>}
                        </div>
                        <Input.TextArea
                            aria-label={name}
                            autoSize={{ minRows: seed.blocks.length > 1 ? 2 : 4, maxRows: 7 }}
                            disabled={disabled}
                            value={block.text}
                            placeholder={seed.baseResourceId ? "描述上一段结束后，人物、场景或镜头如何变化" : "填写画面、动作和镜头要求"}
                            onChange={(e) => update({ seed: { ...seed, blocks: seed.blocks.map((part, n) => (n === i ? { ...part, text: e.target.value } : part)) } })}
                        />
                        {block.references?.some((ref) => ref.kind === "audio") && <p>已附带参考音频，请核对时长及与画面的对应关系。</p>}
                    </div>
                );
            })}
        </div>
    );
}

function ClipActions({ id, title, onContinue, onRetake, disabled }: { id: string; title: string; onContinue?: () => void; onRetake?: () => void; disabled: boolean }) {
    const { message } = App.useApp();
    const [playing, setPlaying] = useState(false);
    const [error, setError] = useState(false);
    const [saving, setSaving] = useState(false);
    const storageKey = resourceStorageKey(id);
    async function save() {
        setSaving(true);
        try {
            await downloadBrowserMedia({ storageKey, fileName: title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_") + ".mp4" });
        } catch (e) {
            message.error(errorText(e));
        } finally {
            setSaving(false);
        }
    }
    return (
        <div className="vsd-group">
            {playing && <video aria-label={title} controls playsInline preload="metadata" src={resolveResourceVariantUrl(storageKey, "playback")} onError={() => setError(true)} onCanPlay={() => setError(false)} />}
            {error && <p role="alert">视频暂时无法预览，请检查素材是否可用。</p>}
            <div className="vsd-tools">
                <Button
                    size="small"
                    icon={<Play size={14} />}
                    aria-expanded={playing}
                    onClick={() => {
                        setPlaying(!playing);
                        setError(false);
                    }}
                >
                    {playing ? "收起" : "预览"}
                </Button>
                <Button size="small" icon={<Download size={14} />} loading={saving} onClick={() => void save()}>
                    下载
                </Button>
                {onContinue && (
                    <Button size="small" disabled={disabled} onClick={onContinue} icon={<ArrowRight size={14} />}>
                        续拍
                    </Button>
                )}
                {onRetake && (
                    <Popconfirm title="仅重做这段画面？" description="原作品保留，其他镜头不变。请复核重做后与相邻镜头的衔接。查看新报价不会扣费。" okText="查看新报价" cancelText="返回" onConfirm={onRetake} disabled={disabled}>
                        <Button size="small" disabled={disabled} icon={<RefreshCw size={14} />}>
                            仅重做此段
                        </Button>
                    </Popconfirm>
                )}
            </div>
        </div>
    );
}

function NarrationPermission({ record, operation, onRevoke }: { record: VideoSeriesView; operation?: Operation; onRevoke: () => void }) {
    const [confirming, setConfirming] = useState(false);
    const issue = narrationConsentIssue(record);
    const until = record.plan.narration?.validUntil;
    return (
        <div className="vsd-group" role="group" aria-label="当次授权">
            <div className="vsd-row">
                <strong>当次授权</strong>
                {canRevoke(record) && !confirming && (
                    <Button size="small" type="text" danger disabled={!!operation} onClick={() => setConfirming(true)}>
                        撤回当次授权
                    </Button>
                )}
            </div>
            {until && Number.isFinite(Date.parse(until)) ? (
                <p>
                    有效期至 <time dateTime={until}>{new Date(until).toLocaleString()}</time>（本地时间）
                </p>
            ) : (
                !until && <p>未设置截止时间</p>
            )}
            {issue && <Alert type="warning" showIcon title={issue + "，本计划不可继续生成或重做。"} />}
            {canRevoke(record) && confirming && (
                <div className="vsd-group" role="group" aria-label="确认撤回当次授权">
                    <p>撤回后本计划无法恢复，已提交的任务仍按实际结果结算。原作品保留，其他计划不受影响。</p>
                    <div className="vsd-tools">
                        <Button size="small" disabled={!!operation} onClick={() => setConfirming(false)}>
                            返回
                        </Button>
                        <Button size="small" danger disabled={!!operation} loading={operation === "revoke"} onClick={onRevoke}>
                            确认撤回
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}

function NarrationSummary({ record }: { record: VideoSeriesView }) {
    const { message } = App.useApp();
    const { state, plan } = record;
    const n = plan.narration!;
    const [saving, setSaving] = useState(false);
    const [checking, setChecking] = useState(false);
    const [bill, setBill] = useState<{ version: number; text: string }>();
    const costs = { done: 0, waiting: 0, running: 0, failed: 0 };
    for (const part of state.parts) costs[part.status] += part.amountMicrocredits;
    const taskIds = state.parts.flatMap((part) => (part.taskId ? [part.taskId] : []));
    const waiting = state.parts.flatMap((part, i) => (part.status === "waiting" ? [i + 1] : []));
    const retained = state.parts.some((part) => part.status === "done");
    // 完成状态只代表拿到了素材。只有任务账单返回的实收可计为已扣，查不到的旧账单保持待核实。
    async function checkCharges() {
        const session = captureUserSession();
        setChecking(true);
        try {
            const { listGenerationTasks } = await import("@/services/api/task-center");
            assertCurrentUserSession(session);
            const tasks = await listGenerationTasks(Math.max(100, taskIds.length), {}, undefined, session.signal);
            assertCurrentUserSession(session);
            const charges = new Map(tasks.map((task) => [task.id, task.billing]));
            let amount = 0,
                unknown = 0;
            for (const id of taskIds) {
                const billing = charges.get(id);
                if (billing?.status === "refunded") continue;
                if (billing?.status === "settled" && typeof billing.chargedMicrocredits === "number" && validCost(billing.chargedMicrocredits)) amount += billing.chargedMicrocredits;
                else unknown++;
            }
            setBill({ version: record.version, text: "当前片段任务已核实 " + (taskIds.length - unknown) + " 笔，实收 " + cost(amount) + (unknown ? "。另有 " + unknown + " 笔待结算或未在近期账单中找到。" : "。") });
        } catch (err) {
            if (!session.signal.aborted) message.error(errorText(err));
        } finally {
            setChecking(false);
        }
    }
    async function saveCaptions() {
        const session = captureUserSession();
        setSaving(true);
        try {
            let srt: string;
            // 续拍成片的时间原点在原片之前。直接下载渲染器生成的字幕，不能按整数秒反推原片时长。
            if (state.mergeTaskId && state.outputResourceId) {
                const { queryGenerationTask } = await import("@/services/api/task-center");
                assertCurrentUserSession(session);
                const task = await queryGenerationTask(state.mergeTaskId, { signal: session.signal });
                const result = JSON.parse(task.resultJson || "{}");
                if (task.id !== state.mergeTaskId || task.status !== "succeeded" || result?.resourceId !== state.outputResourceId || typeof result.subtitleSrt !== "string" || !result.subtitleSrt.trim())
                    throw new Error("成片字幕暂不可用，请核对合成结果。");
                srt = result.subtitleSrt;
            } else {
                const { narrationSrt } = await import("@/lib/digital-human/narration-cues");
                srt = narrationSrt(n.cues ?? [], n.sampleRate, n.totalSamples);
            }
            assertCurrentUserSession(session);
            const url = URL.createObjectURL(new Blob([srt], { type: "application/x-subrip;charset=utf-8" }));
            try {
                startBrowserDownload(url, plan.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_") + (state.outputResourceId ? "-成片" : "-配音") + ".srt");
            } finally {
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
        } catch (err) {
            if (!session.signal.aborted) message.error(errorText(err));
        } finally {
            setSaving(false);
        }
    }
    return (
        <>
            <div className="vsd-group">
                <div className="vsd-row">
                    <strong>视频总预算</strong>
                    <span>{cost(state.budgetMicrocredits ?? costs.done + costs.running + costs.waiting + costs.failed)}</span>
                </div>
                <p>
                    完成段报价 {cost(costs.done)} · 待制作 {cost(costs.waiting)}
                </p>
                {record.status === "quoted" && retained && (
                    <p>
                        总预算含沿用的镜头，已完成片段不重复收费。{waiting.length === 1 ? "本次只制作第 " + waiting[0] + " 段，" : ""}本次预计支付 {cost(state.amountMicrocredits)}。{waiting.length > 0 && "请在成片后复核前后镜头衔接。"}
                    </p>
                )}
                {(costs.running > 0 || costs.failed > 0) && <p>执行中或失败段报价 {cost(costs.running + costs.failed)}，请核对实际结算。</p>}
                {taskIds.length > 0 && (
                    <div className="vsd-tools">
                        <Button size="small" loading={checking} onClick={() => void checkCharges()}>
                            核对实收
                        </Button>
                        {bill?.version === record.version && <p role="status">{bill.text}</p>}
                    </div>
                )}
            </div>
            <div className="vsd-group">
                <div className="vsd-row">
                    <strong>原始配音</strong>
                    <span>{planDuration(plan)}</span>
                </div>
                <audio aria-label="试听原始配音" controls preload="none" src={resourceFileUrl(n.resourceId)} style={{ width: "100%" }} />
                <p>{n.mode === "reference" ? "音频切片将交给所选视频模型作参考，不保证口型同步。" : "仅在后期配音，视频模型不接收这条音轨。"}合成时保留完整配音，忽略新片段原声。</p>
                {!!n.cues?.length && (
                    <div className="vsd-tools">
                        <Button size="small" icon={<Download size={14} />} loading={saving} onClick={() => void saveCaptions()}>
                            {state.outputResourceId ? "成片字幕" : "配音字幕"} SRT
                        </Button>
                        <small>
                            {n.cues.length} 条{n.cues.some((c) => c.source === "estimated") ? " · 含估算时间" : ""}
                        </small>
                    </div>
                )}
                {!!n.markers?.length && (
                    <details>
                        <summary>表演标记 · {n.markers.length} 项</summary>
                        <div className="vsd-copy">
                            {n.markers.map((marker, index) => (
                                <p key={index}>
                                    {(marker.sample / n.sampleRate).toFixed(3)} 秒 · {marker.kind} · {marker.label}
                                </p>
                            ))}
                        </div>
                    </details>
                )}
            </div>
        </>
    );
}

function Parts({
    plan,
    item,
    onEdit,
    onContinue,
    onRetake,
    disabled,
}: {
    plan: VideoSeriesPlan;
    item?: VideoSeriesView;
    onEdit?: (index: number, text: string) => void;
    onContinue?: (id: string, index: number) => void;
    onRetake?: (index: number) => void;
    disabled: boolean;
}) {
    const generated = plan.parts.reduce((amount, part) => amount + part.seconds, 0);
    const batches = item?.state.batchEnds;
    const narration = plan.narration;
    return (
        <div className="vsd-stack">
            <div className="vsd-group">
                <div className="vsd-row">
                    <strong>
                        {plan.parts.length} 个片段{batches?.length ? " · " + batches.length + " 批" : ""}
                    </strong>
                    <span>
                        {plan.baseResourceId ? "新增" : "目标"} {planDuration(plan)}
                    </span>
                </div>
                <p>
                    模型共生成 {generated} 秒{generated > plan.totalSeconds ? (plan.merge ? "，各段按所选档位计费。合成时从片头取用标注的时长。" : "，按完整档位计费。已关闭合并，下载保留整段。") : "，按各段实际生成档位计费。"}
                </p>
            </div>
            {plan.parts.map((part, i) => {
                const stage = item?.state.parts[i];
                const batch = batches?.findIndex((end) => end > i) ?? -1;
                const duration = secondsLabel(part.useMs);
                const link = part.link ? (i === 0 ? "接原片尾帧" : "接上段尾帧") : i === 0 && !plan.baseResourceId ? "首段" : "独立起镜";
                const id = stage?.resourceId;
                return (
                    <article className="vsd-clip" key={i}>
                        <div className="vsd-row">
                            <strong>
                                {batch >= 0 ? "第 " + (batch + 1) + " 批 · " : ""}第 {i + 1} 段 · {link}
                            </strong>
                            {stage && <span>{stage.status === "done" ? "已完成" + (narration ? " · " + cost(stage.amountMicrocredits) : "") : cost(stage.amountMicrocredits)}</span>}
                        </div>
                        <p>
                            {part.seconds} 秒档{part.useMs !== part.seconds * 1000 ? (plan.merge ? " · 取前 " : " · 建议取前 ") + duration : " · 全段取用"}
                            {stage && stage.status !== "done" ? " · " + clipStates[stage.status] : ""}
                            {(part.generateAudio ?? plan.generateAudio) === false ? " · 静音生成" : ""}
                        </p>
                        {narration && (
                            <p>
                                配音位置 {(narration.boundaries[i] / narration.sampleRate).toFixed(3)}–{(narration.boundaries[i + 1] / narration.sampleRate).toFixed(3)} 秒
                            </p>
                        )}
                        {onEdit ? (
                            <Input.TextArea
                                aria-label={"第 " + (i + 1) + " 段提示词"}
                                value={part.prompt}
                                status={!part.prompt.trim() ? "error" : undefined}
                                autoSize={{ minRows: 2, maxRows: 5 }}
                                disabled={disabled}
                                onChange={(e) => onEdit(i, e.target.value)}
                            />
                        ) : (
                            <details>
                                <summary>分段提示词</summary>
                                <p className="vsd-copy">{part.prompt}</p>
                            </details>
                        )}
                        {id && stage.status === "done" && (
                            <ClipActions key={id} id={id} title={plan.title + "-第" + (i + 1) + "段"} onContinue={onContinue ? () => onContinue(id, i) : undefined} onRetake={onRetake ? () => onRetake(i) : undefined} disabled={disabled} />
                        )}
                    </article>
                );
            })}
        </div>
    );
}

type Opening = {
    session: ReturnType<typeof captureUserSession>;
    record?: VideoSeriesView;
    seed?: Promise<{ seed?: VideoSeriesSeed; error?: string }>;
    source: VideoSeriesSource;
    projectId?: string;
};

function Dialog({ opening, close }: { opening: Opening; close: () => void }) {
    const { source, projectId, session } = opening;
    const config = useEffectiveConfig();
    const [editor, setEditor] = useState<Editor>();
    const [seedError, setSeedError] = useState("");
    const [pane, setPane] = useState<"edit" | "list" | "detail">(opening.record ? "detail" : opening.seed ? "edit" : "list");
    const [selected, setSelected] = useState<VideoSeriesView | undefined>(opening.record);
    const [issued, setIssued] = useState("");
    const [operation, setOperation] = useState<Operation>();
    const [error, setError] = useState("");
    const pending = useRef<AbortController | null>(null);
    const body = useRef<HTMLDivElement>(null);
    const busy = !!operation;
    const { seed, seconds, mode, merge, prompts } = editor ?? {};
    // 微调单段时只改最终提示词，避免反复执行整批档位分配。
    const preview = useMemo(() => (seed && mode && merge !== undefined ? prepare({ seed, seconds: seconds ?? null, mode, merge }) : undefined), [seed, seconds, mode, merge]);
    const plan = useMemo(() => {
        if (!preview?.plan || !prompts) return;
        const { plan } = preview;
        const smartPerformance = plan.source === "digital-human" && plan.performance && plan.mode === "smart";
        const parts = plan.parts.map((part, i) => {
            // 手工调整的整段提示词始终原样保留，后台降级只允许去掉未编辑段落的自动衔接句。
            if (prompts[i] !== undefined) return { ...part, prompt: prompts[i] };
            return smartPerformance && i > 0 && part.link ? { ...part, autoLinkPrompt: true } : part;
        });
        return { ...plan, parts };
    }, [preview, prompts]);
    const [page, setPage] = useState(1);
    const key = ["video-series", session.scope, source, projectId ?? ""];
    const history = useQuery<VideoSeriesView[]>({
        queryKey: [...key, "list", page],
        queryFn: async ({ signal }) => {
            assertCurrentUserSession(session);
            const rows = await listVideoSeries(source, projectId, AbortSignal.any([signal, session.signal]), page);
            assertCurrentUserSession(session);
            for (const row of rows) checkScope(row.plan);
            return rows;
        },
        enabled: pane === "list",
        retry: false,
        refetchOnWindowFocus: true,
        refetchInterval: ({ state }) => (state.data?.some(inProgress) ? 4000 : false),
    });
    const list = history.data ?? [];
    async function readRecord(id: string, signal: AbortSignal) {
        assertCurrentUserSession(session);
        if (!id) throw new Error("未选择长视频记录。");
        const view = await getVideoSeries(id, AbortSignal.any([session.signal, signal]));
        checkScope(view.plan);
        if (view.id !== id) throw new Error("未能核对长视频记录。");
        return view;
    }
    // 后台更新会改变排序与所在页，详情不从当前列表推断进度。
    const detail = useQuery<VideoSeriesView>({
        queryKey: [...key, "detail", selected?.id],
        queryFn: ({ signal }) => readRecord(selected?.id ?? "", signal),
        enabled: pane === "detail" && !!selected?.id && !busy,
        retry: false,
        refetchOnWindowFocus: true,
        refetchInterval: ({ state }) => (inProgress(latestRecord(selected, state.data)) ? 4000 : false),
    });
    const remote = pane === "list" ? history : detail;
    const record = latestRecord(selected, detail.data);
    const changedQuote = record?.status === "quoted" && selected?.version !== record.version;
    const consentIssue = record ? narrationConsentIssue(record) : "";
    const consentDeadline = record?.plan.narration?.validUntil;
    const quoteDeadline = pane === "detail" && record?.status === "quoted" ? quoteExpiresAt(record) : 0;
    const expired = !!record && isExpired(record);
    // 报价和授权各有独立的截止时间，即使详情停止轮询也要及时关闭操作入口。
    const [clock, refreshClock] = useState(0);
    const deadlines = pane === "list" ? list.map((row) => Date.parse(row.plan.narration?.validUntil ?? "")) : [quoteDeadline, Date.parse(consentDeadline ?? "")];
    const expiresAt = Math.min(...deadlines.filter((timestamp) => timestamp > Date.now()));
    useEffect(() => {
        if (!Number.isFinite(expiresAt)) return;
        const timer = window.setTimeout(() => refreshClock((v) => v + 1), Math.min(2_147_483_647, expiresAt - Date.now() + 1));
        return () => window.clearTimeout(timer);
    }, [expiresAt, clock]);

    function checkScope(plan: VideoSeriesPlan | VideoSeriesSeed) {
        assertCurrentUserSession(session);
        if (getActiveUserScope() !== session.scope || plan.source !== source || (plan.projectId ?? "") !== (projectId ?? "")) throw new Error("账号或项目已切换，请重新打开长视频。");
    }

    // 新作品入口和历史片段续拍都在用户打开时查询，不在作品列表挂载时逐条请求。
    function beginEdit(next: Editor) {
        setSeedError("");
        const { seed } = next;
        if (!seed.baseResourceId) {
            setEditor(next);
            return;
        }
        const controller = new AbortController();
        pending.current = controller;
        const signal = AbortSignal.any([controller.signal, session.signal]);
        setEditor(undefined);
        void originalDuration(seed.baseResourceId, session.userId, signal)
            .then((baseDurationMs) => {
                signal.throwIfAborted();
                checkScope(seed);
                setEditor({ ...next, ...edit({ ...seed, baseDurationMs }) });
            })
            .catch((e) => {
                if (!signal.aborted) setSeedError(errorText(e));
            })
            .finally(() => {
                if (pending.current === controller) pending.current = null;
            });
    }

    useEffect(() => {
        let alive = true;
        if (opening.seed)
            void opening.seed.then(({ seed, error }) => {
                if (!alive) return;
                if (!seed) {
                    setSeedError(error || "无法读取创作设置，请关闭后重试。");
                    return;
                }
                try {
                    checkScope(seed);
                    beginEdit(edit(seed));
                } catch (e) {
                    setSeedError(errorText(e));
                }
            });
        const invalidate = () => close();
        const unsubscribe = subscribeUserSessionInvalidation(invalidate);
        session.signal.addEventListener("abort", invalidate, { once: true });
        return () => {
            alive = false;
            unsubscribe();
            session.signal.removeEventListener("abort", invalidate);
            pending.current?.abort();
        };
    }, [opening]);
    useEffect(() => {
        if (body.current) body.current.scrollTop = 0;
    }, [pane, selected?.id, page]);

    function openList() {
        if (pane === "edit") setPage(1);
        setPane("list");
        setError("");
    }
    function openDetail(item: VideoSeriesView) {
        setSelected(item);
        setPane("detail");
        setError("");
    }
    function extend(id: string, index: number) {
        if (!record || !id || busy) return;
        try {
            checkScope(record.plan);
            const issue = narrationConsentIssue(record);
            if (issue) throw new Error(issue + "，请重新确认素材授权并创建新计划。");
            beginEdit(continuation(config, record.plan, id, index));
            setIssued("");
            setError("");
            setPane("edit");
        } catch (e) {
            setError(errorText(e));
        }
    }

    async function operate(action: Operation, partIndex?: number) {
        if (pending.current) return;
        const controller = new AbortController();
        pending.current = controller;
        setOperation(action);
        setError("");
        try {
            const signal = AbortSignal.any([controller.signal, session.signal]);
            let result: VideoSeriesView;
            if (action === "quote") {
                if (!seed || !plan?.parts.length || plan.parts.some((part) => !part.prompt.trim())) throw new Error("请补充所有片段的提示词。");
                for (const [i, part] of plan.parts.entries()) {
                    const problem = modelPromptLengthError(seed.config, seed.model, "video", part.prompt);
                    if (problem || Array.from(part.prompt).length > 32000) throw new Error("第 " + (i + 1) + " 段 · " + (problem || "提示词不能超过 32000 字。"));
                }
                checkScope(plan);
                result = await quoteVideoSeries(plan, signal);
            } else {
                if (!record || !record.id || !(record.version > 0)) throw new Error("记录状态不完整，请刷新后重试。");
                checkScope(record.plan);
                const issue = narrationConsentIssue(record);
                if (issue && (action === "start" || action === "requote" || action === "retake")) throw new Error(issue + "，请重新核实授权并创建新计划。");
                if (action === "revoke" && !canRevoke(record)) throw new Error("当前状态无法撤回授权，请刷新后核对。");
                if (action === "start" && isExpired(record)) throw new Error("报价已过期，请重新核价。");
                if (action === "start" && (changedQuote || record.status !== "quoted" || !validQuote(record))) throw new Error("报价不完整，请重新核价。");
                if (action === "pause" && record.status !== "running") throw new Error("任务状态已变化，请刷新。");
                if (action === "cancel" && !canCancel(record)) throw new Error("当前状态不支持取消。");
                if (action === "requote" && record.status !== "quoted" && !canResume(record)) throw new Error("当前状态不支持重新核价。");
                if (action === "retake") {
                    if (!canRetake(record) || partIndex === undefined || !Number.isSafeInteger(partIndex) || !record.state.parts[partIndex]) throw new Error("当前片段不可重做，请刷新进度后再试。");
                    result = await quoteNarrationRetake(record, partIndex, signal);
                    checkRetakeQuote(record, result, partIndex);
                } else if (action === "requote" && replaceableQuote(record)) {
                    // 先排除其他窗口已启动的情况。只有这份过期首报被清理时，才允许按留存计划重新询价。
                    const latest = await readRecord(record.id, signal).catch((e) => {
                        if (e instanceof ApiError && (e.status === 404 || e.code === 404)) return undefined;
                        throw e;
                    });
                    signal.throwIfAborted();
                    if (latest && !replaceableQuote(latest)) {
                        openDetail(latest);
                        setError("制作进度已变化，请核对最新状态。");
                        return;
                    }
                    checkScope(record.plan);
                    result = await quoteVideoSeries(record.plan, signal);
                } else {
                    result = await controlVideoSeries(record, action, signal);
                    if (result.id !== record.id && !(action === "requote" && record.version === 1 && record.status === "quoted" && result.version === 1)) throw new Error("操作结果与当前记录不匹配，请刷新。");
                }
            }
            signal.throwIfAborted();
            checkScope(result.plan);
            if (action === "revoke" && !result.state.consentWithdrawn) throw new Error("未能确认授权已撤回，请刷新后核对。");
            if (!result.id || !(result.version > 0)) throw new Error("未能核实任务记录，请刷新后查看。");
            if ((action === "quote" || action === "requote") && result.status !== "quoted") throw new Error("未收到待确认报价，请刷新后查看。");
            if (action === "quote" || (action === "requote" && record?.id === issued)) setIssued(result.id);
            if (action === "quote" || result.id !== record?.id) setPage(1);
            if (action === "start" && result.id === issued) {
                setEditor(undefined);
                setIssued("");
            }
            openDetail(result);
        } catch (e) {
            if (controller.signal.aborted || session.signal.aborted) return;
            setError(errorText(e));
            if (action !== "quote") void detail.refetch();
        } finally {
            if (pending.current === controller && !controller.signal.aborted) {
                pending.current = null;
                setOperation(undefined);
            }
        }
    }

    const quoteReady = record && record.status === "quoted" && validQuote(record);
    const done = record?.state.parts.filter((p) => p.status === "done").length ?? 0;
    const recordModel = record && currentModel(config, record.plan);
    const model = pane === "edit" && editor ? modelSelectionLabel(editor.seed.config, editor.seed.model) : recordModel ? modelSelectionLabel(config, recordModel) : "原模型当前不可用";
    const description = pane === "edit" ? editor?.seed : record?.plan;
    const title = pane === "list" ? "长视频记录" : pane === "edit" ? (editor?.seed.baseResourceId ? "续拍视频" : "制作长视频") : record ? statuses[record.status] : "长视频";
    const label = (i: number, text: string) => {
        if (!editor || !preview?.plan) return;
        const prompts = { ...editor.prompts };
        if (text === preview.plan.parts[i].prompt) delete prompts[i];
        else prompts[i] = text;
        setEditor({ ...editor, prompts });
    };
    const canQuote = !!plan?.parts.length && plan.parts.every((p) => p.prompt.trim());
    const backToEdit = () => {
        setError("");
        setPane("edit");
    };
    return (
        <AppModal flush open centered closable={false} mask={{ closable: false }} aria-label={title} footer={null} width="min(900px, 96vw)" onCancel={close}>
            <section className="vsd-shell" onClick={(e) => e.stopPropagation()}>
                <header className="vsd-header">
                    {pane === "detail" && <Button type="text" icon={<ArrowLeft size={17} />} disabled={busy} aria-label="返回长视频记录" onClick={openList} />}
                    <h2>{title}</h2>
                    {pane === "edit" && (
                        <Button type="text" icon={<History size={16} />} disabled={busy || (!editor && !seedError)} onClick={openList}>
                            长视频记录
                        </Button>
                    )}
                    {pane === "list" && editor && (
                        <Button type="text" disabled={busy} onClick={backToEdit}>
                            返回编辑
                        </Button>
                    )}
                    {pane !== "edit" && <Button type="text" disabled={busy} loading={remote.isFetching} aria-label="刷新长视频记录" title="刷新" icon={<RefreshCw size={16} />} onClick={() => void remote.refetch()} />}
                    <Button type="text" icon={<X size={18} />} aria-label="关闭" onClick={close} />
                </header>
                <div ref={body} className="vsd-body thin-scrollbar">
                    {pane !== "list" && description && (
                        <div className="vsd-summary">
                            <strong>{description.title}</strong>
                            <span>{[model, description.ratio, description.resolution?.replace(/^(\d+)p?$/i, "$1P")].filter(Boolean).join(" · ")}</span>
                        </div>
                    )}
                    {pane !== "edit" && remote.isError && !(pane === "detail" && record && replaceableQuote(record)) && <Alert type="warning" showIcon title="暂未同步最新进度，请刷新后核对。" />}
                    {pane === "edit" &&
                        !editor &&
                        (seedError ? (
                            <Alert type="error" showIcon title={seedError} />
                        ) : (
                            <div className="vsd-empty">
                                <Spin />
                                正在读取创作设置…
                            </div>
                        ))}
                    {pane === "edit" && editor && (
                        <div className="vsd-grid">
                            <div className="vsd-stack">
                                {editor.seed.baseResourceId && (
                                    <div className="vsd-group">
                                        <strong>续拍原片</strong>
                                        <ClipActions key={editor.seed.baseResourceId} id={editor.seed.baseResourceId} title={editor.seed.title + "-原片"} disabled={busy} />
                                    </div>
                                )}
                                <EditorFields editor={editor} change={setEditor} busy={busy} />
                            </div>
                            <div className="vsd-panel">
                                {plan ? (
                                    <Parts plan={plan} disabled={busy} onEdit={label} />
                                ) : (
                                    <div className="vsd-empty">
                                        <Clapperboard size={24} />
                                        <span>{preview?.issue || "填写内容后查看分段。"}</span>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}
                    {pane === "list" && (
                        <div className="vsd-list">
                            {history.isPending ? (
                                <div className="vsd-empty">
                                    <Spin />
                                    正在读取记录…
                                </div>
                            ) : (
                                !history.isError &&
                                !list.length && (
                                    <div className="vsd-empty">
                                        <History size={24} />
                                        {page === 1 ? "暂无长视频记录" : "本页没有更多记录，请返回上一页。"}
                                    </div>
                                )
                            )}
                            {list.map((row) => (
                                <button key={row.id} type="button" className="vsd-record" onClick={() => openDetail(row)}>
                                    <span>
                                        <strong>{row.plan.title}</strong>
                                        <small>
                                            {new Date(row.updatedAt).toLocaleString()} · {row.plan.baseResourceId ? "新增 " : ""}
                                            {planDuration(row.plan)} · {row.plan.parts.length} 段{row.plan.narration ? " · 连续配音" : ""}
                                        </small>
                                    </span>
                                    <span>{narrationConsentIssue(row) || (isExpired(row) ? "报价已过期" : statuses[row.status])}</span>
                                    <ArrowRight size={15} />
                                </button>
                            ))}
                        </div>
                    )}
                    {pane === "detail" && record && (
                        <div className="vsd-grid">
                            <div className="vsd-stack">
                                <div className="vsd-group">
                                    <div className="vsd-row">
                                        <strong>{modes[record.plan.mode]}</strong>
                                        <span>{record.plan.merge ? "自动合并" : "分别保存"}</span>
                                    </div>
                                    {record.status !== "quoted" && (
                                        <Progress percent={Math.round((done / Math.max(1, record.plan.parts.length)) * 100)} showInfo={false} status={record.status === "failed" ? "exception" : record.status === "done" ? "success" : "normal"} />
                                    )}
                                    <p>
                                        {expired ? "报价已过期" : record.state.stage || statuses[record.status]} · 已完成 {done}/{record.plan.parts.length} 段
                                    </p>
                                    {record.state.error && <Alert type="error" showIcon title={record.state.error} />}
                                    {changedQuote && (
                                        <Alert
                                            type="warning"
                                            showIcon
                                            title="其他窗口更新了报价，请重新核对。"
                                            action={
                                                <Button size="small" onClick={() => openDetail(record)}>
                                                    查看新报价
                                                </Button>
                                            }
                                        />
                                    )}
                                    {!consentIssue && expired && <Alert type="warning" showIcon title={record.plan.narration ? "报价已过期，请重新核价。若首份报价已清理，请从配音编辑区重新准备。" : "报价已超过 30 分钟，请重新核价后再确认。"} />}
                                    {!consentIssue && record.status === "quoted" && !expired && !quoteReady && <Alert type="warning" showIcon title="报价数据不完整，请重新核价。" />}
                                </div>
                                {record.plan.narration && <NarrationPermission key={"consent-" + record.id} record={record} operation={operation} onRevoke={() => void operate("revoke")} />}
                                {record.plan.narration && <NarrationSummary key={record.id} record={record} />}
                                {record.state.outputResourceId && (
                                    <div className="vsd-output">
                                        <h3>合并成片</h3>
                                        <ClipActions
                                            key={record.state.outputResourceId}
                                            id={record.state.outputResourceId}
                                            title={record.plan.title + "-成片"}
                                            disabled={busy || !!consentIssue || (!!record.plan.narration && record.plan.narration.totalSamples > (MAX_VIDEO_SERIES_SECONDS - 1) * record.plan.narration.sampleRate)}
                                            onContinue={() => extend(record.state.outputResourceId!, record.plan.parts.length - 1)}
                                        />
                                        {record.plan.narration && <p>普通续拍含原片最长 {MAX_VIDEO_SERIES_SECONDS} 秒。需要新配音或更长时长时，请在数字人导演台选择成片并添加新配音。</p>}
                                    </div>
                                )}
                                {record.plan.baseResourceId && (
                                    <div className="vsd-group">
                                        <strong>续拍原片</strong>
                                        <ClipActions key={record.plan.baseResourceId} id={record.plan.baseResourceId} title={record.plan.title + "-原片"} disabled={busy} />
                                    </div>
                                )}
                                {!consentIssue && canResume(record) && <p>重新核价后需再次确认。已完成的片段会保留。</p>}
                            </div>
                            <div className="vsd-panel">
                                <Parts plan={record.plan} item={record} onContinue={record.plan.narration ? undefined : extend} onRetake={canRetake(record) ? (index) => void operate("retake", index) : undefined} disabled={busy} />
                            </div>
                        </div>
                    )}
                </div>
                {error && (
                    <div className="vsd-error" role="alert">
                        {error}
                    </div>
                )}
                {pane === "edit" && editor && (
                    <footer className="vsd-footer">
                        <p>先查看逐段报价，确认后才生成。</p>
                        <Button type="primary" disabled={!canQuote} loading={operation === "quote"} onClick={() => void operate("quote")}>
                            查看报价
                        </Button>
                    </footer>
                )}
                {pane === "list" && (page > 1 || list.length >= pageSize) && (
                    <footer className="vsd-footer" aria-label="长视频记录分页">
                        <Button disabled={page <= 1 || history.isFetching} onClick={() => setPage((p) => p - 1)}>
                            上一页
                        </Button>
                        <span aria-live="polite">第 {page} 页</span>
                        <Button disabled={list.length < pageSize || history.isFetching} onClick={() => setPage((p) => p + 1)}>
                            下一页
                        </Button>
                    </footer>
                )}
                {pane === "detail" && record && (
                    <footer className="vsd-footer">
                        {canCancel(record) && (
                            <Popconfirm title="取消本次连续生成？" description="将停止提交后续片段。已提交的任务仍可能产生费用，已完成的片段将保留。" okText="取消制作" cancelText="返回" disabled={busy} onConfirm={() => void operate("cancel")}>
                                <Button danger disabled={busy} loading={operation === "cancel"}>
                                    取消制作
                                </Button>
                            </Popconfirm>
                        )}
                        {record.status === "cancelling" && <p role="status">已停止提交新片段，正在核对已提交任务。</p>}
                        {record.status === "quoted" && (
                            <>
                                <strong>
                                    {expired ? "过期报价 " : record.plan.narration && done ? "本次预计支付 " : done ? "剩余预计 " : "预计合计 "}
                                    {cost(record.state.amountMicrocredits)}
                                </strong>
                                {issued === record.id && editor && !done && (
                                    <Button disabled={busy} onClick={backToEdit}>
                                        调整方案
                                    </Button>
                                )}
                                <Button disabled={busy || !!consentIssue} loading={operation === "requote"} onClick={() => void operate("requote")}>
                                    重新核价
                                </Button>
                                <Button type="primary" disabled={!quoteReady || busy || changedQuote || expired || !!consentIssue} loading={operation === "start"} onClick={() => void operate("start")}>
                                    确认{done ? "继续" : "生成"}
                                </Button>
                            </>
                        )}
                        {record.status === "running" && (
                            <>
                                <p>关闭后在后台继续。暂停后，已提交的片段仍会完成。</p>
                                <Button icon={<Pause size={14} />} disabled={busy} loading={operation === "pause"} onClick={() => void operate("pause")}>
                                    暂停后续
                                </Button>
                            </>
                        )}
                        {canResume(record) && (
                            <Button type="primary" disabled={busy || !!consentIssue} loading={operation === "requote"} onClick={() => void operate("requote")}>
                                {record.plan.narration ? "核对任务并重新报价" : "重新核价"}
                            </Button>
                        )}
                        {operation === "retake" && <p role="status">正在核对单段报价…</p>}
                        {record.status === "done" && (
                            <Button disabled={busy} onClick={openList}>
                                查看全部记录
                            </Button>
                        )}
                    </footer>
                )}
            </section>
        </AppModal>
    );
}

function validQuote(record: VideoSeriesView) {
    const { state, plan } = record;
    if (!Number.isFinite(quoteExpiresAt(record)) || !validCost(state.amountMicrocredits) || !plan.parts.length || state.parts.length !== plan.parts.length) return false;
    let total = 0;
    let retained = 0;
    for (const part of state.parts) {
        if (part.status === "done") {
            if (plan.narration && (!part.resourceId || !validCost(part.amountMicrocredits))) return false;
            retained += part.amountMicrocredits;
            continue;
        }
        if (part.status !== "waiting" || !validCost(part.amountMicrocredits)) return false;
        total += part.amountMicrocredits;
    }
    if (plan.narration && (!plan.narration.consent || !validCost(total + retained) || total + retained !== (state.budgetMicrocredits ?? 0))) return false;
    return total === state.amountMicrocredits;
}

// 长配音沿用长视频历史和版本锁，通过已报价记录进入详情，不再经过 120 秒规划器。
export function NarrationRecordDialog({ record, onClose }: { record: VideoSeriesView; onClose: () => void }) {
    const [opening] = useState<Opening>(() => ({ session: captureUserSession(), record, source: "digital-human" }));
    if (workspaceTeamId || opening.session.scope !== getActiveUserScope() || record.plan.source !== "digital-human" || !record.plan.narration || record.plan.projectId || !record.id) return null;
    return <Dialog opening={opening} close={onClose} />;
}

// 作品区会同时挂载大量续拍按钮。只有用户打开这一项时才读取创作上下文、模型目录与历史。
export function VideoSeriesEntry({ source, projectId, buildSeed, label, disabled, compact, historyOnly }: EntryProps) {
    const [opening, setOpening] = useState<Opening>();
    const active = opening && opening.source === source && opening.projectId === projectId && opening.session.scope === getActiveUserScope();
    function open() {
        if (disabled || active || workspaceTeamId || (!historyOnly && !buildSeed)) return;
        const session = captureUserSession();
        const seed = historyOnly
            ? undefined
            : Promise.resolve()
                  .then(() => {
                      assertCurrentUserSession(session);
                      return buildSeed!();
                  })
                  .then(
                      (seed) => ({ seed }),
                      (e) => ({ error: errorText(e) }),
                  );
        setOpening({ session, source, projectId, seed });
    }
    const Icon = historyOnly ? History : Clapperboard;
    const enabled = !!historyOnly || !!buildSeed;
    return (
        <>
            <Button
                htmlType="button"
                size={compact ? "small" : "middle"}
                disabled={disabled || !enabled || !!workspaceTeamId || (source === "ecommerce" && !projectId)}
                icon={compact ? undefined : <Icon size={16} />}
                onClick={(e) => {
                    e.stopPropagation();
                    open();
                }}
            >
                {label || (historyOnly ? "长视频记录" : "长视频")}
            </Button>
            {active && <Dialog opening={opening} close={() => setOpening(undefined)} />}
        </>
    );
}
