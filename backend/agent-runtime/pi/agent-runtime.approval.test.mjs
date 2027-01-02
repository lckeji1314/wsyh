import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

async function runScenario(scenario, warm = false) {
  const directory = await mkdtemp(join(tmpdir(), "agent-approval-test-"));
  let modelCalls = 0;
  let toolCalls = 0;
  let sessionJSONL = "";
  let revision = 0;
  let deltas = 0;
  let summaryRequests = 0;
  if (process.platform === "win32") {
    await writeFile(join(directory, ".yingce-run.json"), JSON.stringify({ version: 1, parentPID: process.pid, childPID: 0 }), { flag: "wx" });
  }
  const modelMessages = [];
  const batch = scenario.startsWith("batch-");
  const ids = [];
  const batches = [];
  const precedingSnapshots = [];
  const eventsSeen = [];
  const rejections = [];
  const signatureScenario = scenario.startsWith("signature-");
  const signature = " opaque+/=\nGemini signature ";
  const server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    if (req.url === "/model") {
      modelCalls++;
      if (payload.toolSchemaId) {
        assert.equal(payload.toolSchemaId, "approval-v1");
        assert.deepEqual(payload.toolNames, ["generate_media"]);
        assert.equal(payload.tools, undefined);
        assert(!payload.messages.some(message => message.role === "system" && (message.toolsAdded || message.toolsRemoved)));
        summaryRequests++;
      }
      modelMessages.push(payload.messages);
      precedingSnapshots.push(sessionJSONL);
      if (scenario === "invalid-json") {
        res.end("not a valid bridge packet");
      } else if (scenario === "rejection") {
        res.end(JSON.stringify({ modelTaskId: "step-1", toolCalls: [
          { id: "missing", name: "unavailable", arguments: {} },
          { id: "invalid", name: "generate_media", arguments: { count: "bad" } },
          { id: "valid", name: "generate_media", arguments: { count: 1 } },
        ] }));
      } else if (batch) {
        batches.push(payload.tools.map(tool => tool.name));
        res.end(JSON.stringify({ modelTaskId: "step-1", toolCalls: ["first", "second", "third"].map(id => ({ id, name: "generate_media", arguments: {} })) }));
      } else if (signatureScenario) {
        const parallel = scenario === "signature-parallel";
        const count = parallel ? 1 : 2;
        if (modelCalls <= count) {
          const call = (id, signed) => ({ id, name: "generate_media", arguments: {}, ...(signed ? { thoughtSignature: signature + id } : {}) });
          res.end(JSON.stringify({ toolCalls: parallel
            ? [call("media-1", true), call("media-2", false)]
            : [call(`media-${modelCalls}`, true)] }));
        } else {
          res.end(JSON.stringify({ text: "done", reasoning: "complete raw reasoning", reasoningPassback: '{"wire":"chat-completion"}' }));
        }
      } else if (scenario === "model-pause") {
        res.end(JSON.stringify({ pause: true, reason: "awaiting_approval" }));
      } else if (scenario === "model-error") {
        res.statusCode = 422;
        res.end(JSON.stringify({ error: "invalid model request" }));
      } else if (scenario === "tool-pause") {
        res.end(JSON.stringify({ toolCalls: [{
          id: "media-1", name: "generate_media", arguments: {},
          thoughtSignature: " opaque+/=\nGemini signature ",
        }] }));
      } else {
        res.end(JSON.stringify({ text: "测试回复" }));
      }
    } else if (req.url === "/tool") {
      toolCalls++;
      ids.push([payload.callId, payload.modelTaskId, rejections.length]);
      if (batch) {
        const pause = payload.callId === scenario.slice(6);
        res.end(JSON.stringify(pause
          ? { pause: true, reason: "awaiting_approval", approvalId: "approval-1" }
          : { content: "Operation aborted", isError: true }));
        return;
      }
      res.end(JSON.stringify(signatureScenario ? { content: "{}" }
        : { pause: true, approvalId: "approval-1", content: "操作正在等待用户审批。" }));
    } else if (req.url === "/event") {
      eventsSeen.push(payload.type);
      if (payload.type === "tool_validation_failed") rejections.push(payload);
      if (payload.type === "session_snapshot") {
        sessionJSONL = payload.sessionJSONL;
        revision++;
      } else if (payload.type === "session_snapshot_delta") {
        assert.equal(warm, true);
        assert.equal(payload.baseRevision, revision);
        assert.equal(payload.baseBytes, Buffer.byteLength(sessionJSONL));
        assert.equal(payload.baseHash, createHash("sha256").update(sessionJSONL).digest("hex"));
        assert(!payload.sessionJSONL && payload.append.endsWith("\n"));
        sessionJSONL += payload.append;
        revision++;
        deltas++;
      }
      res.end(JSON.stringify({ ok: true, ...(warm ? { revision } : {}) }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const request = {
      bridgeURL: `http://127.0.0.1:${server.address().port}`,
      bridgeToken: "test",
      prompt: "生成一个镜头", systemPrompt: "你是测试 Agent。",
      model: { id: "test-model", contextWindow: 128000, maxTokens: 8192 },
      tools: [{ name: "generate_media", executionMode: "sequential", parameters: {
        type: "object", properties: {},
      } }],
    };
    if (scenario === "rejection") request.tools[0].parameters.properties = { count: { type: "integer" } };
    if (scenario === "host-tool") request.tools[0].name = "bash";
    if (warm) request.features = { snapshotDelta: true, snapshotRevision: 0, toolSchemaId: "approval-v1" };
    const child = spawn(process.execPath, [fileURLToPath(new URL(warm ? "./agent-bootstrap.mjs" : "./agent-runtime.mjs", import.meta.url))], {
      cwd: directory, stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH, NODE_ENV: "production", PI_OFFLINE: "1", YINGCE_AGENT_RUN_DIR: directory,
        YINGCE_AGENT_WINDOWS_PARENT: String(process.pid), HOME: directory, TMPDIR: directory,
        ...(process.env.YINGCE_AGENT_SDK_BUNDLE === "1" ? { YINGCE_AGENT_SDK_BUNDLE: "1" } : {}),
        ...(warm ? { YINGCE_AGENT_PREWARM: "1", YINGCE_AGENT_MODEL_RUNTIME: "memory", YINGCE_AGENT_METRICS: "1" } : {}),
      },
    });
    let stdout = "";
    let stderr = "";
    const { promise: ready, resolve: sawLine } = Promise.withResolvers();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) sawLine(stdout.split("\n")[0]);
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (scenario === "normal") {
      const timestamp = new Date().toISOString();
      const header = { type: "session", version: 3, id: "019d1260-4785-7bfc-b1a7-353ba4bf39df", timestamp, cwd: directory };
      const entry = { type: "custom", customType: "test", id: "f0ea5a77", parentId: null, timestamp, data: "界" };
      const snapshot = () => JSON.stringify(header) + "\n" + JSON.stringify(entry) + "\n";
      request.sessionJSONL = snapshot();
      // The first byte of 界 ends the first 64 KiB chunk of the serialized request.
      const offset = Buffer.from(JSON.stringify(request)).indexOf("界");
      entry.data = "a".repeat(65535 - offset) + "界🎬".repeat(12000);
      request.sessionJSONL = snapshot();
      assert.equal(Buffer.from(JSON.stringify(request)).indexOf("界"), 65535);
      if (warm) {
        sessionJSONL = request.sessionJSONL;
        revision = request.features.snapshotRevision = 7;
      }
    }
    if (warm) {
      const timeout = setTimeout(() => child.kill(), 30000);
      try {
        const line = JSON.parse(await Promise.race([ready, exited.then(() => { throw new Error(stderr || stdout); })]));
        assert.equal(line.event, "ready");
        assert.equal(line.version, 1);
        assert.equal(line.pid, child.pid);
        assert(line.metrics.sdkMs > 0);
        if (process.env.WSYH_EXPECT_AGENT_BUNDLE === "1") assert.equal(line.metrics.bundled, true);
        assert.equal(modelCalls + toolCalls, 0);
        assert.deepEqual((await readdir(directory)).filter(name => name !== ".yingce-run.json"), []);
      } catch (error) {
        child.kill();
        await exited;
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }
    child.stdin.end(JSON.stringify(request));
    let timeout;
    const code = await Promise.race([
      exited,
      new Promise((_, reject) => { timeout = setTimeout(() => {
        child.kill(); reject(new Error(`runtime timed out: ${stderr || stdout}`));
      }, 30000); }),
    ]).finally(async () => {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited;
      }
    });
    if (scenario === "rejection") {
      assert.equal(code, 0, stderr || stdout);
      assert.equal(modelCalls, 1);
      assert.deepEqual(ids, [["valid", "step-1", 2]]);
      assert.deepEqual(rejections.map(e => [e.callId, e.modelTaskId, e.arguments]), [
        ["missing", "step-1", {}], ["invalid", "step-1", { count: "bad" }],
      ]);
      return;
    }
    if (scenario === "host-tool") {
      assert.equal(code, 1, stderr || stdout);
      assert.match(stdout, /reserved Agent tool name/);
      assert.equal(modelCalls + toolCalls, 0);
      return;
    }
    assert.equal(modelCalls, signatureScenario ? (scenario === "signature-parallel" ? 2 : 3) : 1);
    if (scenario === "invalid-json") {
      assert.equal(code, 1, stderr || stdout);
      assert.match(stdout, /runtime_error/);
      assert.doesNotMatch(stdout, /"settled"/);
      return;
    }
    if (batch) {
      assert.equal(code, 0, stderr || stdout);
      const stopped = ["first", "second", "third"].indexOf(scenario.slice(6));
      assert.deepEqual(batches, [["generate_media"]]);
      assert.deepEqual(ids, ["first", "second", "third"].slice(0, stopped + 1).map(id => [id, "step-1", 0]));
      const results = sessionJSONL.trim().split("\n").map(JSON.parse).map(entry => entry.message).filter(m => m?.role === "toolResult");
      assert.equal(results.length, 3);
      for (const [index, message] of results.entries()) {
        if (index === stopped) assert.equal(message.details.paused, true);
        if (index < stopped) assert.equal(message.details?.deferredByCallId, undefined);
        if (index > stopped) assert.equal(message.details.deferredByCallId, ids.at(-1)[0]);
      }
      assert.ok(!eventsSeen.includes("tool_validation_failed"));
      assert.ok(!eventsSeen.includes("message_delta"));
      const settled = stdout.trim().split("\n").map(JSON.parse).find(event => event.event === "settled");
      assert.equal(settled.sdkEvents.tool_execution_start, 3);
      assert.equal(settled.sdkEvents.tool_execution_end, 3);
      assert.match(stdout, /"approval_wait"/);
      assert.match(stdout, /"settled"/);
      return;
    }
    assert.equal(toolCalls, signatureScenario ? 2 : (scenario === "tool-pause" ? 1 : 0));
    const events = stdout.split("\n").filter(Boolean).map(JSON.parse);
    if (scenario === "model-error") {
      assert.equal(code, 1, stderr || stdout);
      assert.ok(events.some((event) => event.event === "runtime_error" && event.message === "invalid model request"), stdout);
      assert.ok(!events.some((event) => event.event === "settled" || event.event === "approval_wait"), stdout);
      return;
    }
    assert.equal(code, 0, stderr || stdout);
    assert.ok(events.some((event) => event.event === "settled"), stdout);
    assert.ok(!events.some((event) => event.event === "runtime_error"), stdout);
    assert.equal(events.some((event) => event.event === "approval_wait"), !signatureScenario && scenario !== "normal");
    // The parent removes the working copy; the callback snapshot is durable.
    assert.ok(sessionJSONL, "runtime must deliver its session snapshot");
    const settled = events.find(event => event.event === "settled");
    if (warm) {
      assert.equal(events.filter(event => event.event === "ready").length, 1);
      assert.equal(events.filter(event => event.event === "settled").length, 1);
      assert.equal(settled.metrics.pid, child.pid);
      if (process.env.WSYH_EXPECT_AGENT_BUNDLE === "1") assert.equal(settled.metrics.bundled, true);
      assert.equal(settled.metrics.modelCalls, modelCalls);
      assert.equal(settled.metrics.toolCalls, toolCalls);
      assert.equal(summaryRequests, modelCalls);
      assert.equal(settled.metrics.snapshotDeltaCount, deltas);
      assert(deltas > 0);
      assert(settled.metrics.firstRequestBytes > 0 && settled.metrics.snapshotWireBytes > 0);
      assert(settled.metrics.processMs >= settled.metrics.elapsedMs && settled.metrics.maxRSSKiB > 0);
      assert((await readdir(directory)).every(name => !["models-store.json", "auth.json"].includes(name)));
    } else {
      assert.equal(settled.metrics, undefined);
      assert.equal(summaryRequests, 0);
      assert.equal(deltas, 0);
    }
    if (scenario === "normal") {
      assert.equal(events.find(event => event.event === "settled").sdkEvents.text_delta, 1);
      assert.ok(sessionJSONL.startsWith(request.sessionJSONL), "resumption must preserve the complete UTF-8 snapshot prefix");
    }
    if (scenario === "model-pause") {
      const entries = sessionJSONL.split("\n").filter(Boolean).map(JSON.parse);
      assert.ok(!entries.some((entry) => entry.message?.role === "toolResult"));
    }
    if (signatureScenario) {
      assert.ok(precedingSnapshots.slice(1).every(snapshot => snapshot.includes('"role":"toolResult"')),
        "every new model step must follow a durable tool batch");
      const calls = modelMessages.at(-1).flatMap((message) => message.content ?? [])
        .filter((part) => part.type === "toolCall");
      assert.deepEqual(calls.map((call) => call.id), ["media-1", "media-2"]);
      assert.equal(calls[0].thoughtSignature, signature + "media-1");
      assert.equal(calls[1].thoughtSignature, scenario === "signature-parallel" ? undefined : signature + "media-2");
      const entries = sessionJSONL.split("\n").filter(Boolean).map(JSON.parse);
      const reasoning = entries.flatMap((entry) => entry.message?.content ?? [])
        .find((part) => part.type === "thinking");
      assert.equal(reasoning?.thinking, "complete raw reasoning");
      assert.equal(reasoning?.thinkingSignature, '{"wire":"chat-completion"}');
    }
    if (scenario === "tool-pause") {
      const entries = sessionJSONL.split("\n").filter(Boolean).map(JSON.parse);
      const call = entries.flatMap((entry) => entry.message?.content ?? [])
        .find((part) => part.type === "toolCall" && part.id === "media-1");
      assert.equal(call?.thoughtSignature, " opaque+/=\nGemini signature ");
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

for (const id of ["first", "second", "third"]) {
  test("only untouched calls after approval carry a deferral marker: " + id, () => runScenario("batch-" + id));
}
test("unknown tools and invalid arguments advance before a valid tool", () => runScenario("rejection"));
test("host tools cannot be activated", () => runScenario("host-tool"));
test("invalid bridge JSON cannot settle an empty response", () => runScenario("invalid-json"));
test("model approval pause settles without another model or tool request", () => runScenario("model-pause"));
test("tool approval pause still settles without another model request", () => runScenario("tool-pause"));
test("unrelated model errors remain runtime failures", () => runScenario("model-error"));
test("normal model responses still settle", () => runScenario("normal"));
test("one-shot READY preserves UTF-8 history with an acknowledged delta", () => runScenario("normal", true));
test("one-shot READY sends a full first snapshot then only acknowledged tool batches", () => runScenario("signature-sequential", true));
test("idle READY survives transient owner probe errors and exits quietly on EOF", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-idle-test-"));
  if (process.platform === "win32") {
    await writeFile(join(directory, ".yingce-run.json"), JSON.stringify({ version: 1, parentPID: process.pid, childPID: 0 }), { flag: "wx" });
  }
  const bootstrap = new URL("./agent-bootstrap.mjs", import.meta.url).href;
  // Inject one definitely missing reading followed by an inconclusive reading.
  // The real parent stays alive and never assigns a user to this process.
  const source = `
    const original = process.kill;
    const errors = ["ESRCH", "EPERM"];
    process.kill = function(pid, signal) {
      if (pid === process.ppid && signal === 0 && errors.length) {
        const code = errors.shift();
        throw Object.assign(new Error(code), { code });
      }
      return original.call(process, pid, signal);
    };
    await import(${JSON.stringify(bootstrap)});
    if (errors.length !== 0) throw new Error("owner monitor did not run");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: directory, stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, NODE_ENV: "production", PI_OFFLINE: "1", HOME: directory, TMPDIR: directory,
      YINGCE_AGENT_RUN_DIR: directory, YINGCE_AGENT_WINDOWS_PARENT: String(process.pid), YINGCE_AGENT_PREWARM: "1",
      ...(process.env.YINGCE_AGENT_SDK_BUNDLE === "1" ? { YINGCE_AGENT_SDK_BUNDLE: "1" } : {}),
    },
  });
  let stdout = "", stderr = "";
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const timeout = setTimeout(() => child.kill(), 30000);
  let retire;
  t.after(async () => {
    clearTimeout(timeout);
    clearTimeout(retire);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(directory, { recursive: true, force: true });
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    stdout += chunk;
    if (stdout.includes("\n") && !retire) retire = setTimeout(() => child.stdin.end(), 2300);
  });
  child.stderr.on("data", chunk => { stderr += chunk; });
  assert.equal(await exited, 0, stderr || stdout);
  const lines = stdout.trim().split("\n").map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, "ready");
  assert.deepEqual((await readdir(directory)).filter(name => name !== ".yingce-run.json"), []);
});
test("Gemini sequential signatures survive runtime model continuations", () => runScenario("signature-sequential"));
test("Gemini parallel signatures preserve order and unsigned calls", () => runScenario("signature-parallel"));
