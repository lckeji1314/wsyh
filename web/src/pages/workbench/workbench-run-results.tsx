import { useEffect, useState, type ReactNode } from "react";
import { App, Button } from "antd";
import { Download } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { GenerationResultContent } from "@/components/generation-result-content";
import type { BackendGenerationResult } from "@/services/api/generation-task";
import { resourceStorageKey } from "@/services/api/resources";
import type { WorkbenchRunStep } from "@/services/api/workbench-runs";
import { downloadBrowserMedia, startBrowserDownload } from "@/services/browser-download";
import { resolveMediaUrl } from "@/services/file-storage";

const STEP_STATUS: Record<string, string> = { prepared: "待确认费用", submitted: "执行中", succeeded: "已完成", failed: "失败", save_failed: "待恢复保存", stale: "已失效", cancelled: "已停止" };
const STEP_KIND: Record<string, string> = { analysis: "参考视频分析", agent: "Agent 分镜规划", image: "候选参考图", video: "镜头视频", audio: "旁白配音", render: "合成成片" };
const reason = (cause: unknown) => (cause instanceof Error ? cause.message : "操作失败，请重试");
const credits = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
export const runCredits = (value: number) => credits.format(value / 1_000_000) + " 积分";

export function RunStepRow({ step, label, expired, children }: { step: WorkbenchRunStep; label?: string; expired?: boolean; children?: ReactNode }) {
    const [preview, setPreview] = useState(false);
    const media = step.result?.resourceId || step.result?.video || step.result?.audio;
    const status = expired ? "报价已过期" : step.adopted ? "已采用" : step.reusable ? "可采用" : STEP_STATUS[step.status] || step.status;
    const cost =
        step.settledMicrocredits != null
            ? "已结算 " + runCredits(step.settledMicrocredits)
            : step.status === "prepared" && !expired
              ? (step.kind === "agent" ? "预算上限 " : step.quote.estimated ? "预计 " : "本次 ") + runCredits(step.quote.amountMicrocredits)
              : "";
    return (
        <article className="wb-run-step" data-status={step.status}>
            <div className="wb-run-step-line">
                <div className="wb-run-step-name">
                    <strong>
                        {label && label + " · "}
                        {STEP_KIND[step.kind] || step.kind}
                    </strong>
                    <span>
                        {[
                            step.model || (step.kind === "render" ? "本地合成" : ""),
                            step.planVersion ? "方案 V" + step.planVersion : "",
                            new Date(step.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                </div>
                <div className="wb-run-actions">
                    <span data-adopted={step.adopted}>{status}</span>
                    {cost && <strong>{cost}</strong>}
                    {media && step.status === "succeeded" ? (
                        <Button size="small" aria-expanded={preview} onClick={() => setPreview(!preview)}>
                            {preview ? "收起预览" : step.result?.subtitleSrt ? "预览与下载字幕" : "预览与下载"}
                        </Button>
                    ) : null}
                    {children}
                </div>
            </div>
            {step.error && <p className="wb-inline-error">{step.error}</p>}
            {preview && step.result ? <RunResult result={step.result} /> : null}
        </article>
    );
}

function RunResult({ result }: { result: Record<string, unknown> }) {
    const { message } = App.useApp();
    const [videoUrl, setVideoUrl] = useState("");
    const [error, setError] = useState("");
    const video: Record<string, unknown> | null =
        result.video && typeof result.video === "object" ? (result.video as Record<string, unknown>) : result.mediaKind === "video" && typeof result.resourceId === "string" ? { resourceId: result.resourceId } : null;
    const imageKey = result.mediaKind === "image" && typeof result.resourceId === "string" ? resourceStorageKey(result.resourceId) : undefined;
    const audio = result.mediaKind === "audio" && typeof result.resourceId === "string" ? { storageKey: resourceStorageKey(result.resourceId), name: "生成配音", mimeType: typeof result.mimeType === "string" ? result.mimeType : undefined } : undefined;
    const storageKey = typeof video?.storageKey === "string" ? video.storageKey : typeof video?.resourceId === "string" ? resourceStorageKey(video.resourceId) : undefined;
    const fallback = typeof video?.url === "string" ? video.url : typeof video?.dataUrl === "string" ? video.dataUrl : "";
    useEffect(() => {
        let current = true;
        setVideoUrl("");
        setError("");
        if (storageKey || fallback)
            void resolveMediaUrl(storageKey, fallback)
                .then((url) => {
                    if (current) setVideoUrl(url || "");
                })
                .catch((cause) => {
                    if (current) setError(reason(cause));
                });
        return () => {
            current = false;
        };
    }, [storageKey, fallback]);
    return (
        <div className="wb-run-result">
            {imageKey && (
                <>
                    <CachedResourceImage storageKey={imageKey} alt="分镜候选参考图" fallback={<span className="wb-muted-note">图片暂不可用</span>} loadingFallback={<span className="wb-muted-note">正在加载图片…</span>} />
                    <Button
                        icon={<Download className="size-4" />}
                        onClick={() =>
                            void downloadBrowserMedia({ storageKey: imageKey, fileName: "分镜参考图." + (result.mimeType === "image/jpeg" ? "jpg" : result.mimeType === "image/webp" ? "webp" : "png") }).catch((cause) => message.error(reason(cause)))
                        }
                    >
                        下载参考图
                    </Button>
                </>
            )}
            {videoUrl ? <video src={videoUrl} controls preload="metadata" /> : null}
            {error ? <p className="wb-inline-error">{error}</p> : null}
            {video ? (
                <Button icon={<Download className="size-4" />} onClick={() => void downloadBrowserMedia({ storageKey, url: fallback, fileName: "创作视频.mp4" }).catch((cause) => message.error(reason(cause)))}>
                    下载视频
                </Button>
            ) : null}
            <GenerationResultContent result={{ ...(result as BackendGenerationResult), ...(audio ? { audio } : {}) }} />
            {typeof result.subtitleSrt === "string" && result.subtitleSrt ? (
                <details>
                    <summary>字幕文本</summary>
                    <pre>{result.subtitleSrt}</pre>
                    <Button
                        icon={<Download className="size-4" />}
                        onClick={() => {
                            const url = URL.createObjectURL(new Blob([result.subtitleSrt as string], { type: "application/x-subrip;charset=utf-8" }));
                            try {
                                startBrowserDownload(url, "创作字幕.srt");
                            } finally {
                                window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
                            }
                        }}
                    >
                        下载字幕
                    </Button>
                    <Button
                        onClick={() =>
                            void navigator.clipboard
                                .writeText(result.subtitleSrt as string)
                                .then(() => message.success("已复制字幕"))
                                .catch(() => message.error("复制失败，请手动选择文本"))
                        }
                    >
                        复制字幕
                    </Button>
                </details>
            ) : null}
        </div>
    );
}
