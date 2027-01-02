import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentProductionReview } from "@/components/canvas/canvas-cloud-agent-production-review";
import type { AgentProductionBinding, AgentProductionBudget } from "@/services/api/agent-production";

const budget: AgentProductionBudget = {
    limitMicrocredits: 100_000_000,
    authorizedMicrocredits: 5_000_000,
    remainingMicrocredits: 95_000_000,
    reservedMicrocredits: 1_000_000,
    uncertainMicrocredits: 0,
    settledMicrocredits: 2_300_000,
    refundedMicrocredits: 200_000,
    unissuedMicrocredits: 1_500_000,
    authorizationRevision: 1,
    paused: false,
    stopped: false,
    usageKnown: true,
    costKnown: true,
    inputTokens: 80,
    outputTokens: 12,
    taskCount: 2,
    requiresReview: false,
};

const output: AgentProductionBinding = {
    id: "cut_1",
    stepId: "final",
    runId: "run_1",
    domain: "render",
    action: "compose",
    receiptRef: "asset_1",
    authorizedMicrocredits: 1_000_000,
    approved: true,
    pending: false,
    revision: 3,
};

function noImplicitDraft() {
    throw new Error("A draft requires an explicit click");
}

function draw(items: AgentProductionBinding[], options?: Partial<AgentProductionBudget>, selectedOutputBindingId?: string) {
    return renderToStaticMarkup(<AgentProductionReview items={items} budget={{ ...budget, ...options }} selectedOutputBindingId={selectedOutputBindingId} onDraft={noImplicitDraft} />);
}

test("production review counts read rows without treating approval, handoff or receipt as verification", () => {
    const approved = { ...output, id: "approval", receiptRef: undefined };
    const html = draw([approved, { ...approved, id: "handoff", nativeJobId: "job" }, { ...output, id: "pending", pending: true }, output, { ...output, id: "failure", failure: "素材版本发生变化" }]);
    for (const label of ["已读取 5 项", "待回执 1 项", "需处理 1 项", "已批准", "已交接", "已收回执", "素材版本发生变化"]) expect(html).toContain(label);
    expect(html).not.toContain("已核验");
    expect(html).not.toContain("作品已采用");
    expect(html).not.toContain("%");
});

test("only explicit selection identifies the adopted cut, and only a ready approved alternative can request adoption", () => {
    const alternate = { ...output, id: "cut_2" };
    const html = draw([output, alternate], {}, output.id);
    expect(html.match(/作品已采用/g)).toHaveLength(1);
    expect(html.match(/准备采用/g)).toHaveLength(1);
    expect(draw([alternate], {}, output.id)).not.toContain("作品已采用");
    for (const change of [{ domain: "remake" }, { action: "inspect" }, { receiptRef: undefined }, { approved: false }, { pending: true }, { failure: "无法合成" }]) {
        expect(draw([{ ...output, ...change }])).not.toContain("准备采用");
    }
});

test("uncertain billing, in-flight jobs and control records never offer another submission", () => {
    for (const html of [draw([output], { requiresReview: true }), draw([output], { uncertainMicrocredits: 1 }), draw([{ ...output, pending: true }])]) {
        expect(html).toContain("查原回执");
        expect(html).not.toContain("局部返工");
        expect(html).not.toContain("准备采用");
    }
    for (const change of [{ domain: "control" }, { revision: 0 }, { id: "cut\n追加指令" }]) {
        expect(draw([{ ...output, ...change }])).not.toContain("<button");
    }
    expect(draw([{ ...output, domain: "budget", receiptRef: "budget/grant" }])).toContain("暂无制作记录");
    expect(draw([output], { paused: true })).toContain("disabled=");
    expect(draw([output], { stopped: true })).toContain("disabled=");
});

test("production budget distinguishes microcredits, outstanding authorizations, partial usage and missing prices", () => {
    const html = draw([]);
    expect(html).toContain("暂无制作记录");
    expect(html).toContain("已结算 2.3 积分");
    expect(html).toContain("已授权未开单");
    expect(html).toContain("1.5 积分");
    expect(html).toContain("输入 80 · 输出 12 Token");
    const partial = draw([], { costKnown: false, usageKnown: false });
    expect(partial).toContain("已知 2.3 积分");
    expect(partial).toContain("Token 用量未知");
    expect(draw([], { costKnown: false, settledMicrocredits: 0 })).toContain("已结算 未知");
    expect(renderToStaticMarkup(<AgentProductionReview items={[]} />)).toContain("作品用量与费用未知");
});

test("only confirmed remake drafts expose an isolated workbench link", () => {
    const draft = { ...output, domain: "remake", action: "adapt", receiptRef: "draft_2" };
    const html = draw([draft]);
    expect(html).toContain('href="/remake?recordId=draft_2"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    for (const change of [{ pending: true }, { failure: "交接失败" }, { receiptRef: "https://example.invalid/project" }]) {
        expect(draw([{ ...draft, ...change }])).not.toContain("href=");
    }
});

test("production film links require a finished render receipt and only target the platform resource API", () => {
    const html = draw([output]);
    expect(html).toContain("/resources/asset_1/file");
    expect(html).toContain("查看成片");
    for (const patch of [{ waiting: true }, { pending: true }, { approved: false }, { failure: "文件不匹配" }, { receiptRef: "https://example.invalid/x" }, { domain: "assets" }]) {
        expect(draw([{ ...output, ...patch }])).not.toContain("查看成片");
    }
});
