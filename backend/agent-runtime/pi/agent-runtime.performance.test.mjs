// Run with WSYH_PI_PERF=1 on an isolated copy. The full chat matrix uses
// WSYH_PI_SLOTS=1,2,4,8 and WSYH_PI_ARRIVALS=1,5,10,20. Each repeat sends
// one burst. firstAnswerMs ends at the first independently observed answer
// in the bridge snapshot. Browser paint, Go and upstream TTFT are separate.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { freemem, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const clock = () => performance.now();
const flag = name => process.env[name] === "1";
const lists = (key, values) => {
  const selected = (process.env[key] || values[0]).split(",");
  assert(selected.length && selected.every(x => values.includes(x)), "invalid " + key);
  return [...new Set(selected)];
};
const integer = (key, fallback, max) => {
  const value = Number(process.env[key] ?? fallback);
  assert(Number.isInteger(value) && value >= 0 && value <= max, "invalid " + key);
  return value;
};
const emit = (type, data) => console.log(JSON.stringify({ type, ...data }));
const digest = value => createHash("sha256").update(value).digest("hex");
const runtimePath = fileURLToPath(new URL("./agent-runtime.mjs", import.meta.url));
const listen = async server => {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
};
const fixedUsage = { input: 96, output: 8, totalTokens: 104 };
const pressureUsage = { input: 1000, output: 100, cacheRead: 5000, cacheWrite: 1000, totalTokens: 7100 };
const model = { id: "qa-local", contextWindow: 128000, maxTokens: 2048 };

function seedHistory(turns) {
  if (!turns) return "";
  const timestamp = new Date(0).toISOString();
  const entries = [{ type: "session", version: 3, id: randomUUID(), timestamp, cwd: "." }];
  let parentId = null;
  for (let i = 0; i < turns; i++) {
    for (const message of [
      { role: "user", content: [{ type: "text", text: "第" + i + "轮的参考要求 🎬".repeat(6) }], timestamp: i * 2 },
      { role: "assistant", content: [{ type: "text", text: "第" + i + "轮已记录" }], timestamp: i * 2 + 1,
        provider: "yingce", api: "openai-completions", model: model.id, stopReason: "stop",
        usage: { ...fixedUsage, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } },
    ]) {
      const id = entries.length.toString(16).padStart(8, "0");
      entries.push({ type: "message", id, parentId, timestamp, message });
      parentId = id;
    }
  }
  return entries.map(entry => JSON.stringify(entry)).join("\n") + "\n";
}

function createRun(kind, bridgeURL) {
  const key = randomUUID();
  const credential = randomUUID();
  const history = seedHistory(Number(kind.match(/\d+$/)?.[0]));
  const compact = kind === "compaction";
  const tools = kind === "tool" || compact ? [{ name: "read_selected", description: "Read a local synthetic record",
    executionMode: "sequential", parameters: { type: "object", properties: {} } }] : [];
  const revision = history ? 1 : 0;
  const features = flag("YINGCE_AGENT_SNAPSHOT_DELTA") ? { snapshotDelta: true, snapshotRevision: revision } : {};
  const request = { bridgeURL, bridgeToken: credential, sessionJSONL: history, features,
    userId: key, runId: key, prompt: "检查本轮数据 " + key, systemPrompt: "只读取本次请求的隔离样本。", tools,
    model: compact ? { ...model, contextWindow: 8192, maxTokens: 1024 } : model,
    compaction: compact ? { enabled: true, reserveTokens: 2048, keepRecentTokens: 512 } : undefined };
  return {
    key, credential, kind, request: JSON.stringify(request), calls: 0, tools: 0, compactions: 0,
    modelMs: 0, snapshotBytes: 0, simulatedTokens: 0, modelBytes: 0,
    session: history, revision, answer: "已核验 " + key, controller: new AbortController(),
  };
}

async function serviceCallback(req, res, runs, modelDelay) {
  const auth = req.headers.authorization;
  const run = auth?.startsWith("Bearer ") && runs.get(auth);
  if (!run) { res.writeHead(401).end(); return; }
  let data = "";
  req.setEncoding("utf8");
  for await (const part of req) data += part;
  const body = JSON.parse(data);
  let reply = {};
  if (req.url === "/model") {
    run.firstModel ??= clock();
    run.calls++;
    run.modelBytes += Buffer.byteLength(data);
    const sentinels = data.match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi) || [];
    assert(data.includes(run.key) && sentinels.every(key => key === run.key || !runs.has(key)), "wrong user context");
    assert(!data.includes(run.credential), "bridge credential in model context");
    if (run.kind === "cancel") {
      run.cancelAt = clock();
      run.controller.abort();
      return;
    }
    const wait = clock();
    await delay(modelDelay);
    run.modelMs += clock() - wait;
    if (body.purpose === "compaction") {
      assert.equal(run.kind, "compaction");
      run.compactions++;
      reply = { text: "保留本轮决策 " + run.key, usage: fixedUsage };
    } else if (["tool", "compaction"].includes(run.kind) && run.calls === 1) {
      reply = { modelTaskId: "step-1", toolCalls: [{ id: "read", name: "read_selected", arguments: {} }],
        usage: run.kind === "compaction" ? pressureUsage : fixedUsage };
    } else {
      reply = { text: run.answer, usage: fixedUsage };
    }
    run.simulatedTokens += reply.usage.totalTokens;
  } else if (req.url === "/tool") {
    assert(["tool", "compaction"].includes(run.kind));
    assert.equal(body.name, "read_selected");
    run.toolAt = clock();
    run.tools++;
    reply = { content: "本地回执 " + run.key + (run.kind === "compaction" ? " READABLE_SOURCE".repeat(500) : "") };
  } else if (req.url === "/event") {
    if (body.type === "session_snapshot" || body.type === "session_snapshot_delta") {
      run.snapshotBytes += Buffer.byteLength(data);
      if (body.type === "session_snapshot_delta") {
        assert.equal(body.baseRevision, run.revision);
        assert.equal(body.baseBytes, Buffer.byteLength(run.session));
        assert.equal(body.baseHash, digest(run.session));
        run.session += body.append;
      } else {
        assert(body.sessionJSONL.startsWith(run.session), "snapshot prefix changed");
        run.session = body.sessionJSONL;
      }
      reply = { ok: true, revision: ++run.revision };
      if (run.session.includes(run.answer)) run.firstAnswer ??= clock();
      if (run.toolAt && run.session.includes("本地回执 " + run.key)) run.receiptAt ??= clock();
    }
  } else {
    throw new Error("Unexpected bridge endpoint");
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
}

// Observe the unmodified baseline as well as optimized services. acquire is
// synchronous up to enqueue; associate each call with the incoming request.
function observeGate(service, runs) {
  const acquire = service.gate.acquire.bind(service.gate);
  let run;
  service.server.prependListener("request", req => {
    run = runs.get(req.headers["x-perf-id"]);
  });
  service.gate.acquire = (...args) => {
    const current = run;
    const at = clock();
    const measurement = () => { if (current) current.queueMs = clock() - at; };
    const result = acquire(...args);
    result.then(measurement, measurement);
    return result;
  };
}

async function requestRun(url, token, run) {
  const headers = { authorization: "Bearer " + token, "content-type": "application/json",
    "x-perf-id": run.key, "x-yingce-agent-principal": digest(run.key) };
  const start = clock();
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(240000)]);
  try {
    const reply = await fetch(url + "/v1/runs", { method: "POST", body: run.request, headers, signal });
    const headersMs = clock() - start;
    const text = await reply.text();
    if (reply.status === 429 || reply.status === 503) {
      assert.equal(run.calls, 0, "queue rejection reached the model");
      const { reason, error } = JSON.parse(text);
      if (reply.status === 503 && reason === "under_pressure") {
        return { status: "rejected", reason, queueMs: run.queueMs, totalMs: clock() - start };
      }
      const full = reply.status === 429;
      if (reason) assert.equal(reason, full ? "queue_full" : "queue_timeout");
      else assert.equal(error, full ? "Agent queue is full" : "Agent queue wait timed out");
      return { status: reply.status === 429 ? "rejected" : "timeout", queueMs: run.queueMs, totalMs: clock() - start };
    }
    assert.equal(reply.status, 200);
    const events = text.trim().split("\n").map(line => JSON.parse(line));
    const settled = events.find(event => event.event === "settled");
    assert(settled && !events.some(event => event.event === "runtime_error"), "runtime did not settle");
    assert(run.firstAnswer && run.firstModel, "missing independently observed response");
    assert.equal(run.tools, Number(["tool", "compaction"].includes(run.kind)));
    assert.equal(run.compactions, Number(run.kind === "compaction"));
    assert.equal(run.calls, 1 + run.tools + run.compactions);
    if (run.tools) assert(run.receiptAt, "missing saved tool receipt");
    if (run.compactions) {
      const entries = run.session.trim().split("\n").map(line => JSON.parse(line));
      assert(entries.some(entry => entry.type === "compaction" && entry.summary.includes(run.key)), "missing summary");
    }
    if (settled.metrics) {
      assert.equal(settled.metrics.snapshotWireBytes, run.snapshotBytes);
      assert.equal(settled.metrics.modelCalls, run.calls);
      assert.equal(settled.metrics.toolCalls, run.tools);
    }
    if (flag("YINGCE_AGENT_SDK_BUNDLE")) {
      assert.equal(settled.metrics?.bundled, true, "enable metrics and build the bundle before measuring it");
    }
    const totalMs = clock() - start;
    const numberHeader = name => reply.headers.has(name) ? Number(reply.headers.get(name)) : undefined;
    const queueMs = numberHeader("x-yingce-agent-queue-ms") ?? run.queueMs;
    assert(Number.isFinite(queueMs));
    return { status: "ok", queueMs, headersMs,
      directoryMs: numberHeader("x-yingce-agent-directory-ms"), spawnMs: numberHeader("x-yingce-agent-spawn-ms"),
      firstModelMs: run.firstModel - start, toolReceiptMs: run.tools ? run.receiptAt - run.toolAt : undefined,
      firstAnswerMs: run.firstAnswer - start, localUpstreamMs: run.modelMs, totalMs,
      platformMs: totalMs - queueMs - run.modelMs, warm: reply.headers.get("x-yingce-agent-warm") === "1",
      requestBytes: Buffer.byteLength(run.request), simulatedTokens: run.simulatedTokens,
      modelBytes: run.modelBytes, snapshotBytes: run.snapshotBytes, metrics: settled.metrics };
  } catch (error) {
    if (run.cancelAt && run.controller.signal.aborted) return { status: "cancelled", queueMs: run.queueMs, totalMs: clock() - start };
    throw error;
  }
}

async function awaitCondition(fn, timeoutMs, pollMs = 20) {
  const end = clock() + timeoutMs;
  do {
    if (await fn()) return true;
    await delay(pollMs);
  } while (clock() < end);
  return false;
}

function summary(samples) {
  const result = {};
  for (const field of ["queueMs", "firstModelMs", "firstAnswerMs", "localUpstreamMs", "platformMs", "totalMs", "toolReceiptMs"]) {
    const values = samples.filter(x => x.status === "ok").map(x => x[field]).filter(Number.isFinite).sort((x, y) => x - y);
    const n = values.length;
    if (!n) continue;
    const get = p => values[Math.ceil(p * n) - 1];
    // Require ten effective observations in the upper tail.
    result[field] = { n, p50: get(.5), p95: n >= 200 ? get(.95) : null, p99: n >= 1000 ? get(.99) : null, max: get(1) };
  }
  return result;
}

async function measure(slots, arrivals, kind, repeat, modelDelay) {
  const { createAgentServer } = await import("../../../yingce-agent/server.mjs");
  const runs = new Map();
  const failures = [];
  const bridge = createServer((req, res) => {
    serviceCallback(req, res, runs, modelDelay).catch(error => {
      failures.push(error);
      res.writeHead(500).end();
    });
  });
  const bridgeURL = await listen(bridge);
  const token = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "pi-perf-"));
  let service;
  try {
    const startup = clock();
    service = await createAgentServer({ token, runtimePath, tempRoot: join(dir, "runs"), maxSessions: slots,
      sessionCap: slots, maxQueue: 64, waitTimeout: 60000, memoryMB: 512 });
    const url = await listen(service.server);
    observeGate(service, runs);
    const health = async () => (await fetch(url + "/healthz")).json();
    const target = flag("YINGCE_AGENT_PREWARM") ? Math.min(slots, integer("YINGCE_AGENT_PREWARM_TARGET", 1, 2)) : 0;
    // Pressure can legally suppress prewarming. Record the miss and run the
    // same request through ordinary admission instead of changing the cap.
    const readyWaitMs = integer("WSYH_PI_READY_WAIT_MS", 30000, 120000);
    async function waitForPrewarm() {
      if (!target || !readyWaitMs) return;
      const ready = await awaitCondition(async () => (await health()).warmReady >= target, readyWaitMs, 150);
      if (!ready) {
        const h = await health();
        emit("prewarm-miss", { slots, arrivals, readyWaitMs, underPressure: h.underPressure, ready: h.warmReady,
          starting: h.warmStarting, freeMiB: Math.floor(freemem() / 1048576) });
      }
    }
    await waitForPrewarm();
    const preparedMs = clock() - startup;
    const samples = [];
    let pendingMs = 0;
    let totalBurstMs = 0;
    for (let i = 0; i < repeat; i++) {
      const refillStart = clock();
      if (i > 0 && flag("WSYH_PI_WAIT_READY")) await waitForPrewarm();
      const refillMs = clock() - refillStart;
      pendingMs += refillMs;
      const pids = new Set();
      const input = Array.from({ length: arrivals }, () => createRun(kind, bridgeURL));
      input.forEach(run => {
        runs.set(run.key, run);
        runs.set("Bearer " + run.credential, run);
      });
      let peakActive = 0, peakQueue = 0, peakChildren = 0;
      const sample = () => {
        peakActive = Math.max(peakActive, service.gate.active);
        peakQueue = Math.max(peakQueue, service.gate.waiters.length);
        peakChildren = Math.max(peakChildren, service.pool?.children.size ?? 0);
      };
      const interval = setInterval(sample, 50);
      const start = clock();
      const cpu = process.cpuUsage();
      let rows, released;
      try {
        rows = await Promise.allSettled(input.map(run => requestRun(url, token, run)));
        released = await awaitCondition(() => service.gate.active === 0 && !service.gate.waiters.length, 10000);
      } finally {
        clearInterval(interval);
      }
      const durationMs = clock() - start;
      totalBurstMs += durationMs;
      const serverCPU = process.cpuUsage(cpu);
      assert(released, "active work remained after completion");
      if (failures.length) throw new AggregateError(failures, "model fixture failed");
      for (const row of rows) {
        if (row.status === "rejected") throw row.reason;
        const pid = row.value.metrics?.pid;
        if (pid) {
          assert(!pids.has(pid), "a process handled multiple users");
          pids.add(pid);
        }
        samples.push(row.value);
      }
      assert(peakActive <= slots);
      assert(peakChildren <= slots);
      emit("burst", { slots, arrivals, kind, iteration: i, preparedMs, refillMs, durationMs, peakActive, peakQueue,
        peakChildren: peakChildren || undefined, serverCPU, parentRSS: process.memoryUsage().rss,
        freeMiB: Math.floor(freemem() / 1048576),
        modelCalls: input.reduce((n, run) => n + run.calls, 0),
        cancellationMs: kind === "cancel" && input.every(run => run.cancelAt)
          ? clock() - Math.max(...input.map(run => run.cancelAt)) : undefined,
        rows: rows.map(row => row.value) });
      // Retain only the marker keys so later requests can still detect leakage.
      input.forEach(run => {
        runs.set(run.key, null);
        runs.delete("Bearer " + run.credential);
      });
    }
    await service.close();
    service = null;
    const left = (await readdir(join(dir, "runs"))).filter(name => /^(run|sdk-cache)-/.test(name));
    assert.deepEqual(left, [], "disposable directories were not reclaimed");
    const count = status => samples.filter(x => x.status === status).length;
    emit("summary", { slots, arrivals, kind, repeat, consumed: samples.length, remaining: left.length,
      accepted: count("ok"), rejected: count("rejected"), timeouts: count("timeout"), cancelled: count("cancelled"),
      underPressure: samples.filter(x => x.reason === "under_pressure").length,
      preparedMs, pendingMs, totalBurstMs, warmHits: samples.filter(x => x.warm).length,
      times: summary(samples), warm: summary(samples.filter(x => x.warm)), cold: summary(samples.filter(x => !x.warm)) });
  } finally {
    await service?.close();
    bridge.closeAllConnections();
    await new Promise(resolve => bridge.close(resolve));
    await rm(dir, { force: true, recursive: true });
  }
}

test("isolated Pi process, service admission and first answer snapshot", { skip: !flag("WSYH_PI_PERF") }, async () => {
  const slots = lists("WSYH_PI_SLOTS", ["1", "2", "4", "8"]).map(Number);
  const loads = lists("WSYH_PI_ARRIVALS", ["1", "5", "10", "20"]).map(Number);
  const cases = lists("WSYH_PI_CASES", ["chat", "tool", "history50", "history100", "history200", "compaction", "cancel"]);
  const repeat = integer("WSYH_PI_REPEATS", 1, 1000);
  assert(repeat > 0);
  const modelDelay = integer("WSYH_PI_DELAY_MS", 25, 2000);
  emit("environment", { node: process.version, platform: process.platform, modelDelay, slots, loads, cases,
    prewarm: flag("YINGCE_AGENT_PREWARM"), compileCache: flag("YINGCE_AGENT_COMPILE_CACHE"),
    bundleRequested: flag("YINGCE_AGENT_SDK_BUNDLE"), snapshotDelta: flag("YINGCE_AGENT_SNAPSHOT_DELTA"),
    adaptive: flag("YINGCE_AGENT_ADAPTIVE_ADMISSION"), modelRuntime: process.env.YINGCE_AGENT_MODEL_RUNTIME ?? "file" });
  for (const count of slots) for (const n of loads) for (const kind of cases) {
    await measure(count, n, kind, repeat, modelDelay);
  }
});
