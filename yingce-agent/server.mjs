import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { RunDirectories } from "./run-directories.mjs";
import { AdmissionError, SessionAdmission } from "./session-admission.mjs";
import { WarmProcesses } from "./warm-processes.mjs";

function positiveInt(raw, fallback, max) {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

function readBody(request, limit, timeout, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (error, body) => {
      clearTimeout(timer);
      request.off("data", data);
      request.off("end", end);
      request.off("error", failed);
      signal.removeEventListener("abort", abort);
      request.pause();
      if (error) reject(error);
      else resolve(body);
    };
    const data = chunk => {
      size += chunk.length;
      if (size > limit) finish(new AdmissionError(413, "Agent request body too large"));
      else chunks.push(chunk);
    };
    const end = () => finish(null, Buffer.concat(chunks));
    const failed = error => finish(error);
    const abort = () => finish(new AdmissionError(499, "Agent request cancelled"));
    const timer = setTimeout(() => finish(new AdmissionError(408, "Agent request body timed out")), timeout);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    request.on("data", data);
    request.once("end", end);
    request.once("error", failed);
    request.resume();
  });
}

function sendError(response, error) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.end(`${JSON.stringify({ event: "runtime_error", message: error.message, reason: error.reason })}\n`);
    return;
  }
  response.writeHead(error.status || 500, {
    "content-type": "application/json",
    connection: "close",
    ...(error.status === 429 || error.status === 503 ? { "retry-after": "5" } : {}),
  });
  response.end(JSON.stringify({ error: error.message, ...(error instanceof AdmissionError && error.reason ? { reason: error.reason } : {}) }));
}

// Only the authenticated backend supplies admission hints. Do not read
// queued request bodies or store any account, prompt or token in the queue.
function admissionHints(headers) {
  const principal = headers["x-yingce-agent-principal"] ?? "";
  const recovery = headers["x-yingce-agent-recovery"];
  const raw = headers["x-yingce-agent-queue-deadline"];
  const deadline = raw === undefined ? undefined : Number(raw);
  if ((principal && !/^[a-f0-9]{64}$/.test(principal)) ||
      (recovery !== undefined && recovery !== "0" && recovery !== "1") ||
      (raw !== undefined && (!/^\d+$/.test(raw) || !Number.isSafeInteger(deadline)))) {
    throw new AdmissionError(400, "Invalid Agent admission metadata", "invalid_admission");
  }
  return { principal, deadline, recovery: recovery === "1" };
}

export async function createAgentServer(options = {}) {
  const serviceToken = options.token ?? process.env.YINGCE_AGENT_TOKEN ?? "";
  if (serviceToken.length < 32) throw new Error("YINGCE_AGENT_TOKEN must contain at least 32 characters");
  const runtimePath = options.runtimePath ?? process.env.YINGCE_AGENT_RUNTIME ?? "/app/agent-runtime/agent-runtime.mjs";
  const memoryMB = positiveInt(options.memoryMB ?? process.env.NODE_MAX_OLD_SPACE_SIZE, 512, 8192);
  const sessionCap = Number(options.sessionCap ?? process.env.YINGCE_AGENT_SESSION_CAP ?? 64);
  if (!Number.isInteger(sessionCap) || sessionCap < 1 || sessionCap > 64) throw new Error("YINGCE_AGENT_SESSION_CAP must be an integer from 1 to 64");
  const bodyTimeout = options.bodyTimeout ?? positiveInt(process.env.YINGCE_AGENT_BODY_TIMEOUT_SECONDS, 30, 300) * 1000;
  const killGrace = options.killGrace ?? positiveInt(process.env.YINGCE_AGENT_KILL_GRACE_SECONDS, 5, 60) * 1000;
  const directories = await new RunDirectories({
    root: options.tempRoot,
    orphanTTL: options.orphanTTL ?? positiveInt(process.env.YINGCE_AGENT_ORPHAN_TTL_SECONDS, 86400, 604800) * 1000,
  }).initialize();
  const gate = new SessionAdmission({
    limit: Math.min(positiveInt(options.maxSessions ?? process.env.MAX_CONCURRENT_SESSIONS, 8, 64), sessionCap),
    maxQueue: positiveInt(options.maxQueue ?? process.env.YINGCE_AGENT_MAX_QUEUE, 64, 1024),
    waitTimeout: options.waitTimeout ?? positiveInt(process.env.YINGCE_AGENT_QUEUE_TIMEOUT_SECONDS, 60, 600) * 1000,
  });
  const requests = new Set();
  const cleanups = new Set();
  const pool = await new WarmProcesses(options, directories, gate, runtimePath, memoryMB, killGrace).initialize();
  const authorized = request => {
    const actual = Buffer.from(request.headers.authorization || "");
    const expected = Buffer.from(`Bearer ${serviceToken}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };

  const server = createServer(async (request, response) => {
    request.pause();
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: !gate.closed, active: gate.active, limit: gate.limit, sessionCap, queued: gate.waiters.length, queueLimit: gate.maxQueue, ...pool.inspect() }));
      return;
    }
    if (!authorized(request)) {
      sendError(response, new AdmissionError(401, "unauthorized"));
      return;
    }
    const controller = new AbortController();
    requests.add(controller);
    const abort = () => controller.abort();
    response.once("close", abort);
    let release;
    try {
      if (request.method === "PUT" && request.url === "/v1/limit") {
        const body = JSON.parse((await readBody(request, 1024, bodyTimeout, controller.signal)).toString("utf8"));
        const next = positiveInt(body.maxSessions, 0, 64);
        if (!next) throw new AdmissionError(400, "maxSessions must be an integer from 1 to 64");
        gate.setLimit(Math.min(next, sessionCap));
        if (next > sessionCap) console.warn(`Agent requested concurrency ${next} is bounded by deployment cap ${sessionCap}`);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, active: gate.active, requestedLimit: next, limit: gate.limit, sessionCap, queued: gate.waiters.length }));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/session-slot") {
        if (request.headers["transfer-encoding"] || Number(request.headers["content-length"] ?? 0) !== 0) {
          throw new AdmissionError(400, "Session slots accept no request body");
        }
        release = gate.tryReserve();
        if (!release) throw new AdmissionError(429, "Agent sessions are busy", "queue_full");
        pool.reconcile();
        // A lease lives only while the authenticated caller keeps this stream
        // open. Request cancellation, socket loss and shutdown all release it.
        request.resume();
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          "x-yingce-session-slot": "1",
          connection: "close",
        });
        response.flushHeaders();
        if (!controller.signal.aborted) {
          await new Promise(resolve => controller.signal.addEventListener("abort", resolve, { once: true }));
        }
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/runs") throw new AdmissionError(404, "not found");
      // A queued request holds only the bounded HTTP stream, never a 32 MiB body.
      const start = performance.now();
      release = await gate.acquire(controller.signal, admissionHints(request.headers));
      response.setHeader("X-Yingce-Agent-Queue-Ms", (performance.now() - start).toFixed(3));
      const body = await readBody(request, 32 * 1024 * 1024, bodyTimeout, controller.signal);
      JSON.parse(body.toString("utf8"));
      const execution = pool.execute(body, response, controller.signal);
      cleanups.add(execution);
      try { await execution; } finally { cleanups.delete(execution); }
    } catch (error) {
      sendError(response, error instanceof SyntaxError ? new AdmissionError(400, "invalid JSON request") :
        error instanceof AdmissionError ? error : new AdmissionError(500, "Agent execution failed"));
      if (!(error instanceof AdmissionError) && !(error instanceof SyntaxError) && !controller.signal.aborted) console.error("Agent request failed", error);
    } finally {
      release?.();
      response.off("close", abort);
      requests.delete(controller);
    }
  });
  // Reading an admitted body has its own deadline; queued bodies remain paused.
  server.requestTimeout = 0;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 1200;
  server.timeout = 0;

  let closing;
  const close = () => closing ||= (async () => {
    gate.close();
    directories.close();
    for (const controller of requests) controller.abort();
    server.closeAllConnections();
    await Promise.allSettled([...cleanups]);
    await pool.close();
    await new Promise(resolve => server.close(resolve));
  })();
  return { server, close, gate, directories, pool };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const service = await createAgentServer();
    service.server.listen(Number(process.env.PORT || 8081), "0.0.0.0", () => {
      console.log(`YINGCE_AGENT_READY ${service.server.address().port}`);
    });
    for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
      service.close().then(() => { process.exitCode = 0; }, error => {
        console.error("Agent shutdown failed", error);
        process.exitCode = 1;
      });
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
