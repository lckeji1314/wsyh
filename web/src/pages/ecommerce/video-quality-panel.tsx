import { Button, Select } from "antd";
import { ClipboardCheck, Play } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { RemakeEvidencePanel } from "@/components/remake/RemakeEvidencePanel";
import { handoffIdentity } from "./handoff-identity";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { playbackVariantUrl, resourceStorageKey } from "@/services/api/resources";
import type { EcommerceVideoBinding } from "@/services/api/task-center";
import { modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { formatCommerceCredits } from "./catalog";
import { videoQualityLabels, videoQualityReferences } from "./video-quality";
import { prepareVideoEvidence, prepareVideoReview, videoReviewIdentity, type ReviewVideo, type VideoReviewContext, type VideoReviewJob, type VideoReviewResult } from "./video-quality-job";
import "./video-quality-panel.css";

export type { VideoReviewContext } from "./video-quality-job";
type Props = { projectId: string; review: VideoReviewContext; video?: ReviewVideo; generationBinding?: EcommerceVideoBinding };
const AssetPicker = lazy(() => import("../workbench/workbench-asset-picker").then((m) => ({ default: m.WorkbenchAssetPicker })));
const seconds = (ms: number | null) => (ms == null ? "无法判断" : Number((ms / 1000).toFixed(3)) + " 秒");

export function VideoQualityEntry({ projectId, review, video, generationBinding }: Props) {
    const [picker, setPicker] = useState(false);
    const [target, setTarget] = useState<ReviewVideo>();
    const [selected, setSelected] = useState<string>();
    const available = useUserStore((state) => state.features.ecommerceEnabled && state.features.ecommerceVideoEnabled);
    if (!available || workspaceTeamId || !projectId) return null;
    const { draft } = review;
    const skuId = draft.skus.length === 1 ? draft.skus[0].id : draft.skus.find((sku) => sku.id === selected)?.id;
    return (
        <>
            <Button
                size={video ? "middle" : "small"}
                icon={<ClipboardCheck size={15} aria-hidden />}
                onClick={(event) => {
                    if (!video) return setPicker(true);
                    event.currentTarget
                        .closest(".wb-viewer, .ecs-soundtrack")
                        ?.querySelectorAll<HTMLMediaElement>("video,audio")
                        .forEach((player) => player.pause());
                    setSelected(generationBinding?.skuId);
                    setTarget(video);
                }}
            >
                {video ? "检查这版视频" : "从素材库检查成片"}
            </Button>
            {picker && (
                <Suspense fallback={null}>
                    <AssetPicker
                        open
                        accept={["video"]}
                        maxCount={1}
                        slotName="待检查成片"
                        onClose={() => setPicker(false)}
                        onPick={([asset]) => {
                            if (!asset?.resourceId || asset.kind !== "video") throw new Error("请选择已同步的视频");
                            setTarget({ resourceId: asset.resourceId, name: asset.name });
                        }}
                    />
                </Suspense>
            )}
            {target && (
                <AppDrawer title="商品视频检查" open onClose={() => setTarget(undefined)} size="min(580px, 100vw)">
                    <div className="ecs-video-quality" data-canvas-wheel-scroll>
                        <header>
                            <h3>{draft.productName || "当前商品"}</h3>
                            <p>{target.name} · 按当前商品资料对照</p>
                            {draft.skus.length > 0 && (
                                <Select
                                    aria-label="检查目标 SKU"
                                    placeholder="请选择要核对的 SKU"
                                    value={skuId}
                                    onChange={setSelected}
                                    options={draft.skus.map((sku, i) => ({ value: sku.id, label: [sku.name || "SKU " + (i + 1), sku.color, sku.spec, sku.modelNumber, sku.packaging].filter(Boolean).join(" · ") }))}
                                />
                            )}
                        </header>
                        <VideoReviewPane
                            key={JSON.stringify([getActiveUserScope(), videoReviewIdentity({ ...review, projectId, video: target, skuId }), target.taskId, target.index, handoffIdentity(draft)])}
                            review={review}
                            projectId={projectId}
                            video={target}
                            skuId={skuId}
                            generationBinding={generationBinding}
                        />
                    </div>
                </AppDrawer>
            )}
        </>
    );
}

function VideoReviewPane({ projectId, review, video, skuId, generationBinding }: Props & { video: ReviewVideo; skuId?: string }) {
    const config = useEffectiveConfig();
    const player = useRef<HTMLVideoElement>(null);
    const controller = useRef<AbortController | null>(null);
    const busy = useRef(false);
    const [job, setJob] = useState<VideoReviewJob>();
    const [result, setResult] = useState<VideoReviewResult>();
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const [playerIssue, setPlayerIssue] = useState("");
    const [reviewedAt, setReviewedAt] = useState<number>();
    const [stopTime, setStopTime] = useState<number>();
    const [seek, setSeek] = useState<number>();
    const [expanded, setExpanded] = useState<string>();
    const photos = videoQualityReferences(review.draft, skuId);
    const [marking, setMarking] = useState(false);
    useEffect(() => () => controller.current?.abort(), []);

    const [local, setLocal] = useState<Awaited<ReturnType<typeof prepareVideoEvidence>>>();
    const evidence = job ? job.evidence : local;
    const [preparing, setPreparing] = useState(false);
    async function loadEvidence() {
        if (busy.current) return;
        busy.current = true;
        setError("");
        setPreparing(true);
        const current = new AbortController();
        controller.current = current;
        try {
            const prepared = await prepareVideoEvidence({ ...review, projectId, video, skuId }, current.signal, (msg) => {
                if (!current.signal.aborted) setProgress(msg);
            });
            if (!current.signal.aborted) setLocal(prepared);
        } catch (cause) {
            if (!current.signal.aborted) setError(cause instanceof Error ? cause.message : "暂时无法取得画面");
        } finally {
            busy.current = false;
            setPreparing(false);
            setProgress("");
        }
    }

    async function inspect(approved?: VideoReviewJob) {
        if (busy.current || (approved && approved !== job)) return;
        busy.current = true;
        setError("");
        if (!approved) {
            controller.current?.abort();
            controller.current = new AbortController();
            setJob(undefined);
            setResult(undefined);
            setReviewedAt(undefined);
            setExpanded(undefined);
        }
        const signal = controller.current!.signal;
        try {
            const next =
                approved ||
                (await prepareVideoReview(config, { ...review, projectId, video, skuId }, signal, (stage) => {
                    if (!signal.aborted) setProgress(stage);
                }));
            signal.throwIfAborted();
            setJob(next);
            if (next.quote && !approved) return;
            const outcome = await next.run();
            signal.throwIfAborted();
            setResult(outcome);
            setReviewedAt(outcome.reviewedAt);
        } catch (cause) {
            if (!signal.aborted) {
                setJob(undefined);
                setError(cause instanceof Error ? cause.message : "暂时无法完成成片检查");
            }
        } finally {
            busy.current = false;
            if (!signal.aborted) setProgress("");
        }
    }

    async function confirmReviewed() {
        if (!result?.markReviewed || reviewedAt || busy.current || !controller.current) return;
        const signal = controller.current.signal;
        busy.current = true;
        setMarking(true);
        setError("");
        try {
            const timestamp = await result.markReviewed();
            if (!signal.aborted) setReviewedAt(timestamp);
        } catch (cause) {
            if (!signal.aborted) setError(cause instanceof Error ? cause.message : "未取得服务端复核回执，请重新读取检查记录");
        } finally {
            busy.current = false;
            if (!signal.aborted) setMarking(false);
        }
    }

    function replay(startMs: number, endMs: number) {
        const element = player.current;
        if (!element) return;
        setPlayerIssue("");
        setStopTime(endMs);
        setSeek(startMs);
        element.scrollIntoView({ block: "nearest" });
        element.currentTime = startMs / 1000;
        void element.play().catch(() => setPlayerIssue("已定位到证据时段，请手动播放"));
    }
    const { report } = result || {};
    const quote = job?.quote;
    return (
        <>
            <video
                ref={player}
                src={playbackVariantUrl(video.resourceId)}
                aria-label="成片证据回看"
                controls
                playsInline
                preload="metadata"
                onError={() => setPlayerIssue("无法播放此视频，请检查素材是否可用")}
                onTimeUpdate={(event) => {
                    if (stopTime != null && event.currentTarget.currentTime * 1000 >= stopTime) {
                        event.currentTarget.pause();
                        setStopTime(undefined);
                    }
                }}
            />
            {playerIssue && <p role="alert">{playerIssue}</p>}
            {skuId && generationBinding && generationBinding.skuId !== skuId ? (
                <p role="status">所选 SKU 与生成时绑定的款式不同。切回原款式后可进行离线单帧复核。</p>
            ) : (
                skuId && (
                    <section aria-label="商品单帧复核">
                        <h4>单帧复核</h4>
                        <p>对照已登记的款式专图，不提交模型任务。首次提取画面会占用个人素材空间。</p>
                        {!generationBinding && <p>这版视频缺少生成时的款式绑定，单帧结果仅供人工对照。</p>}
                        {evidence ? (
                            <RemakeEvidencePanel context="ecommerce" kind="video" projectId={projectId} resourceId={video.resourceId} skuId={skuId} {...evidence} />
                        ) : preparing ? (
                            <Button onClick={() => controller.current?.abort()}>取消准备</Button>
                        ) : job ? (
                            <p>商品或对照图未同步，请保存后重新打开。</p>
                        ) : (
                            <Button disabled={!!progress} onClick={() => void loadEvidence()}>
                                准备离线复核画面
                            </Button>
                        )}
                    </section>
                )
            )}
            {job && (
                <p>
                    {seconds(job.media.durationMs)} · {job.media.shots.length} 个候选镜头 · {job.media.hasAudio ? "有音轨，听辨以模型证据为准" : "无音轨，无法核对口播"}
                </p>
            )}
            {!report && (
                <div className="ecs-video-quality-order">
                    <p>{review.script ? "分镜脚本仅作目标，检查依据是保存后的实际画面和原声。" : "只检查所选成片的实际画面和原声。"} 检查建议仅供创作复核，不代表广告平台审核结果。</p>
                    {!job && <p>准备时会提取镜头证据，占用个人素材空间。同一版本已有的检查会直接读取，新检查需先确认费用。</p>}
                    {job && quote && (
                        <>
                            <h4>{modelSelectionLabel(config, review.planningModel)} · 1 次</h4>
                            <p>
                                提交这版视频、商品资料和 {job.photos.length} / {photos.length} 张商品对照图。
                                {job.photos.length < photos.length && "只核对下方选中的参考图。"}
                                {quote.estimated && "按实际用量结算，最多扣除本次确认的费用。"}
                                报价有效至 {new Date(quote.expiresAt).toLocaleTimeString()}。
                            </p>
                            <p>若曾在旧版或其他设备检查过这段视频，请先核对任务中心中的旧记录，避免重复付费。</p>
                            {!!job.photos.length && (
                                <div className="ecs-video-quality-refs">
                                    {job.photos.map((item) => (
                                        <CachedResourceImage key={item.resourceId} variant="thumbnail" alt={item.name || "商品对照图"} storageKey={resourceStorageKey(item.resourceId)} />
                                    ))}
                                </div>
                            )}
                        </>
                    )}
                    {progress && <p role="status">{progress}</p>}
                    {error && <p role="alert">无法判断 · {error}</p>}
                    <Button type="primary" disabled={!!progress || (!!review.draft.skus.length && !skuId)} loading={!!progress} onClick={() => void inspect(quote ? job : undefined)}>
                        {quote ? "确认检查 · " + (quote.estimated ? "最多 " : "") + formatCommerceCredits(quote.amountMicrocredits / 1_000_000) + " 积分" : error ? "重新核对任务与报价" : "读取证据与报价"}
                    </Button>
                    {quote && (
                        <Button disabled={!!progress} onClick={() => void inspect()}>
                            重新读取任务与报价
                        </Button>
                    )}
                </div>
            )}
            {report && result && (
                <>
                    <div className="ecs-video-quality-summary">
                        <h3>
                            检查结果 · <span data-verdict={report.status}>{videoQualityLabels[report.status]}</span>
                        </h3>
                        <dl>
                            <div>
                                <dt>商品首次可见</dt>
                                <dd>{seconds(report.firstProductMs)}</dd>
                            </div>
                            <div>
                                <dt>商品累计露出</dt>
                                <dd>{seconds(report.exposureMs)}</dd>
                            </div>
                            <div>
                                <dt>品牌首次可见</dt>
                                <dd>{seconds(report.firstBrandMs)}</dd>
                            </div>
                        </dl>
                        <p>
                            检查任务 {result.taskId}
                            {result.actualMicrocredits != null && " · 实扣 " + formatCommerceCredits(result.actualMicrocredits / 1_000_000) + " 积分"}
                        </p>
                        {result.responseIssue && <p role="alert">{result.responseIssue}</p>}
                        <p>时间为模型观测估计，重叠时段只计算一次。检查供人工复核，不代表平台审核结论。</p>
                    </div>
                    {report.checks.map((item) => (
                        <section key={item.key}>
                            <h4>
                                {item.label}
                                <span data-verdict={item.status}>{videoQualityLabels[item.status]}</span>
                            </h4>
                            <p>{item.reason}</p>
                            {item.evidence.length > 0 && (
                                <details
                                    open={expanded === item.key}
                                    onToggle={(event) => {
                                        if (event.currentTarget.open) setExpanded(item.key);
                                        else setExpanded((current) => (current === item.key ? undefined : current));
                                    }}
                                >
                                    <summary>查看 {item.evidence.length} 段证据</summary>
                                    {expanded === item.key &&
                                        item.evidence.map((point, i) => (
                                            <button type="button" key={i} onClick={() => replay(point.startMs, point.endMs)} data-current={seek === point.startMs}>
                                                {point.frame && (i < 8 || seek === point.startMs) ? (
                                                    <CachedResourceImage variant="thumbnail" storageKey={resourceStorageKey(point.frame.resourceId)} alt={seconds(point.frame.timeMs) + "取样帧"} />
                                                ) : (
                                                    <Play size={16} aria-hidden />
                                                )}
                                                <span>
                                                    <strong>
                                                        {seconds(point.startMs)} – {seconds(point.endMs)}
                                                    </strong>
                                                    {point.note}
                                                </span>
                                            </button>
                                        ))}
                                </details>
                            )}
                        </section>
                    ))}
                    <footer>
                        {result.legacy ? (
                            <p>旧版检查仅供回看，{reviewedAt ? "本机曾标记人工复核。" : "未同步人工复核记录。"}</p>
                        ) : (
                            <>
                                <Button loading={marking} disabled={!!reviewedAt || marking} onClick={() => void confirmReviewed()}>
                                    {reviewedAt ? "已人工复核" : "标记已人工复核"}
                                </Button>
                                <p>{reviewedAt ? "服务端已记录复核时间 " + new Date(reviewedAt).toLocaleString() : "复核标记按本次视频与商品版本同步到账号内的其他设备。"} 原始结论保持不变。</p>
                            </>
                        )}
                        <Button disabled={marking} onClick={() => void inspect()}>
                            重新读取检查记录
                        </Button>
                        {error && <p role="alert">{error}</p>}
                    </footer>
                </>
            )}
        </>
    );
}
