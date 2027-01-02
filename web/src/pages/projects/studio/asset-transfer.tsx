import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Input } from "antd";
import { X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import type { DramaEpisodeRow } from "@/services/api/drama";
import { MAX_DRAMA_MANIFEST_BYTES, previewDramaAssetPackage, previewDramaJianyingDraft, type AssetPackagePreview, type JianyingDraftPreview } from "@/services/api/drama-export";
import { formatBytes } from "@/lib/image-utils";
import { defaultJianyingDraftRoot, exportDramaAssetPackage, exportDramaJianyingDraft, jianyingDraftRootProblem, savedJianyingDraftRoot, saveJianyingDraftRoot } from "@/services/drama-export";

/** 一键打包资产：全剧设定总会打包；剧集只能选已拆出分镜的。导出不消耗积分。 */
export function AssetPackageModal({ open, projectId, episodes, onClose }: { open: boolean; projectId: string; episodes: DramaEpisodeRow[]; onClose: () => void }) {
    const { message } = App.useApp();
    const selectable = useMemo(() => episodes.filter((episode) => episode.shotCount > 0), [episodes]);
    const [picked, setPicked] = useState<Set<string> | null>(null);
    const selected = picked ?? new Set(selectable.map((episode) => episode.id));
    const [media, setMedia] = useState(true);
    const [prompts, setPrompts] = useState(true);
    const chosen = selectable.filter((episode) => selected.has(episode.id));
    const segments = chosen.reduce((sum, episode) => sum + (episode.stats.segments || 0), 0);
    const options = { episodeIds: chosen.map((episode) => episode.id), media, prompts };
    const selection = JSON.stringify([open, projectId, options]);
    const request = useRef<AbortController | null>(null);
    const [checking, setChecking] = useState(false);
    const [error, setError] = useState("");
    const [review, setReview] = useState<{ selection: string; preview: AssetPackagePreview; allowIncomplete: boolean; allowStale: boolean }>();
    const current = review?.selection === selection ? review : undefined;
    const preview = current?.preview;
    useEffect(() => {
        setReview(undefined);
        setChecking(false);
        setError("");
        return () => {
            request.current?.abort();
            request.current = null;
        };
    }, [selection]);

    const inspect = async () => {
        if (request.current || (!media && !prompts)) return;
        const controller = new AbortController();
        request.current = controller;
        setChecking(true);
        setReview(undefined);
        setError("");
        try {
            const result = await previewDramaAssetPackage(projectId, options, controller.signal);
            if (!controller.signal.aborted) setReview({ selection, preview: result, allowIncomplete: false, allowStale: false });
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "检查失败，请重试");
        } finally {
            if (request.current === controller) {
                request.current = null;
                setChecking(false);
            }
        }
    };
    const toggle = (id: string) => {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setPicked(next);
    };
    const canSubmit = current && preview?.revision && (!preview.missingCount || current.allowIncomplete) && (!preview.staleCount || current.allowStale);
    const submit = () => {
        if (!canSubmit || !current) return;
        exportDramaAssetPackage(projectId, { ...options, revision: current.preview.revision, allowIncomplete: current.allowIncomplete, allowStale: current.allowStale }, (text) => message.error(text));
        message.info("已提交打包请求，可在浏览器下载列表查看进度");
        onClose();
    };
    return (
        <AppModal open={open} onCancel={onClose} footer={null} title={null} closable={false} flush centered width="min(640px, calc(100vw - 32px))" rootClassName="drama-root" aria-label="一键打包全部资产">
            <div className="drama-composer drama-transfer">
                <header className="drama-composer-head">
                    <div className="min-w-0">
                        <strong>一键打包全部资产</strong>
                        <span>全剧角色、场景、道具设定总会打包；剧集仅已拆解分镜的可选。导出不消耗积分。</span>
                    </div>
                    <Button type="text" icon={<X className="size-4" />} aria-label="关闭" onClick={onClose} />
                </header>
                <div className="drama-transfer-body thin-scrollbar">
                    <div className="drama-transfer-row">
                        <span className="drama-composer-label">剧集</span>
                        <Button size="small" disabled={!selectable.length} onClick={() => setPicked(chosen.length === selectable.length ? new Set() : new Set(selectable.map((episode) => episode.id)))}>
                            {chosen.length === selectable.length && selectable.length ? "取消全选" : "全选"}
                        </Button>
                    </div>
                    {episodes.length ? (
                        <div className="drama-transfer-episodes" role="group" aria-label="选择剧集">
                            {episodes.map((episode) => {
                                const disabled = episode.shotCount <= 0;
                                return (
                                    <button
                                        key={episode.id}
                                        type="button"
                                        className="drama-transfer-episode"
                                        aria-pressed={selected.has(episode.id) && !disabled}
                                        disabled={disabled}
                                        title={disabled ? "还没有拆解分镜" : episode.title}
                                        onClick={() => toggle(episode.id)}
                                    >
                                        第{String(episode.number).padStart(2, "0")}集
                                    </button>
                                );
                            })}
                        </div>
                    ) : (
                        <p className="drama-transfer-note">作品还没有剧集，只会打包设定。</p>
                    )}
                    <div className="drama-transfer-options">
                        <Checkbox checked={media} onChange={(event) => setMedia(event.target.checked)}>
                            媒体文件：设定参考图、角色声音样本、剧情段视频与成片
                        </Checkbox>
                        <Checkbox checked={prompts} onChange={(event) => setPrompts(event.target.checked)}>
                            提示词：段视频提示词、镜头画面与运动描述、设定参考图提示词（Markdown）
                        </Checkbox>
                    </div>
                    {error && (
                        <p className="drama-transfer-problem" role="alert">
                            {error}
                        </p>
                    )}
                    {current && preview ? (
                        <section className="drama-transfer-plan" aria-label="资产包检查结果">
                            <strong role="status">{media ? `可打包 ${preview.availableSegments} / ${preview.totalSegments} 段视频 · 媒体约 ${formatBytes(preview.mediaBytes)}` : "仅打包提示词与资产清单，不含媒体"}</strong>
                            {preview.manifestBytes > MAX_DRAMA_MANIFEST_BYTES && <p className="drama-transfer-problem">资产清单超过 20 MiB，可以下载存档。如需导入其他作品，请减少选集后分批打包。</p>}
                            {preview.issues.length > 0 ? (
                                <>
                                    <details open>
                                        <summary>
                                            不可用 {preview.missingCount} 项 · 旧版本 {preview.staleCount} 项
                                        </summary>
                                        <ul>
                                            {preview.issues.map((issue, i) => (
                                                <li key={i}>
                                                    {issue.kind === "stale" ? "旧版" : "缺失"} · {issue.label}，{issue.reason}
                                                </li>
                                            ))}
                                        </ul>
                                    </details>
                                    <div className="drama-transfer-options">
                                        {preview.missingCount > 0 && (
                                            <Checkbox checked={current.allowIncomplete} onChange={(event) => setReview({ ...current, allowIncomplete: event.target.checked })}>
                                                确认跳过 {preview.missingCount} 项不可用的媒体
                                            </Checkbox>
                                        )}
                                        {preview.staleCount > 0 && (
                                            <Checkbox checked={current.allowStale} onChange={(event) => setReview({ ...current, allowStale: event.target.checked })}>
                                                确认保留 {preview.staleCount} 项旧版本媒体
                                            </Checkbox>
                                        )}
                                    </div>
                                </>
                            ) : (
                                <p className="drama-transfer-note">已检查所选内容。打包时会再次核对版本。</p>
                            )}
                        </section>
                    ) : (
                        <p className="drama-transfer-note">压缩包内的「资产清单.json」记录全部设定与分镜结构，可在其他作品里用「导入资产包」套用设定图和提示词。</p>
                    )}
                </div>
                <footer className="drama-composer-foot">
                    <span className="drama-composer-count">
                        已选 {chosen.length} 集{media && segments ? ` · 约 ${segments} 个剧情段` : ""}
                    </span>
                    <span className="flex-1" />
                    <Button onClick={onClose}>取消</Button>
                    <Button type={preview ? "default" : "primary"} loading={checking} disabled={!media && !prompts} onClick={inspect}>
                        {preview ? "重新检查" : "检查打包内容"}
                    </Button>
                    {preview && (
                        <Button type="primary" disabled={!canSubmit} onClick={submit}>
                            确认打包
                        </Button>
                    )}
                </footer>
            </div>
        </AppModal>
    );
}

/** 先检查媒体与导入目录，再交给浏览器流式下载；页面无法观察附件下载完成。 */
export function JianyingDraftPanel({ projectId, episodeId, episodeLabel, onClose }: { projectId: string; episodeId: string; episodeLabel: string; onClose: () => void }) {
    const [root, setRoot] = useState(() => savedJianyingDraftRoot() || defaultJianyingDraftRoot());
    const [captions, setCaptions] = useState(true);
    const [preview, setPreview] = useState<JianyingDraftPreview | null>(null);
    const [checking, setChecking] = useState(false);
    const [requested, setRequested] = useState(false);
    const [error, setError] = useState("");
    const [allowIncomplete, setAllowIncomplete] = useState(false);
    const [allowStale, setAllowStale] = useState(false);
    const lock = useRef(false);
    const submitted = useRef(false);
    const request = useRef<AbortController | null>(null);
    const download = useRef<ReturnType<typeof exportDramaJianyingDraft> | null>(null);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        setPreview(null);
        setRequested(false);
        setChecking(false);
        setError("");
        lock.current = false;
        submitted.current = false;
        return () => {
            alive.current = false;
            request.current?.abort();
            download.current?.stopObserving();
        };
    }, [projectId, episodeId]);
    const problem = jianyingDraftRootProblem(root);
    const invalidate = () => {
        submitted.current = false;
        setPreview(null);
        setRequested(false);
        setError("");
        setAllowIncomplete(false);
        setAllowStale(false);
    };
    const inspect = async () => {
        if (problem || lock.current) return;
        lock.current = true;
        setChecking(true);
        invalidate();
        download.current?.stopObserving();
        const controller = new AbortController();
        request.current?.abort();
        request.current = controller;
        try {
            const result = await previewDramaJianyingDraft(projectId, episodeId, { draftRoot: root.trim(), captions }, controller.signal);
            if (controller.signal.aborted || !alive.current) return;
            setRoot(result.draftRoot);
            setPreview(result);
        } catch (cause) {
            if (!controller.signal.aborted && alive.current) setError(cause instanceof Error ? cause.message : "检查失败，请重试");
        } finally {
            if (request.current === controller) {
                lock.current = false;
                if (alive.current) setChecking(false);
            }
        }
    };
    const canDownload = Boolean(preview?.availableSegments && (!preview.missingSegments || allowIncomplete) && (!preview.staleSegments || allowStale));
    const submit = () => {
        if (problem || !preview || !canDownload || submitted.current || lock.current) return;
        lock.current = true;
        submitted.current = true;
        setRequested(true);
        setError("");
        saveJianyingDraftRoot(root);
        const fail = (text: string) => {
            if (!alive.current) return;
            setError(text);
            setRequested(false);
            setPreview(null);
            lock.current = false;
            submitted.current = false;
        };
        try {
            download.current = exportDramaJianyingDraft(projectId, episodeId, { draftRoot: preview.draftRoot, captions, revision: preview.revision, allowIncomplete, allowStale }, fail);
        } catch (cause) {
            fail(cause instanceof Error ? cause.message : "浏览器没有提交下载，请重新检查后重试");
        } finally {
            lock.current = false;
        }
    };
    return (
        <section className="drama-composer drama-transfer" aria-label="导出剪映草稿">
            <header className="drama-composer-head">
                <div className="min-w-0">
                    <strong>导出剪映草稿 · {episodeLabel}</strong>
                    <span>先检查可用视频、缺段和旧版本，再按剧情段顺序交给剪映继续剪辑。</span>
                </div>
                <Button type="text" icon={<X className="size-4" />} aria-label="关闭" onClick={onClose} />
            </header>
            <div className="drama-transfer-body thin-scrollbar">
                <label className="drama-composer-field">
                    <span className="drama-composer-label">本机剪映草稿目录</span>
                    <Input
                        aria-label="本机剪映草稿目录"
                        value={root}
                        disabled={checking || requested}
                        onChange={(event) => {
                            setRoot(event.target.value);
                            invalidate();
                        }}
                        status={problem ? "warning" : undefined}
                        spellCheck={false}
                    />
                    <span className={problem ? "drama-transfer-problem" : "drama-transfer-note"}>{problem || "从剪映设置中复制实际草稿位置。此路径会随导出请求发送，用于生成素材引用；服务器不会访问你的电脑，也不保存该目录配置。"}</span>
                </label>
                <div className="flex flex-wrap gap-2">
                    <Button
                        size="small"
                        disabled={checking || requested}
                        onClick={() => {
                            setRoot(defaultJianyingDraftRoot("windows"));
                            invalidate();
                        }}
                    >
                        Windows 路径示例
                    </Button>
                    <Button
                        size="small"
                        disabled={checking || requested}
                        onClick={() => {
                            setRoot(defaultJianyingDraftRoot("macos"));
                            invalidate();
                        }}
                    >
                        macOS 路径示例
                    </Button>
                </div>
                <div className="drama-transfer-options">
                    <Checkbox
                        checked={captions}
                        disabled={checking || requested}
                        onChange={(event) => {
                            setCaptions(event.target.checked);
                            invalidate();
                        }}
                    >
                        附带台词字幕轨及 SRT（分镜估时，导入后需核对）
                    </Checkbox>
                </div>
                {error ? (
                    <p className="drama-transfer-problem" role="alert">
                        {error}
                    </p>
                ) : null}
                {preview ? (
                    <div className="drama-transfer-plan" role="status">
                        <strong>
                            可导出 {preview.availableSegments} / {preview.totalSegments} 段 · {(preview.durationMs / 1000).toFixed(1)} 秒 · 媒体约 {formatBytes(preview.mediaBytes)}
                        </strong>
                        {!preview.availableSegments ? <p className="drama-transfer-problem">没有可导出的视频，请先生成或修复下列素材后重新检查。</p> : null}
                        {preview.warnings.length ? (
                            <ul>
                                {preview.warnings.map((warning) => (
                                    <li key={warning}>{warning}</li>
                                ))}
                            </ul>
                        ) : (
                            <p>已检查所选视频的资源记录与读取状态。下载时仍会再次核对。</p>
                        )}
                        <details open={preview.missingSegments > 0 || preview.staleSegments > 0}>
                            <summary>查看剧情段清单</summary>
                            <ul>
                                {preview.segments.map((segment) => (
                                    <li key={segment.index}>
                                        第 {segment.index + 1} 段 · {segment.title}：{segment.included ? `${(segment.durationMs / 1000).toFixed(1)} 秒${segment.stale ? " · 旧版本" : ""}${segment.durationEstimated ? " · 时长估算" : ""}` : segment.reason}
                                    </li>
                                ))}
                            </ul>
                        </details>
                        <div className="drama-transfer-options">
                            {preview.missingSegments > 0 ? (
                                <Checkbox checked={allowIncomplete} disabled={requested} onChange={(event) => setAllowIncomplete(event.target.checked)}>
                                    确认跳过 {preview.missingSegments} 个不可用剧情段，仅导出当前可用片段
                                </Checkbox>
                            ) : null}
                            {preview.staleSegments > 0 ? (
                                <Checkbox checked={allowStale} disabled={requested} onChange={(event) => setAllowStale(event.target.checked)}>
                                    确认使用 {preview.staleSegments} 个剧情段的旧版本视频
                                </Checkbox>
                            ) : null}
                        </div>
                    </div>
                ) : null}
                {requested ? (
                    <p className="drama-transfer-note" role="status">
                        已提交下载请求。请在浏览器下载列表确认是否开始、进度和最终结果；页面无法确认文件已下载完成。可以关闭此窗口，下载仍由浏览器处理。
                    </p>
                ) : null}
                <ol className="drama-transfer-steps">
                    <li>下载完成后关闭剪映，将 ZIP 解压到填写的目录；导出的草稿文件夹直接放在该目录下，不要改名，也不要多套一层文件夹。</li>
                    <li>重新打开剪映，尝试从草稿列表打开同名草稿。不同客户端版本可能不识别外部草稿，尚未保证全部版本兼容。</li>
                    <li>若提示素材丢失，重新链接草稿内 materials 文件夹；若草稿无法识别，仍可按文件名顺序导入其中的视频及台词字幕.srt。</li>
                </ol>
            </div>
            <footer className="drama-composer-foot">
                <span className="flex-1" />
                <Button onClick={onClose}>{requested ? "关闭" : "取消"}</Button>
                {requested ? (
                    <Button onClick={() => void inspect()}>未收到下载，重新检查</Button>
                ) : preview ? (
                    <>
                        <Button onClick={() => void inspect()}>重新检查</Button>
                        <Button type="primary" disabled={!canDownload} onClick={submit}>
                            确认并请求下载
                        </Button>
                    </>
                ) : (
                    <Button type="primary" loading={checking} disabled={Boolean(problem)} onClick={() => void inspect()}>
                        检查导出内容
                    </Button>
                )}
            </footer>
        </section>
    );
}
