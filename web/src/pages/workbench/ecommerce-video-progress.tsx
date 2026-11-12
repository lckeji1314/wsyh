import { Button } from "antd";
import { Clapperboard, Link2, RotateCcw, Square } from "lucide-react";
import type { EcommerceVideoRun } from "@/services/api/ecommerce-video";

export function EcommerceVideoProgress({
    runs,
    error,
    actionId,
    onAction,
    onRefresh,
    pendingSubmission,
    onResume,
    revisedEstimate,
}: {
    runs: EcommerceVideoRun[];
    error: string;
    actionId: string;
    onAction: (run: EcommerceVideoRun, action: "retry" | "stop") => void;
    onRefresh: () => void;
    pendingSubmission: boolean;
    onResume: () => void;
    revisedEstimate?: string;
}) {
    const pending = runs.filter((run) => run.status !== "completed");
    if (!pending.length && !error && !pendingSubmission) return null;
    return (
        <div className="wb-video-runs">
            {pendingSubmission ? (
                <div className="wb-video-run">
                    <strong>上次提交尚未完成</strong>
                    <p className="wb-video-run-prompt">{revisedEstimate || "继续提交会核对已有回执，从未确认的作品继续。"}</p>
                    <Button size="small" loading={actionId === "submission"} disabled={Boolean(actionId) && actionId !== "submission"} onClick={onResume}>
                        {revisedEstimate ? "按新报价继续" : "继续提交"}
                    </Button>
                </div>
            ) : null}
            {error ? (
                <div className="wb-inline-error" role="alert">
                    <span>{error}</span>
                    <Button size="small" onClick={onRefresh}>
                        重试读取
                    </Button>
                </div>
            ) : null}
            {pending.map((run) => {
                const running = run.status === "queued" || run.status === "running";
                const segment = Math.min(run.segmentCount, Math.max(1, run.currentSegment));
                const stage =
                    run.status === "failed"
                        ? "生成中断"
                        : run.status === "stopped"
                          ? "已停止"
                          : run.status === "queued"
                            ? "等待开始"
                            : run.stage === "planning"
                              ? "正在规划各段画面"
                              : run.stage === "extracting"
                                ? `提取第 ${segment} 段尾帧`
                                : run.stage === "rendering"
                                  ? "正在合成成片"
                                  : `正在生成第 ${segment} / ${run.segmentCount} 段`;
                return (
                    <article className="wb-video-run" key={run.id}>
                        <header>
                            <span>
                                <Clapperboard size={16} aria-hidden="true" />
                                <strong>{run.toolName || "商品视频"}</strong>
                                <small>{run.targetSeconds} 秒</small>
                            </span>
                            <span className="wb-video-run-actions">
                                {running ? (
                                    <Button size="small" type="text" icon={<Square size={12} />} loading={actionId === run.id} disabled={Boolean(actionId) && actionId !== run.id} onClick={() => onAction(run, "stop")}>
                                        停止
                                    </Button>
                                ) : run.canRetry ? (
                                    <Button size="small" icon={<RotateCcw size={13} />} loading={actionId === run.id} disabled={Boolean(actionId) && actionId !== run.id} onClick={() => onAction(run, "retry")}>
                                        继续生成
                                    </Button>
                                ) : null}
                            </span>
                        </header>
                        <p className="wb-video-run-prompt">{run.prompt}</p>
                        <div className="wb-video-run-stage" role="status">
                            <Link2 size={14} aria-hidden="true" />
                            <span>{stage}</span>
                        </div>
                        {run.error ? <p className="wb-inline-error">{run.error}</p> : null}
                        {run.segmentCount > 1 ? (
                            <ol className="wb-video-run-segments" aria-label="各段生成进度">
                                {run.segments.map((item) => (
                                    <li
                                        key={item.index}
                                        data-state={item.resourceId ? "done" : running && item.index === run.currentSegment ? "active" : "pending"}
                                        title={`第 ${item.index} 段 · ${item.keepSeconds} 秒${item.prompt ? `：${item.prompt}` : ""}`}
                                    >
                                        <span>{item.index}</span>
                                        <small>{item.keepSeconds} 秒</small>
                                    </li>
                                ))}
                            </ol>
                        ) : null}
                    </article>
                );
            })}
        </div>
    );
}
