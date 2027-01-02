import { useEffect, useRef, useState } from "react";
import { App, Button } from "antd";
import "./continuity-desk.css";
import { ModelPicker } from "@/components/model-picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { captureVideoFrames, formatVideoFrameTime } from "@/lib/canvas/canvas-video-frame";
import { createClientUUID } from "@/lib/client-id";
import type { ContinuityShot } from "@/lib/drama/continuity";
import { visualDuration, visualFrameEvidence, visualIssueSamples, type VisualSample } from "@/lib/drama/visual-samples";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { modelCompatibilityError, resolveCompatibleModel } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getDramaEpisode, type DramaEpisodeDetail } from "@/services/api/drama";
import type { DramaQualityIssue, DramaQualityReport } from "@/services/api/drama-quality";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel } from "@/services/api/logical-models";
import { ApiError } from "@/services/api/request";
import { createGenerationTask, isGenerationTaskTerminalError, waitForGenerationTask, type CreateTaskInput } from "@/services/api/task-center";
import { blobToDataUrl } from "@/services/api/video-response";
import { getCachedResourceBlob } from "@/services/resource-blob-cache";
import { modelOptionName, resolveModelChannel, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

const requirements = { capability: "text" as const, input: { imageCount: 2, textCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 } };
const prompt =
    "你是短剧场记。按图一、图二顺序对照可见人物的造型服装、商品或道具、空间方位、光线和动作衔接。只描述两帧能直接支持的差异，分别指出画面证据、可能的机位影响和建议复核点。不同角度、遮挡或信息不足时写明无法判断，不猜测身份、剧情或画外内容。仅凭两帧不能判断整段是否合格。简洁中文，不超过 300 字。";

type Still = { url: string; time: number };
type Pair = { projectId: string; first: VisualSample; second: VisualSample };
type Approval = { model: string; a: Still; b: Still; limit: number; cost: string };
type Submission = { input: CreateTaskInput; taskId?: string; approval: Approval };

function sampleLabel(item: VisualSample) {
    return `第 ${item.number} 集 · 镜 ${item.shot.position + 1} · 段修订 ${item.segment.revision}`;
}

function FramePicker({ item, index, still, onChange, disabled }: { item: VisualSample; index: number; still?: Still; onChange: (value?: Still) => void; disabled: boolean }) {
    const segment = item.segment;
    const max = Math.max(0, visualDuration(segment) - 1);
    const offset = Math.min(150, (item.endMs - item.startMs) / 2);
    const [position, setPosition] = useState(Math.min(max, Math.max(0, item.sampleMs ?? Math.round(index === 0 ? item.endMs - offset : item.startMs + offset))));
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        let canceled = false;
        setError("");
        const timer = window.setTimeout(async () => {
            try {
                const blob = await getCachedResourceBlob("resource:" + segment.videoResourceId);
                if (canceled) return;
                if (!blob) throw new Error("视频暂不可用");
                const {
                    frames: [frame],
                } = await captureVideoFrames(blob, [position], 768);
                if (canceled) return;
                const url = await blobToDataUrl(frame.blob);
                if (!canceled) onChange({ url, time: frame.timeMs });
            } catch (e) {
                if (!canceled) setError(e instanceof Error ? e.message : "取帧失败");
            }
        }, 200);
        return () => {
            canceled = true;
            window.clearTimeout(timer);
        };
    }, [position, segment.videoResourceId, retry, onChange]);
    return (
        <div className="min-w-0">
            <strong>{sampleLabel(item)}</strong>
            <div className="continuity-frame">
                {still ? (
                    <img alt={sampleLabel(item)} src={still.url} />
                ) : error ? (
                    <div>
                        {error}
                        <Button size="small" onClick={() => setRetry((r) => r + 1)}>
                            重试
                        </Button>
                    </div>
                ) : (
                    "正在提取画面…"
                )}
            </div>
            <label>
                第 {segment.index + 1} 段 · {formatVideoFrameTime(still?.time ?? position)}
                <input
                    className="w-full"
                    aria-label={`画面 ${index + 1} 取帧时间`}
                    aria-valuetext={formatVideoFrameTime(position)}
                    disabled={disabled}
                    type="range"
                    step={1}
                    min={0}
                    max={max}
                    value={position}
                    onChange={(e) => {
                        onChange();
                        setPosition(e.currentTarget.valueAsNumber);
                    }}
                />
            </label>
            <small>
                本镜估计区间 {formatVideoFrameTime(item.startMs)} – {formatVideoFrameTime(item.endMs)}
            </small>
        </div>
    );
}

// 模型响应可能跨越重新剪辑或换版。只在两个来源仍与本次提交相符时展示。
async function assertCurrentFrames({ projectId, first, second }: Pair, signal: AbortSignal) {
    const boards = new Map<string, DramaEpisodeDetail>();
    for (const { shot, segment } of [first, second]) {
        const detail = boards.get(shot.episodeId) ?? (await getDramaEpisode(projectId, shot.episodeId, signal));
        boards.set(shot.episodeId, detail);
        const latest = detail.segments.find((s) => s.id === segment.id);
        if (
            !latest ||
            latest.videoStatus === "stale" ||
            latest.index !== segment.index ||
            latest.revision !== segment.revision ||
            latest.videoResourceId !== segment.videoResourceId ||
            visualDuration(latest) !== visualDuration(segment) ||
            !detail.shots.some((s) => s.id === shot.id && s.updatedAt === shot.updatedAt && s.segmentIndex === latest.index && !s.deleteAfter)
        ) {
            throw new Error("视频或分镜已经变化，本次意见仅对应旧版本，请刷新后核对。");
        }
    }
}

function FrameReview({ projectId, first, second }: Pair) {
    const [a, changeA] = useState<Still>();
    const [b, changeB] = useState<Still>();
    const config = useEffectiveConfig();
    const credits = useUserStore((s) => s.features.creditsEnabled);
    const [choice, setChoice] = useState("");
    const model = choice || resolveCompatibleModel(config, config.textModel, requirements);
    const stale = [first, second].some((item) => item.segment.videoStatus === "stale");
    const modelIssue = model ? modelCompatibilityError(config, model, requirements) : "请选择支持两张图片的文本模型";
    const [answer, setAnswer] = useState<{ approval: Approval; result: string }>();
    const [approval, setApproval] = useState<Approval>();
    const [recover, setRecover] = useState<Submission>();
    const active = useRef<AbortController | null>(null);
    const [pending, setPending] = useState(false);
    const [session] = useState(() => captureUserSession());
    const { message } = App.useApp();
    useEffect(() => () => active.current?.abort(), []);
    const repeated = first.segment.videoResourceId === second.segment.videoResourceId && a && b && a.time === b.time;
    const blocked = !a || !b || !model || !!modelIssue || repeated || stale;

    async function perform(work: (signal: AbortSignal) => Promise<void>) {
        if (active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setPending(true);
        try {
            assertCurrentUserSession(session);
            await work(controller.signal);
        } catch (e) {
            if (!controller.signal.aborted) void message.error(e instanceof Error ? e.message : "画面对照失败");
        } finally {
            active.current = null;
            setPending(false);
        }
    }

    function compare() {
        if (!a || !b || blocked || approval || recover) return;
        void perform(async (signal) => {
            let limit = 0;
            let cost = "未启用积分计费，实际渠道可能收费。";
            if (resolveModelChannel(config, model).scope !== "system") {
                cost = "自定义渠道单独计费，费用请以渠道账单为准。";
            } else if (credits) {
                const spec = systemModelQuoteRequest(config, model, "text", requirements);
                if (!spec) throw new Error("无法确认当前模型价格，请更换模型后再试。");
                const { quote } = await quoteModel(spec, signal);
                if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) throw new Error("未获得有效报价，请重新核价。");
                limit = quote.amountMicrocredits;
                cost = `本次最多扣除 ${limit / 1_000_000} 积分。费用如超出上限将停止提交。`;
            }
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            setApproval({ model, a, b, limit, cost });
        });
    }

    function submit(approved: Approval, prior?: Submission) {
        if (active.current) return;
        setApproval(undefined);
        if (a !== approved.a || b !== approved.b || (!prior && (blocked || approved.model !== model))) {
            void message.warning("对照输入已变化，请重新确认。");
            return;
        }
        void perform(async (signal) => {
            let submission = prior;
            if (!submission) {
                const operation = createClientUUID();
                const input = await prepareBackendGenerationTask({
                    projectId,
                    mode: "text",
                    config: { ...config, model, textModel: model, taskWorkflowProvider: "model" },
                    prompt,
                    signal,
                    clientOperationId: operation,
                    metadata: {
                        source: "drama-continuity",
                        episodeId: first.shot.episodeId,
                        shotId: first.shot.id,
                        secondEpisodeId: second.shot.episodeId,
                        secondShotId: second.shot.id,
                        visualFrames: [visualFrameEvidence(first, approved.a.time), visualFrameEvidence(second, approved.b.time)],
                        visualLimitMicrocredits: approved.limit,
                    },
                    referenceImages: [approved.a, approved.b].map(({ url }, i) => ({ id: "frame-" + i, name: "画面" + (i + 1) + ".png", type: "image/png", dataUrl: url })),
                });
                submission = { input: { ...input, idempotencyKey: operation }, approval: approved };
            }
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            setAnswer(undefined);
            let completed = false;
            try {
                const taskId = submission.taskId ?? (await createGenerationTask(submission.input)).id;
                submission = { ...submission, taskId };
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                const task = await waitForGenerationTask(taskId, { signal });
                completed = true;
                setRecover(undefined);
                const result = parseBackendGenerationResult(task);
                if (!result.text?.trim()) throw new Error("模型没有返回核对意见");
                await assertCurrentFrames({ projectId, first, second }, signal);
                assertCurrentUserSession(session);
                signal.throwIfAborted();
                setAnswer({ approval: approved, result: result.text });
            } catch (error) {
                const rejected = completed || isGenerationTaskTerminalError(error) || (error instanceof ApiError && error.status && error.status < 500 && error.status !== 408);
                if (!signal.aborted) setRecover(rejected ? undefined : submission);
                throw error;
            }
        });
    }

    const locked = pending || !!approval || !!recover;
    return (
        <>
            <p>拖动滑杆在段内选帧，预览不会调用模型。仅对照两张静帧，运动、声音与整段质量仍需审片。</p>
            <div className="continuity-pair">
                <FramePicker index={0} item={first} still={a} onChange={changeA} disabled={locked} />
                <FramePicker index={1} item={second} still={b} onChange={changeB} disabled={locked} />
            </div>
            {stale && <p role="status">视频已过期，暂时仅可查看旧画面。</p>}
            {repeated && <p>两张预览为同一帧，请调整时间。</p>}
            <ModelPicker config={config} capability="text" value={model} onChange={setChoice} requirements={requirements} disabled={locked} fullWidth showSelectedPrice />
            {modelIssue && <p>{modelIssue}</p>}
            {recover ? (
                <div className="flex flex-wrap items-center gap-2">
                    <Button loading={pending} onClick={() => submit(recover.approval, recover)}>
                        {recover.taskId ? "取回原任务" : "核对原提交"}
                    </Button>
                    <small>仅核对原操作号，不新建另一份对照。</small>
                </div>
            ) : (
                <Button type="primary" loading={pending} onClick={compare} disabled={Boolean(blocked || approval)}>
                    AI 对照两帧 · 可能收费
                </Button>
            )}
            {answer && a === answer.approval.a && b === answer.approval.b && model === answer.approval.model && (
                <div role="status">
                    <strong>模型复核意见 · 仅供参考</strong>
                    <p>
                        {formatVideoFrameTime(a.time)} → {formatVideoFrameTime(b.time)} · {modelOptionName(model)}
                    </p>
                    <p className="whitespace-pre-wrap">{answer.result}</p>
                </div>
            )}
            {approval && (
                <AppModal open centered title="确认发送两帧？" okText="确认分析" cancelText="取消" onCancel={() => setApproval(undefined)} onOk={() => submit(approval)}>
                    <p>
                        {sampleLabel(first)} · {formatVideoFrameTime(approval.a.time)}
                    </p>
                    <p>
                        {sampleLabel(second)} · {formatVideoFrameTime(approval.b.time)}
                    </p>
                    <p>
                        仅向 {modelOptionName(approval.model)} 发送预览中的两张图片和连戏核对指令。{approval.cost}
                    </p>
                    <p>意见不会自动放行镜头或触发返工。</p>
                </AppModal>
            )}
        </>
    );
}

function versionKey({ projectId, first, second }: Pair) {
    return JSON.stringify([projectId, ...[first, second].map((item) => [visualFrameEvidence(item, item.sampleMs ?? -1), item.segment.videoStatus, item.segment.index, item.startMs, item.endMs])]);
}

export function ContinuityFrames({ projectId, first, second }: { projectId: string; first: ContinuityShot; second: ContinuityShot }) {
    if (!first.segment?.videoResourceId || !second.segment?.videoResourceId) return null;
    const pair = { projectId, first: { ...first, segment: first.segment }, second: { ...second, segment: second.segment } };
    return <FrameReview key={versionKey(pair)} {...pair} />;
}

export function IssueFrameComparison({ projectId, detail, report, issue }: { projectId: string; detail: DramaEpisodeDetail; report: DramaQualityReport; issue: DramaQualityIssue }) {
    const [open, setOpen] = useState(false);
    const samples = visualIssueSamples(detail, report, issue);
    if (!samples) return <small>未找到对应的两帧证据，请核对当前视频版本和分镜。</small>;
    const pair = { projectId, first: samples[0], second: samples[1] };
    return (
        <>
            <Button size="small" onClick={() => setOpen(true)}>
                对照疑点帧
            </Button>
            {open && (
                <AppModal open centered width="min(760px, calc(100vw - 24px))" rootClassName="drama-root" title="疑点画面对照" footer={null} onCancel={() => setOpen(false)}>
                    <div className="continuity-inspect max-h-[70dvh] !overflow-y-auto">
                        <strong>
                            {issue.message} · {formatVideoFrameTime(issue.startMs)} – {formatVideoFrameTime(issue.endMs)}
                        </strong>
                        <FrameReview key={JSON.stringify([report.id, report.ruleVersion, issue.code, versionKey(pair)])} {...pair} />
                    </div>
                </AppModal>
            )}
        </>
    );
}
