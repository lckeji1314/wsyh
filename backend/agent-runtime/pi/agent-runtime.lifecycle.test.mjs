import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAgentServer } from "../../../yingce-agent/server.mjs";
import { RunDirectories } from "../../../yingce-agent/run-directories.mjs";
import { SessionAdmission } from "../../../yingce-agent/session-admission.mjs";

const token = "test-".repeat(8);
const runtime = fileURLToPath(new URL("./agent-runtime.mjs", import.meta.url));

async function until(check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("condition did not become true");
}

async function startService(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "agent-lifecycle-test-"));
  const service = await createAgentServer({ token, runtimePath: runtime, tempRoot: join(directory, "runs"), maxSessions: 1, maxQueue: 1, waitTimeout: 100, bodyTimeout: 100, killGrace: 50, ...options });
  await new Promise(resolve => service.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${service.server.address().port}`;
  t.after(async () => {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { ...service, url, directory };
}

test("real runtime directories are reclaimed after normal exit, HTTP cancellation, and SIGKILL", async t => {
  for (const mode of ["normal", "cancel", "kill"]) {
    await t.test(mode, async t => {
      const service = await startService(t);
      let entered = false;
      const bridge = createServer(async (request, response) => {
        for await (const chunk of request) {}
        response.setHeader("content-type", "application/json");
        if (request.url === "/model") {
          entered = true;
          if (mode !== "normal") return;
          response.end(JSON.stringify({ text: "completed" }));
        } else {
          response.end("{}");
        }
      });
      await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
      t.after(async () => { bridge.closeAllConnections(); await new Promise(resolve => bridge.close(resolve)); });
      const controller = new AbortController();
      const response = await fetch(`${service.url}/v1/runs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ bridgeURL: `http://127.0.0.1:${bridge.address().port}`, bridgeToken: "local-test", prompt: "test", systemPrompt: "test", tools: [], model: { id: "test-model", contextWindow: 8192, maxTokens: 1024 } }),
      });
      const result = response.text().catch(error => error);
      await until(() => entered);
      if (mode === "cancel") controller.abort();
      if (mode === "kill") {
        const [name] = await readdir(service.directories.root);
        const owner = JSON.parse(await readFile(join(service.directories.root, name, ".yingce-run.json"), "utf8"));
        process.kill(owner.childPID, "SIGKILL");
      }
      const output = await result;
      if (mode === "normal") assert.match(output, /"settled"/);
      if (mode === "kill") assert.match(output, /runtime_error/);
      await until(async () => service.gate.active === 0 && (await readdir(service.directories.root)).length === 0);
    });
  }
});

test("cancelled runtime ignoring SIGTERM is killed and its directory is reclaimed", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-stubborn-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fake = join(directory, "runtime.mjs");
  await writeFile(fake, `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
process.on("SIGTERM", () => {});
process.stdin.resume();
writeFileSync(join(process.env.YINGCE_AGENT_RUN_DIR, "ready"), "ready");
process.stdout.write('{"event":"ready"}\\n');
process.stdout.write("x".repeat(8 * 1024 * 1024));
setInterval(() => {}, 1000);
`);
  const service = await startService(t, { runtimePath: fake });
  const controller = new AbortController();
  const response = await fetch(`${service.url}/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}", signal: controller.signal });
  // Keep the client unread so cancellation must also unwind stdout backpressure.
  const reader = response.body.getReader();
  await until(async () => {
    const [name] = await readdir(service.directories.root);
    return name && readFile(join(service.directories.root, name, "ready")).then(() => true, () => false);
  });
  controller.abort();
  await reader.cancel().catch(() => {});
  await until(async () => service.gate.active === 0 && (await readdir(service.directories.root)).length === 0);
});

function incompleteRequest(url) {
  let resolveResponse;
  const response = new Promise(resolve => { resolveResponse = resolve; });
  const request = httpRequest(`${url}/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-length": "100" } }, res => {
    res.resume();
    res.once("end", () => resolveResponse(res.statusCode));
  });
  request.on("error", () => resolveResponse(499));
  request.flushHeaders();
  return { request, response };
}

test("HTTP admission bounds the queue before reading bodies and expires slow reads", async t => {
  const service = await startService(t, { bodyTimeout: 1000, waitTimeout: 80 });
  const release = await service.gate.acquire(new AbortController().signal);
  const queued = incompleteRequest(service.url);
  t.after(() => queued.request.destroy());
  await until(() => service.gate.waiters.length === 1);
  const denied = incompleteRequest(service.url);
  t.after(() => denied.request.destroy());
  assert.equal(await denied.response, 429, "queue-full response must not wait for a body");
  assert.equal(await queued.response, 503, "queue deadline must not wait for a body");
  release();
  assert.equal(service.gate.waiters.length, 0);
  const slow = incompleteRequest(service.url);
  t.after(() => slow.request.destroy());
  assert.equal(await slow.response, 408);
  await until(() => service.gate.active === 0);
});

test("queue cancellation and limit reductions do not leak permits", async () => {
  const gate = new SessionAdmission({ limit: 2, maxQueue: 2, waitTimeout: 1000 });
  const first = await gate.acquire(new AbortController().signal);
  const second = await gate.acquire(new AbortController().signal);
  gate.setLimit(1);
  const controller = new AbortController();
  const cancelled = gate.acquire(controller.signal);
  controller.abort();
  await assert.rejects(cancelled, error => error.status === 499);
  const waiting = gate.acquire(new AbortController().signal);
  first();
  assert.equal(gate.active, 1);
  assert.equal(gate.waiters.length, 1);
  second();
  const last = await waiting;
  assert.equal(gate.active, 1);
  last();
  last();
  assert.equal(gate.active, 0);
  gate.close();
});

test("deployment session cap bounds stored administrator limits", async t => {
  const service = await startService(t, { maxSessions: 30, sessionCap: 2 });
  assert.equal(service.gate.limit, 2);
  const response = await fetch(`${service.url}/v1/limit`, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ maxSessions: 30 }),
  });
  assert.equal(response.status, 200);
  const applied = await response.json();
  assert.equal(applied.requestedLimit, 30);
  assert.equal(applied.limit, 2);
  assert.equal(applied.sessionCap, 2);
  const health = await (await fetch(`${service.url}/healthz`)).json();
  assert.equal(health.limit, 2);
  assert.equal(health.sessionCap, 2);
});

test("offline SDK verifier distinguishes missing, incomplete and invalid builds without accepting requests", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-sdk-verify-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const file of ["agent-bootstrap.mjs", "agent-runtime.mjs", "package.json", "package-lock.json"]) {
    await copyFile(new URL(file, import.meta.url), join(directory, file));
  }
  const verify = async (cwd, expected) => {
    const child = spawn(process.execPath, ["./agent-bootstrap.mjs", "--verify-sdk-bundle"], {
      cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30000,
      env: { PATH: process.env.PATH, PI_OFFLINE: "1", YINGCE_AGENT_SDK_BUNDLE: "0" },
    });
    let result = "";
    child.stdout.setEncoding("utf8").on("data", data => { result += data; });
    child.stderr.resume();
    const [code] = await once(child, "close");
    assert.equal(code, expected === "ready" ? 0 : 1);
    assert.deepEqual(JSON.parse(result), { sdkBundleState: expected });
  };
  await verify(directory, "missing");
  await writeFile(join(directory, "agent-sdk.bundle.json"), "{}");
  await verify(directory, "incomplete");
  await writeFile(join(directory, "agent-sdk.bundle.mjs"), "export const test = true;");
  await writeFile(join(directory, "agent-sdk.NOTICE.txt"), "incorrect digest");
  await verify(directory, "invalid");
  if (process.env.WSYH_EXPECT_AGENT_BUNDLE === "1") await verify(fileURLToPath(new URL(".", import.meta.url)), "ready");
});

test("service reports only verified SDK state and rejects invalid prewarm targets", async t => {
  const service = await startService(t, { prewarm: true, warmTarget: "3", adaptive: false, useBundle: true });
  const health = await (await fetch(service.url + "/healthz")).json();
  assert.equal(health.sdkBundleState, "unknown");
  assert.equal(health.warmTarget, 0);
  assert.equal(health.adaptiveAdmission, false);
  assert.equal(health.warmReady, 0);
  assert.equal(health.warmAssigned, 0);
  assert.ok(!JSON.stringify(health).includes(service.directory));
  const disabled = await startService(t, { prewarm: true, warmTarget: "0", useBundle: false });
  assert.equal(disabled.pool.inspect().sdkBundleState, "disabled");
  assert.equal(disabled.pool.inspect().warmTarget, 0);
});

test("orphan sweeper removes only expired owned directories and preserves active runs and symlinks", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-sweep-test-"));
  const manager = await new RunDirectories({ root: join(directory, "runs"), orphanTTL: 100 }).initialize();
  t.after(async () => { manager.close(); await rm(directory, { recursive: true, force: true }); });
  const active = await manager.create();
  const owner = { version: 1, parentPID: process.pid, childPID: 0, createdAt: Date.now() - 1000 };
  const mark = (path, value = owner) => writeFile(join(path, ".yingce-run.json"), JSON.stringify(value), { mode: 0o600 });
  await mark(active.path);
  for (const name of ["run-orphan", "run-live", "run-unknown", "run-linkedmarker"]) await mkdir(join(manager.root, name), { mode: 0o700 });
  await mark(join(manager.root, "run-orphan"));
  await mark(join(manager.root, "run-live"), { ...owner, childPID: process.pid });
  const outside = join(directory, "outside");
  await mkdir(outside, { mode: 0o700 });
  await mark(outside);
  await symlink(outside, join(manager.root, "run-symlink"), process.platform === "win32" ? "junction" : "dir");
  const markerLink = join(manager.root, "run-linkedmarker", ".yingce-run.json");
  if (process.platform === "win32") await symlink(outside, markerLink, "junction");
  else await symlink(join(outside, ".yingce-run.json"), markerLink);
  await manager.sweep();
  const remaining = await readdir(manager.root);
  assert.ok(!remaining.includes("run-orphan"));
  for (const name of ["run-live", "run-unknown", "run-symlink", "run-linkedmarker"]) assert.ok(remaining.includes(name), name);
  await readFile(join(outside, ".yingce-run.json"));
  await readFile(join(active.path, ".yingce-run.json"));
  await active.cleanup();
});

test("runtime refuses missing or symlinked parent-owned directories", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-directory-contract-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const linked = join(directory, "linked");
  await symlink(directory, linked, process.platform === "win32" ? "junction" : "dir");
  for (const runDir of [undefined, linked]) {
    const child = spawn(process.execPath, [runtime], {
      env: { PATH: process.env.PATH, NODE_ENV: "production", PI_OFFLINE: "1", HOME: directory, ...(runDir ? { YINGCE_AGENT_RUN_DIR: runDir } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.resume();
    const exited = new Promise(resolve => child.once("close", resolve));
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.stdin.end(JSON.stringify({ bridgeURL: "http://127.0.0.1:1", bridgeToken: "test", model: { id: "test" }, prompt: "test", runDir: directory }));
    const code = await exited;
    clearTimeout(timeout);
    assert.equal(code, 1);
    assert.match(output, /temporary directory/);
  }
});

test("authenticated child slots are non-queueing and follow the service limit", async t => {
  const service = await startService(t, { maxSessions: 2, waitTimeout: 2000 });
  const url = service.url + "/v1/session-slot";
  const headers = { authorization: "Bearer " + token };
  const denied = await fetch(url, { method: "POST" });
  assert.equal(denied.status, 401);
  await denied.body.cancel();
  const malformed = await fetch(url, { method: "POST", headers, body: "{}" });
  assert.equal(malformed.status, 400);
  await malformed.body.cancel();
  assert.equal(service.gate.active, 0);
  const parent = await service.gate.acquire(new AbortController().signal);
  t.after(parent);
  const slot = new AbortController();
  t.after(() => slot.abort());
  const granted = await fetch(url, { method: "POST", headers, signal: slot.signal });
  assert.equal(granted.status, 200);
  assert.equal(granted.headers.get("x-yingce-session-slot"), "1");
  assert.equal(service.gate.active, 2);
  const busy = await fetch(url, { method: "POST", headers });
  assert.equal(busy.status, 429);
  await busy.body.cancel();
  assert.equal(service.gate.waiters.length, 0);
  service.gate.setLimit(1);
  slot.abort();
  await until(() => service.gate.active === 1);
  assert.equal(service.gate.tryReserve(), null);
  parent();
  const lease = await fetch(url, { method: "POST", headers });
  assert.equal(lease.status, 200);
  const waitingRoot = service.gate.acquire(new AbortController().signal);
  assert.equal(service.gate.waiters.length, 1);
  await lease.body.cancel();
  const rootRelease = await waitingRoot;
  assert.equal(service.gate.active, 1);
  rootRelease();
  assert.equal(service.gate.active, 0);
  assert.deepEqual(await readdir(service.directories.root), []);
});

test("competing accounts rotate, preserve FIFO, and bound recovery preference", async () => {
  const gate = new SessionAdmission({ limit: 1, maxQueue: 9, waitTimeout: 5000 });
  const signal = new AbortController().signal;
  const first = await gate.acquire(signal, { principal: "a" });
  const order = [];
  const requests = ["a1", "a2", "b1", "b2", "c1", "c2"].map(async name => {
    const release = await gate.acquire(signal, { principal: name[0] });
    order.push(name);
    release();
  });
  assert.equal(gate.tryReserve(), null);
  first();
  await Promise.all(requests);
  assert.deepEqual(order, ["b1", "c1", "a1", "b2", "c2", "a2"]);
  const release = await gate.acquire(signal);
  const served = [];
  const arrivals = ["ordinary", "r1", "r2", "r3"].map(async principal => {
    const done = await gate.acquire(signal, { principal, recovery: principal.startsWith("r") });
    served.push(principal);
    done();
  });
  release();
  await Promise.all(arrivals);
  assert.deepEqual(served, ["r1", "r2", "ordinary", "r3"]);
  assert.equal(gate.served.size, 0);
  assert.equal(gate.running.size, 0);
  const occupied = await gate.acquire(signal);
  const aged = [];
  const rest = ["waiting", "restoring"].map(async principal => {
    const done = await gate.acquire(signal, { principal, recovery: principal === "restoring" });
    aged.push(principal);
    done();
  });
  gate.waiters[0].agedAt = Date.now() - 1;
  occupied();
  await Promise.all(rest);
  assert.deepEqual(aged, ["waiting", "restoring"]);
  gate.setLimit(2);
  const a = await gate.acquire(signal, { principal: "busy" });
  const b = await gate.acquire(signal, { principal: "busy" });
  const balanced = [];
  const contenders = ["busy", "idle"].map(async principal => {
    const done = await gate.acquire(signal, { principal, recovery: principal === "busy" });
    balanced.push(principal);
    done();
  });
  a();
  await Promise.all(contenders);
  b();
  assert.deepEqual(balanced, ["idle", "busy"]);
  await assert.rejects(gate.acquire(signal, { deadline: Date.now() - 1 }), e => e.status === 503 && e.reason === "queue_timeout");
  assert.equal(gate.active, 0);
});

test("authenticated queue deadline expires before body consumption and adaptive admission drains", async t => {
  let high = false;
  const { gate, pool, url } = await startService(t, { maxSessions: 3, adaptive: true, samplePressure: () => high });
  const headers = { authorization: "Bearer " + token, "x-yingce-agent-principal": "c".repeat(64) };
  const past = await fetch(url + "/v1/runs", { method: "POST", headers: { ...headers, "x-yingce-agent-queue-deadline": String(Date.now() - 5) }, body: "not JSON" });
  assert.equal(past.status, 503);
  assert.equal((await past.json()).reason, "queue_timeout");
  const malformed = await fetch(url + "/v1/runs", { method: "POST", headers: { ...headers, "x-yingce-agent-principal": "raw-user" }, body: "{}" });
  assert.equal(malformed.status, 400);
  await malformed.text();
  const leases = [gate.tryReserve(), gate.tryReserve(), gate.tryReserve()];
  high = true;
  await pool.sampleOnce();
  await pool.sampleOnce();
  assert.equal(gate.effectiveLimit, 2);
  assert.equal(gate.active, 3);
  for (const release of leases) release();
  high = false;
  for (let i = 0; i < 3; i++) await pool.sampleOnce();
  assert.equal(gate.effectiveLimit, 3);
  assert.equal(gate.active, 0);
});

test("one-shot warm children are user-free until binding, unique and reclaimed after pressure or shutdown", async t => {
  const temp = await mkdtemp(join(tmpdir(), "agent-warm-test-"));
  const fixture = join(temp, "runtime.mjs");
  await writeFile(fixture, `
import { readFileSync } from "node:fs";
import { join } from "node:path";
const path = process.env.YINGCE_AGENT_RUN_DIR;
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
if (process.env.YINGCE_AGENT_PREWARM !== "1") process.exit(2);
send({event:"ready",version:1,pid:process.pid});
const body = JSON.parse(readFileSync(0, "utf8"));
const marker = JSON.parse(readFileSync(join(path, ".yingce-run.json"), "utf8"));
send({event:"settled", pid:process.pid, owner:marker.childPID, path, body, leaked:Boolean(process.env.YINGCE_AGENT_TOKEN)});
`);
  let high = false;
  const service = await startService(t, { runtimePath: fixture, prewarm: true, warmTarget: 2, samplePressure: () => high, waitTimeout: 60000 });
  t.after(() => rm(temp, { recursive: true, force: true }));
  const { pool, gate, url, directories } = service;
  const run = async user => {
    await until(() => pool.inspect().warmReady === 1);
    assert.equal(pool.children.size, 1, "prewarmed children must share the same process cap");
    assert.equal(gate.active, 0);
    const response = await fetch(url + "/v1/runs", {
      method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ user }),
    });
    assert.equal(response.headers.get("x-yingce-agent-warm"), "1");
    assert.ok(Number(response.headers.get("x-yingce-agent-queue-ms")) >= 0);
    const result = await response.json();
    assert.equal(result.event, "settled");
    assert.equal(result.owner, result.pid);
    assert.equal(result.body.user, user);
    assert.equal(result.leaked, false);
    assert.ok(!(await readdir(directories.root)).some(name => result.path === join(directories.root, name)));
    return result;
  };
  const first = await run("alpha");
  const second = await run("beta");
  assert.notEqual(first.pid, second.pid);
  assert.notEqual(first.path, second.path);
  assert.equal(pool.inspect().warmAssigned, 2);
  await until(() => pool.inspect().warmReady === 1);
  high = true;
  await pool.sampleOnce();
  await until(() => pool.children.size === 0);
  assert.deepEqual(await readdir(directories.root), []);
  high = false;
  await pool.sampleOnce();
  await until(() => pool.inspect().warmReady === 1);
  await service.close();
  assert.deepEqual(await readdir(directories.root), []);
});

test("real warm SDK consumes exactly one authorized input and reclaims the code cache", async t => {
  const requests = [];
  const bridge = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (request.url === "/model") requests.push(body.messages);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/model" ? { text: "完成" } : { ok: true }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  t.after(async () => { bridge.closeAllConnections(); await new Promise(resolve => bridge.close(resolve)); });
  const s = await startService(t, { prewarm: true, metrics: true, compileCache: true, samplePressure: () => false, waitTimeout: 60000 });
  await until(() => s.pool.inspect().warmReady === 1, 120000);
  assert.equal(requests.length, 0);
  const [spare] = s.pool.idle();
  assert.deepEqual(await readdir(spare.directory.path), [".yingce-run.json"]);
  const response = await fetch(s.url + "/v1/runs", {
    method: "POST", headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ bridgeURL: "http://127.0.0.1:" + bridge.address().port, bridgeToken: "test", prompt: "中文任务", systemPrompt: "test", tools: [], model: { id: "test-model", contextWindow: 8192, maxTokens: 1024 } }),
  });
  const events = (await response.text()).trim().split("\n").map(JSON.parse);
  assert.equal(response.headers.get("x-yingce-agent-warm"), "1");
  for (const name of ["x-yingce-agent-spawn-ms", "x-yingce-agent-directory-ms"]) {
    assert.match(response.headers.get(name), /^\d+\.\d+$/);
  }
  assert.ok(events.every(e => e.event !== "ready"));
  assert.equal(events.at(-1).event, "settled");
  const status = await (await fetch(s.url + "/healthz")).json();
  assert.equal(status.sdkBundleState, events.at(-1).sdkBundleState);
  assert.equal(status.sdkBundleState, s.pool.useBundle ? (events.at(-1).metrics.bundled ? "ready" : "missing") : "disabled");
  assert.equal(events.at(-1).metrics.pid, spare.child.pid);
  assert.equal(events.at(-1).metrics.compileCache, true);
  assert.ok(events.at(-1).metrics.cacheFlushMs >= 0);
  if (s.pool.useBundle) {
    const artifact = await readFile(new URL("./agent-sdk.bundle.json", import.meta.url)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    assert.equal(events.at(-1).metrics.bundled, Boolean(artifact));
  }
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests), /中文任务/);
  assert.ok((await readdir(s.pool.cache.path)).some(name => name !== ".yingce-run.json"));
  await s.close();
  assert.deepEqual(await readdir(s.directories.root), []);
});

test("a stalled spare shares the queue deadline and cannot take any input before readiness", async t => {
  const temp = await mkdtemp(join(tmpdir(), "agent-boot-failure-"));
  const runtimePath = join(temp, "runtime.mjs");
  await writeFile(runtimePath, `
import { appendFileSync } from "node:fs";
const warm = process.env.YINGCE_AGENT_PREWARM === "1";
process.stdin.on("data", () => appendFileSync(new URL("./inputs", import.meta.url), warm ? "warm" : "cold"));
if (!warm) process.stdin.on("end", () => process.stdout.write('{"event":"settled"}\\n'));
`);
  const s = await startService(t, { runtimePath, prewarm: true, samplePressure: () => false, waitTimeout: 8000 });
  assert.equal(s.pool.startupTimeout, 4000);
  t.after(() => rm(temp, { recursive: true, force: true }));
  await until(() => s.pool.inspect().warmStarting === 1);
  assert.equal(s.gate.tryReserve(), null);
  const headers = { authorization: "Bearer " + token };
  const expired = await fetch(s.url + "/v1/runs", {
    method: "POST", headers: { ...headers, "x-yingce-agent-queue-deadline": String(Date.now() + 100) }, body: "{}",
  });
  assert.equal(expired.status, 503);
  assert.equal((await expired.json()).reason, "queue_timeout");
  await assert.rejects(readFile(join(temp, "inputs")), error => error.code === "ENOENT");
  const response = await fetch(s.url + "/v1/runs", { method: "POST", headers, body: "{}" });
  assert.equal(response.headers.get("x-yingce-agent-warm"), "0");
  assert.equal((await response.json()).event, "settled");
  assert.equal(await readFile(join(temp, "inputs"), "utf8"), "cold");
  assert.equal(s.pool.inspect().warmAssigned, 0);
  await until(() => s.gate.active === 0 && s.gate.waiters.length === 0 && s.pool.children.size === 0);
});

test("a bound warm child dying after receipt never replays input on a replacement", async t => {
  const temp = await mkdtemp(join(tmpdir(), "agent-bound-failure-"));
  const runtimePath = join(temp, "runtime.mjs");
  await writeFile(runtimePath, `
import { appendFileSync } from "node:fs";
if (process.env.YINGCE_AGENT_PREWARM === "1") {
  process.stdout.write(JSON.stringify({event:"ready",version:1,pid:process.pid}) + "\\n");
}
for await (const chunk of process.stdin) {}
appendFileSync(new URL("./calls", import.meta.url), "1");
process.exit(17);
`);
  const s = await startService(t, { runtimePath, prewarm: true, samplePressure: () => false, waitTimeout: 60000 });
  // On Windows the idle replacement's cwd pins the fixture directory.
  // Register this after the server teardown, even on assertion failures.
  t.after(() => rm(temp, { recursive: true, force: true }));
  await until(() => s.pool.inspect().warmReady === 1);
  const response = await fetch(s.url + "/v1/runs", { method: "POST", headers: { authorization: "Bearer " + token }, body: "{}" });
  assert.equal(response.headers.get("x-yingce-agent-warm"), "1");
  const interrupted = await response.json();
  assert.equal(interrupted.event, "runtime_error");
  assert.equal(interrupted.reason, "runtime_interrupted");
  await until(() => s.pool.inspect().warmReady === 1 && s.gate.active === 0);
  assert.equal(await readFile(join(temp, "calls"), "utf8"), "1");
  assert.equal(s.pool.inspect().warmAssigned, 1);
  await s.close();
});

test("killed standalone owner releases a bound Pi child and a restart reaps only its orphan", async t => {
  const base = await mkdtemp(join(tmpdir(), "agent-killed-parent-"));
  const root = join(base, "runs");
  t.after(() => rm(base, { recursive: true, force: true }));
  const serviceURL = new URL("../../../yingce-agent/server.mjs", import.meta.url).href;
  const boot = `
    import { createAgentServer } from ${JSON.stringify(serviceURL)};
    const s = await createAgentServer({
      token: ${JSON.stringify(token)}, tempRoot: ${JSON.stringify(root)}, runtimePath: ${JSON.stringify(runtime)},
      maxSessions: 1, prewarm: true, samplePressure: () => false,
    });
    s.server.listen(0, "127.0.0.1", () => console.log(s.server.address().port));
  `;
  const owner = spawn(process.execPath, ["--input-type=module", "-e", boot], {
    cwd: base, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
    env: {
      PATH: process.env.PATH, HOME: base, TMPDIR: base, PI_OFFLINE: "1",
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, USERPROFILE: base, TEMP: base, TMP: base } : {}),
    },
  });
  const closed = once(owner, "exit");
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await closed;
  });
  let port = "";
  owner.stdout.on("data", chunk => { port += chunk; });
  await until(() => /^\d+\r?\n$/.test(port) || owner.exitCode !== null, 45000);
  assert.match(port, /^\d+\r?\n$/);
  const address = "http://127.0.0.1:" + port.trim();
  await until(async () => (await (await fetch(address + "/healthz")).json()).warmReady === 1, 120000);
  let started = 0;
  let disconnected = false;
  const bridge = createServer(async (req, res) => {
    for await (const chunk of req) {}
    if (req.url === "/model") {
      started++;
      res.once("close", () => { disconnected = true; });
      return; // keep the child blocked in a real callback past the parent's death
    }
    res.end('{"ok":true}');
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  t.after(async () => { bridge.closeAllConnections(); await new Promise(resolve => bridge.close(resolve)); });
  const response = await fetch(address + "/v1/runs", {
    method: "POST", headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ bridgeURL: "http://127.0.0.1:" + bridge.address().port, bridgeToken: "test", prompt: "test", systemPrompt: "test", tools: [], model: { id: "test-model" } }),
  });
  const output = response.text().catch(() => "");
  await until(() => started === 1, 30000);
  const entries = await readdir(root);
  assert.equal(entries.length, 1);
  const marker = JSON.parse(await readFile(join(root, entries[0], ".yingce-run.json"), "utf8"));
  assert.equal(marker.parentPID, owner.pid);
  assert.ok(marker.childPID > 0);
  owner.kill("SIGKILL");
  await closed;
  await until(() => disconnected, 10000);
  assert.doesNotMatch(await output, /"settled"/);
  assert.equal(started, 1);
  const manager = await new RunDirectories({ root, orphanTTL: 1 }).initialize();
  t.after(() => manager.close());
  await until(async () => { await manager.sweep(); return (await readdir(root)).length === 0; });
});
