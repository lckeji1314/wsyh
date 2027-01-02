/**
 * Node >=22.19 + Chrome. Only run against TestAgentBrowserAcceptance's
 * disposable performance fixture, through the real web app's local proxy:
 * WSYH_AGENT_QA_WEB=http://127.0.0.1:<port> node scripts/agent-performance-e2e.mjs
 *
 * The fixture owns the local model, test account and orders. No response
 * substitution or app-store mutation. Cold means the first Agent turn on an
 * already loaded canvas. Durations use separate browser and server origins.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const web = process.env.WSYH_AGENT_QA_WEB;
assert.match(web ?? "", /^http:\/\/127\.0\.0\.1:\d{1,5}$/, "Set the loopback URL of the local Agent QA web application");
const tree = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = tree.endsWith("wsyh-p2-chrome") ? resolve(tree, "../../..") : tree;
const scratch = join(root, ".local", "tmp", "wsyh-p2-chrome");
const exe = process.env.CHROME_BIN || (process.platform === "win32" ? join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe") : "google-chrome");
const editor = '[aria-label="Agent 输入"]';
const round = (n) => Math.round(n * 100) / 100;
function rules() {
    for (const path of [root, join(root, ".local"), join(root, ".local", "tmp"), scratch]) {
        for (const name of ["AGENTS.md", "AGENTS.override.md"]) if (fs.existsSync(join(path, name))) fs.readFileSync(join(path, name), "utf8");
    }
}

async function qa(path) {
    const res = await fetch(web + "/api/qa/" + path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20000) });
    assert.equal(res.status, 200, "Missing local QA endpoint");
    const data = await res.json();
    assert.equal(data.fixture, "agent-d-qa", "This is not the controlled fixture");
    return data;
}
async function wait(label, test, timeout = 90000) {
    const end = Date.now() + timeout;
    do {
        const ok = await test();
        if (ok) return ok;
        await delay(125);
    } while (Date.now() < end);
    throw Error("Timed out waiting for " + label);
}

// Chrome emits timestamps on network chunks. Decode UTF-8 across chunks and
// wait for a complete nonempty assistant SSE frame, never a header or tool.
function streamReader(sample) {
    let buffer = "",
        answer = "";
    const decoder = new TextDecoder();
    return (chunk, timestamp) => {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > 1024 * 1024) throw Error("Unexpected oversized local event");
        let blank;
        while ((blank = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, blank.index);
            buffer = buffer.slice(blank.index + blank[0].length);
            const event = /^event:\s*([^\r\n]+)/m.exec(frame)?.[1];
            if (event !== "agent_event" && event !== "run_snapshot") continue;
            const raw = frame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart())
                .join("\n");
            const data = JSON.parse(raw);
            const kind = event === "run_snapshot" ? event : data.type;
            sample.frames++;
            if (event === "agent_event") {
                if (data.runId !== sample.runId) throw Error("Mismatched SSE run");
                if (data.seq <= sample.lastSeq) continue;
                sample.lastSeq = data.seq;
                sample.events++;
            } else if (data.id !== sample.runId) throw Error("Mismatched SSE snapshot");
            if (kind === "run_completed") sample.network.runCompleted ??= timestamp;
            if (kind === "run_snapshot" && ["completed", "failed", "cancelled", "rejected"].includes(data.status) && !data.cleanupPending) {
                sample.terminal = data.status;
                sample.network.terminalSnapshot ??= timestamp;
            }
            if (kind === "assistant_delta") answer += data.payload?.text || "";
            else if (kind === "assistant_message" || kind === "assistant_snapshot") answer = data.payload?.text || "";
            else if (kind === "run_snapshot" && data.activeMessage?.text) answer = data.activeMessage.text;
            else continue;
            const text = answer.trim();
            if (!text || !sample.expected.startsWith(text)) continue;
            if (!sample.firstType) {
                sample.firstType = kind;
                sample.network.sseFirstText = timestamp;
                sample.streaming = text !== sample.expected;
            }
            if (text === sample.expected) sample.network.sseFullText ??= timestamp;
        }
    };
}

// Use the original CDP chunk times even if the first bytes arrived before
// streamResourceContent was armed. Ambiguous timestamps remain unknown.
function monitor(call) {
    const streams = new Map();
    let current;
    const failures = [];
    function arm(sample, requestId) {
        const read = streamReader(sample);
        const prior = [];
        const queue = [];
        let ready = false;
        streams.set(requestId, (p) => {
            if (!p.data) {
                if (!ready && p.dataLength) prior.push([p.dataLength, p.timestamp]);
                return;
            }
            if (!ready) queue.push(p);
            else read(Buffer.from(p.data, "base64"), p.timestamp);
        });
        call("Network.streamResourceContent", { requestId })
            .then(({ bufferedData }) => {
                const bytes = Buffer.from(bufferedData, "base64");
                let pos = 0;
                for (const [size, time] of prior) {
                    if (pos + size > bytes.length) break;
                    read(bytes.subarray(pos, pos + size), time);
                    pos += size;
                }
                if (pos < bytes.length) read(bytes.subarray(pos), null);
                for (const p of queue) read(Buffer.from(p.data, "base64"), p.timestamp);
                ready = true;
            })
            .catch(() => failures.push("Could not read original Chrome event stream"));
    }
    function track(method, p) {
        if (!current) return;
        const sample = current;
        if (method === "Network.requestWillBeSent") {
            const url = new URL(p.request.url);
            if (url.origin !== web) return;
            if (p.request.method === "POST" && /^\/api\/agent\/runs(?:\/[^/]+\/messages)?$/.test(url.pathname)) {
                sample.posts++;
                sample.postId = p.requestId;
                sample.network.postSent = p.timestamp;
                sample.continuation = url.pathname.endsWith("/messages");
            }
            const id = /^\/api\/agent\/runs\/([^/]+)\/events$/.exec(url.pathname)?.[1];
            if (id && sample.postId) {
                if (sample.runId && sample.runId !== id) throw Error("SSE changed run identity");
                sample.runId = id;
                sample.network.sseRequested ??= p.timestamp;
                sample.sseRequests++;
                sample.sseIds.add(p.requestId);
            }
        }
        if (method === "Network.responseReceived") {
            if (p.requestId === sample.postId) {
                if (p.response.status !== 200) throw Error("Run submission failed");
                sample.network.postResponse = p.timestamp;
            }
            if (sample.sseIds.has(p.requestId)) {
                if (p.response.status !== 200 || p.response.mimeType !== "text/event-stream") throw Error("SSE unavailable");
                sample.network.sseHeaders ??= p.timestamp;
                arm(sample, p.requestId);
            }
        }
        if (method === "Network.dataReceived") streams.get(p.requestId)?.(p);
        if (method === "Network.loadingFinished" && p.requestId === sample.postId) sample.network.postComplete = p.timestamp;
        if (method === "Runtime.exceptionThrown") throw Error("Uncaught application exception");
    }
    return {
        select(sample) {
            current = sample;
        },
        track(method, p) {
            try {
                track(method, p);
            } catch (e) {
                failures.push(e.message);
            }
        },
        check() {
            if (failures.length) throw Error(failures[0]);
        },
    };
}

async function connect(child, profile) {
    const url = await wait("Chrome DevTools", async () => {
        if (child.exitCode !== null) throw Error("Chrome exited");
        const file = join(profile, "DevToolsActivePort");
        if (!fs.existsSync(file)) return;
        const port = Number(fs.readFileSync(file, "utf8").split("\n")[0]);
        if (!port) return;
        const pages = await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
        return pages.find((p) => p.type === "page" && p.url === "about:blank")?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(url);
    const pending = new Map();
    let seq = 0;
    function call(method, params = {}) {
        return new Promise((resolve, reject) => {
            if (socket.readyState !== WebSocket.OPEN) return reject(Error("Chrome disconnected"));
            const id = ++seq;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(Error("CDP timeout " + method));
            }, 45000);
            pending.set(id, { resolve, reject, timer });
            socket.send(JSON.stringify({ id, method, params }));
        });
    }
    const network = monitor(call);
    socket.onmessage = ({ data }) => {
        const m = JSON.parse(data);
        if (!m.id) return network.track(m.method, m.params);
        const reply = pending.get(m.id);
        if (!reply) return;
        pending.delete(m.id);
        clearTimeout(reply.timer);
        if (m.error) reply.reject(Error(m.error.message));
        else reply.resolve(m.result);
    };
    socket.onclose = () => {
        for (const r of pending.values()) {
            clearTimeout(r.timer);
            r.reject(Error("Chrome closed"));
        }
        pending.clear();
    };
    await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(Error("Unable to connect to Chrome"));
    });
    async function read(fn, ...args) {
        const expression = "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")";
        const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (result.exceptionDetails) throw Error("Browser observation failed: " + result.exceptionDetails.text);
        return result.result.value;
    }
    async function key(key, code, n, modifiers = 0) {
        const args = { key, code, windowsVirtualKeyCode: n, modifiers };
        await call("Input.dispatchKeyEvent", { ...args, type: "rawKeyDown" });
        await call("Input.dispatchKeyEvent", { ...args, type: "keyUp" });
    }
    async function enter(prompt) {
        const { x, y } = await wait("available composer", () =>
            read((sel) => {
                const e = document.querySelector(sel);
                if (!e?.getClientRects().length || e.disabled || e.getAttribute("contenteditable") === "false") return;
                const r = e.getBoundingClientRect();
                const x = r.x + r.width / 2,
                    y = r.y + r.height / 2;
                if (e.contains(document.elementFromPoint(x, y))) return { x, y };
            }, editor),
        );
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
        await wait("input focus", () => read((sel) => document.activeElement?.matches(sel), editor), 5000);
        await call("Input.insertText", { text: prompt });
        await wait("send enabled", () =>
            read(
                (sel, value) => {
                    const e = document.querySelector(sel);
                    const btn = document.querySelector(".agent-composer-send");
                    return (e.value ?? e.textContent ?? "").trim() === value && btn && !btn.disabled;
                },
                editor,
                prompt,
            ),
        );
    }
    return {
        call,
        read,
        key,
        enter,
        network,
        async close() {
            await call("Browser.close").catch(() => {});
            socket.close();
        },
    };
}

// This recorder runs in the page. MutationObserver identifies the actual answer,
// not an optimistic user echo, spinner, tool receipt, queue event or reasoning.
// The two rAF samples are presentation opportunities, not GPU paint timestamps.
function observeAnswer(editor, expected) {
    window.__agentQA?.stop();
    const selector = '[data-agent-role="assistant"] .agent-answer-prose';
    const stamps = {};
    let frame = 0,
        firstKind;
    let visibleSamples = 0;
    const now = () => performance.now();
    function visible(row) {
        if (document.visibilityState !== "visible" || !row.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        const range = document.createRange();
        range.selectNodeContents(row);
        for (const rect of range.getClientRects()) {
            if (!rect.width || !rect.height) continue;
            const x = rect.x + Math.min(5, rect.width / 2),
                y = rect.y + rect.height / 2;
            if (row.contains(document.elementFromPoint(x, y))) return true;
        }
        return false;
    }
    function sample(raf = false) {
        if (stamps.submit === undefined) return;
        const time = now();
        const rows = [...document.querySelectorAll(selector)];
        const row = rows.findLast((node) => {
            const s = node.textContent.trim();
            return s.length > 0 && expected.startsWith(s);
        });
        if (!row) return;
        stamps.textInserted ??= time;
        if (!frame && stamps.frame2 === undefined)
            frame = requestAnimationFrame(() => {
                frame = 0;
                sample(true);
            });
        if (!visible(row)) {
            if (raf) visibleSamples = 0;
            return;
        }
        if (stamps.visibleDOM === undefined) {
            stamps.visibleDOM = now();
            firstKind = row.textContent.trim() === expected ? "full" : "partial";
        }
        if (raf) {
            visibleSamples++;
            if (visibleSamples === 1) stamps.frame1 = now();
            if (visibleSamples === 2) stamps.frame2 = now();
        }
        if (row.textContent.trim() === expected) {
            stamps.fullDOM ??= now();
            if (row.closest('[data-agent-role="assistant"]')?.querySelector(".agent-message-footer")) stamps.answerComplete ??= now();
        }
    }
    function keydown(e) {
        if (e.key === "Enter" && e.target.closest(editor) && !e.isComposing && e.isTrusted) stamps.submit ??= now();
    }
    const resources = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            if (stamps.submit === undefined || entry.startTime < stamps.submit) continue;
            if (!/^\/api\/agent\/runs(?:\/[^/]+\/messages)?$/.test(new URL(entry.name).pathname)) continue;
            if (entry.responseStatus === 200) {
                stamps.fetchStart ??= entry.fetchStart;
                stamps.requestStart ??= entry.requestStart;
                stamps.responseStart ??= entry.responseStart;
                stamps.responseEnd ??= entry.responseEnd;
            }
        }
    });
    resources.observe({ type: "resource", buffered: false });
    const observer = new MutationObserver(() => sample());
    observer.observe(document.querySelector(".canvas-agent-panel") || document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "style"] });
    window.addEventListener("keydown", keydown, true);
    window.__agentQA = {
        read() {
            const rows = [...document.querySelectorAll(selector)];
            return { stamps, firstKind, assistantRows: rows.length, answerCopies: rows.filter((r) => r.textContent.trim() === expected).length };
        },
        stop() {
            if (frame) cancelAnimationFrame(frame);
            observer.disconnect();
            resources.disconnect();
            window.removeEventListener("keydown", keydown, true);
        },
    };
}
function numeric(map) {
    return Object.fromEntries(Object.entries(map || {}).filter(([key, n]) => /^[a-zA-Z0-9_]+$/.test(key) && Number.isFinite(n)));
}
async function measure(page, origin, id, kind) {
    const { read, key, enter, network } = page;
    const prompt = kind === "chat" ? "QA-PERF-" + id : "QA-TOOL-" + id;
    const expected = "首段-" + id + "-完成";
    const sample = { expected, posts: 0, events: 0, frames: 0, lastSeq: 0, sseRequests: 0, sseIds: new Set(), network: {} };
    await enter(prompt);
    network.select(sample);
    await read(observeAnswer, editor, expected);
    await key("Enter", "Enter", 13);
    const start = Date.now();
    let nextReport = start + 20000;
    // Poll only for completion. The recorder and Chrome time every milestone.
    const result = await wait(
        "completed local turn " + id,
        async () => {
            network.check();
            if (sample.terminal && sample.terminal !== "completed") throw Error("Unexpected Agent state " + sample.terminal);
            if (Date.now() >= nextReport) {
                const dom = await read(() => window.__agentQA.read());
                console.log("AGENT_QA_PROGRESS", JSON.stringify({ id, posts: sample.posts, events: sample.events, network: Object.keys(sample.network), page: Object.keys(dom.stamps), answerCopies: dom.answerCopies }));
                nextReport = Date.now() + 30000;
            }
            if (!sample.terminal) return;
            const dom = await read(() => window.__agentQA.read());
            if (dom.stamps.answerComplete && dom.stamps.frame2) return dom;
        },
        220000,
    );
    await read(() => window.__agentQA.stop());
    network.select(undefined);
    assert.equal(sample.posts, 1, "Expected exactly one turn submission");
    assert.equal(sample.continuation, id !== "001", "Expected subsequent turns in one conversation");
    assert.equal(result.answerCopies, 1, "Duplicate or missing visible answer");
    assert.equal(result.assistantRows, Number(id), "Assistant message count diverged");
    const ms = {},
        submit = result.stamps.submit;
    for (const [key, time] of Object.entries(result.stamps)) ms[key] = round(time - submit);
    for (const [key, time] of Object.entries(sample.network)) ms[key] = time === null ? null : round((time - origin) * 1000 - submit);
    for (const key of [
        "submit",
        "fetchStart",
        "requestStart",
        "responseStart",
        "responseEnd",
        "postSent",
        "postResponse",
        "postComplete",
        "sseRequested",
        "sseHeaders",
        "sseFirstText",
        "sseFullText",
        "runCompleted",
        "terminalSnapshot",
        "textInserted",
        "visibleDOM",
        "frame1",
        "frame2",
        "fullDOM",
        "answerComplete",
    ]) {
        assert(Number.isFinite(ms[key]) && ms[key] >= -2, "Missing or invalid browser timing: " + key + " " + JSON.stringify(ms));
    }
    assert(ms.visibleDOM <= ms.frame1 && ms.frame1 <= ms.frame2, "Invalid render order");
    assert(ms.sseFirstText <= ms.sseFullText, "Unexpected SSE order");
    // Report the browser sample before asking the fixture to aggregate SQL
    // and billing receipts. A server-side reporting error must still fail.
    console.log("AGENT_QA_BROWSER", JSON.stringify({ id, browserMs: ms, firstType: sample.firstType, domPartial: result.firstKind === "partial" }));
    const server = await wait(
        "matching Go metrics",
        async () => {
            const samples = (await qa("perf")).samples || [];
            return samples.find((s) => s.id === id && s.runId === sample.runId);
        },
        30000,
    );
    assert.equal(server.kind, kind);
    assert.equal(server.modelCalls, kind === "chat" ? 1 : 2);
    const counts = await qa("counts");
    assert.equal(counts.runIds.length, Number(id));
    assert.equal(counts.modelCalls, counts.orders);
    assert.equal(counts.running, 0);
    const measurement = {
        id,
        kind,
        browserMs: ms,
        firstType: sample.firstType,
        ssePartial: sample.streaming,
        domPartial: result.firstKind === "partial",
        beforeTerminal: ms.visibleDOM < ms.terminalSnapshot,
        frames: sample.frames,
        events: sample.events,
        streams: sample.sseRequests,
        assistantRows: result.assistantRows,
        serverMs: numeric(server.timings),
        server: numeric({
            modelCalls: server.modelCalls,
            sqlCount: server.sqlCount,
            sqlMs: server.sqlMs,
            providerFirstMs: server.providerFirstMs,
            providerMs: server.providerMs,
            tokensIn: server.tokensIn,
            tokensOut: server.tokensOut,
            chargedMicrocredits: server.chargedMicrocredits,
        }),
        runtime: numeric(server.runtime),
    };
    console.log("AGENT_QA_SAMPLE", JSON.stringify(measurement));
    return measurement;
}
async function run(page) {
    const { call, read, key } = page;
    await call("Runtime.enable");
    await call("Page.enable");
    await call("Network.enable");
    await call("Performance.enable");
    await call("Emulation.setDeviceMetricsOverride", { width: 1680, height: 1030, deviceScaleFactor: 1, mobile: false });
    await call("Page.navigate", { url: web + "/api/qa/session?device=a" });
    await wait("canvas", () => read(() => location.pathname === "/canvas/agent-d-qa" && !!document.querySelector('[data-node-id="qa-a"]')), 240000);
    const opened = () => read((sel) => Boolean(document.querySelector(sel)?.getClientRects().length), editor);
    if (!(await opened())) await key("j", "KeyJ", 74, 2);
    await wait("assistant panel", opened);
    const origin = (await call("Performance.getMetrics")).metrics.find((metric) => metric.name === "NavigationStart")?.value;
    assert(Number.isFinite(origin), "Chrome navigation timing unavailable");
    const turns = [];
    for (const id of ["001", "002", "003", "004"]) turns.push(await measure(page, origin, id, id === "004" ? "tool" : "chat"));
    const final = await qa("counts");
    assert.equal(final.orders, 5);
    assert.equal(final.approvals, 0);
    assert.equal(final.modelCalls, 5);
    assert.equal(final.running, 0);
    console.log("AGENT_QA_COMPLETE", JSON.stringify({ turns: turns.length, orders: final.orders, modelCalls: final.modelCalls, charged: final.charged, partialDOM: turns.filter((s) => s.domPartial).length }));
}

const initial = await qa("counts");
assert.equal(initial.runIds.length, 0, "Start a fresh disposable fixture");
assert.equal(initial.orders, 0);
assert.equal(initial.modelCalls, 0);
assert.equal(((await qa("perf")).samples || []).length, 0);
rules();
fs.mkdirSync(scratch, { recursive: true });
assert(!fs.lstatSync(scratch).isSymbolicLink());
const profile = fs.mkdtempSync(join(scratch, "p2-case-"));
const chrome = spawn(
    exe,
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
        "about:blank",
    ],
    { windowsHide: true, stdio: "ignore" },
);
let page;
try {
    await once(chrome, "spawn");
    page = await connect(chrome, profile);
    await run(page);
} finally {
    const stopped = () => chrome.exitCode !== null || chrome.signalCode !== null || !chrome.pid;
    if (page) await page.close();
    if (!stopped()) await Promise.race([once(chrome, "exit"), delay(7000, undefined, { ref: false })]);
    if (!stopped()) {
        if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(chrome.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15000 });
        else chrome.kill("SIGKILL");
        await wait("browser stop", stopped, 30000);
    }
    rules();
    if (dirname(fs.realpathSync(profile)) === fs.realpathSync(scratch) && !fs.lstatSync(profile).isSymbolicLink()) fs.rmSync(profile, { recursive: true, maxRetries: 4, retryDelay: 250 });
}
