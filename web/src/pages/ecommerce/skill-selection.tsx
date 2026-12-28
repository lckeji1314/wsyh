import { useEffect } from "react";
import { App } from "antd";
import { getActiveUserScope } from "@/lib/user-scope";
import type { GenerationTask } from "@/services/api/task-center";
import type { EcommerceSession } from "@/services/ecommerce-session";

const start = "\n\n【本次商品创作技能】\n";
const end = "\n【技能结束】";

// 恢复作品时仅剥离系统追加的完整末尾段，保留用户已有正文和其它标签。
export function removeCommerceSkill(prompt: string) {
    const at = prompt.lastIndexOf(start);
    if (at < 0 || !prompt.endsWith(end)) return prompt;
    const body = prompt.slice(at + start.length, -end.length);
    return body && Array.from(body).length <= 800 && !body.includes(end) ? prompt.slice(0, at) : prompt;
}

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
