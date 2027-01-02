import type { CloudAgentChatMessage, CloudAgentUserQuestion } from "@/components/canvas/canvas-cloud-agent-chat-ui";
import type { CloudAgentPlanItem, CloudAgentPlanState } from "@/services/cloud-agent-conversations";

/** 每轮各有一条清单消息。最新的空数组表示已清空，不能回退到上一轮。 */
export function latestAgentPlan(messages: readonly CloudAgentPlanState[]): CloudAgentPlanState | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (Array.isArray(messages[index].planItems)) return messages[index];
    }
}

export function latestAgentPlanItems(messages: readonly CloudAgentPlanState[]): CloudAgentPlanItem[] {
    return latestAgentPlan(messages)?.planItems ?? [];
}

export function latestAgentPlanTerminal(messages: readonly CloudAgentPlanState[]): boolean {
    return latestAgentPlan(messages)?.planTerminal === true;
}

/** 全部完成才收起清单；只要还有未开始/进行中，就一直占着输入框上方那一行。 */
export function agentPlanVisible(items: readonly CloudAgentPlanItem[]): boolean {
    return items.length > 0 && items.some((entry) => entry.status !== "done");
}

type QuestionCarrier = { role: string; question?: CloudAgentUserQuestion };

/**
 * 挑出**当前还没作答**的那道提问。
 *
 * 取最后一条带 question 的消息；如果它之后已经有用户消息，说明用户答过了，面板收起。
 *
 * 为什么需要它：运行中输入框是禁用的，模型在正文里提问用户根本答不了
 * （生产实测它连问 4 轮、白烧十几步）。`ask_user` 让本轮干净收尾并把问题结构化，
 * 这个选择器决定「现在该不该把选项面板亮给用户」。
 */
export function pendingAgentQuestion(messages: readonly QuestionCarrier[]): CloudAgentUserQuestion | undefined {
    const index = pendingQuestionIndex(messages);
    return index < 0 ? undefined : messages[index].question;
}

function pendingQuestionIndex(messages: readonly QuestionCarrier[]): number {
    let index = -1;
    for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
        if (messages[cursor].question) {
            index = cursor;
            break;
        }
    }
    if (index < 0) return -1;
    // 之后只要出现过用户发言，就说明这道题已经答过了。
    for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
        if (messages[cursor].role === "user") return -1;
    }
    return index;
}

/** ask_user 的两种形态：多个相关参数的问卷，或一道单选题。没有标记的旧记录按有没有字段判断。 */
export function agentQuestionMode(question: CloudAgentUserQuestion): "form" | "choice" {
    return question.kind || (question.fields?.length ? "form" : "choice");
}

/** 单选提问卡预选哪一项：模型标了 recommended 的第一项，都没标时是第一项。 */
export function agentChoiceDefaultIndex(options: readonly { recommended?: boolean }[]): number {
    const recommended = options.findIndex((option) => option.recommended === true);
    return recommended >= 0 ? recommended : 0;
}

/**
 * 「忽略」待回答的提问：把它改写成一行系统记录，不再等待回答，也不向 Agent 发送任何内容。
 * 只改本机的消息；换设备打开同一会话时，服务端重放的提问仍会出现。
 */
export function dismissAgentQuestion(messages: CloudAgentChatMessage[]): CloudAgentChatMessage[] {
    const index = pendingQuestionIndex(messages);
    if (index < 0) return messages;
    return messages.map((message, cursor) => {
        if (cursor !== index) return message;
        const { question: dismissed, ...record } = message;
        return { ...record, role: "system" as const, text: `已忽略提问：${dismissed?.question || ""}` };
    });
}

const delegationRoles = new Map([
    ["planner", "规划助手"],
    ["visual", "视觉分析"],
    ["research", "资料整理"],
    ["specialist", "专业分析"],
    ["reviewer", "核验助手"],
]);

export function agentDelegationLabel(role?: string) {
    return delegationRoles.get(role ?? "") ?? "协作助手";
}
