import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentToolCard } from "@/components/canvas/canvas-cloud-agent-chat-ui";
import { AgentBudget } from "@/components/canvas/canvas-cloud-agent-budget";
import { AgentDeliveryCard, agentRecoveryOptions } from "@/components/canvas/canvas-cloud-agent-delivery";
import type { AgentRun } from "@/services/api/agent";
import { canvasThemes } from "@/lib/canvas-theme";

const deliveryRun: AgentRun = {
    id: "test-run",
    revision: 7,
    status: "failed",
    canvasId: "canvas",
    permissionMode: "request_approval",
    createdAt: "",
    updatedAt: "",
    delivery: { status: "partial", summary: "原任务已完成一项", items: [{ callId: "call", taskId: "task", tool: "generate_media", status: "verified", outputIndex: 1, adopted: false }] },
    recoveryOptions: [{ callId: "call", taskId: "task", action: "query_original", reason: "submission_uncertain" }],
};

test("delivery state identifies the output and restricts recovery to current backend options", () => {
    const html = renderToStaticMarkup(<AgentDeliveryCard run={deliveryRun} onSnapshot={() => {}} />);
    expect(html).toContain('data-delivery-status="partial"');
    expect(html).toContain("第 2 个输出");
    expect(html).toContain("尚未确认正式采用");
    expect(html).toContain('data-recovery-action="query_original"');
    expect(html).not.toContain('data-recovery-action="prepare_rework"');
    expect(agentRecoveryOptions({ ...deliveryRun, revision: undefined })).toEqual([]);
    expect(agentRecoveryOptions({ ...deliveryRun, recoveryOptions: [{ callId: "call", action: "prepare_rework", reason: "submission_uncertain" }] })).toEqual([]);
    expect(agentRecoveryOptions({ ...deliveryRun, status: "cancelled", recoveryOptions: [{ callId: "call", action: "restore_result" }] })).toEqual([]);
    expect(
        agentRecoveryOptions({
            ...deliveryRun,
            recoveryOptions: [
                { callId: "call", action: "recheck" },
                { callId: "call", action: "recheck" },
            ],
        }),
    ).toHaveLength(1);
});

test("budget separates unknown charges from zero and reports actual settled microcredits", () => {
    const budget: NonNullable<AgentRun["budgetSummary"]> = {
        limitMicrocredits: 5_000_000,
        remainingMicrocredits: 4_000_000,
        estimatedMicrocredits: 0,
        estimateKnown: false,
        requiresReview: true,
        externalCalls: 1,
        mediaTasks: 1,
        visualCalls: 0,
        pendingInterjections: 1,
        authorizedMicrocredits: 1_000_000,
        settledMicrocredits: 420_000,
        reservedMicrocredits: 0,
        uncertainMicrocredits: 10_000,
        refundedMicrocredits: 0,
        knownUsageTasks: 0,
        unknownUsageTasks: 2,
        unknownCostTasks: 1,
        taskCount: 2,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        costKnown: false,
        usageKnown: false,
        items: [],
    };
    const html = renderToStaticMarkup(<AgentBudget run={{ ...deliveryRun, budgetSummary: budget }} />);
    expect(html).toContain("已知 0.42 积分");
    expect(html).toContain("Token 未知");
    expect(html).toContain("费用待核对");
    expect(html).toContain("第三方扣款");
    const unknown = renderToStaticMarkup(<AgentBudget run={{ ...deliveryRun, budgetSummary: { ...budget, settledMicrocredits: 0 } }} />);
    expect(unknown).not.toContain("已结算 0 积分");
    expect(unknown).toContain("已结算 未知");
});

test("automatic correction is neutral and collapsed, with recovery and exhaustion history", () => {
    for (const theme of [canvasThemes.dark, canvasThemes.light]) {
        for (const status of ["retrying", "recovered", "exhausted"]) {
            const html = renderToStaticMarkup(
                <AgentToolCard
                    title="canvas_apply_ops"
                    text="缺少操作类型"
                    detail={{ eventType: "tool_failed", retry: { groupId: "run:repair:call", attempt: 1, maxAttempts: 3, status }, retryAttempts: [{ id: "call", text: "缺少操作类型" }] }}
                    theme={theme}
                />,
            );
            expect(html).toContain("data-agent-tool-retry");
            expect(html).toContain("<summary");
            expect(html).not.toContain("open=");
            expect(html).not.toContain("#dc2626");
            expect(html).not.toContain("执行失败");
            expect(html).toContain("缺少操作类型");
            expect(html).toContain(status === "recovered" ? "自动纠正后已恢复" : status === "exhausted" ? "自动纠正未完成" : "自动纠正记录");
        }
    }
});

test("completed tools keep an accessible status without a duplicate visual badge", () => {
    const html = renderToStaticMarkup(<AgentToolCard title="model_list" text="工具执行成功" detail={{ eventType: "tool_completed" }} theme={canvasThemes.dark} />);
    expect(html).toContain("已获取可用模型");
    expect(html).toContain('class="sr-only">已完成');
    expect(html).not.toContain("agent-tool-label");
});

test("empty read and operation events stay flat instead of rendering empty cards", () => {
    const readHtml = renderToStaticMarkup(<AgentToolCard title="model_list" text="工具执行成功" detail={{ eventType: "tool_completed" }} theme={canvasThemes.dark} />);
    const operationHtml = renderToStaticMarkup(<AgentToolCard title="canvas_apply_ops" text="画布操作已完成" detail={{ eventType: "canvas_updated" }} theme={canvasThemes.dark} />);
    expect(readHtml).toContain("agent-tool-row--plain");
    expect(operationHtml).toContain("agent-tool-row--plain");
});

test("canvas reads show one node by default and expose the collapsed count", () => {
    const html = renderToStaticMarkup(
        <AgentToolCard
            title="canvas_get_state"
            text="工具执行成功"
            detail={{
                eventType: "tool_completed",
                result: {
                    nodes: [
                        { id: "node-1", title: "第一个节点", type: "image" },
                        { id: "node-2", title: "第二个节点", type: "text" },
                        { id: "node-3", title: "第三个节点", type: "video" },
                    ],
                },
            }}
            theme={canvasThemes.dark}
            onFocusNode={() => {}}
        />,
    );
    // 清单档的 chip 必须是"存在式"：它只说明画布上有这个节点，没看过它的画面
    expect(html).toContain("画布上有图片节点《第一个节点》");
    expect(html).not.toContain("读取了图片节点《第一个节点》");
    expect(html).not.toContain("画布上有文本节点《第二个节点》");
    expect(html).toContain("另有 2 个节点只是清单（未查看画面），展开查看");
    expect(html).toContain("已读取画布清单（未查看画面）");
});

test("the vision card points at the image it actually sent", () => {
    const html = renderToStaticMarkup(
        <AgentToolCard
            title="canvas_inspect_image"
            text="工具执行成功"
            detail={{
                eventType: "tool_completed",
                result: {
                    nodeId: "node-9",
                    title: "封面.png",
                    batchImages: [
                        { nodeId: "node-8", title: "剧照.png" },
                        { nodeId: "node-9", title: "封面.png" },
                    ],
                },
            }}
            theme={canvasThemes.dark}
            onFocusNode={() => {}}
        />,
    );
    expect(html).toContain("查看画面");
    expect(html).toContain("agent-tool-row--vision");
    expect(html).toContain("已附上 2 张画面");
    expect(html).toContain("查看了图片节点《封面.png》");
    expect(html).toContain("查看了图片节点《剧照.png》");
    expect(html).not.toContain("操作画布");
    expect(html).not.toContain("操作已完成");
});

test("a reused observation is not reported as a fresh look at the picture", () => {
    const html = renderToStaticMarkup(
        <AgentToolCard title="canvas_inspect_image" text="工具执行成功" detail={{ eventType: "tool_completed", result: { nodeId: "node-9", title: "封面.png", repeat: true, reuseObservation: true } }} theme={canvasThemes.dark} onFocusNode={() => {}} />,
    );
    expect(html).toContain("复用已记录的观察，未重复看图");
    expect(html).toContain("复用观察：图片节点《封面.png》");
    expect(html).not.toContain("查看了");
});

test("failed tools retain a visible failure label", () => {
    const html = renderToStaticMarkup(<AgentToolCard title="model_list" text="无法获取" detail={{ eventType: "tool_failed" }} theme={canvasThemes.light} />);
    expect(html).toContain("agent-tool-label");
    expect(html).toContain("执行失败");
});

test("skill reads show the name without a private package path", () => {
    const html = renderToStaticMarkup(<AgentToolCard title="skill_read_file" text="工具执行成功" detail={{ eventType: "tool_completed", skillName: "novel-storyboard", path: "references/storyboard-pass.md" }} theme={canvasThemes.dark} />);
    expect(html).toContain("novel-storyboard");
    expect(html).not.toContain("references/storyboard-pass.md");
    expect(html).toContain("break-words");
    expect(html).not.toContain("truncate");
});

test("script receipts show checked findings and public metrics without raw output or internal fields", () => {
    const result = {
        completed: true,
        status: "failed",
        issues: [{ severity: "error", message: "第三镜头没有切点", code: "H2", location: "scripts/hidden.py" }],
        metrics: { fail: 1, warn: 0, segments: 3, reported: 9, private_key: "hidden value" },
        data: { private_data: "hidden value" },
    };
    const detail = { eventType: "tool_completed", result, scriptOutputJson: "raw output" };
    const html = renderToStaticMarkup(<AgentToolCard title="skill_script" text="完成" detail={detail} theme={canvasThemes.light} />);
    expect(html).toContain("检查未通过");
    expect(html).toContain("第三镜头没有切点");
    expect(html).toContain("片段");
    expect(html).not.toContain("执行失败");
    for (const hidden of ["scripts/hidden.py", "private_key", "hidden value", "raw output"]) expect(html).not.toContain(hidden);
    const legacy = renderToStaticMarkup(<AgentToolCard title="skill_script" text="完成" detail={{ ...detail, result: { completed: true } }} theme={canvasThemes.dark} />);
    expect(legacy).toContain("技能已运行");
    expect(legacy).not.toContain("raw output");
    expect(legacy).not.toContain("检查通过");
});

test("failed media shows its error and task identifier without hovering", () => {
    const html = renderToStaticMarkup(<AgentToolCard title="generate_media" text="上游拒绝该生成规格" detail={{ eventType: "tool_failed", result: { taskId: "task-123" } }} theme={canvasThemes.light} />);
    expect(html).toContain(">上游拒绝该生成规格</span>");
    expect(html).toContain("任务 ID：task-123");
});

test("canvas action trace is accessible and links to persisted node identities", () => {
    const html = renderToStaticMarkup(
        <AgentToolCard
            title="canvas_apply_ops"
            text="画布操作已完成"
            detail={{
                eventType: "canvas_updated",
                actions: [
                    { action: "created", nodeId: "video-1", title: "满月动画", nodeType: "video" },
                    { action: "referenced", nodeId: "image-1", title: "满月照片", nodeType: "image" },
                ],
            }}
            theme={canvasThemes.light}
            onFocusNode={() => {}}
        />,
    );
    expect(html).toContain('data-agent-node-id="video-1"');
    expect(html).toContain('aria-label="在画布中定位满月动画"');
    expect(html).toContain("创建了视频节点《满月动画》");
    expect(html).toContain("引用了图片节点《满月照片》");
    expect(html).not.toContain('disabled=""');
});

test("failed media trace retains node title and collapsible upstream details", () => {
    const text = "上游拒绝规格：" + "错误详情".repeat(80);
    const html = renderToStaticMarkup(
        <AgentToolCard
            title="generate_media"
            text={text}
            detail={{ eventType: "tool_failed", arguments: JSON.stringify({ nodeId: "video-1", title: "满月动画", mode: "video" }), result: { taskId: "task-failed", taskSubmitted: true } }}
            theme={canvasThemes.light}
            onFocusNode={() => {}}
        />,
    );
    expect(html).toContain("生成未完成：视频节点《满月动画》");
    expect(html).toContain("查看完整错误详情");
    expect(html).toContain("任务 ID：task-failed");
    expect(html).toContain("<details");
});
