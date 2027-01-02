import { useEffect, useRef, useState } from "react";
import { App, Button, Input } from "antd";
import { ArrowLeft } from "lucide-react";
import { RollingCreditAmount } from "@/components/rolling-credit-text";
import { CreditStar } from "@/components/ui/credit-star";
import { modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { resourceFileUrl, resourceStorageKey } from "@/services/api/resources";
import { formatVideoFrameTime } from "@/lib/canvas/canvas-video-frame";
import { downloadBrowserMedia } from "@/services/browser-download";
import { Finish } from "./finish";
import { ContinueVideo } from "./continue-video";
import { ConsistencyReview } from "./consistency-review";
import { Preview } from "./media";
import { formats, medium, models, type Production } from "./production";
import { revisedPerformance, savedReview, type Revision, type ShotEdit, type ShotReview } from "./revision";
import { priceText, useBatchPrice, type GeneratePerformance, type PriceDisplay } from "./use-batch-price";

const states = { done: "已完成", pending: "待同步", ready: "待制作", failed: "生成失败" };
const stateTones = { done: "is-saved", pending: "is-dirty", ready: "is-new", failed: "is-failed" };

// 同一作品可以同时有待做和失败片段，两组的模型、计费方式与片段数量都可能不同。
function BatchCommand({ quote, indices, retry, primary, disabled, onRun }: { quote: ReturnType<typeof useBatchPrice>; indices: number[]; retry?: boolean; primary: boolean; disabled: boolean; onRun: (price: PriceDisplay) => void }) {
    const { price, display, quoting, refresh } = quote;
    const caption = retry ? "重试" : "续做";
    return (
        <div className="dh-line">
            <Button type={primary ? "primary" : "default"} disabled={disabled || !display} onClick={() => display && onRun(display)}>
                {retry ? "重试失败的" : "继续生成剩余"} {indices.length} 段
            </Button>
            {price && price.amountCredits !== null ? (
                <span className="dh-price-pill" aria-live="polite">
                    <span>{caption}预计</span>
                    <CreditStar className="dh-price-star" />
                    <span className="dh-price-amount">
                        <RollingCreditAmount value={price.amountCredits} maximumFractionDigits={6} />
                    </span>
                    <span className="dh-price-unit">{price.unitLabel}</span>
                    {price.note && <span className="dh-price-meta">· {price.note}</span>}
                </span>
            ) : (
                <span className="dh-hint" aria-live="polite">
                    {caption} · {quoting ? "积分试算中…" : price.note || "暂时无法试算"}
                    {!quoting && (
                        <Button size="small" type="link" onClick={refresh} disabled={disabled}>
                            重新试算
                        </Button>
                    )}
                </span>
            )}
        </div>
    );
}

function VoiceComparison({ revision, resourceId }: { revision: Revision; resourceId: string }) {
    const [durations, setDurations] = useState<number[]>([]);
    const [failed, setFailed] = useState("");
    const [old, current] = durations;
    const difference = current - old;
    return (
        <div
            className="dh-shot-editor"
            onPlayCapture={(event) => {
                for (const player of event.currentTarget.querySelectorAll("audio")) if (player !== event.target) player.pause();
            }}
        >
            <span className="dh-hint dh-text">原句 · {revision.previousText}</span>
            {[revision.previousResourceId, resourceId].map((id, i) => (
                <div key={i} className="dh-voice-take">
                    <span>{i ? "重配" : "原声"}</span>
                    <audio
                        aria-label={i ? "试听重配" : "试听原声"}
                        controls
                        preload="metadata"
                        src={resourceFileUrl(id)}
                        onError={() => setFailed((i ? "重配" : "原声") + "暂时无法播放")}
                        onLoadedMetadata={(e) => {
                            const seconds = e.currentTarget.duration;
                            if (Number.isFinite(seconds) && seconds > 0)
                                setDurations((values) => {
                                    const next = values.slice();
                                    next[i] = seconds;
                                    return next;
                                });
                        }}
                    />
                </div>
            ))}
            {failed ? (
                <span className="dh-error" role="alert">
                    {failed}
                </span>
            ) : (
                Number.isFinite(difference) && <span className="dh-hint">{Math.abs(difference) < 0.01 ? "新旧配音时长一致" : `重配约${difference > 0 ? "长" : "短"} ${Math.abs(difference).toFixed(2)} 秒`} · 合并时按实际声音更新字幕时间</span>
            )}
        </div>
    );
}

export function Results({
    record,
    busy,
    onGenerate,
    onSaveReview,
    onSync,
    onClose,
    onReuse,
    onAdopt,
    onVoice,
}: {
    record: Production;
    busy: boolean;
    onGenerate: GeneratePerformance;
    onSaveReview: (index: number, review?: ShotReview) => Promise<number | undefined>;
    onSync: () => void;
    onClose: () => void;
    onReuse: () => void;
    onAdopt: (imageResourceId: string) => void;
    onVoice: (indices: number[]) => void;
}) {
    const { data } = record;
    const { format, person, segments } = data;
    const kind = medium(format);
    const config = useEffectiveConfig();
    const available = new Set(models(config, kind));
    const unavailable = segments.map((segment) => {
        const model = kind === "audio" && segment.person ? segment.person.voiceModel : data.model;
        return !model || !available.has(model);
    });
    const { message } = App.useApp();
    const [edit, setEdit] = useState<ShotEdit>();
    const revision = data.revision;
    const revisedShot = useRef<HTMLElement>(null);
    useEffect(() => {
        if (revision) revisedShot.current?.scrollIntoView({ block: "nearest" });
    }, [revision?.index, record.id]);
    const complete = segments.filter((s) => s.state === "done" && s.resourceId).length;
    const pending = segments.some((s) => s.state === "pending");
    const ready = segments.flatMap((s, i) => (s.state === "ready" && !unavailable[i] ? [i] : []));
    const failed = segments.flatMap((s, i) => (s.state === "failed" && !unavailable[i] ? [i] : []));
    const hasFailed = segments.some((s) => s.state === "failed");
    const locked = busy || pending || !!edit;
    const allDone = !!segments.length && complete === segments.length;
    const progressPct = segments.length ? Math.round((complete / segments.length) * 100) : 0;

    const readyQuote = useBatchPrice(config, data, ready, !pending && ready.length > 0);
    const failedQuote = useBatchPrice(config, data, failed, !pending && failed.length > 0);
    function retakeReviewed(index: number, version: number, review: ShotReview) {
        const issues = Object.entries(review.ratings)
            .filter(([, item]) => item.result === "redo")
            .map(([name, item]) => formatVideoFrameTime(item.timeMs) + " " + name);
        const value = [segments[index].direction, "请重点修正以下问题，保持其他部分一致：" + issues.join("、") + "。"].filter(Boolean).join("\n");
        setEdit({ index, version, kind: "review", value });
    }
    const revisedData = edit && revisedPerformance(record, edit);
    const revisionQuote = useBatchPrice(config, revisedData ?? data, edit ? [edit.index] : [], !!revisedData && !!edit && !pending && !unavailable[edit.index]);
    function revisionCommand(i: number) {
        const { display, price, quoting, refresh } = revisionQuote;
        const reason = edit?.version !== record.version ? "原作品已更新，请取消后重新选择" : !revisedData ? "请填写内容" : "";
        return (
            <div className="dh-line">
                <Button type="primary" size="small" disabled={busy || pending || unavailable[i] || !display} onClick={() => display && revisedData && onGenerate(revisedData, [i], display)}>
                    {kind === "audio" ? "仅生成这一句" : edit?.kind === "review" ? "确认返工本镜" : edit?.kind === "text" ? "改稿并生成" : "确认重做本段"}
                </Button>
                <Button size="small" disabled={busy} onClick={() => setEdit(undefined)}>
                    取消
                </Button>
                <span className="dh-hint" aria-live="polite">
                    {reason || (display ? priceText(display) : quoting ? "积分试算中…" : price.note || "等待有效报价")} · 仅此段计费，原作品保留
                </span>
                {!reason && !display && !quoting && (
                    <Button size="small" type="link" disabled={busy} onClick={refresh}>
                        重新试算
                    </Button>
                )}
            </div>
        );
    }
    async function download(id: string, i: number) {
        try {
            await downloadBrowserMedia({ storageKey: resourceStorageKey(id), fileName: record.name + "-" + (i + 1) });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "下载失败");
        }
    }

    return (
        <div className="dh-results">
            <header className="dh-results-head">
                <div className="dh-line">
                    <Button icon={<ArrowLeft size={14} />} disabled={busy} onClick={onClose}>
                        返回创作台
                    </Button>
                    <strong>{formats[format]}</strong>
                    <span className={`dh-state-tag ${allDone ? "is-saved" : pending ? "is-dirty" : hasFailed ? "is-failed" : "is-new"}`}>
                        <i aria-hidden="true" />
                        已完成 {complete} / {segments.length} 段
                    </span>
                </div>
                <div className="dh-line">
                    {allDone && kind === "audio" && (segments.length > 1 || revision?.mode === "voice") && (
                        <Button disabled={locked} onClick={() => onVoice(segments.map((_, i) => i))}>
                            {revision?.mode === "voice" ? "采用重配，带入配音时间轴" : "全部配音带入视频"}
                        </Button>
                    )}
                    <Button disabled={locked} onClick={onReuse}>
                        沿用设置再创作
                    </Button>
                </div>
            </header>

            <div className="dh-results-summary">
                <div className="dh-results-meta">
                    <strong>
                        {person.name || "未命名角色"} · {person.version ? "v" + person.version : "当次临时设定"}
                    </strong>
                    <span>
                        {[available.has(data.model) ? modelSelectionLabel(config, data.model) : data.model, data.ratio, data.resolution, format !== "drive" && data.seconds ? data.seconds + " 秒/段" : null, data.direction].filter(Boolean).join(" · ")}
                    </span>
                </div>
                <div className="dh-meter" aria-hidden="true">
                    <span style={{ width: `${progressPct}%` }} />
                </div>
            </div>

            <div className="dh-results-body">
                {unavailable.some(Boolean) && (
                    <p role="status" className="dh-error dh-inline-alert">
                        标记为「模型不可用」的片段已从本次试算和批量制作中排除，已有作品可正常预览与下载。可点击「沿用设置再创作」更换模型。
                    </p>
                )}

                {pending && !busy && (
                    <div className="dh-batch-bar">
                        <p className="dh-grow">仍有已提交片段尚未取回回执，请同步最新进度（不会重复扣费或重复建单）。</p>
                        <Button type="primary" onClick={onSync}>
                            同步任务进度
                        </Button>
                    </div>
                )}

                {!pending && (ready.length > 0 || failed.length > 0) && (
                    <div className="dh-batch-bar">
                        <div className="dh-line dh-grow">
                            {ready.length > 0 && <BatchCommand quote={readyQuote} indices={ready} primary disabled={locked} onRun={(display) => onGenerate(data, ready, display, record)} />}
                            {failed.length > 0 && <BatchCommand quote={failedQuote} indices={failed} retry primary={ready.length === 0} disabled={locked} onRun={(display) => onGenerate(data, failed, display, record)} />}
                        </div>
                        <span className="dh-hint">仅生成未完成片段，自动跳过已完成作品</span>
                    </div>
                )}

                <div className="dh-shots-grid">
                    {segments.map((s, i) => (
                        <article className="dh-shot" key={i} ref={revision?.index === i ? revisedShot : undefined}>
                            <header className="dh-shot-head">
                                <div className="dh-line">
                                    <span className="dh-shot-idx">
                                        {kind === "audio" ? "配音" : "镜头"} {String(i + 1).padStart(2, "0")}
                                    </span>
                                    {revision?.index === i && <span className="dh-meta-tag">{revision.mode === "voice" ? "单句重配" : "复核返工"}</span>}
                                    {s.person && (
                                        <span className="dh-hint">
                                            {s.person.name} {s.person.version ? "· v" + s.person.version : ""}
                                        </span>
                                    )}
                                    {unavailable[i] && <span className="dh-state-tag is-failed">模型不可用</span>}
                                    {s.requestedSeconds && <span className="dh-hint">{s.requestedSeconds}s</span>}
                                    <span className={`dh-state-tag ${stateTones[s.state]}`}>
                                        <i aria-hidden="true" />
                                        {s.state === "pending" && busy ? "同步中…" : states[s.state]}
                                    </span>
                                </div>
                                {s.resourceId && (
                                    <Button size="small" type="text" onClick={() => void download(s.resourceId!, i)}>
                                        下载
                                    </Button>
                                )}
                            </header>

                            {s.resourceId &&
                                (kind === "audio" && revision?.mode === "voice" && revision.index === i && revision.previousResourceId ? (
                                    <VoiceComparison key={s.resourceId} revision={revision} resourceId={s.resourceId} />
                                ) : (
                                    <div className="dh-shot-stage" data-kind={kind}>
                                        <Preview kind={kind} id={s.resourceId} />
                                    </div>
                                ))}
                            {kind === "video" && revision?.mode === "review" && revision.index === i && revision.previousResourceId && (
                                <details>
                                    <summary>查看返工前的镜头</summary>
                                    <div className="dh-shot-stage" data-kind="video">
                                        <Preview kind="video" id={revision.previousResourceId} />
                                    </div>
                                </details>
                            )}

                            {edit?.index === i ? (
                                <div className="dh-shot-editor">
                                    {edit.kind === "review" && (
                                        <>
                                            <strong>本镜返工要求</strong>
                                            {s.review?.notes && <span className="dh-text dh-hint">复核备注（不发送） · {s.review.notes}</span>}
                                            <span className="dh-hint">下方要求会随原镜头设定提交。重新生成整镜，保留原台词。</span>
                                        </>
                                    )}
                                    {kind === "audio" && (
                                        <span className="dh-hint">
                                            {(s.person ?? person).voiceId || (s.person ?? person).presetVoice ? "沿用本句音色、语速与停顿，其他分句保持不变。" : "这条记录未指定音色，将使用当前模型的默认音色。其他分句保持不变。"}
                                        </span>
                                    )}
                                    {edit.kind !== "retake" && (
                                        <Input.TextArea autoFocus aria-label={"第 " + (i + 1) + " 段修改内容"} autoSize={{ minRows: 2, maxRows: 8 }} disabled={busy} value={edit.value} onChange={(e) => setEdit({ ...edit, value: e.target.value })} />
                                    )}
                                    {revisionCommand(i)}
                                </div>
                            ) : (
                                <>
                                    {s.text && <div className="dh-text dh-shot-script">{s.text}</div>}
                                    {s.person && (
                                        <div className="dh-hint">
                                            {[kind === "audio" && s.person.voiceModel && modelSelectionLabel(config, s.person.voiceModel), kind === "audio" && s.person.speed + "×", s.pauseMs ? "停顿 " + s.pauseMs + " ms" : "", s.direction]
                                                .filter(Boolean)
                                                .join(" · ")}
                                        </div>
                                    )}
                                    <footer className="dh-shot-actions">
                                        {s.state === "ready" || s.state === "failed" ? (
                                            <ShotCommand disabled={locked || unavailable[i]} retry={s.state === "failed"} display={(s.state === "failed" ? failedQuote : readyQuote).single(i)} onRun={(display) => onGenerate(data, [i], display, record)} />
                                        ) : null}
                                        {s.state === "done" && kind === "video" && s.resourceId && (
                                            <>
                                                <ContinueVideo key={s.resourceId} data={s.person ? { ...data, person: s.person } : data} source={s.resourceId} disabled={locked || unavailable[i]} />
                                                <ConsistencyReview
                                                    imageId={(s.person ?? person).imageResourceId}
                                                    videoId={s.resourceId}
                                                    saved={savedReview(s, (s.person ?? person).imageResourceId)}
                                                    version={record.version}
                                                    disabled={locked}
                                                    canRetake={!unavailable[i]}
                                                    onSave={(review) => onSaveReview(i, review)}
                                                    onRetake={(version, review) => retakeReviewed(i, version, review)}
                                                />
                                            </>
                                        )}
                                        {s.state === "done" && (
                                            <Button disabled={locked || unavailable[i]} size="small" onClick={() => setEdit({ index: i, version: record.version, kind: "retake", value: "" })}>
                                                {kind === "audio" ? "原词重配" : "重做本段"}
                                            </Button>
                                        )}
                                        {format !== "drive" && s.state !== "pending" && (
                                            <Button size="small" disabled={locked || unavailable[i]} onClick={() => setEdit({ index: i, version: record.version, kind: "text", value: s.text })}>
                                                {kind === "audio" && s.state === "done" ? "改词重配" : "改稿"}
                                            </Button>
                                        )}
                                        {s.resourceId && kind === "image" && (
                                            <Button disabled={busy} size="small" onClick={() => onAdopt(s.resourceId!)}>
                                                收入当前造型
                                            </Button>
                                        )}
                                        {s.resourceId && kind === "audio" && (
                                            <Button disabled={locked} size="small" onClick={() => onVoice([i])}>
                                                用此配音拍视频
                                            </Button>
                                        )}
                                    </footer>
                                </>
                            )}
                        </article>
                    ))}
                </div>

                {allDone && kind === "video" && <Finish record={record} disabled={locked} />}
            </div>
        </div>
    );
}

function ShotCommand({ disabled, retry, display, onRun }: { disabled: boolean; retry: boolean; display?: PriceDisplay; onRun: (display: PriceDisplay) => void }) {
    return (
        <>
            <Button type="primary" disabled={disabled || !display} size="small" onClick={() => display && onRun(display)}>
                {retry ? "单独重试" : "生成本段"}
            </Button>
            {display && <span className="dh-hint">{priceText(display)}</span>}
        </>
    );
}
