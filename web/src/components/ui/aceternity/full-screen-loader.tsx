import { useEffect, useState, type CSSProperties } from "react";

import { translate } from "@/i18n";
import { cn } from "@/lib/utils";

type FullScreenLoaderProps = {
    label?: string;
    detail?: string;
    className?: string;
};

const LOADER_HANDOFF_MS = 400;
let presentationStartedAt = 0;
let lastUnmountedAt = Number.NEGATIVE_INFINITY;
let mountedLoaders = 0;

function useLoaderTimeline() {
    const [timeline] = useState(() => {
        const now = performance.now();
        if (mountedLoaders === 0 && now - lastUnmountedAt > LOADER_HANDOFF_MS) presentationStartedAt = now;
        return { "--loader-clock": `${now}ms`, "--loader-elapsed": `${now - presentationStartedAt}ms` } as CSSProperties;
    });

    useEffect(() => {
        mountedLoaders += 1;
        return () => {
            mountedLoaders -= 1;
            lastUnmountedAt = performance.now();
        };
    }, []);

    return timeline;
}

export function FullScreenLoader({ label = translate("account.ui.loader.label"), detail = translate("account.ui.loader.detail"), className }: FullScreenLoaderProps) {
    const timeline = useLoaderTimeline();

    return (
        <div data-full-screen-loader role="status" aria-live="polite" aria-label={translate("account.ui.loader.aria", { label, detail })} className={cn("full-screen-loader", className)} style={timeline}>
            <LoadingSignal />
        </div>
    );
}

export function WorkspaceRouteLoader({ label = translate("account.ui.loader.route") }: { label?: string }) {
    const timeline = useLoaderTimeline();
    const [visible, setVisible] = useState(false);

    useEffect(() => {
        const timer = window.setTimeout(() => setVisible(true), 120);
        return () => window.clearTimeout(timer);
    }, []);

    return (
        <section data-workspace-route-loader className={cn("workspace-route-loader", visible && "is-visible")} role="status" aria-live="polite" aria-label={label} style={timeline}>
            <LoadingSignal />
        </section>
    );
}

function LoadingSignal() {
    return (
        <span className="loading-signal" aria-hidden="true">
            <i />
        </span>
    );
}
