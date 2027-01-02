import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, CreateAgentRunInput } from "../src/services/api/agent";
import type { CloudAgentConversation } from "../src/services/cloud-agent-conversations";
import type { CanvasAgentLaunchTicket } from "../src/services/canvas-agent-launch";
import type { AiConfig } from "../src/stores/use-config-store";
import { getActiveUserScope, setActiveUserScope } from "../src/lib/user-scope";
import { useUserStore } from "../src/stores/use-user-store";

// Exercise the production protocol, isolating only transport/storage dependencies.
// Temporary modules avoid mock.module leaking into unrelated Bun test suites.
const dir = mkdtempSync(join(tmpdir(), "agent-reliability-"));
const root = new URL("../src/", import.meta.url);
const requestPath = join(dir, "request.ts");
writeFileSync(requestPath, 'export const apiBaseURL = "https://agent.invalid/api"; export const http = { post: async () => { throw new Error("unexpected POST"); } };');
writeFileSync(
    join(dir, "agent.ts"),
    readFileSync(new URL("services/api/agent.ts", root), "utf8")
        .replace('"@/services/api/request"', JSON.stringify(requestPath))
        .replace('"@/lib/skill-access"', JSON.stringify(fileURLToPath(new URL("lib/skill-access.ts", root))))
        .replace('"@/lib/user-scope"', JSON.stringify(fileURLToPath(new URL("lib/user-scope.ts", root))))
        .replace('"@/services/api/task-text-stream"', JSON.stringify(fileURLToPath(new URL("services/api/task-text-stream.ts", root)))),
);
const api: typeof import("../src/services/api/agent") = await import(join(dir, "agent.ts"));
const transport = await import(requestPath);
const storagePath = join(dir, "storage.ts");
writeFileSync(
    storagePath,
    'export const data = new Map(); export const localForageStorageForScope = (scope = "test-user") => ({ getItem: async (k) => data.get(scope + "|" + k) ?? null, setItem: async (k,v) => {data.set(scope + "|" + k,v);}, removeItem: async (k) => {data.delete(scope + "|" + k);} });',
);
writeFileSync(join(dir, "scope.ts"), 'export const getActiveUserScope = () => "test-user";');
writeFileSync(
    join(dir, "conversations.ts"),
    readFileSync(new URL("services/cloud-agent-conversations.ts", root), "utf8")
        .replace('"@/lib/canvas/agent-production"', JSON.stringify(fileURLToPath(new URL("lib/canvas/agent-production.ts", root))))
        .replace('"@/lib/canvas/agent-target-scope"', JSON.stringify(fileURLToPath(new URL("lib/canvas/agent-target-scope.ts", root))))
        .replace('"@/lib/localforage-storage"', JSON.stringify(storagePath))
        .replace('"@/lib/user-scope"', JSON.stringify(join(dir, "scope.ts")))
        .replace('"@/lib/agent-page-context"', JSON.stringify(fileURLToPath(new URL("lib/agent-page-context.ts", root))))
        .replace('"@/lib/markdown-plain-text"', JSON.stringify(fileURLToPath(new URL("lib/markdown-plain-text.ts", root)))),
);
const conversations: typeof import("../src/services/cloud-agent-conversations") = await import(join(dir, "conversations.ts"));
const storage = await import(storagePath);
writeFileSync(join(dir, "conversations-tab-b.ts"), readFileSync(join(dir, "conversations.ts"), "utf8"));
const conversationsTabB: typeof conversations = await import(join(dir, "conversations-tab-b.ts"));
const launchDependenciesPath = join(dir, "launch-dependencies.ts");
writeFileSync(
    launchDependenciesPath,
    `
export const state = { posts: [], profiles: [], gets: [], histories: [], canvasProjects: [], canvasSaves: [], failPost: false, failHistory: false, runOverride: null, beforeProfile: null, beforeCanvasSave: null };
export const useCanvasStore = { getState: () => ({ createDraftProject: (title, id) => { state.canvasProjects.push({id,title,nodes:[]}); return id; }, updateProject: (id, patch) => { Object.assign(state.canvasProjects.find(project=>project.id===id),patch); } }) };
export async function prepareCanvasForCloudAction(id) { await state.beforeCanvasSave?.(); state.canvasSaves.push(structuredClone(state.canvasProjects.find(project=>project.id===id))); }
export const selectableModelsByCapability = (config) => config.available || [];
export const modelOptionName = (key) => key.split("::").at(-1);
export const resolveModelRequestConfig = (_config, key) => ({ channelId: key.split("::")[0] });
export const logicalModelIDForConfig = () => undefined;
export async function getAgentProfile(input) { state.profiles.push(input); await state.beforeProfile?.(); return { revision: 7 }; }
export async function createAgentRun(input) { state.posts.push(structuredClone(input)); if (state.failPost) throw new Error("response lost"); return { run: { id: "run-accepted", canvasId: input.canvasId, idempotencyKey: input.idempotencyKey, conversationId: "server-conversation", status: "running" } }; }
export async function getAgentRun(id) { state.gets.push(id); return { run: state.runOverride || { id, canvasId: "launch-canvas", idempotencyKey: "launch-request-123", conversationId: "server-conversation", status: "running" } }; }
export async function loadCloudAgentConversation(id, options) { state.histories.push({id, options}); if (state.failHistory) throw new Error("history unavailable"); return { id, serverConversationId: id, title: "Recovered", messages: [], run: { id: "run-accepted", canvasId: "launch-canvas", status: "running" }, permissionMode: "request_approval", createdAt: "2026-11-30T00:00:00Z", updatedAt: new Date().toISOString() }; }
`,
);
const launchTransport = await import(launchDependenciesPath);
writeFileSync(join(dir, "launch-routes.ts"), "export const workspaceTeamId = null; export const workspacePath = (path) => path;");
writeFileSync(
    join(dir, "launch.ts"),
    readFileSync(new URL("services/canvas-agent-launch.ts", root), "utf8")
        .replaceAll('"@/i18n"', JSON.stringify(fileURLToPath(new URL("i18n/index.ts", root))))
        .replaceAll('"@/lib/localforage-storage"', JSON.stringify(storagePath))
        .replaceAll('"@/lib/client-id"', JSON.stringify(fileURLToPath(new URL("lib/client-id.ts", root))))
        .replaceAll('"@/constant/canvas"', JSON.stringify(fileURLToPath(new URL("constant/canvas.ts", root))))
        .replaceAll('"@/lib/canvas/agent-composer-attachments"', JSON.stringify(fileURLToPath(new URL("lib/canvas/agent-composer-attachments.ts", root))))
        .replaceAll('"@/lib/canvas/agent-outbox"', JSON.stringify(fileURLToPath(new URL("lib/canvas/agent-outbox.ts", root))))
        .replaceAll('"@/lib/canvas/canvas-node-size"', JSON.stringify(fileURLToPath(new URL("lib/canvas/canvas-node-size.ts", root))))
        .replaceAll('"@/lib/canvas/canvas-resource-references"', JSON.stringify(fileURLToPath(new URL("lib/canvas/canvas-resource-references.ts", root))))
        .replaceAll('"@/services/api/resources"', JSON.stringify(fileURLToPath(new URL("services/api/resources.ts", root))))
        .replaceAll('"@/types/canvas"', JSON.stringify(fileURLToPath(new URL("types/canvas.ts", root))))
        .replaceAll('"@/stores/canvas/use-canvas-store"', JSON.stringify(launchDependenciesPath))
        .replaceAll('"@/services/user-data-sync"', JSON.stringify(launchDependenciesPath))
        .replaceAll('"@/lib/user-scope"', JSON.stringify(fileURLToPath(new URL("lib/user-scope.ts", root))))
        .replaceAll('"@/lib/workspace-routes"', JSON.stringify(join(dir, "launch-routes.ts")))
        .replaceAll('"@/services/api/agent"', JSON.stringify(launchDependenciesPath))
        .replaceAll('"@/stores/use-config-store"', JSON.stringify(launchDependenciesPath))
        .replaceAll('"@/services/cloud-agent-history"', JSON.stringify(launchDependenciesPath))
        .replaceAll('"@/services/cloud-agent-conversations"', JSON.stringify(join(dir, "conversations.ts")))
        .replaceAll('"@/stores/use-user-store"', JSON.stringify(fileURLToPath(new URL("stores/use-user-store.ts", root)))),
);
const launch: typeof import("../src/services/canvas-agent-launch") = await import(join(dir, "launch.ts"));
const nativeFetch = globalThis.fetch;
const nativeTimer = globalThis.setTimeout;
const originalUserState = useUserStore.getState();
const originalScope = getActiveUserScope();
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let delays: number[] = [];
let stops: Array<() => void> = [];
beforeEach(() => {
    const lockTails = new Map<string, Promise<unknown>>();
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            locks: {
                request: (name: string, options: LockOptions | (() => Promise<unknown>), callback?: () => Promise<unknown>) => {
                    const run = typeof options === "function" ? options : callback!;
                    const next = (lockTails.get(name) || Promise.resolve())
                        .catch(() => undefined)
                        .then(() => {
                            if (typeof options !== "function") options.signal?.throwIfAborted();
                            return run();
                        });
                    lockTails.set(name, next);
                    return next;
                },
            },
        },
    });
    setActiveUserScope("test-user");
    useUserStore.setState({ hydrated: true, user: { id: "test-user", username: "test-user", displayName: "Test User", role: "user", status: "active" } });
    delays = [];
    storage.data.clear();
    Object.assign(launchTransport.state, { posts: [], profiles: [], gets: [], histories: [], canvasProjects: [], canvasSaves: [], failPost: false, failHistory: false, runOverride: null, beforeProfile: null, beforeCanvasSave: null });
    // Retain watchdog semantics; accelerate only retry waits, recording real delays.
    globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
        delays.push(ms ?? 0);
        return nativeTimer(fn, ms === 45_000 ? ms : Math.min(ms ?? 0, 1), ...args);
    }) as typeof setTimeout;
});
afterEach(() => {
    stops.forEach((stop) => stop());
    stops = [];
    globalThis.fetch = nativeFetch;
    globalThis.setTimeout = nativeTimer;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    setActiveUserScope(originalScope);
    useUserStore.setState(originalUserState);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const snapshot = (status: string, extra = {}) => frame("run_snapshot", { id: "run", status, ...extra });
const event = (seq: number) => frame("agent_event", { runId: "run", eventId: `run:${seq}`, seq, type: "tool_completed", payload: { nodeId: "node" } });
const stream = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
function observe(options: { timeoutMs?: number; after?: number } = {}) {
    const events: AgentEvent[] = [];
    const statuses: string[] = [];
    let finish!: (error?: unknown) => void;
    const done = new Promise<unknown>((resolve, reject) => {
        const deadline = nativeTimer(() => reject(new Error("subscription did not settle")), 3000);
        finish = (error) => {
            clearTimeout(deadline);
            resolve(error);
        };
    });
    const stop = api.subscribeAgentEvents(
        "run",
        (e) => {
            events.push(e);
            if (e.type === "run_status" && !e.payload.cleanupPending && ["completed", "failed", "cancelled"].includes(String(e.payload.status))) finish();
        },
        { ...options, onError: finish, onConnectionChange: (s) => statuses.push(s) },
    );
    stops.push(stop);
    return { events, statuses, done, stop, finish };
}

describe("Agent SSE recovery", () => {
    it("updates delivery and reservations without advancing the cursor or accepting older snapshots", async () => {
        const cursors: string[] = [];
        const delivery = { status: "partial", summary: "待复核一项", items: [{ tool: "generate_media", callId: "image", status: "unknown", outputIndex: 0 }] };
        const receipt = frame("agent_event", { runId: "run", eventId: "run:1", seq: 1, type: "delivery_updated", payload: { delivery } });
        const budgetSummary = { costKnown: false, unknownCostTasks: 1 };
        const recoveryOptions = [{ action: "query_original", callId: "image" }];
        const targetScope = { kind: "nodes", mode: "edit", nodeIds: ["x"], canvasRevision: 3 };
        globalThis.fetch = (async (url) => {
            cursors.push(new URL(String(url)).searchParams.get("after")!);
            if (cursors.length === 1) return stream(receipt + snapshot("running", { revision: 5, delivery, budgetSummary, targetScope }));
            return stream(receipt + snapshot("completed", { revision: 4, spentCredits: 0 }) + snapshot("completed", { revision: 6, delivery, recoveryOptions, budgetSummary, targetScope }));
        }) as typeof fetch;
        const result = observe();
        expect(await result.done).toBeUndefined();
        expect(cursors).toEqual(["0", "1"]);
        expect(result.events.filter((e) => e.seq > 0)).toHaveLength(1);
        const statuses = result.events.filter((e) => e.type === "run_status");
        expect(statuses.map((e) => api.agentEventPayload(e).revision)).toEqual([5, 6]);
        expect(statuses.every((e) => e.seq === 0)).toBe(true);
        expect(api.agentEventPayload(statuses[1])).toMatchObject({ delivery, targetScope, budgetSummary, recoveryOptions });
        expect(api.agentEventPayload(statuses[1]).spentCredits).toBeUndefined();
    });

    it("sends only the server recovery selector, requires a positive revision and never repeats an ambiguous POST", async () => {
        const requests: unknown[][] = [];
        const request = { expectedRevision: 4, action: "query_original" as const, callId: "call", stepId: "item", idempotencyKey: "stable-key" };
        const signal = new AbortController().signal;
        transport.http.post = async (...args: unknown[]) => {
            requests.push(args);
            return { action: "query_original", runId: "run/id", revision: 5, status: "pending", message: "待核对" };
        };
        await expect(api.recoverAgentRun("run/id", { ...request, expectedRevision: 0 }, signal)).rejects.toThrow();
        const forged = { ...request, orderId: "not-allowed", maxCredits: 500 };
        expect((await api.recoverAgentRun("run/id", forged, signal)).status).toBe("pending");
        expect(requests).toEqual([["/agent/runs/run%2Fid/recovery", request, { signal, timeout: 20_000 }]]);
        transport.http.post = async (...args: unknown[]) => {
            requests.push(args);
            throw Object.assign(new Error("lost receipt"), { retryable: true });
        };
        await expect(api.recoverAgentRun("run/id", request)).rejects.toThrow("lost receipt");
        expect(requests).toHaveLength(2);
    });

    it("keeps skill evaluation scoped and does not count legacy usage as evaluated", async () => {
        const calls: unknown[][] = [];
        transport.http.get = async (...args: unknown[]) => {
            calls.push(args);
            return { scannedRuns: 6, searchCalls: 1, skills: [] };
        };
        const signal = new AbortController().signal;
        await expect(api.getAgentSkillUsage(" ", signal)).rejects.toThrow();
        expect(await api.getAgentSkillUsage("session", signal)).toMatchObject({ evaluations: [], unattributedRuns: 6 });
        expect(calls).toEqual([["/agent/skills/usage", { params: { runId: "session" }, signal, timeout: 15_000 }]]);
    });

    it("sends the user's final image settings with the approval and keeps cancellation", async () => {
        const requests: unknown[][] = [];
        transport.http.post = async (...args: unknown[]) => {
            requests.push(args);
            return { accepted: true };
        };
        const signal = new AbortController().signal;
        const mediaSettings = { logicalModelId: "chosen-image", size: "1536x1024", quality: "high" };
        await api.decideAgentApproval("run/id", "approval/id", "approve", "", signal, mediaSettings);
        expect(requests).toEqual([["/agent/runs/run%2Fid/approvals/approval%2Fid/decision", { decision: "approve", reason: undefined, mediaSettings }, { signal }]]);
    });
    it.each([401, 403, 404, 422])("stops immediately on definitive %s", async (status) => {
        let requests = 0;
        globalThis.fetch = (async () => {
            requests++;
            return new Response("", { status });
        }) as typeof fetch;
        const result = observe();
        expect(await result.done).toMatchObject({ status });
        expect(requests).toBe(1);
        expect(result.statuses.at(-1)).toBe("disconnected");
    });

    it.each(["", snapshot("running")])("bounds clean EOF retries even with repeated snapshots", async (body) => {
        let requests = 0;
        globalThis.fetch = (async () => {
            requests++;
            return stream(body);
        }) as typeof fetch;
        const result = observe();
        expect(await result.done).toBeInstanceOf(Error);
        expect(requests).toBe(5);
        expect(delays.filter((ms) => ms !== 45_000)).toHaveLength(4);
    });

    it("resumes the persisted cursor and deduplicates replayed events", async () => {
        const cursors: string[] = [];
        globalThis.fetch = (async (url, init) => {
            const cursor = new URL(String(url)).searchParams.get("after")!;
            cursors.push(cursor);
            expect((init?.headers as Record<string, string>)["Last-Event-ID"]).toBe(cursors.length === 1 ? undefined : cursor);
            if (cursors.length === 2) throw new TypeError("connection reset");
            return stream(cursors.length === 1 ? event(1) + snapshot("running") : event(1) + event(2) + snapshot("completed"));
        }) as typeof fetch;
        const result = observe();
        expect(await result.done).toBeUndefined();
        expect(cursors).toEqual(["0", "1", "1"]);
        expect(result.events.filter((e) => e.seq > 0).map((e) => e.seq)).toEqual([1, 2]);
    });

    it("reconnects from zero after EOF on an empty live run", async () => {
        const headers: Array<string | undefined> = [];
        globalThis.fetch = (async (_url, init) => {
            headers.push((init?.headers as Record<string, string>)["Last-Event-ID"]);
            return stream(headers.length === 1 ? snapshot("running") : event(1) + snapshot("completed"));
        }) as typeof fetch;
        const result = observe();
        expect(await result.done).toBeUndefined();
        expect(headers).toEqual([undefined, "0"]);
    });

    it("waits for durable cleanup after a terminal status", async () => {
        let requests = 0;
        globalThis.fetch = (async () => stream(snapshot("cancelled", { cleanupPending: ++requests === 1 }))) as typeof fetch;
        const result = observe();
        expect(await result.done).toBeUndefined();
        expect(requests).toBe(2);
        expect(result.events.filter((e) => e.type === "run_status").map((e) => e.payload.cleanupPending)).toEqual([true, false]);
    });

    it("honors Retry-After rather than immediately retrying 429", async () => {
        let requests = 0;
        globalThis.fetch = (async () => (++requests === 1 ? new Response("", { status: 429, headers: { "retry-after": "60" } }) : stream(snapshot("completed")))) as typeof fetch;
        const result = observe();
        await result.done;
        expect(requests).toBe(2);
        expect(delays).toContain(60_000);
    });

    it("returns long Retry-After waits to the user without retrying early", async () => {
        let requests = 0;
        globalThis.fetch = (async () => {
            requests++;
            return new Response("", { status: 429, headers: { "retry-after": "600" } });
        }) as typeof fetch;
        const result = observe();
        expect(await result.done).toMatchObject({ status: 429 });
        expect(requests).toBe(1);
    });

    it("times out a stalled connection with a bounded retry budget", async () => {
        let requests = 0;
        globalThis.fetch = (async (_url, init) => {
            requests++;
            return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true }));
        }) as typeof fetch;
        const result = observe({ timeoutMs: 10 });
        expect(await result.done).toMatchObject({ name: "AbortError" });
        expect(requests).toBe(5);
        expect(result.statuses.at(-1)).toBe("disconnected");
    });

    it("reconnects after a watchdog AbortError and receives the terminal run state", async () => {
        let requests = 0;
        globalThis.fetch = (async (_url, init) => {
            requests++;
            if (requests === 1) return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true }));
            return stream(snapshot("completed"));
        }) as typeof fetch;
        const result = observe({ timeoutMs: 10 });
        await expect(result.done).resolves.toBeUndefined();
        expect(requests).toBe(2);
        expect(result.statuses).toContain("reconnecting");
        expect(result.statuses.at(-1)).toBe("connected");
        expect(result.events.filter((item) => item.type === "run_status").map((item) => item.payload.status)).toEqual(["completed"]);
    });

    it("unsubscribe aborts the live reader without reporting a run failure", async () => {
        let cancelled = false;
        globalThis.fetch = (async () =>
            new Response(
                new ReadableStream({
                    cancel() {
                        cancelled = true;
                    },
                }),
                { headers: { "content-type": "text/event-stream" } },
            )) as typeof fetch;
        const result = observe();
        await new Promise((resolve) => nativeTimer(resolve, 5));
        result.stop();
        await new Promise((resolve) => nativeTimer(resolve, 5));
        expect(cancelled).toBe(true);
        expect(result.statuses).not.toContain("disconnected");
        result.finish();
        await result.done;
    });
});

function localConversation(id: string, updatedAt: string, draft = ""): CloudAgentConversation {
    return { id, title: id, draft, messages: [{ id: `${id}-user`, role: "user", text: id }], run: null, permissionMode: "request_approval", createdAt: "2026-11-30T00:00:00Z", updatedAt };
}

describe("Agent conversation storage across tabs", () => {
    it("keeps a locked draft across reload and isolates a corrupt selection instead of restoring an unrestricted prompt", async () => {
        const selected = localConversation("locked", "2026-11-30T00:00:01Z", "只更改这里");
        selected.draftTarget = { canvasId: "scene", targetScope: { mode: "edit", kind: "nodes", canvasRevision: 2, nodeIds: ["actor"] } };
        const other = localConversation("unrelated", "2026-11-30T00:00:02Z", "旧版草稿");
        await conversations.saveCloudAgentConversations(selected.id, [selected, other]);
        expect((await conversations.loadCloudAgentConversations()).conversations[0].draftTarget).toEqual(selected.draftTarget);
        const key = [...storage.data.keys()][0];
        const document = JSON.parse(storage.data.get(key));
        document.conversations[0].draftTarget.targetScope.nodeIds = [];
        storage.data.set(key, JSON.stringify(document));
        const [blocked, untouched] = (await conversations.loadCloudAgentConversations()).conversations;
        expect(blocked.draftTarget).toBeUndefined();
        expect(blocked.draft).toBeUndefined();
        expect(blocked.messages.at(-1)?.text).toContain("只更改这里");
        expect(untouched.draft).toBe(other.draft);
    });

    it("merges stale snapshots without overwriting another tab or reviving explicit deletions", async () => {
        const first = localConversation("first", "2026-11-30T00:00:01Z", "旧草稿");
        await conversations.saveCloudAgentConversations(first.id, [first]);
        const stale = await conversationsTabB.loadCloudAgentConversations();
        const newer = { ...first, updatedAt: "2026-11-30T00:00:03Z", draft: "新草稿" };
        const second = localConversation("second", "2026-11-30T00:00:02Z", "另一个对话");
        await conversations.saveCloudAgentConversations(second.id, [newer, second]);
        await conversationsTabB.saveCloudAgentConversations(first.id, stale.conversations);
        const merged = await conversations.loadCloudAgentConversations();
        expect(merged.conversations.map((item) => item.id).sort()).toEqual(["first", "second"]);
        expect(merged.conversations.find((item) => item.id === "first")?.draft).toBe("新草稿");
        expect(merged.activeId).toBe("second");
        expect((await conversationsTabB.loadCloudAgentConversations()).activeId).toBe("first");
        await conversations.saveCloudAgentConversations(second.id, [second], "test-user", { deletedIds: [first.id] });
        await conversationsTabB.saveCloudAgentConversations(first.id, [{ ...first, updatedAt: "2099-01-01T00:00:00Z" }]);
        const deleted = await conversationsTabB.loadCloudAgentConversations();
        expect(deleted.conversations.map((item) => item.id)).toEqual(["second"]);
        expect(deleted.activeId).toBeNull();
        expect(deleted.deletedIds).toContain("first");
        expect((await conversations.loadCloudAgentConversations("other-user")).conversations).toEqual([]);
    });

    it("serializes simultaneous writes from independent module instances", async () => {
        await Promise.all([conversations.saveCloudAgentConversations("a", [localConversation("a", "2026-11-30T00:00:01Z")]), conversationsTabB.saveCloudAgentConversations("b", [localConversation("b", "2026-11-30T00:00:01Z")])]);
        expect((await conversations.loadCloudAgentConversations()).conversations.map((item) => item.id).sort()).toEqual(["a", "b"]);
    });
});

const launchRequestId = "launch-request-123";
const launchCanvasId = "launch-canvas";
const launchConfig = (available = ["channel::original"]) => ({ model: "channel::changed", available }) as unknown as AiConfig;
async function seedLaunch(patch: Partial<CanvasAgentLaunchTicket> = {}) {
    const ticket: CanvasAgentLaunchTicket = {
        version: 1,
        requestId: launchRequestId,
        conversationId: `launch-${launchRequestId}`,
        canvasId: launchCanvasId,
        scope: "test-user",
        text: "生成一份分镜计划",
        modelKey: "channel::original",
        createdAt: "2026-11-30T00:00:00Z",
        status: "ready",
        ...patch,
    };
    await storage.localForageStorageForScope("test-user").setItem(`canvas-agent-launch-v1:${launchRequestId}`, JSON.stringify(ticket));
    return ticket;
}

describe("Canvas Agent handoff recovery", () => {
    it("opens synchronously and navigates only after real attachment nodes are saved", async () => {
        const browserStorage = new Map<string, string>();
        const destinations: string[] = [];
        let opened = 0;
        const tab = {
            closed: false,
            opener: {},
            document: { title: "", body: { textContent: "" } },
            location: { replace: (url: string) => destinations.push(url) },
            close() {
                this.closed = true;
            },
        };
        Object.defineProperty(globalThis, "window", {
            configurable: true,
            value: {
                location: { origin: "https://canvas.test", href: "https://canvas.test/create" },
                localStorage: { getItem: (key: string) => browserStorage.get(key) ?? null, setItem: (key: string, value: string) => browserStorage.set(key, value) },
                open: () => {
                    opened++;
                    return tab;
                },
            },
        });
        setActiveUserScope("test-user");
        let confirmSave!: () => void;
        const saved = new Promise<void>((resolve) => {
            confirmSave = resolve;
        });
        launchTransport.state.beforeCanvasSave = () => saved;
        const opening = launch.openCanvasAgentLaunch({
            text: "参考 @[attachment:photo] 和 @[asset:script] @[skill:story] 创作",
            displayText: "参考 @照片 和 @故事 @编剧 创作",
            modelKey: "channel::original",
            pinnedSkillIds: ["story", "story"],
            attachments: [
                { id: "photo", kind: "image", title: "照片.png", storageKey: "resource:photo", width: 600, height: 900, mimeType: "image/png" },
                { id: "script", kind: "text", title: "故事.md", assetId: "script", text: "实际故事正文" },
                { id: "clip", kind: "video", title: "片段.mp4", storageKey: "resource:clip", width: 1920, height: 1080 },
                { id: "voice", kind: "audio", title: "声音.mp3", storageKey: "resource:voice", durationMs: 3000 },
            ],
        });
        expect(opened).toBe(1);
        await new Promise((resolve) => nativeTimer(resolve, 5));
        expect(destinations).toEqual([]);
        confirmSave();
        const { canvasId, requestId } = await opening;
        const storedCanvas = launchTransport.state.canvasSaves[0];
        const nodes = storedCanvas.nodes;
        expect(nodes).toHaveLength(4);
        expect(nodes.map((node: { id: string }) => node.id)).toEqual([1, 2, 3, 4].map((index) => `launch-${requestId}-${index}`));
        expect(nodes[0].width / nodes[0].height).toBeCloseTo(600 / 900);
        expect(nodes[0].metadata).toMatchObject({ storageKey: "resource:photo", content: "/api/resources/photo/file", status: "success" });
        expect(nodes[1].metadata).toMatchObject({ content: "实际故事正文", assetId: "script" });
        expect(nodes[2].type).toBe("video");
        expect(nodes[3].type).toBe("audio");
        expect(new URL(destinations[0]).pathname).toBe(`/canvas/${canvasId}`);
        const claim = await launch.claimCanvasAgentLaunch(canvasId, requestId);
        expect(claim.ticket.pinnedSkillIds).toEqual(["story"]);
        expect(claim.ticket.displayText).toBe("参考 @照片 和 @故事 @编剧 创作");
        expect(claim.ticket.text).toContain(`@[node:${nodes[0].id}]`);
        expect(claim.ticket.text).toContain(`@[node:${nodes[3].id}]`);
        expect(claim.ticket.text).not.toMatch(/@\[(attachment|asset):/);
        claim.release();
        launchTransport.state.failPost = true;
        await expect(launch.resumeCanvasAgentLaunch(canvasId, requestId, launchConfig(), new AbortController().signal)).rejects.toThrow("response lost");
        const original = structuredClone(launchTransport.state.posts[0]);
        expect(original.pinnedSkillIds).toEqual(["story"]);
        expect(original.focusNodeIds).toEqual(nodes.map((node: { id: string }) => node.id));
        expect((await conversations.loadCloudAgentPendingSubmission(`launch-${requestId}`))?.displayText).toBe("参考 @照片 和 @故事 @编剧 创作");
        launchTransport.state.failPost = false;
        await launch.resumeCanvasAgentLaunch(canvasId, requestId, launchConfig([]), new AbortController().signal);
        expect(launchTransport.state.posts).toEqual([original, original]);
        expect(launchTransport.state.canvasProjects).toHaveLength(1);
        expect(launchTransport.state.canvasSaves).toHaveLength(1);
    });

    it("rejects local-only media and unresolved attachment tokens before opening or saving", async () => {
        await expect(launch.openCanvasAgentLaunch({ text: "参考图片创作", modelKey: "channel::original", attachments: [{ id: "local", title: "未上传.png", kind: "image", storageKey: "image:local" }] })).rejects.toThrow("尚未上传");
        await expect(launch.openCanvasAgentLaunch({ text: "参考 @[attachment:missing]", modelKey: "channel::original" })).rejects.toThrow("没有对应的附件");
        await expect(launch.openCanvasAgentLaunch({ text: "参考文件", modelKey: "channel::original", attachments: [{ id: "file", title: "故事.md", kind: "text", storageKey: "resource:file" }] })).rejects.toThrow("文本正文");
        expect(launchTransport.state.canvasProjects).toEqual([]);
        expect(launchTransport.state.posts).toEqual([]);
    });

    it("replays the original model, body and idempotency key after a lost response", async () => {
        await seedLaunch();
        launchTransport.state.failPost = true;
        await expect(launch.resumeCanvasAgentLaunch(launchCanvasId, launchRequestId, launchConfig(), new AbortController().signal)).rejects.toThrow("response lost");
        const originalRequest = structuredClone(launchTransport.state.posts[0]);
        expect(originalRequest).toMatchObject({ canvasId: launchCanvasId, prompt: "生成一份分镜计划", model: "original", channelId: "channel", idempotencyKey: launchRequestId, profileRevision: 7, permissionMode: "request_approval" });
        launchTransport.state.failPost = false;
        const resumed = await launch.resumeCanvasAgentLaunch(launchCanvasId, launchRequestId, launchConfig([]), new AbortController().signal);
        expect(launchTransport.state.posts).toEqual([originalRequest, originalRequest]);
        expect(launchTransport.state.profiles).toHaveLength(1);
        expect(resumed.id).toBe(`launch-${launchRequestId}`);
        expect(resumed.model).toBe("channel::original");
        expect(await conversations.loadCloudAgentPendingSubmission(resumed.id)).toBeNull();
    });

    it("restores accepted receipts without another POST and preserves later drafts and pending turns", async () => {
        await seedLaunch();
        launchTransport.state.failHistory = true;
        await expect(launch.resumeCanvasAgentLaunch(launchCanvasId, launchRequestId, launchConfig(), new AbortController().signal)).rejects.toThrow("history unavailable");
        expect(launchTransport.state.posts).toHaveLength(1);
        const conversationId = `launch-${launchRequestId}`;
        await conversations.saveCloudAgentConversations(conversationId, [{ ...localConversation(conversationId, "2099-01-01T00:00:00Z", "第二轮未发草稿"), model: "channel::later" }]);
        const later = { key: "later-request-123", fingerprint: "later", request: { canvasId: launchCanvasId, prompt: "第二轮", model: "later", idempotencyKey: "later-request-123" } };
        await conversations.saveCloudAgentPendingSubmission(conversationId, later);
        launchTransport.state.failHistory = false;
        const resumed = await launch.resumeCanvasAgentLaunch(launchCanvasId, launchRequestId, launchConfig([]), new AbortController().signal);
        expect(launchTransport.state.posts).toHaveLength(1);
        expect(launchTransport.state.gets).toEqual(["run-accepted"]);
        expect(resumed.draft).toBe("第二轮未发草稿");
        expect(resumed.model).toBe("channel::later");
        expect(await conversations.loadCloudAgentPendingSubmission(conversationId)).toEqual(later);
        expect((await conversations.loadCloudAgentConversations()).conversations.find((item) => item.id === conversationId)?.draft).toBe("第二轮未发草稿");
    });

    it("holds the claim until release so a second tab sees the receipt instead of sending again", async () => {
        await seedLaunch();
        const first = await launch.claimCanvasAgentLaunch(launchCanvasId, launchRequestId);
        let secondAcquired = false;
        const secondPromise = launch.claimCanvasAgentLaunch(launchCanvasId, launchRequestId).then((claim) => {
            secondAcquired = true;
            return claim;
        });
        await new Promise((resolve) => nativeTimer(resolve, 5));
        expect(secondAcquired).toBe(false);
        await launch.markCanvasAgentLaunchAccepted(first.ticket, { id: "run-accepted", canvasId: launchCanvasId, idempotencyKey: launchRequestId, conversationId: "server-conversation" } as Parameters<typeof launch.markCanvasAgentLaunchAccepted>[1]);
        first.release();
        const second = await secondPromise;
        expect(second.ticket.receipt?.runId).toBe("run-accepted");
        second.release();
        expect(launchTransport.state.posts).toEqual([]);
    });

    it("rejects account and canvas mismatches without creating an Agent run", async () => {
        await seedLaunch();
        await expect(launch.claimCanvasAgentLaunch("other-canvas", launchRequestId)).rejects.toThrow("不符");
        await seedLaunch({ scope: "other-user" });
        await expect(launch.claimCanvasAgentLaunch(launchCanvasId, launchRequestId)).rejects.toThrow("不符");
        await seedLaunch();
        setActiveUserScope("other-user");
        useUserStore.setState({ user: { id: "other-user", username: "other-user", displayName: "Other", role: "user", status: "active" } });
        await expect(launch.claimCanvasAgentLaunch(launchCanvasId, launchRequestId)).rejects.toThrow("不可用");
        expect(launchTransport.state.posts).toEqual([]);
    });

    it("aborts before submission when the active account changes while loading the profile", async () => {
        await seedLaunch();
        launchTransport.state.beforeProfile = () => setActiveUserScope("other-user");
        await expect(launch.resumeCanvasAgentLaunch(launchCanvasId, launchRequestId, launchConfig(), new AbortController().signal)).rejects.toMatchObject({ name: "AbortError" });
        expect(launchTransport.state.posts).toEqual([]);
    });

    it("rejects a receipt whose fetched run belongs to another canvas", async () => {
        await seedLaunch({ status: "accepted", receipt: { runId: "wrong-run" } });
        launchTransport.state.runOverride = { id: "wrong-run", canvasId: "other-canvas", idempotencyKey: launchRequestId, conversationId: "foreign-conversation", status: "running" };
        await expect(launch.resumeCanvasAgentLaunch(launchCanvasId, launchRequestId, launchConfig([]), new AbortController().signal)).rejects.toThrow();
        expect(launchTransport.state.posts).toEqual([]);
        expect(launchTransport.state.histories).toEqual([]);
    });
});

describe("Agent admission replay and durable pending records", () => {
    const input: CreateAgentRunInput = { canvasId: "canvas", prompt: "generate", model: "original", idempotencyKey: "stable-key-123" };
    it.each([false, true])("retries with a frozen original body/key and a bounded HTTP timeout (skills selected: %s)", async (withSkills) => {
        const bodies: unknown[] = [];
        const expectedBody: CreateAgentRunInput = withSkills ? { ...input, pinnedSkillIds: ["installed-skill"], contextScope: ["skills"] } : input;
        const mutable = structuredClone(expectedBody);
        transport.http.post = async (_path: string, body: unknown, options: unknown) => {
            bodies.push(structuredClone(body));
            expect(options).toEqual({ timeout: 15_000 });
            mutable.model = "changed";
            mutable.pinnedSkillIds?.push("changed-skill");
            mutable.contextScope?.splice(0);
            if (bodies.length < 3) throw { retryable: true };
            return { run: { id: "accepted" } };
        };
        expect(await api.createAgentRun(mutable)).toMatchObject({ run: { id: "accepted" } });
        expect(bodies).toEqual([expectedBody, expectedBody, expectedBody]);
    });

    it("limits transport failures to three attempts, but never retries admission rejection", async () => {
        let attempts = 0;
        transport.http.post = async () => {
            attempts++;
            throw { retryable: true };
        };
        await expect(api.sendAgentMessage("parent", input)).rejects.toMatchObject({ retryable: true });
        expect(attempts).toBe(3);
        attempts = 0;
        transport.http.post = async () => {
            attempts++;
            throw { status: 400, retryable: false };
        };
        await expect(api.createAgentRun(input)).rejects.toMatchObject({ status: 400 });
        expect(attempts).toBe(1);
    });

    it("does not retry an original account's POST with the next account's cookies", async () => {
        const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
        let scope = "original-account";
        const events = new EventTarget();
        try {
            Object.defineProperty(globalThis, "window", {
                configurable: true,
                value: {
                    addEventListener: events.addEventListener.bind(events),
                    removeEventListener: events.removeEventListener.bind(events),
                    dispatchEvent: events.dispatchEvent.bind(events),
                    localStorage: {
                        getItem: () => scope,
                        setItem: (_key: string, value: string) => {
                            scope = value;
                        },
                    },
                },
            });
            setActiveUserScope(scope);
            useUserStore.setState({ user: { id: scope, username: scope, displayName: "Original Account", role: "user", status: "active" } });
            let attempts = 0;
            transport.http.post = async () => {
                attempts++;
                scope = "next-account";
                throw { retryable: true };
            };
            await expect(api.sendAgentMessage("parent", input)).rejects.toMatchObject({ name: "AbortError" });
            expect(attempts).toBe(1);
        } finally {
            if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
            else Reflect.deleteProperty(globalThis, "window");
        }
    });

    it("recovers the exact locked region and selected product output, rejecting damaged persisted scope", async () => {
        const targetScope = { kind: "region" as const, mode: "edit" as const, canvasRevision: 7, rect: { x: -10, y: 20, width: 800, height: 900 }, nodeIds: Array.from({ length: 12 }, (_, i) => "node-" + i) };
        const professionalSources = [{ type: "ecommerce" as const, id: "item", variantId: "slot", outputIndex: 0 }];
        const request = { ...input, canvasId: "canvas", contextScope: ["canvas"], targetScope, professionalSources };
        const pending = { fingerprint: "original", key: request.idempotencyKey, request };
        await conversations.saveCloudAgentPendingSubmission("scope", pending);
        expect((await conversations.loadCloudAgentPendingSubmission("scope"))?.request).toEqual(request);
        const key = [...storage.data.keys()][0];
        for (const patch of [{ targetScope: { ...targetScope, canvasRevision: 0 } }, { professionalSources: [{ ...professionalSources[0], outputIndex: -1 }] }]) {
            storage.data.set(key, JSON.stringify({ ...pending, request: { ...request, ...patch } }));
            await expect(conversations.loadCloudAgentPendingSubmission("scope")).rejects.toThrow("已暂停本对话发送");
        }
    });

    it("keeps the explicit production grant version and rejects damaged budget identity", async () => {
        const production = { id: "work", kind: "ad" as const, goal: "拍摄 30 秒广告", revision: 4, maxCredits: 100 };
        const request = { ...input, production };
        const pending = { fingerprint: "original", key: input.idempotencyKey, request, parentRunId: "parent" };
        await conversations.saveCloudAgentPendingSubmission("production", pending);
        expect((await conversations.loadCloudAgentPendingSubmission("production"))?.request).toEqual(request);
        const key = [...storage.data.keys()][0];
        for (const patch of [{ revision: 0 }, { maxCredits: 0 }, { id: undefined }]) {
            storage.data.set(key, JSON.stringify({ ...pending, request: { ...request, production: { ...production, ...patch } } }));
            await expect(conversations.loadCloudAgentPendingSubmission("production")).rejects.toThrow("已暂停本对话发送");
        }
    });
    it("restores the full original request and message identity, isolated by conversation", async () => {
        const pending = { fingerprint: "fingerprint", key: input.idempotencyKey, request: input, parentRunId: "parent", messageId: "bubble" };
        await conversations.saveCloudAgentPendingSubmission("conversation", pending);
        expect(await conversations.loadCloudAgentPendingSubmission("conversation")).toEqual(pending);
        expect(await conversations.loadCloudAgentPendingSubmission("other")).toBeNull();
        await conversations.clearCloudAgentPendingSubmission("conversation");
        expect(await conversations.loadCloudAgentPendingSubmission("conversation")).toBeNull();
    });

    it.each(["{broken", "null", "{}", JSON.stringify({ fingerprint: "f", key: input.idempotencyKey, request: { ...input, idempotencyKey: "wrong-key" } })])("fails closed on corrupt pending recovery data", async (raw) => {
        await conversations.saveCloudAgentPendingSubmission("conversation", { fingerprint: "f", key: input.idempotencyKey });
        const key = [...storage.data.keys()][0];
        storage.data.set(key, raw);
        await expect(conversations.loadCloudAgentPendingSubmission("conversation")).rejects.toThrow("已暂停本对话发送");
        expect(storage.data.get(key)).toBe(raw);
    });
});
