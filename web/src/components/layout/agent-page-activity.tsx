import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useReducedMotion } from "motion/react";
import { useGlobalAgentStore, type AgentPageActivity } from "@/stores/use-global-agent-store";
import "./agent-page-activity.css";

const activityLabelKeys: Record<AgentPageActivity["kind"], string> = {
    navigation: "account.ui.loader.route",
    reading: "create.shell.pageReading",
    control: "create.shell.pageProcessing",
};

export function AgentPageActivity() {
    const { t } = useTranslation();
    const activity = useGlobalAgentStore((state) => state.pageActivity);
    const clear = useGlobalAgentStore((state) => state.clearPageActivity);
    const reducedMotion = useReducedMotion();

    useEffect(() => {
        if (!activity || activity.status === "running") return;
        const timer = window.setTimeout(() => clear(activity.id), reducedMotion ? 0 : activity.status === "failed" ? 900 : 420);
        return () => window.clearTimeout(timer);
    }, [activity, clear, reducedMotion]);

    if (!activity) return null;
    const label = t(activity.status === "running" ? activityLabelKeys[activity.kind] : activity.status === "success" ? "create.shell.pageDone" : "create.shell.pageFailed");
    return (
        <div className="agent-page-activity" data-kind={activity.kind} data-status={activity.status} role="status" aria-live="polite" aria-label={label}>
            <span className="agent-page-activity-edge agent-page-activity-edge-top" aria-hidden="true" />
            <span className="agent-page-activity-edge agent-page-activity-edge-right" aria-hidden="true" />
            <span className="agent-page-activity-edge agent-page-activity-edge-bottom" aria-hidden="true" />
            <span className="agent-page-activity-edge agent-page-activity-edge-left" aria-hidden="true" />
            <span className="agent-page-activity-label">{label}</span>
        </div>
    );
}
