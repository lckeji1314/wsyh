// 复刻交付区使用工作区的表面、选中和状态色。文件核验与创作者复核分开展示。
import { useEffect, useRef, useState } from "react";
import { App, Button, Checkbox, Image, Input } from "antd";
import { ArrowDown, ArrowUp, Check, ClipboardCheck, Download, FileArchive, Film, RotateCw } from "lucide-react";
import { saveAs } from "file-saver";

import {
    combineResults,
    inspectResult,
    missingResult,
    packageResults,
    readResultFile,
    resultFileName,
    reviewFeedback,
    reviewForVersion,
    reviewReport,
    reviewVersionKey as rowKey,
    technicalNotes,
    type DeliveryRow,
    type RemakeResultItem,
    type RemakeReview,
    type RemakeReviewMap,
    type ResultInspection,
} from "@/lib/remake/results";
import type { RemakeDraft, RemakeShot } from "@/lib/remake/types";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { analyzeRemakeMedia } from "@/services/api/remake-media";
import { resourceIdFromStorageKey, resourceFileUrl, resourceStorageKey, resolveResourceVariantUrl } from "@/services/api/resources";
import { resolveBrowserMediaDownloadHref, startBrowserDownload } from "@/services/browser-download";
import { VideoReview } from "./video-review";
import "./results.css";

export type { RemakeResultItem } from "@/lib/remake/results";
type Props = {
    draft: RemakeDraft;
    items: RemakeResultItem[];
    onRepair?: (id: string, feedback: string) => void;
    onLocalRepair?: (id: string) => void;
    onAdoptVersion?: (id: string, taskId: string) => void;
    disabled?: boolean;
    reviews: RemakeReviewMap;
    onReviewsChange: (reviews: RemakeReviewMap) => void;
    reviewStatus?: string;
    reviewDisabled?: boolean;
    reviewConflict?: boolean;
    onRetryReviewSave?: () => void;
};

function ReviewPreview({ title, kind, resourceId, text, shot }: { title: string; kind: RemakeResultItem["kind"]; resourceId?: string; text?: string; shot?: RemakeShot }) {
    const [error, setError] = useState(false);
    const start = shot && shot.endMs > shot.startMs ? shot.startMs / 1000 : 0;
    const end = shot && shot.endMs > shot.startMs ? shot.endMs / 1000 : undefined;
    const label = end ? `${title} · ${start.toFixed(1)}–${end.toFixed(1)} 秒` : title;
    return (
        <figure className="rm-result-preview">
            <figcaption>{label}</figcaption>
            {kind === "text" ? (
                <p>{text || "暂无内容"}</p>
            ) : !resourceId || error ? (
                <span>{error ? "预览不可用，请核对素材是否仍然存在" : "没有关联的素材"}</span>
            ) : kind === "image" ? (
                <Image src={resourceFileUrl(resourceId)} alt={title} onError={() => setError(true)} />
            ) : (
                <video
                    controls
                    preload="metadata"
                    playsInline
                    aria-label={title}
                    src={resolveResourceVariantUrl(resourceStorageKey(resourceId), "playback")}
                    onError={() => setError(true)}
                    onLoadedMetadata={(e) => {
                        if (start) e.currentTarget.currentTime = start;
                    }}
                    onPlay={(e) => {
                        const video = e.currentTarget;
                        if (end && (video.currentTime < start || video.currentTime >= end)) video.currentTime = start;
                    }}
                    onTimeUpdate={(e) => {
                        const video = e.currentTarget;
                        if (end && !video.paused && video.currentTime >= end) video.pause();
                    }}
                />
            )}
        </figure>
    );
}

function manualOptions(item: RemakeResultItem) {
    if (item.kind === "text") return ["信息与原稿不符", "卖点缺少依据", "语气或节奏偏离"];
    const fields = [item.sourceResourceId ? "商品外观或细节不符" : "主体或道具不一致", "构图或光影偏离", "画面文字有误"];
    if (item.kind === "video") fields.push("动作衔接不自然", "运镜节奏偏离", "声音或对白有误");
    return fields;
}

function status(row: DeliveryRow) {
    const { item, inspection } = row;
    if (item.state !== "done") return item.state === "pending" ? "生成中" : item.state === "failed" ? "生成失败" : "待生成";
    if (missingResult(item) || inspection?.error) return "文件异常";
    if (row.notes.length) return "需调整";
    if (item.kind !== "text" && !inspection) return "核对中";
    if (row.reviewed) return "已复核";
    return technicalNotes(row).length ? "请核对规格" : "待复核";
}

// 只比较一对完整作品。换版本即停止订阅，不动人工勾选和返修提示词。
function CompareVideos({ source, rendered }: { source: string; rendered: string }) {
    const job = useRef<AbortController | null>(null);
    const [stage, setStage] = useState("");
    const [note, setNote] = useState("");
    useEffect(
        () => () => {
            job.current?.abort();
            job.current = null;
        },
        [],
    );
    async function compare() {
        if (job.current) return;
        const controller = new AbortController();
        job.current = controller;
        setStage("正在核对两侧视频");
        setNote("");
        try {
            const result = await analyzeRemakeMedia(source, { renderedResourceId: rendered, signal: controller.signal, cancelOnAbort: false, onProgress: setStage });
            controller.signal.throwIfAborted();
            const extra = result.enhancement;
            const pair = extra?.comparison;
            if (extra?.actualMode !== "professional") setNote("本次仅完成基础拆镜，暂时无法对照成片。");
            else if (pair?.status === "measured" && pair.summary?.trim()) setNote(["双片测量（待人工核对）", pair.summary, extra.reason].filter(Boolean).join(" · "));
            else setNote(["无法确定两片差异", pair?.summary, extra.reason].filter(Boolean).join(" · "));
        } catch (error) {
            if (job.current === controller) setNote(controller.signal.aborted ? "已停止本页等待" : error instanceof Error ? error.message : "成片对照失败");
        } finally {
            if (job.current === controller) {
                job.current = null;
                setStage("");
            }
        }
    }
    return (
        <div className="rm-result-line">
            {stage ? (
                <Button size="small" onClick={() => job.current?.abort()}>
                    停止等待
                </Button>
            ) : (
                <Button size="small" onClick={() => void compare()}>
                    对照原片与成片
                </Button>
            )}
            <span role="status">{stage || note || "仅比较当前两条完整视频，不提交生成任务"}</span>
        </div>
    );
}

export function RemakeResults({ draft, items, onRepair, onLocalRepair, onAdoptVersion, disabled, reviews, onReviewsChange, reviewStatus, reviewDisabled, reviewConflict, onRetryReviewSave }: Props) {
    const { message } = App.useApp();
    const [active, setActive] = useState("");
    const [order, setOrder] = useState<string[]>([]);
    const [selected, setSelected] = useState<string[]>([]);
    const [markSelection, setMarkSelection] = useState<{ key: string; ids: Set<string> }>();
    const [checks, setChecks] = useState<Record<string, ResultInspection>>({});
    const [progress, setProgress] = useState("");
    const job = useRef<AbortController | null>(null);
    const checkItems = items.filter((item) => item.kind !== "text" && !missingResult(item) && !checks[rowKey(item)]);
    const nextCheck = checkItems[0];
    const checkId = nextCheck && rowKey(nextCheck);
    useEffect(() => {
        if (!nextCheck || !checkId) return;
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, captureUserSession().signal]);
        const finish = (value: ResultInspection) => {
            if (!signal.aborted) setChecks((all) => ({ ...all, [checkId]: value }));
        };
        void inspectResult(nextCheck, signal).then(finish, () => finish({ error: "读取失败，请重新核对文件" }));
        return () => abort.abort();
    }, [checkId]);
    useEffect(() => () => job.current?.abort(), []);

    const ranks = new Map(order.map((id, index) => [id, index]));
    const shots = new Map(draft.plan.shots.map((shot) => [shot.id, shot]));
    const rows: DeliveryRow[] = [...items]
        .sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length))
        .map((item) => {
            const shot = shots.get(item.shotId || "");
            const review = reviewForVersion(reviews[rowKey(item)]);
            const targetMs = item.kind === "video" ? item.expectedDurationMs || shot?.durationMs || (shot && shot.endMs > shot.startMs ? shot.endMs - shot.startMs : undefined) : undefined;
            return { item, targetMs, inspection: checks[rowKey(item)], notes: reviewFeedback(review), reviewed: review.reviewed, annotations: review.annotations };
        });
    const available = rows.filter((row) => !missingResult(row.item) && (row.item.kind === "text" || (!!row.inspection && !row.inspection.error)));
    const accessible = new Set(available);
    const selectedKeys = new Set(selected);
    const picked = available.filter((row) => selectedKeys.has(rowKey(row.item)));
    const current = rows.find((row) => row.item.id === active) || available[0] || rows[0];
    if (!current || !items.some((item) => item.state === "done" || item.state === "failed")) return null;
    const { item, inspection } = current;
    const key = rowKey(item);
    const shot = shots.get(item.shotId || "");
    const review = reviewForVersion(reviews[key]);
    const marks = markSelection?.key === key ? markSelection.ids : new Set<string>();
    const feedback = reviewFeedback(review, marks);
    const issue = missingResult(item) || inspection?.error;
    const notes = technicalNotes(current);
    const allVideo = picked.length > 1 && picked.every((row) => row.item.kind === "video");
    const busy = !!progress;
    const referenceId = item.sourceResourceId || draft.source.resourceId;
    const referenceKind = item.sourceResourceId ? "image" : draft.source.kind;
    const reference = (
        <ReviewPreview
            title={item.sourceResourceId ? "商品参考" : referenceId || referenceKind === "text" ? "原始参考" : "模板说明"}
            kind={referenceId ? referenceKind : "text"}
            resourceId={referenceId}
            text={draft.source.text || draft.original.copy || draft.original.prompt}
            shot={referenceKind === "video" ? shot : undefined}
        />
    );
    function updateReview(patch: Partial<RemakeReview>) {
        if (reviewDisabled) return;
        setActive(item.id);
        onReviewsChange({ ...reviews, [key]: { ...review, reviewed: false, ...patch } });
    }
    function move(index: number, delta: number) {
        const ids = rows.map((row) => row.item.id);
        [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
        setActive(item.id);
        setOrder(ids);
    }

    async function deliver(mode: "current" | "archive" | "combine") {
        if (job.current) return;
        const controller = new AbortController();
        job.current = controller;
        setProgress("正在核对作品…");
        try {
            const session = captureUserSession();
            const signal = AbortSignal.any([session.signal, controller.signal]);
            const report = (value: string) => {
                if (!signal.aborted) setProgress(value);
            };
            if (mode === "current" && item.kind !== "text") {
                const checked = await inspectResult(item, signal);
                if (checked.error) throw new Error(checked.error);
                const fileName = resultFileName(item, checked.mimeType);
                const href = await resolveBrowserMediaDownloadHref({ storageKey: resourceStorageKey(item.resourceId!), fileName });
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                startBrowserDownload(href, fileName);
                return;
            }
            let output: { blob: Blob; name: string };
            if (mode === "current") output = await readResultFile(item, signal);
            else if (mode === "archive") output = { blob: await packageResults(picked, signal, report), name: "复刻作品.zip" };
            else {
                const blob = await combineResults(picked, signal, report, async (clips) => {
                    const { prepareMix, renderMix } = await import("@/pages/ecommerce/video-mix");
                    const mix = await prepareMix({ clips }, signal);
                    return (await renderMix(mix, { original: 1, voice: 1, bgm: 0, fade: false, duck: false }, signal, (p) => report(p.label), false)).blob;
                });
                output = { blob, name: "复刻合成.mp4" };
            }
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            saveAs(output.blob, output.name);
        } catch (error) {
            if (!controller.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "导出失败，请重试");
        } finally {
            if (!controller.signal.aborted) setProgress("");
            job.current = null;
        }
    }

    return (
        <section className="rm-result-panel" aria-label="作品复核与下载">
            <header className="rm-result-line rm-result-head">
                <h3>作品复核与交付</h3>
                <span>
                    {available.length} / {rows.length} 可用 · {rows.filter((row) => row.reviewed).length} 已人工确认
                </span>
                <Button size="small" type="text" icon={<RotateCw size={14} />} disabled={busy || !!nextCheck} onClick={() => setChecks({})}>
                    {nextCheck ? `还需核对 ${checkItems.length} 份` : "重新核对文件"}
                </Button>
                <Button size="small" type="text" icon={<ClipboardCheck size={14} />} onClick={() => saveAs(reviewReport(rows), "复刻质检记录.json")}>
                    导出质检记录
                </Button>
            </header>

            <div className="rm-result-stage">
                <div className="rm-result-queue">
                    <div className="rm-result-line">
                        <Checkbox
                            disabled={busy || !available.length}
                            checked={!!available.length && picked.length === available.length}
                            indeterminate={picked.length > 0 && picked.length < available.length}
                            onChange={(e) => setSelected(e.target.checked ? available.map((row) => rowKey(row.item)) : [])}
                        >
                            全选可用作品
                        </Checkbox>
                        {order.length > 0 && (
                            <Button type="text" size="small" disabled={busy} onClick={() => setOrder([])}>
                                恢复原序
                            </Button>
                        )}
                    </div>
                    <ol aria-label="交付顺序">
                        {rows.map((row, index) => {
                            const rowId = rowKey(row.item);
                            const unavailable = !accessible.has(row);
                            const checked = !unavailable && selectedKeys.has(rowId);
                            return (
                                <li key={row.item.id} data-active={row === current}>
                                    <Checkbox
                                        aria-label={"选择" + row.item.title}
                                        checked={checked}
                                        disabled={busy || unavailable}
                                        onChange={(e) => {
                                            const value = e.target.checked;
                                            setSelected((previous) => (value ? [...previous, rowId] : previous.filter((id) => id !== rowId)));
                                        }}
                                    />
                                    <button type="button" className="rm-result-open" aria-pressed={row === current} onClick={() => setActive(row.item.id)}>
                                        <strong>
                                            {index + 1}. {row.item.title}
                                        </strong>
                                        <small data-warn={row.notes.length > 0 || !!row.inspection?.error || row.item.state === "failed"}>{status(row)}</small>
                                    </button>
                                    {rows.length > 1 && (
                                        <div className="rm-result-arrows">
                                            <Button type="text" size="small" disabled={busy || index === 0} aria-label={"上移" + row.item.title} onClick={() => move(index, -1)} icon={<ArrowUp size={13} />} />
                                            <Button type="text" size="small" disabled={busy || index === rows.length - 1} aria-label={"下移" + row.item.title} onClick={() => move(index, 1)} icon={<ArrowDown size={13} />} />
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ol>
                </div>
                <div className="rm-result-review" key={key}>
                    {!issue && item.kind === "video" && item.resourceId ? (
                        <VideoReview
                            source={referenceKind === "video" ? referenceId : undefined}
                            shot={shot}
                            rendered={item.resourceId}
                            reference={reference}
                            annotations={review.annotations ?? []}
                            selected={marks}
                            onSelect={(ids) => setMarkSelection({ key, ids })}
                            disabled={reviewDisabled}
                            options={manualOptions(item)}
                            onChange={(annotations) => updateReview({ annotations })}
                        />
                    ) : (
                        <div className="rm-result-pair">
                            {reference}
                            {issue ? (
                                <figure className="rm-result-preview">
                                    <figcaption>本轮作品</figcaption>
                                    <span role="status">{issue}</span>
                                </figure>
                            ) : (
                                <ReviewPreview key={inspection ? "checked" : "waiting"} title="本轮作品" kind={item.kind} resourceId={item.resourceId} text={item.text} />
                            )}
                        </div>
                    )}
                    <div className="rm-result-line">
                        <strong>{item.title}</strong>
                        {!!inspection?.width && !!inspection?.height && (
                            <span>
                                {inspection.width} × {inspection.height}
                            </span>
                        )}
                        {!!inspection?.durationMs && <span>{(inspection.durationMs / 1000).toFixed(1)} 秒</span>}
                        <Button size="small" disabled={busy || !accessible.has(current)} icon={<Download size={14} />} onClick={() => void deliver("current")}>
                            下载当前作品
                        </Button>
                        {item.kind === "image" && onLocalRepair && (
                            <Button size="small" disabled={busy || disabled || !accessible.has(current)} onClick={() => onLocalRepair(item.id)}>
                                局部返修
                            </Button>
                        )}
                    </div>
                    {onAdoptVersion && !!item.versions?.length && (
                        <div className="rm-result-line">
                            <span>之前的成品</span>
                            {item.versions.map((v, index) => (
                                <Button key={v.taskId} size="small" disabled={busy || disabled || reviewDisabled} onClick={() => onAdoptVersion(item.id, v.taskId)}>
                                    采用版本 {index + 1}
                                </Button>
                            ))}
                        </div>
                    )}
                    {!workspaceTeamId &&
                        !item.shotId &&
                        !issue &&
                        inspection &&
                        referenceKind === "video" &&
                        item.kind === "video" &&
                        referenceId &&
                        item.resourceId &&
                        referenceId !== item.resourceId &&
                        resourceIdFromStorageKey(referenceId) === referenceId &&
                        resourceIdFromStorageKey(item.resourceId) === item.resourceId && <CompareVideos key={referenceId} source={referenceId} rendered={item.resourceId} />}
                    {!issue && notes.length > 0 && inspection && (
                        <span role="status" className="rm-result-caution">
                            {notes.join(" · ")}
                        </span>
                    )}
                    {item.state === "done" && (
                        <>
                            <details>
                                <summary>查看本次提示词</summary>
                                <p>{item.prompt}</p>
                            </details>
                            <div className="rm-result-manual">
                                <strong>需要调整的地方</strong>
                                <Checkbox.Group disabled={reviewDisabled} options={manualOptions(item)} value={review.concerns} onChange={(values) => updateReview({ concerns: values.map(String) })} />
                                <Input.TextArea
                                    disabled={reviewDisabled}
                                    aria-label="局部返修要求"
                                    value={review.note}
                                    onChange={(e) => updateReview({ note: e.target.value })}
                                    autoSize={{ minRows: 1, maxRows: 5 }}
                                    placeholder="补充这个镜头要修改和保留的细节"
                                />
                                <div className="rm-result-line">
                                    <Button
                                        size="small"
                                        icon={<Check size={14} />}
                                        aria-pressed={review.reviewed}
                                        disabled={reviewDisabled || !accessible.has(current) || !!current.notes.length}
                                        onClick={() => updateReview({ reviewed: !review.reviewed })}
                                    >
                                        {review.reviewed ? "已确认，撤销" : "人工确认无误"}
                                    </Button>
                                    {onRepair && (
                                        <Button size="small" disabled={busy || disabled || feedback.length === 0} onClick={() => onRepair(item.id, feedback.join("。"))}>
                                            查看返修报价{marks.size > 0 && " · " + marks.size + " 条批注"}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </>
                    )}
                </div>
            </div>
            <footer className="rm-result-line">
                <span role="status">{progress || `已选 ${picked.length} 份，按列表顺序导出。`}</span>
                {reviewStatus && (
                    <span role={reviewConflict ? "alert" : "status"} className={reviewConflict ? "rm-result-caution" : undefined}>
                        {reviewStatus}
                    </span>
                )}
                {onRetryReviewSave && (
                    <Button size="small" disabled={reviewDisabled} onClick={onRetryReviewSave}>
                        重试保存复核
                    </Button>
                )}
                <Button disabled={!picked.length || busy} onClick={() => void deliver("archive")} icon={<FileArchive size={15} />}>
                    打包所选
                </Button>
                {available.filter((row) => row.item.kind === "video").length > 1 && (
                    <Button disabled={!allVideo || busy} title="只勾选两段以上视频，按第一段的画幅合成" onClick={() => void deliver("combine")} icon={<Film size={15} />}>
                        合成并下载 MP4
                    </Button>
                )}
            </footer>
        </section>
    );
}
