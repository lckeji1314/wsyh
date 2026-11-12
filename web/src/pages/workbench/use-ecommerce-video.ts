import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClientUUID } from "@/lib/client-id";
import { getActiveUserScope } from "@/lib/user-scope";
import { readPendingVideoSubmission, savePendingVideoSubmission, type PendingVideoSubmission } from "@/services/ecommerce-video";
import { createEcommerceVideoRun, listEcommerceVideoRuns, quoteEcommerceVideo, retryEcommerceVideoRun, stopEcommerceVideoRun, type EcommerceVideoInput, type EcommerceVideoQuote, type EcommerceVideoRun } from "@/services/api/ecommerce-video";

const activeRun = (run: EcommerceVideoRun) => run.status === "running" || run.status === "queued";
const errorText = (error: unknown) => (error instanceof Error ? error.message : "商品视频处理失败，请重试");

export function useEcommerceVideo({ scope, projectId, active, input }: { scope?: string; projectId?: string; active: boolean; input: EcommerceVideoInput | null }) {
    const [runs, setRuns] = useState<EcommerceVideoRun[]>([]);
    const [loading, setLoading] = useState(Boolean(scope && projectId));
    const [loadingMore, setLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(false);
    const [error, setError] = useState("");
    const [actionId, setActionId] = useState("");
    const [quoteState, setQuoteState] = useState<{ key: string; value?: EcommerceVideoQuote; error?: string }>({ key: "" });
    const cursor = useRef("");
    const identity = `${scope || ""}:${projectId || ""}`;
    const identityRef = useRef(identity);
    identityRef.current = identity;
    const mounted = useRef(false);
    const [pendingSubmission, setPendingSubmission] = useState<PendingVideoSubmission | null>(null);
    const [pendingReady, setPendingReady] = useState(!projectId);
    const [pendingError, setPendingError] = useState("");
    const [pendingQuote, setPendingQuote] = useState<EcommerceVideoQuote>();
    const submitting = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const current = useCallback(() => mounted.current && identityRef.current === identity && getActiveUserScope() === scope, [identity, scope]);
    const restorePending = useCallback(async () => {
        if (!scope || !projectId) return;
        try {
            const pending = await readPendingVideoSubmission(scope, projectId);
            if (current()) {
                setPendingSubmission(pending);
                setPendingReady(true);
                setPendingError("");
            }
        } catch (cause) {
            if (current()) setPendingError(errorText(cause));
        }
    }, [scope, projectId, current]);
    const merge = useCallback((incoming: EcommerceVideoRun[]) => {
        setRuns((previous) => [...new Map([...previous, ...incoming].map((run) => [run.id, run])).values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)));
    }, []);
    const refresh = useCallback(
        async (signal?: AbortSignal) => {
            if (!scope || !projectId) return;
            try {
                const result = await listEcommerceVideoRuns(projectId, undefined, signal);
                if (!current() || signal?.aborted) return;
                merge(result.runs);
                if (!cursor.current) {
                    cursor.current = result.runs.at(-1)?.id || "";
                    setHasMore(result.runs.length === 100);
                }
                setError("");
            } catch (cause) {
                if (current() && !signal?.aborted) setError(errorText(cause));
            } finally {
                if (current() && !signal?.aborted) setLoading(false);
            }
        },
        [scope, projectId, current, merge],
    );
    useEffect(() => {
        setRuns([]);
        cursor.current = "";
        setPendingSubmission(null);
        setPendingReady(!projectId);
        setPendingError("");
        setPendingQuote(undefined);
        setActionId("");
        setLoadingMore(false);
        setHasMore(false);
        setError("");
        setLoading(Boolean(scope && projectId));
        void restorePending();
    }, [scope, projectId, restorePending]);
    const running = runs.some(activeRun);
    const runningRef = useRef(running);
    runningRef.current = running;
    useEffect(() => {
        if (!scope || !projectId || !active) return;
        const controller = new AbortController();
        let timer = 0;
        const poll = async () => {
            await refresh(controller.signal);
            if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), runningRef.current ? 3000 : 15000);
        };
        void poll();
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [scope, projectId, active, refresh]);

    const inputKey = input ? JSON.stringify(input) : "";
    useEffect(() => {
        if (!scope || !active || !inputKey) return;
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            void quoteEcommerceVideo(JSON.parse(inputKey), controller.signal)
                .then(({ quote }) => {
                    if (current() && !controller.signal.aborted) setQuoteState({ key: inputKey, value: quote });
                })
                .catch((cause) => {
                    if (current() && !controller.signal.aborted) setQuoteState({ key: inputKey, error: errorText(cause) });
                });
        }, 350);
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [scope, active, inputKey, current]);
    const quote = quoteState.key === inputKey ? quoteState.value : undefined;
    const quoteError = quoteState.key === inputKey ? quoteState.error || "" : "";
    const tasks = useMemo(
        () => runs.flatMap((run) => (run.status === "completed" && run.result ? [{ ...run.result, prompt: run.prompt, model: run.modelSelection.model, clientContext: { ...run.result.clientContext, batchId: run.id, batchIndex: 0, batchCount: 1 } }] : [])),
        [runs],
    );

    useEffect(() => {
        if (!scope || !pendingSubmission || submitting.current || !pendingSubmission.keys.every((key) => runs.some((run) => run.idempotencyKey === key))) return;
        void savePendingVideoSubmission(scope, pendingSubmission.projectId, null)
            .then(() => {
                if (current()) setPendingSubmission(null);
            })
            .catch((cause) => {
                if (current()) setError(errorText(cause));
            });
    }, [scope, pendingSubmission, runs, current]);

    const submit = async (savedProjectId: string, frozen: EcommerceVideoInput, approvedQuote: EcommerceVideoQuote, count: number) => {
        if (!scope || submitting.current) return;
        const pending = await readPendingVideoSubmission(scope, savedProjectId);
        if (pending) throw new Error("上次提交尚未确认，请先在作品区继续提交");
        await continueSubmission({ projectId: savedProjectId, input: frozen, quote: approvedQuote, keys: Array.from({ length: count }, () => createClientUUID()), next: 0 });
    };
    const continueSubmission = async (source: PendingVideoSubmission) => {
        if (!scope || submitting.current) return;
        submitting.current = true;
        const expected = `${scope}:${source.projectId}`;
        const initial = identityRef.current;
        const assertActive = () => {
            if (!mounted.current || getActiveUserScope() !== scope || (identityRef.current !== expected && !(initial === `${scope}:` && identityRef.current === initial))) throw new DOMException("项目已切换，返回原项目后可继续提交", "AbortError");
        };
        const pending = { ...source };
        try {
            assertActive();
            await savePendingVideoSubmission(scope, source.projectId, pending);
            assertActive();
            setPendingSubmission(pending);
            for (; pending.next < pending.keys.length;) {
                assertActive();
                const { run } = await createEcommerceVideoRun({ ...pending.input, projectId: pending.projectId, quoteSignature: pending.quote.quoteSignature, idempotencyKey: pending.keys[pending.next] });
                pending.next += 1;
                await savePendingVideoSubmission(scope, source.projectId, pending);
                assertActive();
                merge([run]);
                setPendingSubmission({ ...pending });
            }
            await savePendingVideoSubmission(scope, source.projectId, null);
            assertActive();
            setPendingSubmission(null);
            setPendingQuote(undefined);
            setError("");
        } finally {
            submitting.current = false;
        }
    };
    const resume = async () => {
        if (!pendingSubmission || actionId) return;
        setActionId("submission");
        try {
            await continueSubmission(pendingQuote ? { ...pendingSubmission, quote: pendingQuote } : pendingSubmission);
        } catch (cause) {
            if (!current()) return;
            setError(errorText(cause));
            try {
                const { quote } = await quoteEcommerceVideo(pendingSubmission.input);
                if (current() && quote.quoteSignature !== pendingSubmission.quote.quoteSignature) setPendingQuote(quote);
            } catch {
                /* Keep the original receipt and approved quote available for retry. */
            }
        } finally {
            if (current()) setActionId("");
        }
    };
    const control = async (run: EcommerceVideoRun, action: "retry" | "stop") => {
        if (actionId) return;
        setActionId(run.id);
        try {
            const result = await (action === "retry" ? retryEcommerceVideoRun(run.id) : stopEcommerceVideoRun(run.id));
            if (current()) {
                merge([result.run]);
                setError("");
            }
        } catch (cause) {
            if (current()) setError(errorText(cause));
        } finally {
            if (current()) setActionId("");
        }
    };
    const loadMore = async () => {
        if (!projectId || !hasMore || loadingMore) return;
        setLoadingMore(true);
        try {
            const result = await listEcommerceVideoRuns(projectId, cursor.current);
            if (!current()) return;
            merge(result.runs);
            cursor.current = result.runs.at(-1)?.id || cursor.current;
            setHasMore(result.runs.length === 100);
        } catch (cause) {
            if (current()) setError(errorText(cause));
        } finally {
            if (current()) setLoadingMore(false);
        }
    };
    const reload = async () => {
        await Promise.all([refresh(), restorePending()]);
    };
    return {
        runs,
        tasks,
        loading,
        loadingMore,
        hasMore,
        error: pendingError || error,
        actionId,
        quote,
        quoteError,
        quoteLoading: Boolean(input && !quote && !quoteError),
        running,
        pendingSubmission,
        pendingReady,
        pendingQuote,
        resume,
        refresh,
        reload,
        loadMore,
        submit,
        control,
    };
}
