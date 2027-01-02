import { expect, test } from "bun:test";
import { agentProductionQueueBlock, agentRunAcceptsInterjection } from "@/lib/canvas/agent-outbox";
import { agentApprovalPresentation } from "@/lib/canvas/agent-approval-presentation";
import { newestProduction, parseProductionCredits, productionDestination, productionInput, validProductionInput } from "@/lib/canvas/agent-production";
import type { AgentProduction, AgentProductionBinding } from "@/services/api/agent-production";

const current: AgentProduction = { kind: "ad", goal: "制作 30 秒样片", maxCredits: 100, id: "prod", rootRunId: "first", conversationId: "thread", revision: 3, paused: false, stopped: false };
const binding: AgentProductionBinding = { id: "one", runId: "first", stepId: "shot1", action: "video_status", domain: "ecommerce", projectId: "project1", objectId: "slot1", revision: 3, pending: false, approved: true, authorizedMicrocredits: 0 };

test("production credits stay exactly representable and reject empty, infinite, free or over-precision values", () => {
    for (const v of ["", "0", "0.0000001", "1e2", "1.0000000", "NaN", "Infinity", "-1", "1000000.000001", "0x1", "100."]) expect(parseProductionCredits(v)).toBeUndefined();
    expect(parseProductionCredits("0.000001")).toBe(0.000001);
    expect(parseProductionCredits("100.010010")).toBe(100.01001);
    expect(parseProductionCredits("1000000")).toBe(1000000);
});

test("only explicit, frozen production fields can be used in a continuation", () => {
    expect(productionInput(current)).toEqual({ id: "prod", kind: "ad", goal: current.goal, maxCredits: 100, revision: 3 });
    expect(validProductionInput(productionInput(current))).toBe(true);
    expect(validProductionInput({ kind: "previs", goal: "创建办公室", maxCredits: 0.1 })).toBe(true);
    for (const invalid of [{ revision: undefined }, { revision: 0 }, { id: undefined }, { id: "../prod" }, { kind: "toString" }, { goal: " " }, { goal: "分".repeat(2001) }, { maxCredits: 0 }])
        expect(validProductionInput({ ...current, ...invalid })).toBe(false);
});

test("old, corrupt and foreign snapshots cannot restore an authorization", () => {
    const paused = { ...current, paused: true, revision: 4 };
    expect(newestProduction(current, paused)).toBe(paused);
    expect(newestProduction(paused, current)).toBe(paused);
    expect(newestProduction(paused, { ...current, revision: 5, id: "another" })).toBe(paused);
    expect(newestProduction(paused, { ...current, revision: 5, maxCredits: 0 })).toBe(paused);
    expect(newestProduction(paused, undefined)).toBe(paused);
});

test("outbox does not silently adopt new production authority", () => {
    const item = { productionId: "prod", productionRevision: 3 };
    const run = { status: "running" as const, production: current };
    expect(agentProductionQueueBlock(item, run)).toBeUndefined();
    expect(agentProductionQueueBlock({}, run)).toBeTruthy();
    expect(agentProductionQueueBlock(item, null)).toBeTruthy();
    expect(agentProductionQueueBlock(item, { ...run, production: { ...current, revision: 4 } })).toBeTruthy();
    for (const control of [{ paused: true }, { stopped: true }]) {
        const stopped = { ...run, production: { ...current, ...control } };
        expect(agentProductionQueueBlock(item, stopped)).toBeTruthy();
        expect(agentRunAcceptsInterjection(stopped)).toBe(false);
    }
});

test("professional approval needs an actual matching server preview", () => {
    const payload = { toolName: "production_control", arguments: { operationKey: "binding" } };
    const preview = { title: "生产确认", description: "按已选版本执行", kind: "production", items: [{ operation: "production_control", nodeTitle: "SKU 2", nodeId: "not-a-canvas-node", summary: "生成一版", details: ["预算上限 3 积分"] }] };
    expect(agentApprovalPresentation(payload).blockedReason).toBeTruthy();
    expect(agentApprovalPresentation({ ...payload, preview: { ...preview, kind: "other" } }).blockedReason).toBeTruthy();
    const shown = agentApprovalPresentation({ ...payload, preview });
    expect(shown.blockedReason).toBeUndefined();
    expect(shown.items[0]?.nodeId).toBeUndefined();
    expect(shown.items[0]?.details).toEqual(["预算上限 3 积分"]);
});

test("production approval preserves the exact canvas frame and previs native diffs", () => {
    const frame = { operation: "add_node", nodeId: "result", nodeType: "frame", summary: "新建背板" };
    const member = { operation: "update_node", nodeId: "a", targetNodeId: "result", fields: ["parentId"], summary: "归入背板" };
    const second = { ...member, nodeId: "b" };
    const show = (items: unknown[]) => agentApprovalPresentation({ toolName: "production_control", preview: { title: "背板", kind: "production", description: "两项归组", items } });
    for (const items of [
        [frame, member, second],
        [member, second],
    ]) {
        const card = show(items);
        expect(card.blockedReason).toBeUndefined();
        expect(card.items).toHaveLength(items.length);
    }
    for (const operation of ["previs_scene_create", "previs_apply_patch"]) {
        const card = show([{ operation, nodeId: "scene", summary: "镜头调整" }]);
        expect(card.blockedReason).toBeUndefined();
        expect(card.items[0].nodeId).toBeUndefined();
    }
    for (const items of [
        [],
        [frame],
        [{ ...frame, nodeType: "image" }, member],
        [frame, member, member],
        [frame, { ...member, fields: ["content"] }],
        [frame, member, { ...second, targetNodeId: "other" }],
        [member, { ...second, operation: "remove_node" }],
        [member, { ...second, operation: "unknown" }],
        [member, { ...second, operation: "production_control" }],
    ]) {
        expect(show(items).blockedReason).toBeTruthy();
    }
});

test("links preserve only registered object identifiers, never supplied paths or tool URLs", () => {
    expect(productionDestination(binding)).toBe("/ecommerce?project=project1&fromAgent=1&mode=video");
    expect(productionDestination({ ...binding, action: "images" })).toBe("/ecommerce?project=project1&fromAgent=1");
    expect(productionDestination({ ...binding, domain: "drama", action: "render_read" })).toBe("/projects/project1/e/slot1?tab=final");
    expect(productionDestination({ ...binding, domain: "previs" })).toBe("/canvas/project1");
    expect(productionDestination({ ...binding, domain: "persona", receiptRef: "not-a-record" })).toBe("/digital-human");
    for (const projectId of ["..", "//external", "one?scope=peer", "x%2fy", "x#query", "..\\admin"]) expect(productionDestination({ ...binding, projectId })).toBeUndefined();
    expect(productionDestination({ ...binding, domain: "unrecognized", receiptRef: "https://example.invalid" })).toBeUndefined();
});
