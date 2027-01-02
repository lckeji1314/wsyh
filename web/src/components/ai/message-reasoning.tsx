import { Trans, useTranslation } from "react-i18next";
import { currentLocale } from "@/i18n";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, Sparkles } from "lucide-react";

import { AIMessageMarkdown } from "@/components/ai/ai-message-markdown";

function LiveReasoningCount() {
    const { t } = useTranslation();
    const [elapsedSeconds, setElapsedSeconds] = useState(0);
    useEffect(() => {
        const startedAt = Date.now();
        const timer = window.setInterval(() => setElapsedSeconds((Date.now() - startedAt) / 1000), 250);
        return () => window.clearInterval(timer);
    }, []);
    return <span className="ml-1 font-mono text-[var(--fs-label)] tabular-nums opacity-75">{t("create.audioSettings.seconds", { amount: elapsedSeconds.toLocaleString(currentLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span>;
}

export function MessageReasoning({ reasoning, isStreaming }: { reasoning: string; isStreaming: boolean }) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(isStreaming);
    const [durationSeconds, setDurationSeconds] = useState<number>();
    const startedAtRef = useRef<number | undefined>(undefined);
    const manualToggleRef = useRef(false);

    useEffect(() => {
        if (!isStreaming) return;
        startedAtRef.current ??= Date.now();
        if (!manualToggleRef.current) setOpen(true);
    }, [isStreaming]);

    useEffect(() => {
        if (isStreaming || !startedAtRef.current) return;
        setDurationSeconds(Math.max(1, Math.ceil((Date.now() - startedAtRef.current) / 1000)));
        startedAtRef.current = undefined;
        if (!manualToggleRef.current) setOpen(false);
    }, [isStreaming]);

    return (
        <div className="mb-1.5 text-xs text-foreground/60">
            <button
                type="button"
                className="group inline-flex min-h-7 items-center gap-1.5 rounded-full border border-transparent px-2.5 py-0.5 text-[12px] font-medium text-foreground/60 transition-colors hover:border-foreground/10 hover:bg-foreground/[0.04] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
                aria-expanded={open}
                onClick={() => {
                    manualToggleRef.current = true;
                    setOpen((value) => !value);
                }}
            >
                <Sparkles className={`size-3.5 shrink-0 ${isStreaming ? "text-amber-600 dark:text-amber-400" : "opacity-65"}`} aria-hidden="true" />
                <span className={isStreaming ? "ai-shimmer-text" : undefined}>
                    {isStreaming ? (
                        <>
                            {t("create.thread.thinking")}
                            <LiveReasoningCount />
                        </>
                    ) : durationSeconds ? (
                        <>
                            <Trans i18nKey="create.thread.thoughtFor" values={{ duration: durationSeconds.toLocaleString(currentLocale()) }} components={{ duration: <span className="font-mono tabular-nums" /> }} />
                        </>
                    ) : (
                        t("create.thread.reasoning")
                    )}
                </span>
                <ChevronRight className={`size-3.5 shrink-0 opacity-60 transition-transform duration-150${open ? " rotate-90" : ""}`} aria-hidden="true" />
            </button>
            {open ? (
                <div className="mt-1.5 ml-3 border-l-2 border-foreground/12 py-0.5 pl-3.5 text-[13px] leading-relaxed text-foreground/65">
                    <AIMessageMarkdown isStreaming={isStreaming}>{reasoning}</AIMessageMarkdown>
                </div>
            ) : null}
        </div>
    );
}
