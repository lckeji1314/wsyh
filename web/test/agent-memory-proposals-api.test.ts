import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EcommerceDeliverable } from "../src/services/api/ecommerce-delivery";

// Isolate transport without module mocks leaking to unrelated API tests.
const dir = mkdtempSync(join(tmpdir(), "memory-proposal-api-"));
const requestPath = join(dir, "request.ts");
writeFileSync(
    requestPath,
    `export const compactApiParams = params => params;
export const calls = []; export const http = {
    get: async (...args) => { calls.push(["get", ...args]); return {}; },
    post: async (...args) => { calls.push(["post", ...args]); return {}; }
};`,
);
writeFileSync(join(dir, "memories.ts"), readFileSync(new URL("../src/services/api/agent-memories.ts", import.meta.url), "utf8").replace('"./request"', JSON.stringify(requestPath)));
const api: typeof import("../src/services/api/agent-memories") = await import(join(dir, "memories.ts"));
writeFileSync(join(dir, "project-memories.ts"), readFileSync(new URL("../src/services/api/agent-project-memories.ts", import.meta.url), "utf8").replace('"./request"', JSON.stringify(requestPath)));
const project: typeof import("../src/services/api/agent-project-memories") = await import(join(dir, "project-memories.ts"));
const transport = await import(requestPath);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("memory export keeps its dedicated endpoint and long timeout", async () => {
    transport.calls.length = 0;
    await api.exportAgentMemories();
    expect(transport.calls).toEqual([["get", "/agent/memories/export", { timeout: 30_000 }]]);
});

test("project history uses a run and level only, including for branches", async () => {
    transport.calls.length = 0;
    const signal = new AbortController().signal;
    const scope = { runId: "completed-turn", level: "canvas" as const, userId: "ignored", branchId: "ignored", projectId: "ignored" };
    await project.listAgentProjectMemories(scope, signal);
    await project.listAgentProjectMemoryRevisions(scope, "one/two", signal);
    const options = { signal, params: { runId: scope.runId, level: scope.level }, timeout: 15_000 };
    expect(transport.calls).toEqual([
        ["get", "/agent/project-memories", options],
        ["get", "/agent/project-memories/one%2Ftwo/revisions", options],
    ]);
});

test("a repeated visual check sends the same target, revision, authorization and idempotency key", async () => {
    transport.calls.length = 0;
    const signal = new AbortController().signal;
    const input = { action: "inspect", level: "project", runId: "turn", id: "memory", expectedRevision: 2, targetRevisionId: "candidate", idempotencyKey: "original-key", maxCredits: 0.25 } as const;
    await project.changeAgentProjectMemory(input, signal);
    await project.changeAgentProjectMemory(input, signal);
    const expected = ["post", "/agent/project-memories", input, { signal, timeout: 60_000 }];
    expect(transport.calls).toEqual([expected, expected]);
    expect(transport.calls[0][3].signal).toBe(signal);
});

const skuSlot = { projectId: "p", roundId: "round-2", imageId: "image", taskId: "generation", skuId: "grey" };
const delivery: EcommerceDeliverable = {
    projectId: skuSlot.projectId,
    roundId: skuSlot.roundId,
    imageId: skuSlot.imageId,
    taskId: skuSlot.taskId,
    outputIndex: 2,
    selectionRevision: 6,
    id: "layout-2",
    assetId: "asset-2",
    resourceId: "approved",
    sourceResourceId: "second",
    version: 3,
    adopted: true,
    createdAt: "2026-01-01",
    layout: { copy: "sample", position: "top", font: "sans", size: 30 },
};

test("commerce source selection retains exact output slots, reuse boundaries and SKU identity", async () => {
    expect(project.commerceOutputResourceID({ resourceId: "second" })).toBe("second");
    expect(project.commerceOutputResourceID({ storageKey: "resource:first" })).toBe("first");
    expect(project.commerceOutputResourceID({ storageKey: "https://example.invalid/image" })).toBe("");
    expect(() => project.commerceOutputResourceID({ resourceId: "https://example.invalid/image" })).toThrow();
    expect(() => project.commerceOutputResourceID({ storageKey: "resource:first", resourceId: "second" })).toThrow();
    const rows = project.agentCommerceOutputs(skuSlot, ["first", "", "second"], [delivery, { ...delivery, id: "old-layout", roundId: "round-1", outputIndex: 0 }]);
    expect(rows.map((row) => row.outputIndex)).toEqual([0, 2]);
    expect(rows[0]).toMatchObject({ resourceId: "first", sourceResourceId: "first", selectionRevision: 0, deliverableId: "", outputIndex: 0 });
    expect(rows[1]).toMatchObject({
        type: "ecommerce",
        id: "p",
        subId: "grey",
        variantId: "image",
        taskId: "generation",
        roundId: "round-2",
        sourceResourceId: "second",
        outputIndex: 2,
        resourceId: "approved",
        selectionRevision: 6,
        deliverableId: "layout-2",
        deliverableVersion: 3,
    });
    transport.calls.length = 0;
    await project.changeAgentProjectMemory({ action: "propose", level: "project", runId: "round", expectedRevision: 0, idempotencyKey: "bind", subjectKind: "product", subjectId: "grey", facet: "reference", source: rows[1] }, new AbortController().signal);
    expect(transport.calls[0][2].source).toEqual(rows[1]);
});

test("commerce rejects ambiguous or stale adoptions and retains explicit return to original", () => {
    const output = ["first", "first", "second"];
    const select = (...items: EcommerceDeliverable[]) => project.agentCommerceOutputs(skuSlot, output, items);
    expect(() => select(delivery, { ...delivery, id: "duplicate" })).toThrow();
    expect(() => select({ ...delivery, sourceResourceId: "other" })).toThrow();
    expect(() => select({ ...delivery, projectId: "other" })).toThrow();
    expect(() => select({ ...delivery, outputIndex: undefined })).toThrow();
    expect(() => select({ ...delivery, outputIndex: 3 })).toThrow();
    expect(() => select(delivery, { ...delivery, id: "old", adopted: false, selectionRevision: 7 })).toThrow();
    expect(select({ ...delivery, adopted: false, selectionRevision: 7 })[2]).toMatchObject({ outputIndex: 2, selectionRevision: 7, deliverableId: "", resourceId: "second" });
    const twin = select({ ...delivery, outputIndex: 1, sourceResourceId: "first" });
    expect(twin[0].resourceId).toBe("first");
    expect(twin[1].resourceId).toBe("approved");
});

test("directed inspections preserve 1-based shots and half-open intervals including a zero start", async () => {
    transport.calls.length = 0;
    const signal = new AbortController().signal;
    const input = { action: "inspect", level: "canvas", runId: "branch", id: "memory", expectedRevision: 4, targetRevisionId: "source", maxCredits: 0.075 } as const;
    for (const [key, target] of [
        ["shot", { shotIndex: 1 }],
        ["range", { startMs: 0, endMs: 900 }],
        ["review", { startMs: 1249, endMs: 1600, anomalyId: "fade-2" }],
    ] as const) {
        const request = { ...input, target, idempotencyKey: key };
        await project.changeAgentProjectMemory(request, signal);
        await project.changeAgentProjectMemory(request, signal);
        expect(transport.calls.at(-1)[2]).toEqual(request);
        expect(transport.calls.at(-2)[2]).toEqual(request);
    }
});

test("inspection authorization identity keeps the legacy default and separates targets and ceilings", () => {
    const input = { action: "inspect", level: "canvas", runId: "turn", id: "memory", expectedRevision: 4, targetRevisionId: "candidate", idempotencyKey: "client", maxCredits: 0.25 } as const;
    const light = project.inspectionIdentity(input);
    expect(light).toBe(JSON.stringify(["turn", "canvas", "memory", "candidate", 0.25]));
    const target = { startMs: 0, endMs: 1_500 };
    const first = project.inspectionIdentity({ ...input, target });
    expect(first).toBe(project.inspectionIdentity({ ...input, idempotencyKey: "new-ui-id", target: { endMs: 1500, startMs: 0 } }));
    expect(
        new Set([
            light,
            first,
            project.inspectionIdentity({ ...input, target, maxCredits: 0.5 }),
            project.inspectionIdentity({ ...input, target, expectedRevision: 5 }),
            project.inspectionIdentity({ ...input, target: { ...target, endMs: 1_501 } }),
            project.inspectionIdentity({ ...input, target: { ...target, anomalyId: "issue-1" } }),
            project.inspectionIdentity({ ...input, target: { shotIndex: 1 } }),
        ]).size,
    ).toBe(7);
});
