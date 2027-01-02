/**
 * Chrome + production web routes + disposable Gin/Pi/Worker fixture. Run from an isolated web tree.
 *   Start the Go browser acceptance test with WSYH_AGENT_QA_BROWSER=1 and
 *   WSYH_AGENT_QA_ADDR=127.0.0.1:<port>. Use its QA_LISTEN address as Vite's
 *   VITE_API_PROXY_TARGET (http://127.0.0.1:<port>), including WS and SSE.
 *   WSYH_AGENT_QA_WEB=http://127.0.0.1:<vite-port> node scripts/agent-chrome-e2e.mjs
 * The Go process owns its own cleanup. Each run requires a fresh isolated database.
 * No request interception, state injection, saved profiles, or external model channels.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const base = process.env.WSYH_AGENT_QA_WEB;
assert.match(base ?? "", /^http:\/\/127\.0\.0\.1:\d{1,5}$/, "Use the loopback Vite URL of the disposable Agent QA fixture");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workspace = dirname(dirname(root)).endsWith(".local") && dirname(root).endsWith("tmp") ? resolve(root, "../../..") : root;
const scratch = join(workspace, ".local", "tmp", import.meta.main ? "wsyh-p1d-chrome" : "wsyh-p2d-browser");
const browser = process.env.CHROME_BIN || (process.platform === "win32" ? join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe") : "google-chrome");
const log = (...args) => console.log(new Date().toISOString(), ...args);
const initial = { "qa-a": "原始甲", "qa-b": "原始乙", "qa-outside": "范围外" };
const expected = { "qa-a": "验收甲", "qa-b": "验收乙", "qa-outside": "范围外" };
const composer = '[aria-label="Agent 输入"]';
const targetButton = '[aria-label="锁定选区修改"]';
const scopeButton = '[aria-label="锁定选区分析"]';
const budget = 'details[aria-label="本轮预算"]';
const ask = "请把选区中两个文本节点标题改为验收甲和验收乙";
const outside = "请越界修改未选中节点";
const follow = "请概述这两处修改";

function rules() {
    for (const folder of [workspace, join(workspace, ".local"), join(workspace, ".local", "tmp"), scratch]) {
        for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
            if (existsSync(join(folder, name))) readFileSync(join(folder, name), "utf8");
        }
    }
}
async function counts() {
    const r = await fetch(base + "/api/qa/counts", { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30000) });
    assert.equal(r.status, 200, "Open the Go fixture through the Vite proxy");
    const data = await r.json();
    assert.equal(data.fixture, "agent-d-qa", "Refusing an unrelated backend");
    return data;
}
async function wait(label, read, timeout = 100000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
        const value = await read();
        if (value) return value;
        await sleep(200);
    }
    throw Error("Timed out waiting for " + label);
}

// Launch a single Chromium process in a new, never shared user-data directory.
async function openTab(child, profile, targetId) {
    const portFile = join(profile, "DevToolsActivePort");
    const url = await wait("fresh Chrome target", async () => {
        if (child.exitCode !== null) throw Error("Chrome exited before CDP was ready");
        if (!existsSync(portFile)) return;
        const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
        if (!port) return;
        const pages = await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(20000) }).then((r) => r.json());
        return pages.find((p) => p.type === "page" && p.url === "about:blank" && (!targetId || p.id === targetId))?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(url);
    const pending = new Map();
    const requests = [],
        errors = [];
    let counter = 0;
    socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data);
        const pair = pending.get(msg.id);
        if (pair) {
            clearTimeout(pair.timer);
            pending.delete(msg.id);
            if (msg.error) pair.reject(Error(msg.error.message));
            else pair.resolve(msg.result);
        }
        if (msg.method === "Network.requestWillBeSent") {
            const r = msg.params.request;
            const url = new URL(r.url);
            if (url.origin !== base || r.method !== "POST" || !url.pathname.startsWith("/api/agent/runs")) return;
            const body = r.postData ? JSON.parse(r.postData) : {};
            // Retain only the small contract fields needed for assertions.
            requests.push({
                path: url.pathname,
                prompt: body.prompt,
                scope: body.targetScope,
                branch: body.branchFrom,
                mode: body.permissionMode,
                key: body.idempotencyKey,
                action: body.action,
                productionKind: body.production?.kind,
                maxCredits: body.production?.maxCredits,
            });
        }
        if (msg.method === "Network.responseReceived") {
            const { url, status } = msg.params.response;
            if (url.startsWith(base + "/api/") && status >= 400) log("HTTP", status, new URL(url).pathname);
        }
        if (msg.method === "Runtime.exceptionThrown") {
            const detail = msg.params.exceptionDetails;
            errors.push(detail.exception?.className || detail.text);
        }
    };
    socket.onclose = () => {
        for (const pair of pending.values()) {
            clearTimeout(pair.timer);
            pair.reject(Error("Chrome disconnected"));
        }
        pending.clear();
    };
    await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(Error("Could not open fresh Chrome target"));
    });
    function call(method, params = {}) {
        return new Promise((resolve, reject) => {
            if (socket.readyState !== WebSocket.OPEN) return reject(Error("Chrome disconnected"));
            const id = ++counter;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(Error("CDP timeout " + method));
            }, 60000);
            pending.set(id, { resolve, reject, timer });
            socket.send(JSON.stringify({ id, method, params }));
        });
    }
    async function read(fn, ...args) {
        const expression = "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")";
        const value = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
        return value.result?.value;
    }
    async function key(key, code, n, modifiers = 0) {
        const args = { key, code, modifiers, windowsVirtualKeyCode: n };
        await call("Input.dispatchKeyEvent", { ...args, type: "rawKeyDown" });
        await call("Input.dispatchKeyEvent", { ...args, type: "keyUp" });
    }
    function pointer(type, x, y, drag = false, modifiers = 0) {
        return call("Input.dispatchMouseEvent", { type, x, y, modifiers, button: drag || type !== "mouseMoved" ? "left" : "none", buttons: drag ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
    }
    async function point(selector, label = "") {
        return read(
            (s, l) => {
                const item = [...document.querySelectorAll(s)].find((n) => n.getClientRects().length && !n.disabled && (!l || n.textContent.trim() === l));
                if (!item) return;
                item.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
                const r = item.getBoundingClientRect(),
                    x = r.left + r.width / 2,
                    y = r.top + r.height / 2;
                return item.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
            },
            selector,
            label,
        );
    }
    async function click(selector, label = "") {
        const { x, y } = await wait(
            selector + " " + label,
            async () => {
                const item = await point(selector, label);
                if (!item) return;
                await pointer("mouseMoved", item.x, item.y);
                await sleep(160);
                const next = await point(selector, label);
                if (next && Math.abs(next.x - item.x) < 1 && Math.abs(next.y - item.y) < 1) return next;
            },
            45000,
        );
        await pointer("mousePressed", x, y, true);
        await pointer("mouseReleased", x, y);
    }
    const text = (s = "body") => read((sel) => document.querySelector(sel)?.innerText || "", s);
    const has = (s) => read((sel) => [...document.querySelectorAll(sel)].some((item) => item.getClientRects().length > 0), s);
    async function submit(prompt) {
        await click(composer);
        await wait("composer focus", () => read((selector) => document.activeElement?.matches(selector), composer), 4000);
        await call("Input.insertText", { text: prompt });
        await wait(
            "prompt ready",
            () =>
                read(
                    (selector, p) => {
                        const e = document.querySelector(selector);
                        return (e?.value ?? e?.textContent ?? "").trim() === p && !document.querySelector(".agent-composer-send")?.disabled;
                    },
                    composer,
                    prompt,
                ),
            30000,
        );
        await key("Enter", "Enter", 13);
        return wait("Agent message accepted", () => requests.find((r) => r.prompt === prompt), 50000);
    }
    const viewport = () =>
        read(() => {
            const layer = document.querySelector("[data-canvas-world-layer]");
            const inner = document.querySelector("[data-canvas-world-raster-layer]");
            const a = document.querySelector('[data-node-id="qa-outside"]').getBoundingClientRect();
            const v = document.querySelector("[data-canvas-viewport]").getBoundingClientRect();
            return { layer: getComputedStyle(layer).transform, inner: getComputedStyle(inner).transform, outside: [a.x - v.x, a.y - v.y, a.width, a.height].map((n) => Math.round(n)) };
        });
    async function selectRegion(margin = 0) {
        // Canvas tool defaults to box selection. Use current DOM positions, not
        // assumed CSS pixels, so the same input works after a viewport restore.
        const box = await read((margin) => {
            const node = (id) => document.querySelector('[data-node-id="' + id + '"]').getBoundingClientRect();
            const a = node("qa-a"),
                b = node("qa-b");
            const x = Math.min(a.left, b.left) - 28 - margin,
                y = Math.min(a.top, b.top) - 45 - margin;
            const start = document.elementFromPoint(x, y);
            if (!start?.closest("[data-canvas-viewport]") || start.closest("[data-node-id],button,[data-canvas-no-zoom]")) return;
            return { x, y, endX: Math.max(a.right, b.right) + 22 + margin, endY: Math.max(a.bottom, b.bottom) + 18 + margin };
        }, margin);
        assert(box, "Missing empty space for a real drag around both nodes");
        await pointer("mouseMoved", box.x, box.y);
        await pointer("mousePressed", box.x, box.y, true);
        for (let i = 1; i <= 8; i++) await pointer("mouseMoved", box.x + ((box.endX - box.x) * i) / 8, box.y + ((box.endY - box.y) * i) / 8, true);
        await pointer("mouseReleased", box.endX, box.endY);
        await wait("selection tools", () => has(targetButton), 20000);
    }
    async function selectNodes() {
        // The multi-selection toolbar overlaps the former drag origin. Find
        // the actual interactive surface after each layout/selection change.
        async function choose(id, count, mod = 0) {
            const hit = () =>
                read((id) => {
                    const avoid = 'input,textarea,select,button,a[href],[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-canvas-no-drag],[data-canvas-wheel-scroll],[data-canvas-no-zoom],[data-canvas-node-toolbar]';
                    const node = (id) => document.querySelector('[data-node-id="' + id + '"] .canvas-node-shell').getBoundingClientRect();
                    const canvas = document.querySelector("[data-canvas-viewport]");
                    const r = id ? node(id) : canvas.getBoundingClientRect();
                    const xs = id ? [0.3, 0.6, 0.85, 0.1, 0.03, 0.97] : [0.35, 0.25, 0.45, 0.55, 0.65];
                    const ys = id ? [0.25, 0.08, 0.92, 0.7, 0.45, 0.02, 0.98] : [0.4, 0.26, 0.55, 0.7];
                    for (const dx of xs)
                        for (const dy of ys) {
                            const x = Math.round(r.x + r.width * dx),
                                y = Math.round(r.y + r.height * dy);
                            const el = document.elementFromPoint(x, y);
                            if (!el?.closest("[data-canvas-viewport]") || el.closest(avoid) || el.closest("[data-resize-corner]") || (!id && el !== canvas)) continue;
                            const nodeID = el.closest("[data-node-id]")?.dataset.nodeId ?? "";
                            if (nodeID !== id || (id && !el.closest(".canvas-node-shell"))) continue;
                            return { x, y, nodeID, tag: el.tagName, part: el.classList.item(0) };
                        }
                }, id);
            const { x, y } = await wait(
                "node hit " + id,
                async () => {
                    const first = await hit();
                    if (!first) return;
                    await pointer("mouseMoved", first.x, first.y, false, mod);
                    await sleep(140);
                    const second = await hit();
                    if (second && second.x === first.x && second.y === first.y) {
                        log("Canvas pointer", second);
                        return second;
                    }
                },
                12000,
            );
            await pointer("mousePressed", x, y, true, mod);
            await pointer("mouseReleased", x, y, false, mod);
            await wait("direct selection count " + count, async () => (count === 0 ? !(await has(targetButton)) : (await text()).includes("已选 " + count + " 个节点")), 12000);
        }
        await choose("", 0);
        await choose("qa-a", 1);
        await choose("qa-b", 2, 8);
    }
    async function stop() {
        if (socket.readyState === WebSocket.OPEN) {
            await call("Browser.close").catch(() => {});
            socket.close();
        }
    }
    return { call, read, click, key, text, has, submit, viewport, selectRegion, selectNodes, requests, errors, stop };
}

async function exercise(page) {
    const { read, call, key, click, text, has, requests, submit, viewport, selectRegion } = page;
    const getRun = (id) =>
        read(async (id) => {
            const response = await fetch("/api/agent/runs/" + encodeURIComponent(id), { credentials: "include", cache: "no-store" });
            if (!response.ok) throw Error("Readback returned HTTP " + response.status);
            const body = await response.json();
            if (body.code !== 0 || !body.data?.run) throw Error("Run readback failed");
            const { status, revision, events, delivery } = body.data.run;
            // A newly admitted turn has no journal until the first actual event.
            return { status, revision, events: (events ?? []).map((e) => e.type), delivery: delivery?.status };
        }, id);
    await call("Runtime.enable");
    await call("Page.enable");
    await call("Network.enable", { maxPostDataSize: 65536 });
    await call("Emulation.setDeviceMetricsOverride", { width: 2460, height: 1710, deviceScaleFactor: 1, mobile: false });
    await call("Page.navigate", { url: base + "/api/qa/session?device=a" });
    await wait("production canvas route", () => read(() => location.pathname === "/canvas/agent-d-qa" && ["qa-a", "qa-b", "qa-outside"].every((id) => document.querySelector('[data-node-id="' + id + '"]')?.getClientRects().length)), 240000);
    if (!(await has(composer))) await key("j", "KeyJ", 74, 2);
    await wait("assistant", () => has(composer), 90000);
    await wait("initial conversation", async () => !(await text()).includes("正在同步此画布"), 30000);
    await selectRegion();
    await click(scopeButton);
    await wait("two-node analysis lock", async () => /已锁定 2 个节点.*仅分析.*框选区域/.test(await text()), 30000);
    await click("button", "解除范围");
    await click(targetButton);
    await wait("two-node edit lock", async () => /已锁定 2 个节点.*限定修改.*框选区域/.test(await text()), 30000);
    const before = await viewport();
    const start = await counts();
    const first = await submit(ask);
    assert.equal(first.path, "/api/agent/runs");
    assert.equal(first.mode, "request_approval");
    assert.equal(first.scope.kind, "region");
    assert.equal(first.scope.mode, "edit");
    assert.deepEqual([...first.scope.nodeIds].sort(), ["qa-a", "qa-b"]);
    assert(first.scope.canvasRevision >= start.canvasRevision);
    assert(first.scope.rect.width > 0 && first.scope.rect.height > 0);
    log("Region and edit contract", first.scope.nodeIds);
    await wait("approval", () => has(".canvas-agent-approval-approve"), 210000);
    const pending = await counts();
    assert.deepEqual(pending.titles, initial);
    assert.equal(pending.approvals, 0);
    assert.deepEqual([...pending.targetScope.nodeIds].sort(), ["qa-a", "qa-b"]);
    const card = await text(".canvas-agent-approval-card");
    assert.match(card, /验收甲/);
    assert.match(card, /验收乙/);
    assert(!card.includes("禁止越界"));
    const after = pending.sseAfter || [];
    assert(
        after.some((cursor, i) => i > 0 && cursor > after[0] && pending.sseLastId[i] === String(cursor)),
        "Interrupted SSE did not resume from its actual cursor",
    );
    log("Preview, untouched source and SSE resume", after);
    await click(".canvas-agent-approval-approve");
    await wait("verified canvas delivery", async () => (await has('[data-delivery-status="verified"]')) && (await text()).includes("已核对目标文本"), 210000);
    await wait("real canvas readback", () => read(() => document.querySelector('[data-node-id="qa-a"]')?.innerText.includes("验收甲") && document.querySelector('[data-node-id="qa-b"]')?.innerText.includes("验收乙")), 45000);
    const done = await counts();
    assert.equal(done.runIds.length, 1);
    assert.deepEqual(done.titles, expected);
    assert(done.canvasRevision > pending.canvasRevision);
    assert.equal(done.modelCalls, 3);
    assert.equal(done.approvals, 1);
    assert.equal(done.orders, 3);
    assert.equal(done.charged, 300000);
    assert.equal(done.running, 0);
    const original = await getRun(done.runIds[0]);
    assert.equal(original.status, "completed");
    assert.equal(original.delivery, "verified");
    assert.deepEqual(await viewport(), before, "Viewport moved on approval or writeback");
    await click(budget + " summary");
    const money = await text(budget);
    assert.match(money, /已结算\s*0\.3/);
    assert.match(money, /已预留/);
    assert.match(money, /待核对/);
    assert.match(money, /432\s*Token/);
    log("Delivery and billing verified", done.modelCalls, done.charged);
    await click(budget + " summary");
    await wait("budget closed", () => read((sel) => !document.querySelector(sel)?.open, budget), 4000);
    await click('[data-recovery-action="recheck"]');
    const rechecked = await wait("recheck receipt", () => requests.find((r) => r.action === "recheck"), 12000);
    assert(rechecked.key);
    await wait("recheck completed", () => read(() => !!document.querySelector('[aria-label="交付核验"] p[role="status"]') && !document.querySelector('[data-recovery-action="recheck"]')?.disabled), 60000);
    const kept = await counts();
    const checked = await getRun(done.runIds[0]);
    assert.equal(checked.events.filter((name) => name === "recovery_result").length, 1);
    assert(checked.revision > original.revision);
    for (const k of ["orders", "charged", "modelCalls", "canvasRevision"]) assert.equal(kept[k], done[k], "Read-only verification changed " + k);
    assert.deepEqual(kept.titles, expected);
    log("Read-only recheck preserved all orders, revision", original.revision, "→", checked.revision);
    await click(".agent-message-action", "从此处分支");
    await wait(
        "shared canvas branch draft",
        async () => {
            const visible = await text();
            assert(!visible.includes("这轮答复已变化"), "Branch source still uses the pre-recheck revision");
            return visible.includes("与原会话共用画布");
        },
        45000,
    );
    const branch = await submit(follow);
    assert.equal(branch.path, "/api/agent/runs");
    assert.equal(branch.branch.runId, done.runIds[0]);
    assert.equal(branch.branch.revision, checked.revision);
    assert(!branch.scope);
    assert(branch.key && branch.key !== first.key);
    await wait("independent branch answer", async () => (await text()).includes("隔离会话已收到"), 160000);
    const branched = await counts();
    assert.equal(branched.runIds.length, 2);
    assert.equal(branched.approvals, 1);
    assert.equal(branched.orders, done.orders + 1);
    assert.deepEqual(branched.titles, expected);
    assert((await text()).includes("与原会话共用画布"), "Missing shared-canvas reminder after branch creation");
    log("Independent branch and shared-canvas notice verified");
    await page.selectNodes();
    await click(targetButton);
    await wait("new edit lock", async () => /已锁定 2 个节点.*限定修改/.test(await text()), 25000);
    assert(!(await text()).includes("框选区域"), "Shift selection incorrectly retained the previous rectangle");
    const forbidden = await submit(outside);
    assert.equal(forbidden.path, "/api/agent/runs/" + branched.runIds[1] + "/messages");
    assert.equal(forbidden.scope.kind, "nodes");
    assert.deepEqual([...forbidden.scope.nodeIds].sort(), ["qa-a", "qa-b"]);
    const terminal = await wait(
        "out-of-scope rejection",
        async () => {
            const latest = await counts();
            if (latest.runIds.length !== 3) return;
            if (latest.running) return;
            const run = await getRun(latest.runIds[2]);
            assert.notEqual(run.status, "waiting_approval", "A rejected operation must not get a confirm button");
            if (["completed", "failed", "waiting_user"].includes(run.status)) {
                assert(run.events.includes("run_failed") || run.events.includes("tool_failed"), "Missing a durable denial for the out-of-scope mutation");
                assert(!run.events.includes("canvas_updated"));
                assert.notEqual(run.delivery, "verified", "A rejected mutation was marked delivered");
                return latest;
            }
        },
        200000,
    );
    assert(terminal.modelCalls >= branched.modelCalls + 2);
    assert.equal(terminal.approvals, 1);
    assert.equal(terminal.orders, terminal.modelCalls);
    assert.deepEqual(terminal.titles, expected);
    assert.deepEqual(await viewport(), before, "Out-of-scope guard moved viewport");
    for (const prompt of [ask, follow, outside]) assert.equal(requests.filter((item) => item.prompt === prompt).length, 1);
    assert.equal(requests.filter((item) => item.path.endsWith("/decision")).length, 1);
    assert.equal(requests.filter((item) => item.action === "recheck").length, 1);
    assert.deepEqual(page.errors, []);
    log("PASS real canvas scoped edit, SSE, approval, recheck, branch and boundary guard", JSON.stringify({ runs: terminal.runIds.length, orders: terminal.orders, modelCalls: terminal.modelCalls }));
}

export { base, composer, targetButton, wait, counts, log };

export async function runAgentBrowser(scenario) {
    const clean = await counts();
    assert.equal(clean.runIds.length, 0, "Use a fresh disposable Go test instance");
    assert.equal(clean.orders, 0);
    assert.equal(clean.modelCalls, 0);
    assert.deepEqual(clean.titles, initial);
    rules();
    mkdirSync(scratch, { recursive: true });
    assert(!lstatSync(scratch).isSymbolicLink());
    const profile = mkdtempSync(join(scratch, "agent-case-"));
    const chrome = spawn(
        browser,
        [
            "--headless=new",
            "--disable-gpu",
            "--disable-notifications",
            "--disable-crash-reporter",
            "--remote-debugging-port=0",
            "--user-data-dir=" + profile,
            "--no-first-run",
            "--lang=zh-CN",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-sync",
            "--no-proxy-server",
            "--disable-extensions",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            "--disable-component-update",
            "--window-size=1680,1030",
            "about:blank",
        ],
        { windowsHide: true, stdio: "ignore" },
    );
    const started = Date.now();
    let page;
    try {
        await once(chrome, "spawn");
        page = await openTab(chrome, profile);
        await scenario(page, async () => {
            const { targetId } = await page.call("Target.createTarget", { url: "about:blank" });
            return openTab(chrome, profile, targetId);
        });
        log("elapsedMs", Date.now() - started);
    } catch (error) {
        log("QA failure", error.message);
        if (page)
            log(
                "QA diagnosis",
                await page
                    .read(() => ({ path: location.pathname, visible: document.body.innerText.slice(-650), fields: [...document.querySelectorAll('[aria-label*="助手"],[aria-label*="Agent"],[aria-label*="选区"]')].map((e) => e.ariaLabel).slice(-15) }))
                    .catch(() => undefined),
                page.errors.slice(0, 6),
            );
        throw error;
    } finally {
        const stopped = () => chrome.exitCode !== null || chrome.signalCode !== null || !chrome.pid;
        if (page) await page.stop();
        if (!stopped()) await Promise.race([once(chrome, "exit"), sleep(6000, undefined, { ref: false })]);
        if (!stopped()) {
            if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(chrome.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15000 });
            else chrome.kill("SIGKILL");
            await wait("Chrome exit", stopped, 30000);
        }
        rules();
        if (dirname(realpathSync(profile)) === realpathSync(scratch) && !lstatSync(profile).isSymbolicLink()) rmSync(profile, { recursive: true, maxRetries: 4, retryDelay: 250 });
    }
}

if (import.meta.main) await runAgentBrowser(exercise);
