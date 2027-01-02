import { useEffect, useRef, useState } from "react";
import { canRetryRemakeJob, prepareRemakeJob, submitRemakeJob, waitRemakeJob, type RemakeJob, type PreparedRemakeJob } from "@/lib/remake/generation-adapter";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { refreshResource } from "@/services/api/resources";
import type { AiConfig } from "@/stores/use-config-store";
import type { ToolProps } from "./media-tools";

type Request = { job: RemakeJob; maskDataUrl?: string };
type Order = { prepared: PreparedRemakeJob; job: RemakeJob; submitted?: boolean; taskId?: string };
type Receipt = Awaited<ReturnType<typeof waitRemakeJob>>;
export async function verifyMedia(id: string, kind: "image" | "video", signal: AbortSignal) {
    const session = captureUserSession();
    signal.throwIfAborted();
    const media = await refreshResource(id);
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    if (!session.userId || session.userId === "guest" || media.id !== id || media.kind !== kind || media.status !== "ready" || media.userId !== session.userId) throw new Error("素材未就绪或无权访问，请重新选择");
    return media;
}

// 先报价，明确确认后才消费报价。未知回执只允许同步同一操作号。
export function useMediaOrder(props: ToolProps, base: AiConfig, receive: (job: RemakeJob, result: Receipt, signal: AbortSignal) => Promise<void>) {
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [order, setOrder] = useState<Order>();
    const running = useRef<AbortController | null>(null);
    useEffect(() => () => running.current?.abort(), []);
    async function run(build?: (signal: AbortSignal) => Promise<Request>) {
        if (running.current || (build && order)) return;
        const controller = new AbortController();
        running.current = controller;
        setError("");
        setBusy(build ? "正在核价" : order?.submitted ? "正在同步" : "正在复核报价");
        let pending = order;
        try {
            const session = captureUserSession();
            const signal = AbortSignal.any([controller.signal, session.signal]);
            await verifyMedia(props.resourceId, props.kind, signal);
            if (props.page === "ecommerce") await props.verify();
            signal.throwIfAborted();
            if (build) {
                const { job, maskDataUrl } = await build(signal);
                const prepared = await prepareRemakeJob(base, job, signal, maskDataUrl);
                signal.throwIfAborted();
                setOrder({ job, prepared });
                return;
            }
            if (!pending) return;
            if (!pending.submitted) {
                pending = { ...pending, submitted: true };
                setOrder(pending);
                const taskId = await submitRemakeJob(pending.prepared, signal);
                pending = { ...pending, taskId };
                setOrder(pending);
            }
            setBusy("正在等待结果");
            const result = await waitRemakeJob(pending.prepared.operationId, pending.taskId, signal);
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if (pending.job.kind !== "text") {
                if (!result.resourceId || result.resourceId === props.resourceId) throw new Error("暂未取得新作品，请核对任务中心");
                await verifyMedia(result.resourceId, pending.job.kind, signal);
            }
            setOrder(undefined);
            await receive(pending.job, result, signal);
        } catch (cause) {
            if (canRetryRemakeJob(cause)) setOrder(undefined);
            setError(controller.signal.aborted ? (pending?.submitted ? "已停止等待，已提交的任务可同步回执。" : "已取消") : cause instanceof Error ? cause.message : "操作失败，请检查任务中心");
        } finally {
            running.current = null;
            setBusy("");
        }
    }
    return {
        busy,
        error,
        order,
        run,
        locked: !!busy || !!order,
        cancel: () => {
            if (running.current) running.current.abort();
            else if (!order?.submitted) {
                setOrder(undefined);
                setError("");
            }
        },
    };
}
