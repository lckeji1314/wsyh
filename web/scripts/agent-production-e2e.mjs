/**
 * Opt in with the same isolated Go fixture as agent-chrome-e2e.mjs and set
 * WSYH_AGENT_QA_WEB to the disposable, loopback-only Vite preview server.
 * Start the action in the real React UI, repeat its approval from another tab and
 * check budget, receipt, scope and exactly-once behavior after a reconnect.
 */
import assert from "node:assert/strict";
import { base, composer, counts, log, runAgentBrowser, targetButton, wait } from "./agent-chrome-e2e.mjs";

const prompt = "请将框选到的两个文本节点归入名为验收镜头的背板，保留位置与内容。";
const productionButton = '[aria-label="专业制作"]';
const panel = "[data-agent-production-state]";
const dialog = '[role="dialog"]';
const approval = ".canvas-agent-approval-approve";
const initial = { "qa-a": "原始甲", "qa-b": "原始乙", "qa-outside": "范围外" };

async function showAssistant(page) {
    const launcher = 'button[title*="拖动可调整位置"][aria-label^="打开"]';
    await wait("assistant mounted", async () => (await page.has(composer)) || (await page.has(launcher)), 90000);
    if (!(await page.has(composer))) await page.click(launcher);
    await wait("assistant input", () => page.has(composer), 60000);
}

async function openCanvas(page, url) {
    await page.call("Runtime.enable");
    await page.call("Page.enable");
    await page.call("Network.enable", { maxPostDataSize: 65536 });
    await page.call("Emulation.setDeviceMetricsOverride", { width: 2460, height: 1710, deviceScaleFactor: 1, mobile: false });
    await page.call("Page.navigate", { url });
    await wait("saved canvas", () => page.read(() => location.pathname === "/canvas/agent-d-qa" && ["qa-a", "qa-b", "qa-outside"].every((id) => document.querySelector('[data-node-id="' + id + '"]')?.getClientRects().length)), 180000);
    await showAssistant(page);
    await wait("assistant ready", async () => (await page.has(composer)) && !(await page.text()).includes("正在同步此画布"), 80000);
}
async function fill(page, label, value) {
    const selector = '[aria-label="' + label + '"]';
    await page.click(selector);
    await page.key("a", "KeyA", 65, 2);
    await page.call("Input.insertText", { text: value });
    await wait("field " + label, () => page.read((s, v) => document.querySelector(s)?.value === v, selector, value), 8000);
}
async function verify(page, path) {
    return page.read(async (path) => {
        const r = await fetch("/api/agent/" + path, { cache: "no-store", credentials: "include" });
        const value = await r.json();
        if (!r.ok || value.code !== 0) throw Error("Read-back failed " + r.status);
        return value.data;
    }, path);
}

async function exercise(page, newTab) {
    await openCanvas(page, base + "/api/qa/session?device=a");
    await page.selectRegion(48);
    await page.click(targetButton);
    await wait("frozen edit region", async () => /已锁定 2 个节点.*限定修改.*框选区域/.test(await page.text()));
    const before = await page.viewport();
    await page.click(productionButton);
    await fill(page, "交付目标", prompt);
    await fill(page, "作品总预算（积分）", "10");
    await page.click("button", "确认目标与预算");
    await wait("production draft", async () => (await page.text(panel)).includes("待发送"));
    assert.equal((await counts()).modelCalls, 0);
    await page.click(composer);
    await page.key("Enter", "Enter", 13);
    const request = await wait("production goal submitted", () => page.requests.find((r) => r.prompt === prompt));
    assert.equal(request.productionKind, "canvas");
    assert.equal(request.maxCredits, 10);
    assert.equal(request.scope.kind, "region");
    assert.deepEqual([...request.scope.nodeIds].sort(), ["qa-a", "qa-b"]);
    log("Confirmed user goal, scope and budget");
    await wait(
        "approval",
        async () => {
            if (await page.has(approval)) return true;
            const probe = await counts();
            if (probe.runIds.length && !probe.running) {
                const { run } = await verify(page, "runs/" + probe.runIds[0]);
                assert(!["failed", "completed", "cancelled"].includes(run.status), "Unexpected status before approval " + run.status + " " + (run.failureMessage ?? ""));
            }
        },
        220000,
    );
    const pending = await counts();
    assert.deepEqual(pending.titles, initial);
    assert.deepEqual(pending.parents, {});
    assert.equal(pending.approvals, 0);
    assert.equal(pending.runIds.length, 1);
    assert.equal(pending.modelCalls, 4);
    const [runId] = pending.runIds;
    const readRun = async (p) => (await verify(p, "runs/" + runId)).run;
    const owner = await readRun(page);
    assert.equal(owner.status, "waiting_approval");
    assert.equal(owner.production.kind, "canvas");
    assert.equal(owner.production.goal, prompt);
    const route = "productions/" + owner.production.id;
    const unapproved = await verify(page, route);
    assert.equal(unapproved.items.length, 1);
    assert.equal(unapproved.items[0].approved, false);
    assert.equal(unapproved.items[0].action, "frame");
    assert(!unapproved.items[0].receiptRef);
    assert(
        pending.sseAfter.some((cursor, i) => i > 0 && cursor > 0 && pending.sseLastId[i] === String(cursor)),
        "First event disconnect did not recover",
    );
    assert.match(await page.text(".canvas-agent-approval-card"), /背板|验收镜头/);
    log("Prepared one revision-bound action and recovered SSE", pending.sseAfter);

    // The second tab shares only the browser login, and consumes the real saved run.
    const peer = await newTab();
    await openCanvas(peer, base + "/canvas/agent-d-qa");
    assert.equal((await readRun(peer)).production.id, owner.production.id);
    await page.call("Page.bringToFront");
    await page.click(approval);
    // The first decision must actually leave the UI. The second tab repeats
    // that decision through the same endpoint with no replacement parameters.
    const decision = await wait("original production decision", () => page.requests.find((r) => r.path.endsWith("/decision")));
    assert(decision.path.startsWith("/api/agent/runs/" + runId + "/approvals/"));
    const doubleAck = await peer.read(async (path) => {
        const response = await fetch(path, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "approve" }) });
        const envelope = await response.json();
        return { status: response.status, code: envelope.code, accepted: envelope.data?.accepted };
    }, decision.path);
    assert.deepEqual(doubleAck, { status: 200, code: 0, accepted: true });
    await wait(
        "persisted receipt",
        async () => {
            const run = await readRun(page);
            assert(!["failed", "cancelled"].includes(run.status), "Commit failed " + (run.failureMessage ?? ""));
            return run.status === "completed" && (await page.text()).includes("已收到背板归组回执");
        },
        220000,
    );
    const done = await counts();
    assert.equal(done.approvals, 1);
    assert.equal(done.running, 0);
    assert.equal(done.runIds.length, 1);
    assert.equal(done.orders, done.modelCalls);
    assert.equal(done.modelCalls, 5);
    assert.equal(done.charged, 500000);
    assert.equal(done.canvasRevision, pending.canvasRevision + 1);
    assert.equal(Object.keys(done.titles).length, 4);
    for (const [id, title] of Object.entries(initial)) assert.equal(done.titles[id], title);
    const frame = done.parents["qa-a"];
    assert(frame && done.titles[frame] === "验收镜头");
    assert.deepEqual(done.parents, { "qa-a": frame, "qa-b": frame });
    assert.deepEqual(await page.viewport(), before);
    const committed = await verify(peer, route);
    assert.equal(committed.items.length, 1);
    const [effect] = committed.items;
    assert(effect.approved && !effect.failure && !effect.pending && effect.receiptRef, "Missing real frame receipt");
    assert.equal(effect.id, unapproved.items[0].id);
    assert.equal(effect.runId, runId);
    log("One actual frame mutation, scope and ledger verified", done.orders, done.charged);

    await page.click(productionButton);
    await page.click("button", "暂停后续制作");
    await wait("paused", async () => (await page.text(dialog)).includes("已暂停"));
    const paused = await verify(peer, route);
    assert(paused.production.paused && paused.production.revision > committed.production.revision);
    await page.click("button", "调整总预算");
    await fill(page, "新总预算（积分）", "8");
    await page.click("button", "确认调整");
    await wait("updated budget", async () => (await page.text(dialog)).includes("8 积分"));
    const changed = await verify(peer, route);
    assert(changed.production.paused && changed.production.maxCredits === 8 && changed.production.revision > paused.production.revision);
    await page.click("button", "继续制作");
    await wait("resumed", async () => (await page.text(dialog)).includes("暂停后续制作"));
    const resumed = await verify(peer, route);
    assert(!resumed.production.paused && !resumed.production.stopped && resumed.production.revision > changed.production.revision);
    await peer.call("Page.bringToFront");
    const previousOrigin = await peer.read(() => performance.timeOrigin);
    await peer.call("Page.reload", { ignoreCache: true });
    await wait("new page document", async () => {
        try {
            return await peer.read((old) => performance.timeOrigin !== old, previousOrigin);
        } catch {
            return false;
        }
    });
    await wait("reopened frame", () => peer.read((id) => !!document.querySelector('[data-node-id="' + id + '"]'), frame), 100000);
    await showAssistant(peer);
    await peer.click(productionButton);
    await peer.click("button", "我的作品");
    await wait("same production in reopened tab", async () => {
        const t = await peer.text(dialog);
        return t.includes(prompt) && t.includes("8 积分");
    });
    const final = await counts();
    assert.deepEqual(final.parents, done.parents);
    assert.equal(final.modelCalls, done.modelCalls);
    assert.equal(final.approvals, 1);
    assert.equal(final.orders, done.orders);
    assert.equal(final.charged, done.charged);
    assert.deepEqual([...page.errors, ...peer.errors], []);
    log("PASS real Agent production, SSE, dual tab, saved frame, approval, pause, budget, resume and reload");
}
await runAgentBrowser(exercise);
