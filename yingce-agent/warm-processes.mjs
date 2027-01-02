import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AdmissionError } from "./session-admission.mjs";

const cancelled = () => new AdmissionError(499, "Agent request cancelled");
const closing = () => new AdmissionError(503, "Agent service is shutting down", "service_closing");
const exited = child => child.exitCode !== null || child.signalCode !== null;
const enabled = value => /^(1|true)$/i.test(value?.trim());
const bundleStates = new Set(["ready", "missing", "incomplete", "invalid"]);

// Consume exactly one private startup record. It cannot become part of the
// NDJSON response, nor can any client data reach an unverified preloader.
function waitForReady(child, closed, timeout) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const finish = error => {
      clearTimeout(timer);
      child.stdout.off("data", read);
      if (error) reject(error);
      else resolve();
    };
    const read = chunk => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 4096) return finish(new Error("Oversized Agent prewarm response"));
      if (!buffer.includes("\n")) return;
      child.stdout.pause();
      try {
        const event = JSON.parse(buffer);
        if (event.event === "ready" && event.version === 1 && event.pid === child.pid) return finish();
      } catch { /* An incomplete or malformed handshake cannot accept work. */ }
      finish(new Error("Invalid Agent prewarm response"));
    };
    const timer = setTimeout(() => finish(new Error("Agent prewarm timed out")), timeout);
    timer.unref();
    child.stdout.on("data", read);
    closed.then(() => finish(new Error("Agent prewarm exited before ready")));
  });
}

class RuntimeChild {
  constructor(pool, prewarm) {
    this.pool = pool;
    this.prewarm = prewarm;
    this.phase = prewarm ? "starting" : "assigned";
    this.started = this.launch();
    // The owner always observes closure, including spawn/marker failures and
    // exits while idle. No caller releases an assigned seat before cleanup.
    this.done = this.started.catch(error => {
      this.error ||= error;
      this.stop(true);
    }).then(() => this.closed).finally(async () => {
      clearTimeout(this.killTimer);
      clearTimeout(this.idleTimer);
      this.child?.stdin.destroy();
      this.child?.stdout.destroy();
      this.child?.stderr.destroy();
      try {
        await this.directory?.cleanup();
      } catch {
        // Leave the owner marker for the existing orphan sweeper.
        console.error("Agent directory cleanup failed");
      }
      this.pool.retire(this);
    });
  }

  async launch() {
    const pool = this.pool;
    const created = performance.now();
    const directory = this.directory = await pool.directories.create();
    this.directoryMs = performance.now() - created;
    if (this.stopping || pool.closing) throw closing();
    const entry = this.prewarm || pool.useBootstrap ? pool.bootstrapPath : pool.runtimePath;
    const reportBundle = pool.useBundle && pool.useBootstrap;
    const spawning = performance.now();
    const child = this.child = spawn(process.execPath, [`--max-old-space-size=${pool.memoryMB}`, entry], {
      cwd: dirname(entry),
      env: {
        PATH: process.env.PATH || "", NODE_ENV: "production", PI_OFFLINE: "1",
        YINGCE_AGENT_RUN_DIR: directory.path, HOME: directory.path, TMPDIR: directory.path,
        ...(this.prewarm ? { YINGCE_AGENT_PREWARM: "1" } : {}),
        ...(pool.cache ? { NODE_COMPILE_CACHE: pool.cache.path } : {}),
        ...(pool.metrics ? { YINGCE_AGENT_METRICS: "1" } : {}),
        ...(pool.useBundle ? { YINGCE_AGENT_SDK_BUNDLE: "1" } : {}),
        ...(reportBundle ? { YINGCE_AGENT_BUNDLE_STATUS: "1" } : {}),
        ...(pool.memoryModel ? { YINGCE_AGENT_MODEL_RUNTIME: "memory" } : {}),
        ...(process.platform === "win32" ? {
          YINGCE_AGENT_WINDOWS_PARENT: String(process.pid), USERPROFILE: directory.path,
          TEMP: directory.path, TMP: directory.path,
        } : {}),
      },
      windowsHide: true,
      stdio: reportBundle ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
    });
    // A single fixed enum from a private pipe. Never parse the user stream
    // or import the SDK and its mutable globals into the service process.
    if (reportBundle) child.once("message", state => {
      if (bundleStates.has(state)) pool.sdkBundleState = state;
    });
    this.closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
    child.on("error", error => { this.error ||= error; });
    child.stdin.on("error", error => { this.error ||= error; this.stop(); });
    child.stderr.pipe(process.stderr, { end: false });
    const marker = child.pid ? directory.childStarted(child.pid).then(() => {
      this.spawnMs = performance.now() - spawning;
    }) : Promise.reject(new Error("Agent child did not start"));
    if (this.prewarm) {
      await Promise.all([marker, waitForReady(child, this.closed, pool.startupTimeout)]);
      if (this.stopping || exited(child)) throw new Error("Agent prewarm unavailable");
      if (this.phase === "starting") {
        this.phase = "ready";
        this.idleTimer = setTimeout(() => {
          pool.sleeping = pool.gate.active === 0 && pool.gate.waiters.length === 0;
          pool.evict(this);
        }, pool.idleTimeout);
        this.idleTimer.unref();
        pool.gate.admit();
      }
    } else {
      await marker;
    }
  }

  stop(force = false) {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    // A disconnected slow client must not leave stdout paused on cleanup.
    child.stdout.unpipe();
    child.stdout.resume();
    if (exited(child)) return;
    if (force) {
      child.kill("SIGKILL");
      return;
    }
    child.kill("SIGTERM");
    this.killTimer ||= setTimeout(() => child.kill("SIGKILL"), this.pool.killGrace);
    this.killTimer.unref();
  }

  async execute(body, response, signal, wasReady) {
    const abort = () => this.stop();
    signal.addEventListener("abort", abort, { once: true });
    let runtimeError = false;
    let tail = "";
    try {
      if (signal.aborted) throw cancelled();
      await this.started;
      if (signal.aborted || response.destroyed) throw cancelled();
      if (this.stopping || this.error || exited(this.child)) throw this.error || closing();
      const child = this.child;
      response.writeHead(200, {
        "content-type": "application/x-ndjson",
        "x-yingce-agent-warm": wasReady ? "1" : "0",
        ...(this.pool.metrics ? {
          "x-yingce-agent-directory-ms": this.directoryMs.toFixed(3),
          "x-yingce-agent-spawn-ms": this.spawnMs.toFixed(3),
        } : {}),
      });
      response.flushHeaders();
      child.stdout.on("data", chunk => {
        const text = tail + chunk.toString("utf8");
        runtimeError ||= text.includes('"runtime_error"') || text.includes('"bridge_error"');
        tail = text.slice(-32);
      });
      child.stdout.pipe(response, { end: false });
      child.stdin.end(body);
      const { code } = await this.done;
      // A killed child can leave no final line. Keep the transport category
      // distinct so Go can reconcile original receipts. An SDK/bridge error
      // already in the stream remains authoritative and is never rewritten.
      if (!signal.aborted && !runtimeError && (code !== 0 || this.error)) {
        throw new AdmissionError(500, "Agent process interrupted", "runtime_interrupted");
      }
      if (!response.destroyed) response.end();
    } finally {
      signal.removeEventListener("abort", abort);
      if (!this.stopping && (!this.child || !exited(this.child))) this.stop(true);
      await this.done;
    }
  }
}

function cpuTicks() {
  let total = 0;
  let idle = 0;
  for (const { times } of cpus()) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle };
}

// On cgroup v2 use throttled periods as an additional signal. Host idle CPU
// may be plentiful while a 2-CPU service is already at its own quota.
async function throttling() {
  if (process.platform !== "linux") return null;
  try {
    const stats = await readFile("/sys/fs/cgroup/cpu.stat", "utf8");
    return { periods: Number(stats.match(/^nr_periods (\d+)/m)?.[1]), count: Number(stats.match(/^nr_throttled (\d+)/m)?.[1]) };
  } catch {
    return null;
  }
}

function systemSampler() {
  let last = cpuTicks();
  let previous;
  return async () => {
    const throttle = await throttling();
    const constrained = previous && throttle && throttle.periods > previous.periods &&
      throttle.count - previous.count > (throttle.periods - previous.periods) / 2;
    previous = throttle;
    const next = cpuTicks();
    const elapsed = next.total - last.total;
    const busy = elapsed > 0 ? 1 - (next.idle - last.idle) / elapsed : undefined;
    last = next;
    const limit = process.constrainedMemory?.() || totalmem();
    const available = Math.min(freemem(), process.availableMemory?.() ?? Infinity);
    if (!Number.isFinite(busy) || !limit || !Number.isFinite(available)) return undefined;
    return Boolean(constrained || busy > 0.9 || available < Math.max(512 * 1024 ** 2, limit * 0.15));
  };
}

export class WarmProcesses {
  constructor(options, directories, gate, runtimePath, memoryMB, killGrace) {
    this.directories = directories;
    this.gate = gate;
    this.runtimePath = runtimePath;
    this.memoryMB = memoryMB;
    this.killGrace = killGrace;
    const prewarm = options.prewarm ?? enabled(process.env.YINGCE_AGENT_PREWARM);
    const count = String(options.warmTarget ?? process.env.YINGCE_AGENT_PREWARM_TARGET ?? "").trim() || "1";
    this.target = prewarm && /^[12]$/.test(count) ? Number(count) : 0;
    this.adaptive = options.adaptive ?? enabled(process.env.YINGCE_AGENT_ADAPTIVE_ADMISSION);
    this.metrics = options.metrics ?? enabled(process.env.YINGCE_AGENT_METRICS);
    this.useBundle = options.useBundle ?? enabled(process.env.YINGCE_AGENT_SDK_BUNDLE);
    this.sdkBundleState = this.useBundle ? "unknown" : "disabled";
    this.memoryModel = options.memoryModel ?? process.env.YINGCE_AGENT_MODEL_RUNTIME === "memory";
    this.compileCache = options.compileCache ?? enabled(process.env.YINGCE_AGENT_COMPILE_CACHE);
    this.bootstrapPath = options.bootstrapPath ?? (basename(runtimePath) === "agent-runtime.mjs"
      ? join(dirname(runtimePath), "agent-bootstrap.mjs") : runtimePath);
    // The new launcher watches for owner loss, including cold starts. Keep
    // the former entry working when a legacy standalone install lacks it.
    this.useBootstrap = this.bootstrapPath !== runtimePath && existsSync(this.bootstrapPath);
    if (this.bootstrapPath !== runtimePath && !this.useBootstrap) this.target = 0;
    // A stuck preloader may not consume the whole queue window. It has
    // received no user bytes, so reaping it safely frees a cold-start slot.
    this.startupTimeout = Math.max(1, Math.min(30000, gate.waitTimeout / 2, options.startupTimeout ?? Infinity));
    const idleSeconds = Number(process.env.YINGCE_AGENT_PREWARM_IDLE_SECONDS);
    this.idleTimeout = options.idleTimeout ?? (Number.isInteger(idleSeconds) && idleSeconds > 0 ? Math.min(idleSeconds, 180) : 90) * 1000;
    this.children = new Set();
    this.hits = 0;
    this.evictions = 0;
    this.hot = 0;
    this.cool = 0;
    this.backoffUntil = 0;
    this.sample = options.samplePressure;
    this.canWarm = false;
    this.gate.unavailable = child => {
      let count = 0;
      for (const c of this.children) {
        if (c.phase !== "assigned" && (child || c.phase !== "ready" || c.stopping)) count++;
      }
      return count;
    };
    this.gate.onChange = () => this.reconcile();
  }

  async initialize() {
    if (this.compileCache) {
      try { this.cache = await this.directories.create({ codeCache: true }); }
      catch { console.warn("Agent code cache unavailable, keeping isolated startup"); }
    }
    if (this.target || this.adaptive) {
      this.sample ||= systemSampler();
      this.first = setTimeout(() => void this.sampleOnce(), 250);
      this.first.unref();
      this.timer = setInterval(() => void this.sampleOnce(), 2000);
      this.timer.unref();
    }
    return this;
  }

  async sampleOnce() {
    if (this.closing || this.sampling) return;
    this.sampling = true;
    let high;
    try { high = await this.sample(); } catch { high = undefined; }
    this.sampling = false;
    if (this.closing) return;
    this.canWarm = high === false;
    if (high !== undefined) {
      this.hot = high ? this.hot + 1 : 0;
      this.cool = high ? 0 : this.cool + 1;
      if (this.adaptive && this.hot >= 2) {
        this.gate.setPressureLimit(Math.max(1, this.gate.effectiveLimit - 1));
        this.hot = 0;
      }
      if (this.adaptive && this.cool >= 3 && this.gate.pressureLimit !== Infinity) {
        const limit = this.gate.effectiveLimit + 1;
        this.gate.setPressureLimit(limit >= this.gate.limit ? Infinity : limit);
        this.cool = 0;
      }
    }
    this.reconcile();
  }

  inspect() {
    const available = this.idle();
    return {
      sdkBundleState: this.sdkBundleState,
      warmTarget: this.target,
      adaptiveAdmission: this.adaptive,
      warmReady: available.filter(c => c.phase === "ready").length,
      warmStarting: available.filter(c => c.phase === "starting").length,
      warmAssigned: this.hits, warmEvicted: this.evictions,
      effectiveLimit: this.gate.effectiveLimit,
      underPressure: this.hot > 0 || this.gate.effectiveLimit < this.gate.limit,
    };
  }

  idle() {
    return [...this.children].filter(c => c.phase !== "assigned" && !c.stopping);
  }

  evict(child) {
    if (child.phase !== "assigned" && !child.stopping) {
      this.evictions++;
      child.stop();
    }
  }

  reconcile() {
    if (this.closing || this.gate.closed || !this.target) return;
    const idle = this.idle();
    const wanted = this.canWarm && !this.sleeping && Date.now() >= this.backoffUntil
      ? Math.min(this.target, this.gate.effectiveLimit - this.gate.borrowed - (this.children.size - idle.length)) : 0;
    while (idle.length > Math.max(0, wanted)) this.evict(idle.pop());
    if (this.gate.waiters.length || !this.canWarm || this.sleeping || Date.now() < this.backoffUntil) return;
    if (idle.length < wanted && this.gate.hasCapacity(true) && !idle.some(c => c.phase === "starting")) {
      this.spawn(true);
    }
  }

  spawn(prewarm) {
    const child = new RuntimeChild(this, prewarm);
    this.children.add(child);
    return child;
  }

  retire(child) {
    this.children.delete(child);
    if (child.prewarm && ((!child.stopping && child.phase !== "assigned") || child.error)) {
      this.backoffUntil = Date.now() + 10000;
    }
    this.gate.admit();
  }

  async execute(body, response, signal) {
    this.sleeping = false;
    if (this.closing || this.gate.closed) throw closing();
    if (signal.aborted) throw cancelled();
    const warm = this.idle().find(c => c.phase === "ready" && !exited(c.child));
    if (!warm && this.children.size + this.gate.borrowed >= Math.max(this.gate.active, this.gate.effectiveLimit)) {
      // A spare may have been retired under pressure during body admission.
      // Never create another queue or spawn over the caller's capacity.
      throw new AdmissionError(503, "Agent admission is limited by resource pressure", "under_pressure");
    }
    const child = warm ?? this.spawn(false);
    child.phase = "assigned";
    clearTimeout(child.idleTimer);
    if (warm) this.hits++;
    // No post-assignment recovery here: the bridge may have accepted data.
    return child.execute(body, response, signal, Boolean(warm));
  }

  async close() {
    this.closing = true;
    clearTimeout(this.first);
    clearInterval(this.timer);
    for (const child of this.children) this.evict(child);
    await Promise.allSettled([...this.children].map(child => child.done));
    await this.cache?.cleanup();
  }
}
