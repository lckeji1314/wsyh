import { useState } from "react";
import { App, Button, Input } from "antd";
import { ArrowLeft, Download, RefreshCw, Scissors } from "lucide-react";
import { modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { resourceStorageKey } from "@/services/api/resources";
import { downloadBrowserMedia } from "@/services/browser-download";
import { Finish } from "./finish";
import { ContinueVideo } from "./continue-video";
import { Preview } from "./media";
import { formats, medium, models, type Production, type PerformanceData, type Segment } from "./production";

const states = { done: "已完成", pending: "待同步", ready: "待制作", failed: "生成失败" };
export function Results({
    record,
    busy,
    onQuote,
    onSync,
    onClose,
    onReuse,
    onAdopt,
    onVoice,
}: {
    record: Production;
    busy: boolean;
    onQuote: (data: PerformanceData, indices: number[], current?: Production) => void;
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
    const unavailable = !models(config, kind).includes(data.model);
    const { message } = App.useApp();
    const [edits, setEdits] = useState<Record<number, string>>({});
    const complete = segments.filter((s) => s.state === "done" && s.resourceId).length;
    const pending = segments.some((s) => s.state === "pending");
    const ready = segments.flatMap((s, i) => (s.state === "ready" ? [i] : []));
    const failed = segments.flatMap((s, i) => (s.state === "failed" ? [i] : []));
    const editing = Object.keys(edits).length > 0;
    const locked = busy || pending || editing || unavailable;
    const allDone = !!segments.length && complete === segments.length;
    function retryAsNew(index: number, s: Segment) {
        const text = (edits[index] ?? s.text).trim();
        const next: Segment = { state: "ready", text, audioResourceId: s.audioResourceId };
        onQuote({ ...data, segments: segments.map((item, i) => (i === index ? next : item)) }, [index]);
    }
    async function download(id: string, i: number) {
        try {
            await downloadBrowserMedia({ storageKey: resourceStorageKey(id), fileName: record.name + "-" + (i + 1) });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "下载失败");
        }
    }
    return (
        <div className="dh-stack dh-results">
            <div className="dh-line">
                <Button icon={<ArrowLeft size={15} />} type="text" disabled={busy} onClick={onClose}>
                    创作
                </Button>
                <strong className="dh-grow">
                    {formats[format]} · {complete}/{segments.length} 段
                </strong>
                <Button disabled={busy || pending} onClick={onReuse}>
                    沿用设置
                </Button>
            </div>
            <div className="dh-summary">
                {person.imageResourceId && <Preview id={person.imageResourceId} kind="image" compact />}
                <div className="dh-grow">
                    <strong>
                        {person.name} · {person.version ? "v" + person.version : "本次设定"}
                    </strong>
                    <p>{[unavailable ? data.model : modelSelectionLabel(config, data.model), data.ratio, format !== "drive" && data.seconds ? data.seconds + " 秒" : null, data.direction].filter(Boolean).join(" · ")}</p>
                </div>
            </div>
            {unavailable && (
                <p role="status" className="dh-error">
                    网页中找不到原模型。已有作品可继续查看。使用原模型可从 MCP 继续，改用网页模型请在同步完成后点击「沿用设置」，重新选择并核价。
                </p>
            )}
            {pending && !busy && (
                <div className="dh-line">
                    <p className="dh-grow">仍有片段未收回结果，先同步任务再继续。同步不会重复提交。</p>
                    <Button type="primary" onClick={onSync} icon={<RefreshCw size={14} />}>
                        同步任务
                    </Button>
                </div>
            )}
            {!pending && (ready.length > 0 || failed.length > 0) && (
                <div className="dh-line">
                    {ready.length > 0 && (
                        <Button type="primary" disabled={locked} onClick={() => onQuote(data, ready, record)}>
                            制作剩余 {ready.length} 段
                        </Button>
                    )}
                    {failed.length > 0 && (
                        <Button disabled={locked} onClick={() => onQuote(data, failed, record)}>
                            重试失败的 {failed.length} 段
                        </Button>
                    )}
                    <span className="dh-subtle">先看报价，跳过已完成片段</span>
                </div>
            )}
            {allDone && kind === "audio" && segments.length > 1 && (
                <Button disabled={busy} onClick={() => onVoice(segments.map((_, i) => i))}>
                    将全部配音带入视频
                </Button>
            )}
            {segments.map((s, i) => (
                <article className="dh-shot" key={i}>
                    <div className="dh-line">
                        <strong>第 {i + 1} 段</strong>
                        {s.requestedSeconds && <span className="dh-subtle">视频档位 {s.requestedSeconds} 秒</span>}
                        <span className={s.state === "failed" ? "dh-error" : "dh-subtle"}>{s.state === "pending" && busy ? "同步中…" : states[s.state]}</span>
                        {s.resourceId && (
                            <Button size="small" type="text" icon={<Download size={14} />} onClick={() => void download(s.resourceId!, i)}>
                                下载
                            </Button>
                        )}
                    </div>
                    {s.resourceId && <Preview kind={kind} id={s.resourceId} />}
                    {edits[i] !== undefined ? (
                        <>
                            <Input.TextArea aria-label={"第 " + (i + 1) + " 段修改内容"} autoSize={{ minRows: 2, maxRows: 8 }} disabled={busy} value={edits[i]} onChange={(e) => setEdits({ [i]: e.target.value })} />
                            <div className="dh-line">
                                <Button disabled={busy || unavailable || !edits[i].trim()} onClick={() => retryAsNew(i, s)}>
                                    改稿后查看报价
                                </Button>
                                <Button type="text" disabled={busy} onClick={() => setEdits({})}>
                                    取消
                                </Button>
                                <span className="dh-subtle">保留原作品，改稿单独存为新作品。</span>
                            </div>
                        </>
                    ) : (
                        <>
                            {s.text && <div className="dh-text">{s.text}</div>}
                            <div className="dh-line">
                                {s.state === "ready" || s.state === "failed" ? (
                                    <Button disabled={locked} size="small" onClick={() => onQuote(data, [i], record)}>
                                        {s.state === "failed" ? "单独重试" : "试做本段"}
                                    </Button>
                                ) : null}
                                {s.state === "done" && kind === "video" && s.resourceId && <ContinueVideo key={s.resourceId} data={data} source={s.resourceId} disabled={locked} />}
                                {s.state === "done" && (
                                    <Button disabled={locked} size="small" onClick={() => retryAsNew(i, s)}>
                                        重做本段
                                    </Button>
                                )}
                                {format !== "drive" && s.state !== "pending" && (
                                    <Button type="text" size="small" disabled={locked} icon={<Scissors size={14} />} onClick={() => setEdits({ [i]: s.text })}>
                                        改稿
                                    </Button>
                                )}
                                {s.resourceId && kind === "image" && (
                                    <Button disabled={busy} size="small" onClick={() => onAdopt(s.resourceId!)}>
                                        添加到当前造型
                                    </Button>
                                )}
                                {s.resourceId && kind === "audio" && (
                                    <Button disabled={busy} size="small" onClick={() => onVoice([i])}>
                                        用这段配音演绎
                                    </Button>
                                )}
                            </div>
                        </>
                    )}
                </article>
            ))}
            {allDone && kind === "video" && <Finish record={record} disabled={locked} />}
        </div>
    );
}
