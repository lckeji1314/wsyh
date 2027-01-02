import { agentEventCanvasId, agentEventCanvasPatch, agentEventPayload, agentEventToolName, type AgentEvent } from "@/services/api/agent";
import type { AgentCanvasPatch } from "@/lib/canvas/agent-canvas-patch";

type Options = {
    canvasId: string;
    applyPatches: (patches: AgentCanvasPatch[], preserveViewport: boolean) => Promise<unknown>;
    refresh: (preserveViewport: boolean) => Promise<unknown>;
    preserveViewport?: boolean;
    onError: (error: unknown) => void;
    batchMs?: number;
    refreshIntervalMs?: number;
};

/** Batch SSE bursts; only missing/out-of-order deltas need a rate-limited snapshot. */
export function createAgentCanvasSync(options: Options) {
    let patches: AgentCanvasPatch[] = [];
    let needsRefresh = false;
    let keepViewport = Boolean(options.preserveViewport);
    let disposed = false;
    let running = false;
    let lastRefresh = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
        if (disposed || running || timer || (!patches.length && !needsRefresh)) return;
        const wait = patches.length ? (options.batchMs ?? 40) : Math.max(options.batchMs ?? 40, (options.refreshIntervalMs ?? 1000) - (Date.now() - lastRefresh));
        timer = setTimeout(() => {
            timer = undefined;
            void flush();
        }, wait);
    };
    const flush = async () => {
        if (disposed || running) return;
        running = true;
        const batch = patches;
        patches = [];
        try {
            if (batch.length) {
                try {
                    await options.applyPatches(batch, keepViewport);
                } catch {
                    needsRefresh = true;
                }
            }
            if (!disposed && needsRefresh && Date.now() - lastRefresh >= (options.refreshIntervalMs ?? 1000)) {
                needsRefresh = false;
                lastRefresh = Date.now();
                await options.refresh(keepViewport);
            }
        } catch (error) {
            if (!disposed) options.onError(error);
        } finally {
            running = false;
            schedule();
        }
    };
    return {
        receive(event: AgentEvent) {
            const eventCanvasId = agentEventCanvasId(event);
            if (disposed || (eventCanvasId && eventCanvasId !== options.canvasId)) return;
            if (agentEventPayload(event).preserveViewport === true) keepViewport = true;
            const patch = agentEventCanvasPatch(event);
            if (patch && patch.canvasId === options.canvasId) {
                patches.push(patch);
            } else if (
                !patches.length &&
                (event.type === "canvas_updated" ||
                    event.type === "canvas_undone" ||
                    event.type === "generation_task_created" ||
                    event.type === "tool_failed" ||
                    event.type === "run_failed" ||
                    (event.type === "tool_completed" && ["canvas_apply_ops", "canvas_build_board", "generate_media", "generate_media_batch", "media_batch_control"].includes(agentEventToolName(event))))
            ) {
                // A patch may be dropped even after earlier patches succeeded.
                // Keep the snapshot fallback available for every meaningful task
                // boundary; refreshes remain rate-limited below.
                needsRefresh = true;
            }
            schedule();
        },
        reconcile() {
            if (!disposed) {
                needsRefresh = true;
                schedule();
            }
        },
        dispose() {
            disposed = true;
            if (timer) clearTimeout(timer);
            patches = [];
        },
    };
}
