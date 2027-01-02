import { productionLabel } from "@/lib/drama/production-labels";
import { useEffect, useRef, useState, type RefObject } from "react";
import { App, Button, Input, InputNumber, Popconfirm, Select, Slider } from "antd";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, RefreshCw, Scissors, Upload } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { useResourceMediaRefresh } from "@/hooks/use-resource-access-revision";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { retakeInputIssue, retakeMatchesSource, retakeQuoteIssue, retakeShotRanges, type RetakeRange } from "@/lib/drama/retake";
import { formatRelativeTime } from "@/lib/relative-time";
import { playRange } from "@/lib/media-play-range";
import { listDramaTakes, type DramaSegment, type DramaShot } from "@/services/api/drama";
import { adoptDramaRetake, createDramaRetake, estimateDramaRetake, listDramaRetakes, type RetakeDraft, type RetakeItem, type RetakeQuote } from "@/services/api/drama-retakes";
import { uploadResourceFile } from "@/services/api/resources";
import { ApiError } from "@/services/api/request";
import { useResourceMediaUrl } from "../drama-shared";
import "./segment-retake.css";

const labels: Record<RetakeItem["status"], string> = { generating: "补片生成中", rendering: "合成中", failed: "失败", ready: "待采用", adopted: "已采用" };
const seconds = (ms: number) => (ms / 1000).toFixed(3);
const interval = (from: number, to: number) => `${seconds(from)} – ${seconds(to)} 秒`;
const price = (amount: number) => (amount / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 }) + " 积分";
const inProgress = (item: RetakeItem) => item.status === "generating" || item.status === "rendering";

type Props = {
    projectId: string;
    episodeId: string;
    segment: DramaSegment;
    sourceResourceId: string;
    shots: DramaShot[];
    disabled?: boolean;
    videoBlockedReason?: string;
};

type ConfirmedPlan = { operationId: string; draft: RetakeDraft; quote: RetakeQuote };

function RetakePlayer({ player, title, resourceId, onDuration }: { player: RefObject<HTMLVideoElement | null>; title: string; resourceId: string; onDuration?: (duration: number) => void }) {
    const url = useResourceMediaUrl(resourceId, "playback");
    useResourceMediaRefresh(() => player.current, resourceId);
    const [error, setError] = useState(false);
    return (
        <figure>
            <figcaption>{title}</figcaption>
            {url ? (
                <video
                    ref={player}
                    controls
                    playsInline
                    preload="metadata"
                    src={url}
                    aria-label={title}
                    onLoadedMetadata={(event) => {
                        setError(false);
                        const duration = Math.round(event.currentTarget.duration * 1000);
                        if (Number.isSafeInteger(duration) && duration > 0) onDuration?.(duration);
                    }}
                    onError={() => setError(true)}
                />
            ) : (
                <span role="status">正在读取视频…</span>
            )}
            {error && <small role="alert">浏览器无法播放该素材，请核对视频格式。</small>}
        </figure>
    );
}

export function SegmentRetake({ projectId, episodeId, segment, sourceResourceId, shots, disabled, videoBlockedReason }: Props) {
    const { message } = App.useApp();
    const client = useQueryClient();
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<"media" | "ai">("media");
    const [measured, setMeasured] = useState(segment.videoDurationMs || segment.durationMs);
    const duration = Math.min(measured, segment.videoContentDurationMs || measured);
    const [range, setRange] = useState<RetakeRange>([0, Math.min(Math.round(duration / 2), 1000)]);
    const [selection, setSelection] = useState("");
    const [prompt, setPrompt] = useState("");
    const [patch, setPatch] = useState<{ id: string; name: string }>();
    const [offset, setOffset] = useState(0);
    const [plan, setPlan] = useState<ConfirmedPlan>();
    const [uncertain, setUncertain] = useState(false);
    const original = useRef<HTMLVideoElement>(null);
    const right = useRef<HTMLVideoElement>(null);
    const upload = useRef<HTMLInputElement>(null);
    const abortRef = useRef<AbortController | null>(null);
    useEffect(() => () => abortRef.current?.abort(), []);
    const source = { episodeId, segmentId: segment.id, expectedRevision: segment.revision, sourceResourceId };
    const draft: RetakeDraft = { ...source, fromMs: range[0], toMs: range[1], ...(mode === "ai" ? { prompt: prompt.trim() } : { patchResourceId: patch?.id || "", patchFromMs: offset }) };
    const issue = retakeInputIssue(draft, duration) || (mode === "ai" ? videoBlockedReason : "");
    const key = ["drama", projectId, "retakes", segment.id] as const;
    const list = useQuery({
        queryKey: key,
        enabled: open,
        queryFn: ({ signal }) => listDramaRetakes(projectId, segment.id, signal),
        refetchInterval: (q) => (q.state.data?.items?.some(inProgress) || uncertain ? 3000 : false),
    });
    const takes = useQuery({
        queryKey: dramaKeys.takes(projectId, "video", segment.id),
        enabled: open && mode === "media",
        queryFn: ({ signal }) => listDramaTakes(projectId, segment.id, "video", signal),
        staleTime: 10_000,
    });
    const alternatives = takes.data?.takes.filter((take) => take.resourceId && take.resourceId !== sourceResourceId) ?? [];
    const rows = list.data?.items ?? [];
    const selected = rows.find((row) => row.id === selection);
    const candidate = selected?.resourceId ? selected : undefined;
    const preview = candidate?.resourceId || (mode === "media" ? patch?.id : undefined);
    const running = rows.some((row) => inProgress(row) && retakeMatchesSource(row, source));
    const stale = !!takes.data?.currentResourceId && takes.data.currentResourceId !== sourceResourceId;
    useEffect(() => {
        if (!uncertain || !plan) return;
        const received = list.data?.items?.find((row) => row.operationId === plan.operationId);
        if (received) {
            setSelection(received.id);
            setPlan(undefined);
            setUncertain(false);
        }
    }, [list.data, plan, uncertain]);
    const invalidate = async () => {
        await Promise.all([
            client.invalidateQueries({ queryKey: key }),
            client.invalidateQueries({ queryKey: dramaKeys.summary(projectId) }),
            client.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) }),
            client.invalidateQueries({ queryKey: dramaKeys.takes(projectId, "video", segment.id) }),
            client.invalidateQueries({ queryKey: dramaKeys.jobs(projectId) }),
        ]);
    };
    const report = (error: Error) => {
        if (error instanceof ApiError && error.status === 409) void invalidate();
        message.error(error.message || "操作失败，请重试");
    };
    const uploaded = useMutation({
        mutationFn: (file: File) => {
            const controller = new AbortController();
            abortRef.current = controller;
            return uploadResourceFile(file, "video", { fileName: file.name, signal: controller.signal });
        },
        onSuccess: (resource, file) => {
            if (!resource.id) return void message.error("补片未上传，请重新选择");
            setPatch({ id: resource.id, name: file.name });
            setOffset(0);
        },
        onError: report,
    });
    const estimate = useMutation({
        mutationFn: (input: RetakeDraft) => {
            const controller = new AbortController();
            abortRef.current = controller;
            return estimateDramaRetake(projectId, input, controller.signal);
        },
        onSuccess: (quote, input) => setPlan({ operationId: crypto.randomUUID(), draft: input, quote }),
        onError: report,
    });
    const submit = useMutation({
        mutationFn: ({ draft: input, quote, operationId }: ConfirmedPlan) => createDramaRetake(projectId, { ...input, operationId, quoteRevision: quote.quoteRevision, maxMicrocredits: quote.costMicrocredits }),
        retry: false,
        onSuccess: async (row) => {
            setPlan(undefined);
            setUncertain(false);
            setSelection(row.id);
            await invalidate();
            message.success("已提交区间返工，当前版本保持不变");
        },
        onError: (error) => {
            // 回执未知时只允许复用同一操作号，禁止对相同操作重新购买。
            if (error instanceof ApiError && error.status && error.status < 500 && error.status !== 408) {
                setPlan(undefined);
                setUncertain(false);
            } else setUncertain(true);
            report(error);
        },
    });
    const adopt = useMutation({
        mutationFn: (row: RetakeItem) => {
            if (row.status !== "ready" || !row.resourceId || !retakeMatchesSource(row, source)) throw new Error("候选与当前原片不匹配，请重新核对");
            return adoptDramaRetake(projectId, row.id, { expectedRevision: segment.revision, sourceResourceId, resourceId: row.resourceId });
        },
        retry: false,
        onSuccess: async () => {
            setOpen(false);
            await invalidate();
            message.success("已采用区间返工版本，原版可在版本记录中查看");
        },
        onError: report,
    });
    const pending = uploaded.isPending || estimate.isPending || submit.isPending || adopt.isPending;
    const lock = disabled || pending || uncertain || stale;
    const canSubmit = !disabled && !pending && !running && !stale && list.isSuccess && !list.isFetching;
    const quote = plan?.quote;
    const quoteIssue = quote ? retakeQuoteIssue(quote) : "";
    const reset = () => {
        setSelection("");
        setPlan(undefined);
    };
    const choose = (next: RetakeRange) => {
        reset();
        setRange(next);
        const video = original.current;
        if (video?.readyState) {
            video.pause();
            video.currentTime = (range[0] === next[0] ? next[1] : next[0]) / 1000;
        }
    };
    const previewRange = () => {
        const start = candidate?.fromMs ?? quote?.fromMs ?? range[0];
        const end = candidate?.toMs ?? quote?.toMs ?? range[1];
        const fail = () => message.warning("视频尚未就绪，请稍后重试");
        playRange(original.current, start, end, false, fail);
        const patchStart = candidate ? start : (quote?.patchFromMs ?? offset);
        if (preview) playRange(right.current, patchStart, patchStart + end - start, true, fail);
    };
    const shotRanges = retakeShotRanges(shots, duration);
    return (
        <>
            <Button icon={<Scissors size={15} />} disabled={disabled} onClick={() => setOpen(true)}>
                {productionLabel("localRepair")}
            </Button>
            <AppModal
                open={open}
                title={`第 ${segment.index + 1} 段 · 镜内返工`}
                centered
                width="min(990px, 96vw)"
                footer={null}
                rootClassName="drama-root"
                onCancel={() => {
                    if (!pending) setOpen(false);
                }}
                closable={!pending}
                keyboard={!pending}
            >
                <section className="drama-retake thin-scrollbar">
                    <div className="drama-retake-players">
                        <RetakePlayer player={original} title="当前原片" resourceId={sourceResourceId} onDuration={setMeasured} />
                        {preview ? <RetakePlayer key={preview} player={right} resourceId={preview} title={candidate ? "返工候选" : "补片素材"} /> : null}
                    </div>
                    <div className="drama-retake-line">
                        <strong>{candidate ? "对照区间" : "原片区间"}</strong>
                        <span>{candidate ? interval(candidate.fromMs, candidate.toMs) : interval(...range)}</span>
                        <Button size="small" icon={<Play size={13} />} onClick={previewRange} disabled={!candidate && range[0] >= range[1]}>
                            {preview ? "对照播放" : "播放区间"}
                        </Button>
                        {selected && (
                            <Button size="small" onClick={reset}>
                                返回编辑
                            </Button>
                        )}
                    </div>
                    {!selected && (
                        <div className="drama-retake-edit">
                            <div>
                                <Slider range min={0} max={duration} step={1} value={range} disabled={lock} tooltip={{ formatter: (value) => seconds(value ?? 0) + " 秒" }} onChange={(v) => choose([v[0], v[1]])} />
                                <div className="drama-retake-line">
                                    {(["开始", "结束"] as const).map((name, index) => (
                                        <label key={name}>
                                            {name}
                                            <InputNumber
                                                aria-label={`原片${name}时间`}
                                                min={0}
                                                max={duration / 1000}
                                                step={0.01}
                                                precision={3}
                                                suffix="秒"
                                                value={range[index] / 1000}
                                                disabled={lock}
                                                onChange={(v) => {
                                                    if (v !== null) choose(index === 0 ? [Math.round(v * 1000), range[1]] : [range[0], Math.round(v * 1000)]);
                                                }}
                                            />
                                        </label>
                                    ))}
                                </div>
                                {shotRanges.length > 1 && (
                                    <Select<string>
                                        aria-label="按分镜定位"
                                        placeholder="按分镜估算区间"
                                        value={null}
                                        disabled={lock}
                                        className="w-full"
                                        options={shotRanges.map((shot) => ({ value: shot.id, label: `镜 ${shot.number} · ${interval(...shot.range)}` }))}
                                        onChange={(id) => {
                                            const shot = shotRanges.find((item) => item.id === id);
                                            if (shot) choose(shot.range);
                                        }}
                                    />
                                )}
                                <small>以实际帧边界为准。仅替换所选画面，采用前不更改原片。</small>
                            </div>
                            <div>
                                <SegmentedControl<"media" | "ai">
                                    ariaLabel="补片方式"
                                    value={mode}
                                    disabled={lock}
                                    onChange={(value) => {
                                        reset();
                                        setMode(value);
                                    }}
                                    options={[
                                        { value: "media", label: "已有视频" },
                                        { value: "ai", label: "AI 补拍" },
                                    ]}
                                />
                                {mode === "media" ? (
                                    <>
                                        <div className="drama-retake-line">
                                            <input
                                                ref={upload}
                                                type="file"
                                                accept="video/*"
                                                hidden
                                                onChange={(event) => {
                                                    const file = event.target.files?.[0];
                                                    event.target.value = "";
                                                    if (!file || lock) return;
                                                    if (!file.size || file.size > 512 * 1024 * 1024 || (file.type && !file.type.startsWith("video/"))) {
                                                        message.warning("请上传不超过 512 MB 的视频");
                                                        return;
                                                    }
                                                    reset();
                                                    setPatch(undefined);
                                                    uploaded.mutate(file);
                                                }}
                                            />
                                            <Button disabled={lock} loading={uploaded.isPending} icon={<Upload size={14} />} onClick={() => upload.current?.click()}>
                                                上传补片
                                            </Button>
                                            {!!alternatives.length && (
                                                <Select<string>
                                                    placeholder="选择本段历史版本"
                                                    aria-label="补片来源版本"
                                                    disabled={lock}
                                                    value={null}
                                                    className="min-w-40 flex-1"
                                                    options={alternatives.map((take) => ({ value: take.id, label: "V" + take.version }))}
                                                    onChange={(id) => {
                                                        const take = alternatives.find((row) => row.id === id);
                                                        if (!take) return;
                                                        reset();
                                                        setPatch({ id: take.resourceId, name: "历史版本 V" + take.version });
                                                        setOffset(0);
                                                    }}
                                                />
                                            )}
                                        </div>
                                        {patch && (
                                            <label>
                                                补片入点
                                                <InputNumber
                                                    aria-label="补片入点"
                                                    value={offset / 1000}
                                                    min={0}
                                                    step={0.01}
                                                    precision={3}
                                                    suffix="秒"
                                                    disabled={lock}
                                                    onChange={(value) => {
                                                        if (value !== null) {
                                                            reset();
                                                            setOffset(Math.round(value * 1000));
                                                        }
                                                    }}
                                                />
                                                <small>{patch.name}</small>
                                            </label>
                                        )}
                                        <small>使用现有视频合成，无需模型生成。补片长度须在两分钟以内，并覆盖选中时长。</small>
                                    </>
                                ) : (
                                    <>
                                        <Input.TextArea
                                            aria-label="补拍描述"
                                            autoSize={{ minRows: 2, maxRows: 5 }}
                                            disabled={lock}
                                            value={prompt}
                                            onChange={(e) => {
                                                reset();
                                                setPrompt(e.target.value);
                                            }}
                                            placeholder="描述局部修正，例如手指自然松开，保留原镜头运镜"
                                        />
                                        <small>按原片边界衔接。模型最短时长可能超过所选区间，按实际请求报价。</small>
                                    </>
                                )}
                            </div>
                        </div>
                    )}
                    {stale && <span role="alert">当前视频已经换版，请刷新后重试。</span>}
                    {!selected && (
                        <div className="drama-retake-confirm">
                            {uncertain && <span role="alert">提交结果待核对，正在查询原操作。重试沿用同一操作号。</span>}
                            {issue && <small>{issue}</small>}
                            {quoteIssue && <span role="alert">{quoteIssue}</span>}
                            {quote && !quoteIssue && (
                                <>
                                    <span>
                                        实际替换 {interval(quote.fromMs, quote.toMs)} · 输出 {quote.outputFps} FPS · {quote.keepAudio ? "保留原音轨" : "原片无音轨"}
                                    </span>
                                    <strong>
                                        {mode === "ai" ? `${quote.model} · 生成 ${quote.generateSeconds} 秒 · ` : ""}费用上限 {price(quote.costMicrocredits)}
                                    </strong>
                                </>
                            )}
                            <div className="drama-retake-line">
                                {!plan || quoteIssue ? (
                                    <Button type="primary" loading={estimate.isPending} disabled={!canSubmit || !!issue || !projectId} onClick={() => estimate.mutate(draft)}>
                                        核对区间与费用
                                    </Button>
                                ) : (
                                    <>
                                        {!uncertain && (
                                            <Button disabled={pending} onClick={reset}>
                                                修改方案
                                            </Button>
                                        )}
                                        <Button type="primary" loading={submit.isPending} disabled={!canSubmit || !!issue || JSON.stringify(draft) !== JSON.stringify(plan.draft)} onClick={() => submit.mutate(plan)}>
                                            {uncertain ? "核对原操作" : mode === "ai" ? "确认费用并补拍" : "合成候选"}
                                        </Button>
                                    </>
                                )}
                                {running && <span role="status">本版返工处理中，可关闭窗口稍后查看。</span>}
                            </div>
                        </div>
                    )}
                    <div className="drama-retake-line">
                        <strong>返工记录</strong>
                        <Button size="small" type="text" icon={<RefreshCw size={13} />} loading={list.isFetching} onClick={() => void list.refetch()}>
                            刷新
                        </Button>
                        {list.isError && <span role="alert">读取失败，请刷新记录后再操作。</span>}
                        {list.isSuccess && !rows.length && <small>暂无记录</small>}
                    </div>
                    {rows.map((row) => {
                        const current = retakeMatchesSource(row, source);
                        return (
                            <div className="drama-retake-entry" key={row.id}>
                                <div className="drama-retake-line">
                                    <span>{interval(row.fromMs, row.toMs)}</span>
                                    <strong>{labels[row.status]}</strong>
                                    <small>
                                        {formatRelativeTime(row.createdAt)}
                                        {!current && row.status !== "adopted" ? " · 原片已更新" : ""}
                                    </small>
                                    {row.resourceId && (
                                        <Button
                                            size="small"
                                            disabled={pending || uncertain}
                                            aria-pressed={selection === row.id}
                                            onClick={() => {
                                                setPlan(undefined);
                                                setSelection(row.id);
                                            }}
                                        >
                                            对比
                                        </Button>
                                    )}
                                    {row.resourceId && row.status === "ready" && current && (
                                        <Popconfirm title="采用该返工版本？" description="保留原版，成片需重新合成。不会再次提交模型。" okText="确认采用" cancelText="取消" onConfirm={() => adopt.mutate(row)}>
                                            <Button size="small" disabled={lock || !canSubmit} loading={adopt.isPending && adopt.variables.id === row.id}>
                                                采用此版
                                            </Button>
                                        </Popconfirm>
                                    )}
                                </div>
                                {row.error && <small role="alert">{row.error}</small>}
                            </div>
                        );
                    })}
                </section>
            </AppModal>
        </>
    );
}
