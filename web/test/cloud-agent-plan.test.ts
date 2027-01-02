import { describe, expect, test } from "bun:test";
import { projectCloudAgentConversation } from "@/services/cloud-agent-history";
import { agentQueueNotice, applyAgentEvent } from "@/lib/canvas/cloud-agent-events";
import type { AgentEvent, AgentRun } from "@/services/api/agent";
import type { CloudAgentChatMessage } from "@/components/canvas/canvas-cloud-agent-chat-ui";

import { agentChoiceDefaultIndex, agentPlanVisible, agentQuestionMode, dismissAgentQuestion, latestAgentPlanItems, latestAgentPlanTerminal, pendingAgentQuestion } from "@/lib/canvas/cloud-agent-plan";

const items = (...statuses: Array<"pending" | "doing" | "done">) => statuses.map((status, index) => ({ id: `${index + 1}`, title: `第 ${index + 1} 项`, status }));

/**
 * 回归（2026-09-16）：一个对话会跨多轮运行，每轮各有一条 `plan-${runId}` 清单消息，
 * 都在同一个 messages 数组里。原来取的是**第一条**，于是清单永远钉在第 1 轮的初始状态 ——
 * 后面怎么推进都不刷新、全部做完也不消失（实测反馈：plan 完成了不更新、全完成也不关闭）。
 */
describe("latestAgentPlanItems", () => {
    test("跨轮取最新那份，而不是第一条", () => {
        const messages = [
            { id: "plan-run-1", planItems: items("pending", "pending") },
            { id: "user-1", text: "..." },
            { id: "plan-run-2", planItems: items("done", "doing") },
        ];
        expect(latestAgentPlanItems(messages).map((entry) => entry.status)).toEqual(["done", "doing"]);
    });

    test("最新那份全部完成 → 清单收起", () => {
        const messages = [
            { id: "plan-run-1", planItems: items("pending") },
            { id: "plan-run-2", planItems: items("done", "done") },
        ];
        const plan = latestAgentPlanItems(messages);
        expect(plan.every((entry) => entry.status === "done")).toBe(true);
        expect(agentPlanVisible(plan)).toBe(false);
    });

    test("最新那份还没做完 → 继续显示", () => {
        expect(agentPlanVisible(latestAgentPlanItems([{ id: "plan-run-1", planItems: items("done", "doing") }]))).toBe(true);
    });

    test("没有任何清单（包括带空数组的）→ 空且不显示", () => {
        expect(latestAgentPlanItems([])).toEqual([]);
        expect(latestAgentPlanItems([{ id: "user-1" }, { id: "plan-run-1", planItems: [] }])).toEqual([]);
        expect(agentPlanVisible([])).toBe(false);
    });
});

function updatePlan(messages: CloudAgentChatMessage[], seq: number, payload: unknown, runId = "current") {
    let result = messages;
    applyAgentEvent(
        { eventId: `${runId}:${seq}`, runId, seq, type: "plan_updated", payload, createdAt: "" },
        (update) => {
            result = typeof update === "function" ? update(result) : update;
        },
        () => {},
        () => {},
    );
    return result;
}

describe("plan_updated", () => {
    test("清空最新清单后不会恢复旧轮次的待办或终态", () => {
        const previous: CloudAgentChatMessage = { id: "plan-previous", role: "tool", text: "", planItems: items("doing"), planTerminal: true };
        const cleared = updatePlan([previous], 7, { planRevision: 3, items: [] });
        expect(latestAgentPlanItems(cleared)).toEqual([]);
        expect(latestAgentPlanTerminal(cleared)).toBe(false);
        expect(agentPlanVisible(latestAgentPlanItems(cleared))).toBe(false);
    });

    test("保留真实依赖、审批和核验状态，阻塞优先于完成或可执行标记", () => {
        const entries = [
            { id: "a", title: "准备素材", status: "done", verification: "verified", approvalId: "auth", toolName: "canvas_apply_ops", resultRefs: ["receipt"] },
            { id: "b", title: "提取场景", status: "doing", dependsOn: ["a", "a", null], role: "分析" },
            { id: "c", title: "生成样片", status: "done", dependsOn: ["b"], verification: "unverified", blockedReason: "等待前置步骤" },
            { id: "d", title: "审片", status: "pending", dependsOn: ["c"] },
        ];
        const active = updatePlan([], 9, { planRevision: 5, items: entries, readyIds: ["b", "c"], blockedIds: ["c", "d"] });
        expect(active[0]).toMatchObject({ planRevision: 5 });
        const plan = latestAgentPlanItems(active);
        expect(plan[0]).toMatchObject(entries[0]);
        expect(plan[1]).toMatchObject({ dependsOn: ["a"], ready: true, role: "分析" });
        expect(plan[2]).toMatchObject({ status: "pending", dependsOn: ["b"], blockedReason: "等待前置步骤" });
        expect(plan[2].ready).not.toBe(true);
        expect(plan[3].blockedReason).toBeTruthy();
        expect(agentPlanVisible([plan[2]])).toBe(true);
    });

    test("同一版插话暂停后，迟到或旧版消息不能恢复执行状态", () => {
        const initial = updatePlan([], 8, { planRevision: 3, items: items("done", "doing"), readyIds: ["2"] });
        const paused = updatePlan(initial, 10, { planRevision: 3, replanRequired: true, items: items("done", "doing") });
        expect(paused).toHaveLength(1);
        expect(paused[0].replanRequired).toBe(true);
        expect(latestAgentPlanItems(paused)[0].status).toBe("done");
        expect(updatePlan(paused, 9, { planRevision: 3, items: [] })).toBe(paused);
        expect(updatePlan(paused, 12, { planRevision: 2, items: [] })).toBe(paused);
        expect(updatePlan(paused, 13, { items: [] })).toBe(paused);
        expect(updatePlan(paused, 14, { planRevision: 4, items: [null] })).toBe(paused);
        const resumed = updatePlan(paused, 15, { planRevision: 4, items: items("done", "pending") });
        expect(resumed[0].planRevision).toBe(4);
        expect(resumed[0].replanRequired).not.toBe(true);
    });

    test("旧事件保留，重复投递不会丢失终态，新轮次可从首版开始", () => {
        const previous = updatePlan([], 12, { items: items("doing") }, "old");
        expect(latestAgentPlanItems(previous)).toEqual(items("doing"));
        previous[0].planTerminal = true;
        expect(latestAgentPlanTerminal(updatePlan(previous, 12, { items: items("doing") }, "old"))).toBe(true);
        const next = updatePlan(previous, 1, { planRevision: 1, items: items("pending") });
        expect(latestAgentPlanTerminal(next)).toBe(false);
        expect(latestAgentPlanItems(next)).toEqual(items("pending"));
    });
});

describe("pendingAgentQuestion", () => {
    const question = { question: "选哪个模型？", options: [{ label: "H3文生视频" }, { label: "Seedance 2.5" }] };

    test("有未作答的提问 → 亮面板", () => {
        const messages = [{ role: "user" }, { role: "assistant", question }];
        expect(pendingAgentQuestion(messages)?.question).toBe("选哪个模型？");
    });

    test("提问之后用户已回复 → 收起面板", () => {
        const messages = [{ role: "assistant", question }, { role: "user" }];
        expect(pendingAgentQuestion(messages)).toBeUndefined();
    });

    test("多轮提问取最新那道；旧的那道不算数", () => {
        const later = { question: "确认开始吗？", options: [{ label: "开始" }, { label: "再改改" }] };
        const messages = [{ role: "assistant", question }, { role: "user" }, { role: "assistant", question }, { role: "assistant", question: later }];
        expect(pendingAgentQuestion(messages)?.question).toBe("确认开始吗？");
    });

    test("没有提问 → 不亮面板", () => {
        expect(pendingAgentQuestion([])).toBeUndefined();
        expect(pendingAgentQuestion([{ role: "assistant" }, { role: "user" }])).toBeUndefined();
    });
});

describe("agentQuestionMode", () => {
    const form = { id: "style", title: "风格", type: "text" as const };
    const options = [{ label: "H3文生视频" }, { label: "Seedance 2.5" }];

    test("按标记区分问卷和单选；没有标记的旧记录看有没有字段", () => {
        expect(agentQuestionMode({ kind: "form", question: "确认需求", options: [], fields: [form] })).toBe("form");
        expect(agentQuestionMode({ kind: "choice", question: "选哪个模型？", options })).toBe("choice");
        expect(agentQuestionMode({ question: "确认需求", options: [], fields: [form] })).toBe("form");
        expect(agentQuestionMode({ question: "选哪个模型？", options })).toBe("choice");
    });
});

describe("agentChoiceDefaultIndex", () => {
    test("预选第一个标了 recommended 的选项，都没标时是第一项", () => {
        expect(agentChoiceDefaultIndex([{ label: "A" }, { label: "B" }, { label: "C" }])).toBe(0);
        expect(agentChoiceDefaultIndex([{ label: "A" }, { label: "B", recommended: true }, { label: "C", recommended: true }])).toBe(1);
        // 只有布尔 true 才算推荐：事件里的脏数据不能把选项顶成预选。
        expect(agentChoiceDefaultIndex([{ label: "A" }, { label: "B", recommended: "true" as unknown as boolean }])).toBe(0);
    });
});

describe("dismissAgentQuestion", () => {
    const question = { question: "选哪个模型？", options: [{ label: "H3文生视频" }, { label: "Seedance 2.5" }] };
    const carrier: CloudAgentChatMessage = { id: "question-run-1:2", role: "assistant", text: "", question };

    test("「忽略」把待回答的提问改成一行系统记录，面板不再等这道题", () => {
        const dismissed = dismissAgentQuestion([{ id: "u1", role: "user", text: "开始" }, carrier]);
        expect(dismissed[0]).toEqual({ id: "u1", role: "user", text: "开始" });
        expect(dismissed[1]).toEqual({ id: carrier.id, role: "system", text: "已忽略提问：选哪个模型？" });
        expect("question" in dismissed[1]).toBe(false);
        expect(pendingAgentQuestion(dismissed)).toBeUndefined();
    });

    test("已经答过或没有提问时原样返回", () => {
        const answered: CloudAgentChatMessage[] = [carrier, { id: "u1", role: "user", text: "H3文生视频" }];
        expect(dismissAgentQuestion(answered)).toBe(answered);
        expect(dismissAgentQuestion([])).toEqual([]);
    });
});

function collaborationEvent(messages: CloudAgentChatMessage[], type: string, seq: number, payload: unknown, runId = "r") {
    let next = messages;
    applyAgentEvent(
        { eventId: runId + ":" + seq, type, seq, runId, createdAt: "", payload },
        (update) => {
            next = typeof update === "function" ? update(next) : update;
        },
        () => {},
        (approval) => {
            if (approval !== null) throw Error("协作事件不能创建审批");
        },
    );
    return next;
}

describe("运行槽位通知", () => {
    const run: AgentRun = { id: "r", canvasId: "board", status: "running", permissionMode: "request_approval", createdAt: "", updatedAt: "" };
    const notice = (seq: number, reason: string, runId = "r"): AgentEvent => ({
        type: "agent_queue",
        runId,
        seq,
        eventId: runId + ":" + seq,
        createdAt: "",
        payload: { reason, text: "当前请求正在等待运行名额", secret: "never-display" },
    });
    const reduce = (current: AgentRun, event: AgentEvent) => {
        let next: AgentRun | null = current;
        applyAgentEvent(
            event,
            () => {},
            (update) => {
                next = typeof update === "function" ? update(next) : update;
            },
            () => {},
        );
        return next;
    };
    test("只显示当前轮次的可靠收单状态，重复与乱序事件不能恢复旧等待", () => {
        const waiting = reduce(run, notice(3, "waiting_capacity"));
        expect(agentQueueNotice(waiting)).toEqual({ reason: "waiting_capacity", text: "当前请求正在等待运行名额" });
        expect(waiting.status).toBe("running");
        expect(waiting.latestSeq).toBeUndefined();
        expect(reduce(waiting, notice(3, "queue_full"))).toBe(waiting);
        expect(reduce(waiting, notice(7, "queue_full", "other"))).toBe(waiting);
        expect(reduce(waiting, notice(8, "__proto__"))).toBe(waiting);
        expect(reduce(waiting, notice(0, "admitted"))).toBe(waiting);
        const admitted = reduce(waiting, notice(5, "admitted"));
        expect(agentQueueNotice(admitted)).toBeUndefined();
        expect(reduce(admitted, notice(4, "under_pressure"))).toBe(admitted);
        const retry = reduce(admitted, notice(6, "queue_timeout"));
        expect(agentQueueNotice(retry)?.reason).toBe("queue_timeout");
        const stopped = reduce(retry, { ...notice(7, "admitted"), type: "run_cancelled" });
        expect(agentQueueNotice(stopped)).toBeUndefined();
        expect(reduce(stopped, notice(6, "waiting_capacity"))).toBe(stopped);
        expect(agentQueueNotice({ ...waiting, status: "cancelled" })).toBeUndefined();
        expect(agentQueueNotice({ ...waiting, status: "waiting_approval" })).toBeUndefined();
        expect(agentQueueNotice({ ...waiting, cleanupPending: true })).toBeUndefined();
    });
    test("历史和来自其他标签页的执行状态按持久事件序号恢复", () => {
        const original = { ...run, conversationId: "conv", events: [notice(4, "service_closing"), notice(1, "waiting_capacity"), notice(5, "queue_full", "other")], latestSeq: 4 };
        const history = projectCloudAgentConversation("conv", [original]);
        expect(history.messages).toEqual([]);
        expect(agentQueueNotice(history.run)?.reason).toBe("service_closing");
        const ready = reduce(original, notice(5, "admitted"));
        expect(agentQueueNotice(ready)).toBeUndefined();
        const snapshot = reduce(ready, { ...notice(0, ""), type: "run_status", payload: { status: "running", revision: 7 } });
        expect(agentQueueNotice(snapshot)).toBeUndefined();
        expect(agentQueueNotice(reduce(snapshot, notice(6, "runtime_interrupted")))?.reason).toBe("runtime_interrupted");
        expect(agentQueueNotice({ ...run, events: [notice(4, "admitted"), notice(1, "queue_timeout")] })).toBeUndefined();
    });
});

describe("协作进度", () => {
    test("按轮次和子任务更新同一行，保留其他子任务和计划，去重并隐藏内部数据", () => {
        const plan = updatePlan([], 1, { items: [{ id: "p", title: "检查", status: "doing", role: "visual", delegate: true }] }, "r");
        expect(plan[0].planItems?.[0].delegate).toBe(true);
        const start = collaborationEvent(plan, "subagent_started", 2, { childId: "hidden-child", stepId: "s", role: "visual", title: "核对参考图", status: "running", debug: "hidden-debug" });
        const other = collaborationEvent(start, "subagent_started", 3, { childId: "second", role: "planner" });
        const running = collaborationEvent(other, "subagent_progress", 4, { childId: "hidden-child", text: "检查构图" });
        expect(running).toHaveLength(3);
        expect(running[1].role).toBe("system");
        expect(running[1].text).toContain("视觉分析");
        expect(running[1].text).toContain("核对参考图");
        expect(running[1].meta).toContain("检查构图");
        expect(JSON.stringify(running[1])).not.toContain("hidden-debug");
        expect(collaborationEvent(running, "subagent_progress", 4, { childId: "hidden-child", text: "重放" })).toBe(running);
        const completed = collaborationEvent(running, "subagent_completed", 6, { childId: "hidden-child", inputTokens: 0, outputTokens: 120 });
        expect(completed[1].text).toContain("已完成");
        expect(completed[1].meta).toContain("输入 0");
        expect(completed[1].meta).toContain("输出 120");
        const unknown = collaborationEvent(running, "subagent_completed", 6, { childId: "hidden-child", usageKnown: false, inputTokens: 0, outputTokens: 0 });
        expect(unknown[1].meta).toBeUndefined();
        expect(collaborationEvent(completed, "subagent_progress", 5, { childId: "hidden-child" })).toBe(completed);
        expect(collaborationEvent(completed, "subagent_started", 7, { childId: "hidden-child" })).toBe(completed);
        expect(collaborationEvent(completed, "subagent_started", 1, { childId: "hidden-child" }, "new")).toHaveLength(4);
    });
    test("并行组和子任务同名互不覆盖，部分失败与取消不作为父运行失败", () => {
        const start = collaborationEvent([], "parallel_read_started", 1, { groupId: "g", count: 2 });
        const next = collaborationEvent(start, "subagent_started", 2, { childId: "g", role: "reviewer" });
        const end = collaborationEvent(next, "parallel_read_completed", 3, { groupId: "g", failed: 1 });
        expect(end).toHaveLength(2);
        expect(end[0].text).toContain("并行读取");
        expect(end[0].text).toContain("2 项");
        expect(end[0].text).toContain("1 项失败");
        expect(end[0].role).toBe("system");
        expect(collaborationEvent(end, "subagent_cancelled", 4, { childId: "g" })[1].text).toContain("已取消");
        expect(collaborationEvent(end, "subagent_failed", 4, { childId: "g" })[1].text).toContain("失败");
    });
    test("缺少身份、非法序号或未知事件不产生虚构进度", () => {
        const rows: CloudAgentChatMessage[] = [];
        expect(collaborationEvent(rows, "subagent_started", 1, {})).toBe(rows);
        expect(collaborationEvent(rows, "parallel_read_started", 2, { groupId: " " })).toBe(rows);
        expect(collaborationEvent(rows, "subagent_progress", 0, { childId: "c" })).toBe(rows);
        expect(collaborationEvent(rows, "subagent_future", 3, { childId: "c" })).toBe(rows);
    });
    test("父运行终止时只结束本轮尚未结束的活动，历史恢复不会显示仍在执行", () => {
        const active = collaborationEvent([], "subagent_started", 1, { childId: "a", role: "research", text: "正在查找" });
        const pending = collaborationEvent(active, "parallel_read_started", 2, { groupId: "b" });
        const other = collaborationEvent(pending, "subagent_started", 1, { childId: "a", role: "visual" }, "other");
        for (const type of ["run_cancelled", "run_completed", "run_failed", "run_status"]) {
            const ended = collaborationEvent(other, type, 3, { status: "cancelled" });
            expect(ended[0].text).toContain("已停止");
            expect(ended[1].text).toContain("已停止");
            expect(ended[0].meta).toBeUndefined();
            expect(ended[2]).toBe(other[2]);
            expect(collaborationEvent(ended, "subagent_progress", 2, { childId: "a" })).toBe(ended);
        }
        const history = projectCloudAgentConversation("conv", [
            {
                id: "r",
                conversationId: "conv",
                canvasId: "",
                status: "cancelled",
                permissionMode: "read_only",
                createdAt: "",
                updatedAt: "",
                events: [
                    { eventId: "r:2", seq: 2, runId: "r", createdAt: "", type: "subagent_completed", payload: { childId: "a", outputTokens: 10 } },
                    { eventId: "r:1", seq: 1, runId: "r", createdAt: "", type: "subagent_started", payload: { childId: "a", role: "research" } },
                    { eventId: "r:3", seq: 3, runId: "r", createdAt: "", type: "parallel_read_started", payload: { groupId: "b", count: 2 } },
                ],
            },
        ]);
        expect(history.messages).toHaveLength(2);
        expect(history.messages[0].text).toContain("已完成");
        expect(history.messages[1].text).toContain("已停止");
    });
});
