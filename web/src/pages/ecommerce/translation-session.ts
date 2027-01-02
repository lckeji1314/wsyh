import { useCallback, useEffect, useRef, useState } from "react";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { createTranslationBatch, deleteTranslationBatch, getTranslationBatch, listTranslationBatches, saveTranslationBatch, type TranslationBatch, type TranslationInput, type TranslationSummary } from "@/services/api/ecommerce-translation";
import type { AiConfig } from "@/stores/use-config-store";
import { runTranslations, syncTranslations, translationQuote, messageOf, type RunContext, type TranslationQuote } from "./translation-run";
import { translationSteps, type TranslationStep } from "./translation-draft";

export function useTranslationSession(config: AiConfig, disabled: boolean | undefined, onBusyChange?: (busy: boolean) => void) {
    const [batch, setBatch] = useState<TranslationBatch>();
    const [history, setHistory] = useState<TranslationSummary[]>([]);
    const [historyError, setHistoryError] = useState("");
    const [dirty, setDirty] = useState(false);
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const [quote, setQuote] = useState<TranslationQuote>();
    const [critical, setCritical] = useState(false);
    const [reload, setReload] = useState(0);
    const [needsRefresh, setNeedsRefresh] = useState(false);
    const active = useRef<AbortController | null>(null);
    const notify = useRef(onBusyChange);
    const scope = getActiveUserScope();
    useEffect(() => {
        notify.current = onBusyChange;
    }, [onBusyChange]);
    useEffect(
        () => () => {
            active.current?.abort();
            notify.current?.(false);
        },
        [],
    );
    const refreshHistory = useCallback(() => setReload((n) => n + 1), []);
    useEffect(() => {
        const controller = new AbortController();
        setHistoryError("");
        void listTranslationBatches(controller.signal)
            .then((rows) => {
                if (!controller.signal.aborted && scope === getActiveUserScope()) setHistory(rows ?? []);
            })
            .catch((cause) => {
                if (!controller.signal.aborted && scope === getActiveUserScope()) setHistoryError(messageOf(cause));
            });
        return () => controller.abort();
    }, [scope, reload]);

    function loaded(data?: TranslationBatch) {
        setBatch(data);
        setNeedsRefresh(false);
        setDirty(false);
        setQuote(undefined);
        setError("");
    }

    function edit(data: TranslationBatch) {
        if (disabled || active.current || quote || needsRefresh) return;
        setBatch(data);
        setDirty(true);
        setError("");
    }

    async function run(label: string, fn: (ctx: RunContext) => Promise<void>) {
        if (active.current || disabled) return;
        const controller = new AbortController();
        active.current = controller;
        setError("");
        setProgress(label);
        try {
            const user = captureUserSession();
            const signal = AbortSignal.any([controller.signal, user.signal]);
            const check = () => {
                signal.throwIfAborted();
                assertCurrentUserSession(user);
                if (!user.userId || user.userId === "guest" || scope !== user.scope) throw new Error("账号已切换，请重新进入翻译批次");
            };
            const critical = (value: boolean) => {
                setCritical(value);
                notify.current?.(value);
            };
            const save = async (draft: TranslationBatch) => {
                check();
                try {
                    const saved = await saveTranslationBatch(draft, signal);
                    check();
                    if (saved.id !== draft.id || saved.revision <= draft.revision) throw new Error("翻译保存回执异常");
                    loaded(saved);
                    return saved;
                } catch (cause) {
                    setNeedsRefresh(true);
                    throw cause;
                }
            };
            check();
            await fn({ signal, check, critical, progress: setProgress, save });
        } catch (cause) {
            setError(controller.signal.aborted ? "已停止等待。已提交的任务请同步回执。" : messageOf(cause));
        } finally {
            active.current = null;
            setProgress("");
            setCritical(false);
            notify.current?.(false);
        }
    }

    const saveChanges = (data = batch) =>
        data &&
        run("保存译稿", async (ctx) => {
            await ctx.save(data);
        });
    const requestQuote = (steps: TranslationStep[], model: string) =>
        batch &&
        steps.length &&
        run("正在核对任务", async (ctx) => {
            const current = dirty ? await ctx.save(batch) : batch;
            const next = await translationQuote(ctx, current, steps, config, model);
            ctx.check();
            setQuote(next);
        });
    const readLocally = (steps: TranslationStep[]) =>
        batch &&
        steps.length &&
        run("正在读取原文", async (ctx) => {
            const current = dirty ? await ctx.save(batch) : batch;
            await runTranslations(ctx, current, { batchId: current.id, revision: current.revision, model: "", entries: steps.map((step) => ({ step })), amount: 0, estimated: false });
        });
    const approve = () =>
        batch &&
        quote &&
        run("正在核对报价", async (ctx) => {
            setQuote(undefined);
            await runTranslations(ctx, batch, quote);
        });
    const sync = () =>
        batch &&
        run("正在读取已提交任务", async (ctx) => {
            const current = await getTranslationBatch(batch.id, ctx.signal);
            ctx.check();
            loaded(current);
            await syncTranslations(ctx, current, translationSteps(current).pending);
        });
    const open = (id: string) =>
        run("读取翻译批次", async (ctx) => {
            const saved = await getTranslationBatch(id, ctx.signal);
            ctx.check();
            loaded(saved);
        });
    const create = (key: string, prepare: (ctx: RunContext) => Promise<TranslationInput>) =>
        run("准备商品图片", async (ctx) => {
            const input = await prepare(ctx);
            ctx.check();
            const saved = await createTranslationBatch(input, key, ctx.signal);
            ctx.check();
            loaded(saved);
            refreshHistory();
        });
    const remove = () =>
        batch &&
        run("正在移除记录", async (ctx) => {
            await deleteTranslationBatch(batch, ctx.signal);
            ctx.check();
            loaded(undefined);
            refreshHistory();
        });

    return {
        batch,
        dirty,
        progress,
        error,
        quote,
        critical,
        history,
        historyError,
        needsRefresh,
        open,
        create,
        remove,
        edit,
        approve,
        sync,
        readLocally,
        requestQuote,
        saveChanges,
        refreshHistory,
        cancelQuote: () => setQuote(undefined),
        stop: () => active.current?.abort(),
        clear: () => {
            loaded(undefined);
            refreshHistory();
        },
    };
}
