import { useEffect } from "react";
import { App } from "antd";
import { getActiveUserScope } from "@/lib/user-scope";
import type { GenerationTask } from "@/services/api/task-center";
import type { EcommerceSession } from "@/services/ecommerce-session";

const readingNotice = "本次策划已按模型可用容量选读相关章节";

// 只有提交后才知道实际策划模型的剩余容量。仅读取当前商品新任务回执里的固定提示，不展示任意元数据。
export function useCommerceSkillReadingNotice(session: EcommerceSession, active: boolean) {
    const { message } = App.useApp();
    useEffect(() => {
        if (!active) return;
        const notified = new Set<string>();
        const onCreated = (event: Event) => {
            const task = (event as CustomEvent<{ task?: GenerationTask }>).detail?.task;
            if (!task?.id || !task.inputJson || task.type !== "canvas_text" || !task.projectId || notified.has(task.id) || getActiveUserScope() !== session.scope || task.projectId !== session.project?.id) return;
            let metadata: { source?: string; stage?: string; ecommerceProjectId?: string; ecommerceSkillWarnings?: unknown } | undefined;
            try {
                metadata = JSON.parse(task.inputJson)?.metadata;
            } catch {
                return;
            }
            if (metadata?.source !== "ecommerce-agent" || metadata.ecommerceProjectId !== task.projectId || !["planning", "creative-directions", "video-script"].includes(metadata.stage ?? "")) return;
            if (!Array.isArray(metadata.ecommerceSkillWarnings) || !metadata.ecommerceSkillWarnings.includes(readingNotice)) return;
            notified.add(task.id);
            message.info(readingNotice);
        };
        window.addEventListener("canvas:task-created", onCreated);
        return () => window.removeEventListener("canvas:task-created", onCreated);
    }, [active, session, message]);
}
