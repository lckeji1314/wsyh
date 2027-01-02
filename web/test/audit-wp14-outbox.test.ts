import { describe, expect, it } from "bun:test";
import { clearAgentOutboxKeepingInFlight, hydrateAgentOutbox, type PendingAgentOutboxEnqueue } from "@/lib/canvas/agent-outbox-store";
import { agentOutboxInterjectBlocker, parseAgentOutbox, rebindAgentOutboxItem, type AgentOutbox, type AgentOutboxItem } from "@/lib/canvas/agent-outbox";
import { assertAgentTargetCurrent, isAgentTargetScope, selectionForAgent } from "@/lib/canvas/agent-target-scope";
import { CanvasNodeType } from "@/types/canvas";

function outboxItem(id: string, status: AgentOutboxItem["status"] = "queued"): AgentOutboxItem {
    return {
        id,
        text: "你好",
        canvasId: "",
        focusNodeIds: [],
        focusNodeOmittedCount: 0,
        settings: {
            model: "text-model",
            permissionMode: "request_approval",
            reasoningMode: "default",
            skillIds: [],
            contextScope: ["canvas"],
            maxCredits: "200",
            maxGenerationTasks: "0",
            maxVideoSeconds: "0",
        },
        status,
        createdAt: "2026-12-24T00:00:00.000Z",
    };
}

describe("Agent outbox hydration", () => {
    it("keeps all selected nodes, the original rectangle and revision through queue restore", () => {
        const nodes = Array.from({ length: 100 }, (_, i) => ({ id: "target-" + i, title: "图", type: CanvasNodeType.Image, position: { x: i, y: 0 }, width: 1, height: 1 }));
        const canvas = { canvasId: "one", selectedNodeIds: nodes.map((node) => node.id), selectedRect: { x: 0, y: 0, width: 100, height: 1 }, canvasNodes: nodes, references: [], nodeCount: nodes.length, hasCloudRevision: true };
        const scope = selectionForAgent(canvas, "edit", 4);
        canvas.selectedNodeIds.pop();
        canvas.selectedRect.x = 4;
        expect(scope.kind).toBe("region");
        expect(scope.rect?.x).toBe(0);
        expect(scope.nodeIds).toHaveLength(100);
        expect(() => assertAgentTargetCurrent(scope, canvas, "one", 4)).not.toThrow();
        expect(() => assertAgentTargetCurrent(scope, canvas, "one", 5)).toThrow();
        expect(() => assertAgentTargetCurrent(scope, { ...canvas, canvasNodes: nodes.slice(1) }, "one", 4)).toThrow();
        expect(() => selectionForAgent({ ...canvas, selectedNodeIds: [...scope.nodeIds, "overflow"] }, "edit", 4)).toThrow();
        expect(() => selectionForAgent({ ...canvas, selectedNodeIds: ["target-0"], canvasNodes: [{ ...nodes[0], metadata: { locked: true } }] }, "edit", 4)).toThrow();
        const item = { ...outboxItem("selection-1"), canvasId: "one", targetScope: scope, professionalSources: [{ type: "ecommerce" as const, id: "shop", subId: "red", outputIndex: 2 }] };
        const restored = parseAgentOutbox(JSON.parse(JSON.stringify({ version: 1, items: [item] })))!;
        expect(restored.items[0]).toEqual(item);
        expect(rebindAgentOutboxItem(restored, item.id, "two")).toBe(restored);
        expect(agentOutboxInterjectBlocker(item, { run: null, stopping: false, canvasBusy: false, connected: true, requestPending: false })).toContain("独立轮次");
        expect(isAgentTargetScope({ ...scope, rect: { ...scope.rect, width: 0 } })).toBe(false);
        expect(parseAgentOutbox({ version: 1, items: [{ ...item, targetScope: { ...scope, nodeIds: [] } }] })).toBeNull();
        expect(parseAgentOutbox({ version: 1, items: [{ ...item, professionalSources: [{ type: "ecommerce", id: "shop", outputIndex: -1 }] }] })).toBeNull();
    });
    it("读取失败时不写回，待入队条目留在内存中", async () => {
        const pending: PendingAgentOutboxEnqueue[] = [{ conversationId: "c1", item: outboxItem("queued-item-1") }];
        const saved: AgentOutbox[] = [];
        const result = await hydrateAgentOutbox({
            conversationId: "c1",
            getPending: () => pending,
            load: async () => {
                throw new Error("本机排队记录已损坏");
            },
            save: async (outbox) => {
                saved.push(outbox);
            },
        });
        expect(result.status).toBe("unreadable");
        if (result.status === "unreadable") expect(result.message).toContain("损坏");
        expect(saved).toHaveLength(0);
        expect(result.pending).toHaveLength(1);
        expect(result.pending[0].item.id).toBe("queued-item-1");
    });

    it("没有本机记录时把待入队条目写回", async () => {
        const pending: PendingAgentOutboxEnqueue[] = [{ conversationId: "c1", item: outboxItem("queued-item-1") }];
        const saved: AgentOutbox[] = [];
        const result = await hydrateAgentOutbox({
            conversationId: "c1",
            getPending: () => pending,
            load: async () => null,
            save: async (outbox) => {
                saved.push(outbox);
            },
        });
        expect(result.status).toBe("ready");
        if (result.status !== "ready") return;
        expect(result.outbox.items.map((entry) => entry.id)).toEqual(["queued-item-1"]);
        expect(result.pending).toEqual([]);
        expect(saved).toHaveLength(1);
        expect(saved[0].items[0].id).toBe("queued-item-1");
    });

    it("读取成功后保留原队列的暂停状态，且没有待入队条目时不重复写回", async () => {
        const stored: AgentOutbox = { version: 1, items: [outboxItem("stored-item-1")], paused: { reason: "user", at: "2026-12-24T00:00:00.000Z" } };
        const saved: AgentOutbox[] = [];
        const result = await hydrateAgentOutbox({
            conversationId: "c1",
            getPending: () => [],
            load: async () => stored,
            save: async (outbox) => {
                saved.push(outbox);
            },
        });
        expect(result.status).toBe("ready");
        if (result.status !== "ready") return;
        expect(result.outbox.paused?.reason).toBe("user");
        expect(result.changed).toBe(false);
        expect(saved).toHaveLength(0);
    });

    it("读取失败后重新读取成功，补入此前暂存的条目并写回", async () => {
        const pending: PendingAgentOutboxEnqueue[] = [{ conversationId: "c1", item: outboxItem("queued-item-1") }];
        const saved: AgentOutbox[] = [];
        const args = {
            conversationId: "c1",
            getPending: () => pending,
            save: async (outbox: AgentOutbox) => {
                saved.push(outbox);
            },
        };
        const first = await hydrateAgentOutbox({
            ...args,
            load: async () => {
                throw new Error("本机排队记录已损坏");
            },
        });
        expect(first.status).toBe("unreadable");
        expect(saved).toHaveLength(0);
        const second = await hydrateAgentOutbox({
            ...args,
            load: async () => ({ version: 1, items: [outboxItem("stored-item-1")] }),
        });
        expect(second.status).toBe("ready");
        if (second.status !== "ready") return;
        expect(second.outbox.items.map((entry) => entry.id)).toEqual(["stored-item-1", "queued-item-1"]);
        expect(saved).toHaveLength(1);
        expect(pending).toHaveLength(1);
    });
});

describe("清空 Agent 队列", () => {
    it("保留正在插话的条目与 paused 暂停状态", () => {
        const current: AgentOutbox = {
            version: 1,
            items: [outboxItem("interjecting-item", "interjecting"), outboxItem("queued-item-2")],
            paused: { reason: "user", at: "2026-12-24T00:00:00.000Z" },
        };
        const next = clearAgentOutboxKeepingInFlight(current);
        expect(next.items.map((entry) => entry.id)).toEqual(["interjecting-item"]);
        expect(next.paused?.reason).toBe("user");
    });

    it("没有进行中的条目时清空为 EMPTY_AGENT_OUTBOX", () => {
        const current: AgentOutbox = { version: 1, items: [outboxItem("queued-item-1")], paused: { reason: "user", at: "2026-12-24T00:00:00.000Z" } };
        const next = clearAgentOutboxKeepingInFlight(current);
        expect(next).toEqual({ version: 1, items: [] });
    });
});
