import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const providerID = "yingce";
const api = "openai-completions";


async function readRequest(prewarm, metrics) {
  // A pipe read may split a multibyte character inside a saved Pi entry.
  // Preserve its exact UTF-8 text so an append passes the session revision check.
  process.stdin.setEncoding("utf8");
  let raw = "";
  let started;
  for await (const chunk of process.stdin) {
    started ??= performance.now();
    raw += chunk;
  }
  if (!raw.trim()) {
    // The owner can retire an unassigned process by closing its input pipe.
    if (prewarm) return;
    throw new Error("Agent runtime input is empty");
  }
  const request = JSON.parse(raw);
  if (metrics) {
    metrics.stdinMs = performance.now() - started;
    metrics.bindMs = started;
    metrics.inputBytes = Buffer.byteLength(raw);
  }
  return request;
}

function emit(event, payload = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...payload })}\n`);
}

function createMessage(model, result) {
  const content = [];
  // 思考回传内容（签名、reasoning_content）由 Go 端打包，只经 thinkingSignature 往返，运行时不解读。
  if (result.reasoningPassback) {
    content.push({ type: "thinking", thinking: result.reasoning || "", thinkingSignature: result.reasoningPassback });
  }
  if (result.text) content.push({ type: "text", text: result.text });
  for (const call of result.toolCalls ?? []) {
    content.push({
      type: "toolCall",
      id: call.id,
      ...(call.item_id ? { itemId: call.item_id } : {}),
      ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
      name: call.name,
      arguments: call.arguments ?? {},
    });
  }
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: Number(result.usage?.input ?? 0),
      output: Number(result.usage?.output ?? 0),
      cacheRead: Number(result.usage?.cacheRead ?? 0),
      cacheWrite: Number(result.usage?.cacheWrite ?? 0),
      totalTokens: Number(result.usage?.totalTokens ?? 0),
      cost: result.usage?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((item) => item.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

async function bridge(request, path, body, signal, metrics) {
  const serialized = JSON.stringify(body);
  const start = performance.now();
  const first = metrics && path === "/model" && metrics.modelCalls === 0;
  if (metrics) {
    if (path === "/model") {
      metrics.modelCalls++;
      if (body.purpose === "compaction") metrics.compactionCalls++;
      if (first) {
        metrics.firstRequestMs = start - metrics.bindMs;
        metrics.firstRequestBytes = Buffer.byteLength(serialized);
      }
    } else if (path === "/tool") {
      metrics.toolCalls++;
    } else if (body.type === "session_snapshot" || body.type === "session_snapshot_delta") {
      metrics.snapshotWireBytes += Buffer.byteLength(serialized);
    }
  }
  const response = await fetch(new URL(path, request.bridgeURL), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${request.bridgeToken}`,
    },
    body: serialized,
    signal,
  });
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Agent bridge ${path} returned invalid JSON (HTTP ${response.status})`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`Invalid Agent bridge ${path} response`);
  if (!response.ok) throw new Error(data.error || `Agent bridge returned HTTP ${response.status}`);
  if (first) {
    const end = performance.now();
    metrics.firstBridgeMs = end - start;
    metrics.firstModelMs = end - metrics.bindMs;
  }
  if (metrics && path === "/tool") metrics.toolMs += performance.now() - start;
  return data;
}

async function privateDirectory() {
  // 父进程拥有目录生命周期，SIGKILL/OOM 后也能回收。路径只来自受控环境，
  // 不接受请求里的路径；SDK 不读取宿主 HOME 或项目配置。
  const runDir = process.env.YINGCE_AGENT_RUN_DIR;
  if (!runDir || !isAbsolute(runDir)) throw new Error("Agent runtime requires a parent-owned temporary directory");
  const directoryInfo = await lstat(runDir);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new Error("Agent runtime temporary directory is not private or is a symbolic link");
  }
  if (process.platform === "win32") {
    // Windows uses the DACL checked by the Go parent. The marker is written before spawn.
    const marker = join(runDir, ".yingce-run.json");
    const info = await lstat(marker).catch(() => null);
    if (process.ppid <= 0 || process.env.YINGCE_AGENT_WINDOWS_PARENT !== String(process.ppid) ||
        !info?.isFile() || info.isSymbolicLink() || info.size > 1024) {
      throw new Error("Agent runtime temporary directory has no verified parent");
    }
    const owner = JSON.parse(await readFile(marker, "utf8"));
    if (owner.version !== 1 || owner.parentPID !== process.ppid || (owner.childPID !== 0 && owner.childPID !== process.pid)) {
      throw new Error("Agent runtime temporary directory belongs to another process");
    }
  } else if ((directoryInfo.mode & 0o077) || (process.getuid && directoryInfo.uid !== process.getuid())) {
    throw new Error("Agent runtime temporary directory is not private or is a symbolic link");
  }
  return realpath(runDir);
}

// Inputs are build artifacts only. Neither the bridge nor a run directory
// can provide a module path, compiled payload or manifest.
export async function sdkBundleInputs() {
  const hash = createHash("sha256");
  for (const name of ["package.json", "package-lock.json", "agent-bootstrap.mjs", "agent-runtime.mjs"]) {
    hash.update(await readFile(new URL(name, import.meta.url)));
  }
  return hash.digest("hex");
}

// Keep the Photon WASM beside its original JS and verify both external
// packages from the actual, potentially nested npm installation.
export async function externalSDKFiles() {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const photon = "@silvia-odwyer/photon-node";
  const { createReadStream } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const { dirname, relative, sep } = await import("node:path");
  const fromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const installed = await realpath(join(root, "node_modules"));
  const entry = await realpath(fromPi.resolve(photon));
  const hooks = await realpath(createRequire(import.meta.url).resolve("standardwebhooks"));
  const hash = createHash("sha256");
  for (const file of [entry, join(dirname(entry), "photon_rs_bg.wasm"), hooks]) {
    const path = relative(installed, await realpath(file));
    if (isAbsolute(path) || path.split(sep).includes("..")) throw new Error("Unexpected Agent SDK dependency location");
    hash.update(path.split(sep).join("/"));
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  }
  return { publicPath: "./node_modules/" + relative(installed, entry).split(sep).join("/"), sha256: hash.digest("hex") };
}

// Shared by the one-shot child and the image verifier. A missing file can
// fall back before binding. A present but untrusted build must never run.
export async function loadSDKBundle(enabled) {
  if (!enabled) return { sdkBundleState: "disabled" };
  const manifest = new URL("./agent-sdk.bundle.json", import.meta.url);
  const bundle = new URL("./agent-sdk.bundle.mjs", import.meta.url);
  const notice = new URL("./agent-sdk.NOTICE.txt", import.meta.url);
  let found = 0;
  for (const file of [manifest, bundle, notice]) {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Invalid Agent SDK artifact");
      found++;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (found !== 3) return { sdkBundleState: found ? "incomplete" : "missing" };
  const meta = JSON.parse(await readFile(manifest, "utf8"));
  if (meta.format !== 1 || meta.inputs !== await sdkBundleInputs() ||
      meta.notice !== createHash("sha256").update(await readFile(notice)).digest("hex") ||
      meta.sha256 !== createHash("sha256").update(await readFile(bundle)).digest("hex")) {
    throw new Error("Agent SDK bundle does not match this runtime build");
  }
  const root = new URL("../", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== "1.12.0") {
    throw new Error("Agent SDK bundle requires the matching installed Pi package");
  }
  const { publicPath, sha256 } = await externalSDKFiles();
  if (meta.externals !== sha256) throw new Error("Agent SDK external dependency mismatch");
  process.env.PI_PACKAGE_DIR = fileURLToPath(root);
  return { sdkBundleState: "ready", bundle: await import("./agent-sdk.bundle.mjs"), publicPath };
}

async function run(prewarm, report) {
  const start = performance.now();
  const isolatedDir = await privateDirectory();
  process.env.HOME = isolatedDir;
  process.env.PI_CODING_AGENT_DIR = isolatedDir;
  const loading = performance.now();
  // Select the implementation before READY or stdin. A failed import never
  // causes a second session or a rebinding of an accepted request.
  const { sdkBundleState, bundle } = await loadSDKBundle(process.env.YINGCE_AGENT_SDK_BUNDLE === "1").catch(() => {
    report("invalid");
    throw new Error("Agent SDK bundle integrity or import check failed");
  });
  report(sdkBundleState);
  const bundled = Boolean(bundle);
  const [pi, ai, { Type }, { Agent, setGlobalDispatcher }] = bundle
    ? [bundle, bundle, bundle, bundle]
    : await Promise.all([
        import("@earendil-works/pi-coding-agent"),
        import("@earendil-works/pi-ai"),
        import("typebox"),
        import("undici"),
      ]);
  const sdkMs = performance.now() - loading;
  // The parent may opt into a private, build-scoped Node module cache.
  // Flush the fixed imports before binding the first and only user. No
  // prompts, providers, tool definitions or session data exist at this point.
  const moduleAPI = process.env.NODE_COMPILE_CACHE ? await import("node:module") : undefined;
  const compileCache = Boolean(moduleAPI?.getCompileCacheDir?.());
  const flushing = performance.now();
  if (prewarm && compileCache) moduleAPI.flushCompileCache?.();
  delete process.env.NODE_COMPILE_CACHE;
  const cacheFlushMs = prewarm && compileCache ? performance.now() - flushing : 0;
  const metrics = process.env.YINGCE_AGENT_METRICS === "1" ? {
    pid: process.pid, prewarm, bundled, compileCache, cacheFlushMs, bootMs: start, sdkMs, directoryMs: loading - start,
    snapshots: 0, snapshotBytes: 0, snapshotWireBytes: 0, snapshotMs: 0, snapshotReadMs: 0, snapshotDeltaCount: 0,
    toolCalls: 0, toolMs: 0, toolSnapshotMs: 0, modelCalls: 0, compactionMs: 0, compactionCalls: 0,
  } : undefined;
  // Nothing above this line accepts task data or constructs a Pi session.
  if (prewarm) emit("ready", { version: 1, pid: process.pid, sdkBundleState, metrics: { bootMs: start, sdkMs, bundled, compileCache, cacheFlushMs } });
  const request = await readRequest(prewarm, metrics);
  if (!request) {
    if (prewarm && request === undefined) return;
    throw new Error("Agent runtime input is invalid");
  }
  if (!request.bridgeURL || !request.bridgeToken || !request.model?.id) {
    throw new Error("Agent runtime is missing its bridge, session, or model configuration");
  }
  const setup = performance.now();
  if (prewarm && await privateDirectory() !== isolatedDir) throw new Error("Agent runtime temporary directory changed");
  const agentDir = isolatedDir;
  const workDir = join(isolatedDir, "work");
  const sessionDir = join(isolatedDir, "sessions");
  await mkdir(workDir, { mode: 0o700 });
  await mkdir(sessionDir, { mode: 0o700 });
  if (metrics) metrics.directoryMs += performance.now() - setup;

  // The Go bridge owns deadlines. A task never shares sockets, credentials or
  // provider registrations with another task, even on the prewarmed path.
  const dispatcher = new Agent({ connectTimeout: 30_000, headersTimeout: 0, bodyTimeout: 0 });
  setGlobalDispatcher(dispatcher);
  let modelRuntime;
  let session;
  let result;
  try {
    const creating = performance.now();
    modelRuntime = await pi.ModelRuntime.create(process.env.YINGCE_AGENT_MODEL_RUNTIME === "memory" ? {
      credentials: new ai.InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    } : {
      authPath: join(isolatedDir, "auth.json"), modelsPath: join(isolatedDir, "models.json"),
    });
    if (metrics) metrics.modelRuntimeMs = performance.now() - creating;
    result = await runSession(request, { agentDir, workDir, sessionDir, modelRuntime, metrics, pi, ai, Type }, value => { session = value; });
  } finally {
    const closing = performance.now();
    try {
      session?.dispose();
    } finally {
      try {
        await modelRuntime?.dispose();
      } finally {
        await dispatcher.destroy();
      }
    }
    if (metrics) metrics.disposeMs = performance.now() - closing;
  }
  if (metrics) {
    const cpu = process.cpuUsage();
    const processMs = performance.now();
    Object.assign(metrics, {
      cpuUserUs: cpu.user, cpuSystemUs: cpu.system, maxRSSKiB: process.resourceUsage().maxRSS,
      processMs, elapsedMs: prewarm ? processMs - metrics.bindMs : processMs,
    });
  }
  emit("settled", { ...result, sdkBundleState, metrics });
}

function modelToolPayload(request, purpose, messages, declared) {
  const id = request.features?.toolSchemaId;
  const tools = request.tools ?? [];
  if (purpose === "conversation" && typeof id === "string" && id && tools.length === declared.length) {
    // Pi resolves the active set from the transcript. Never reference the
    // server's frozen schema if the SDK has changed a name, body or constraint.
    const active = new Map(declared.map(tool => [tool.name, tool]));
    const exact = active.size === tools.length && tools.every(tool => {
      const current = active.get(tool.name);
      return current && current.description === (tool.description || tool.name)
        && isDeepStrictEqual(current.parameters, tool.parameters ?? { type: "object", properties: {} });
    });
    if (exact) {
      return {
        toolSchemaId: id,
        toolNames: tools.map(tool => tool.name),
        messages: messages.map(message => {
          if (message.role !== "system" || !(message.toolsAdded || message.toolsRemoved)) return message;
          const { toolsAdded, toolsRemoved, ...copy } = message;
          return copy;
        }),
      };
    }
  }
  return { messages, tools: declared.map(({ name, description, parameters }) => ({ name, description, parameters })) };
}

async function runSession(request, { agentDir, workDir, sessionDir, modelRuntime, metrics, pi, ai, Type }, onSession) {
  const { SettingsManager, SessionManager, DefaultResourceLoader, createAgentSession } = pi;
  const { createAssistantMessageEventStream, getCurrentTools } = ai;
  // Lifecycle state, not prompt wording, identifies SDK summarization calls.
  // Keep the id through the closing event delivery so the requested/end pair
  // can always be correlated, while the closing phase no longer labels a
  // following normal model request as a summary request.
  let activeCompaction = null;
  const eventChain = { current: Promise.resolve() };
  let modelTaskId;
  const pauseReasons = new Set(["awaiting_approval", "awaiting_browser", "awaiting_media_batch", "awaiting_media", "awaiting_user"]);
  const registering = performance.now();
  modelRuntime.registerProvider(providerID, {
    name: "万世映画模型任务",
    baseUrl: "http://agent-runtime.invalid/v1",
    apiKey: "managed-by-go-bridge",
    api,
    authHeader: false,
    models: [{
      id: request.model.id,
      name: request.model.name || request.model.id,
      api,
      reasoning: Boolean(request.model.reasoning),
      // 档位由 Go 按运行策略和模型能力决定；这里只声明支持思考，避免 SDK 按自身档位表裁剪。
      input: request.model.input?.length ? request.model.input : ["text", "image"],
      cost: request.model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: Math.max(1, Number(request.model.contextWindow || 128000)),
      maxTokens: Math.max(1, Number(request.model.maxTokens || 8192)),
    }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const partial = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "pending",
        timestamp: Date.now(),
      };
      void (async () => {
        stream.push({ type: "start", partial });
        // 审批暂停时 session.abort() 是异步生效的，SDK 可能在它生效前就开下一轮。
        // 这一轮不能发给服务端：运行正在等审批，再跑一步会多计一次费，
        // 新的工具调用还会和待审批的调用对不上，让整轮以检查点校验失败收场。
        if (pausedForApproval) {
          stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted", errorMessage: "paused for approval" } });
          stream.end();
          return;
        }
        try {
          const purpose = activeCompaction?.phase === "summarizing" ? "compaction" : "conversation";
          // Deliver lifecycle events/snapshots before scheduling the next request.
          // In particular, compaction must be visible before its model call begins.
          await eventChain.current;
          const declared = getCurrentTools(context.messages);
          if (declared.some(tool => !names.has(tool.name))) throw new Error("Unexpected Agent tool in transcript");
          const result = await bridge(request, "/model", {
            modelId: model.id,
            purpose,
            ...modelToolPayload(request, purpose, context.messages, declared),
            thinkingLevel: options?.reasoning ?? "off",
            contextUsage: session.getContextUsage(),
          }, options?.signal, metrics);
          if (result.pause === true) {
            if (!pauseReasons.has(result.reason)) throw new Error("Unrecognized Agent pause reason");
            pausedForApproval = true;
            emit("approval_wait", { reason: result.reason });
            stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted", errorMessage: "paused for approval" } });
            stream.end();
            return;
          }
          if (purpose === "conversation") modelTaskId = result.modelTaskId;
          if (!result.text && !result.toolCalls?.length && !result.reasoningPassback) {
            throw new Error("Agent model bridge returned an empty response");
          }
          for (const text of result.steeringMessages ?? []) {
            await session.steer(text);
          }
          const message = createMessage(model, result);
          let contentIndex = 0;
          const thinking = message.content.find((item) => item.type === "thinking");
          if (thinking) {
            partial.content.push(thinking);
            contentIndex++;
          }
          if (result.text) {
            partial.content.push({ type: "text", text: result.text });
            stream.push({ type: "text_start", contentIndex, partial });
            stream.push({ type: "text_delta", contentIndex, delta: result.text, partial });
            stream.push({ type: "text_end", contentIndex, content: result.text, partial });
            contentIndex++;
          }
          for (const call of result.toolCalls ?? []) {
            const toolCall = message.content.find((item) => item.type === "toolCall" && item.id === call.id);
            partial.content.push(toolCall);
            stream.push({ type: "toolcall_start", contentIndex, partial });
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
            contentIndex++;
          }
          stream.push({ type: "done", reason: message.stopReason, message });
          stream.end(message);
        } catch (error) {
          stream.push({ type: "error", reason: "error", error: {
            ...partial,
            stopReason: "error",
            errorMessage: error instanceof Error ? error.message : String(error),
          } });
          stream.end();
        }
      })();
      return stream;
    },
  });

  const model = modelRuntime.getModel(providerID, request.model.id);
  if (!model) throw new Error("Agent model registration failed");
  if (metrics) metrics.providerMs = performance.now() - registering;

  let session;
  // 等审批、页面回执或后台媒体任务时停止本轮，恢复由服务端接管。
  let pausedForApproval = false;
  let pausedCallId;
  let calls = new Map();
  const executedToolCalls = new Set();
  // Go checks a single ordered CallIndex. Never let SDK defaults select host tools.
  const defining = performance.now();
  const names = new Set();
  const reserved = new Set(["bash", "powershell", "read", "write", "edit", "grep", "find", "ls", "codemode", "tool_search"]);
  for (const { name } of request.tools ?? []) {
    if (typeof name !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name) || reserved.has(name) || names.has(name)) {
      throw new Error("Invalid or reserved Agent tool name");
    }
    names.add(name);
  }
  const tools = (request.tools ?? []).map((tool) => ({
    name: tool.name,
    label: tool.label || tool.name,
    description: tool.description || tool.name,
    parameters: Type.Unsafe(tool.parameters ?? { type: "object", properties: {} }),
    executionMode: "sequential",
    async execute(toolCallId, params, signal) {
      // SDK 在 execute 之前拒绝的调用也要先写回 Go 的调用游标。
      await eventChain.current;
      if (pausedForApproval || signal?.aborted) throw new Error("Operation aborted");
      executedToolCalls.add(toolCallId);
      const result = await bridge(request, "/tool", {
        callId: toolCallId,
        modelTaskId,
        name: tool.name,
        arguments: params,
      }, signal, metrics);
      if (result.pause) {
        pausedForApproval = true;
        pausedCallId = toolCallId;
        const reason = result.reason ?? "awaiting_approval";
        emit("approval_wait", { reason, approvalId: result.approvalId, toolName: tool.name, callId: toolCallId });
        // abort() waits for this very execute() to finish. Drain it after prompt().
        aborting = session.abort();
        return {
          content: [{ type: "text", text: result.content || "操作正在等待用户审批。" }],
          details: { approvalId: result.approvalId, paused: true, reason },
          isError: true,
          terminate: true,
        };
      }
      // 工具结果必须是非空文本：交回 "null" 会让模型返回空回复。
      let text = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? result ?? {});
      if (!text || text === "null") text = JSON.stringify({ error: "工具没有返回结果" });
      return {
        content: [{ type: "text", text }],
        details: result.details,
        isError: Boolean(result.isError),
        terminate: Boolean(result.terminate),
      };
    },
  }));

  if (metrics) metrics.toolsMs = performance.now() - defining;
  const restoring = performance.now();
  let sessionManager;
  if (request.sessionJSONL) {
    const sessionFile = join(sessionDir, "session.jsonl");
    await writeFile(sessionFile, request.sessionJSONL, { mode: 0o600, flag: "wx" });
    sessionManager = SessionManager.open(sessionFile, sessionDir, workDir);
  } else {
    sessionManager = SessionManager.create(workDir, sessionDir);
  }
  if (metrics) metrics.historyMs = performance.now() - restoring;
  const loadingResources = performance.now();
  // 严格隔离：不探索文件系统的 packages/skills/extensions/项目配置。
  // 技能由服务端的读取工具提供，这里不再按路径加载；projectTrusted=false 让 SDK
  // 不读取 <cwd>/.pi 设置，也不向上层目录收集 .agents/skills。
  // 同一个设置管理器也交给 createAgentSession，否则 SDK 会另建一个读文件的实例。
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir,
    noExtensions: true,
    // Platform connections are governed by the Go bridge; never discover host MCP servers.
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalSkillPaths: [],
    systemPrompt: request.systemPrompt,
    settingsManager,
  });
  await resourceLoader.reload();
  if (metrics) metrics.resourceLoaderMs = performance.now() - loadingResources;

  const contextWindow = Math.max(1, Number(request.model?.contextWindow || 128000));
  let aborting;
  const creating = performance.now();
  ({ session } = await createAgentSession({
    cwd: workDir,
    agentDir,
    settingsManager,
    modelRuntime,
    model,
    resourceLoader,
    sessionManager,
    customTools: tools,
    tools: [...names],
  }));
  onSession(session);
  if (metrics) metrics.sessionMs = performance.now() - creating;
  for (const actual of [session.getActiveToolNames(), session.getCallableToolNames()]) {
    if (actual.length !== names.size || new Set(actual).size !== names.size || actual.some(name => !names.has(name))) {
      throw new Error("Agent tool activation differs from the server allowlist");
    }
  }

  const compactionConfig = request.compaction || {
    enabled: true,
    reserveTokens: Math.max(1024, Math.ceil(contextWindow * 0.2)),
    keepRecentTokens: Math.min(20000, Math.max(1024, Math.floor(contextWindow * 0.2))),
  };

  session.settingsManager.applyOverrides({
    compaction: compactionConfig,
    // 重试只由 Go 模型桥决定（按上游真实 HTTP 状态区分临时故障与参数错误）；
    // 这里再重试一层会让 400 也被重发、让 500 被重试 3×3 次。
    retry: { enabled: false },
  });

  let runtimeError = null;
  // 事件链串行执行。已有一次快照在排队时，它执行时读到的已是最新文件，
  // 不必为每条新条目再整份上传一次。
  let snapshotQueued = false;
  let lastSnapshot = request.sessionJSONL || "";
  let useDelta = request.features?.snapshotDelta === true;
  let revision = request.features?.snapshotRevision;
  let prefixHash;
  let prefixBytes = 0;
  let toolSnapshotPending = false;
  if (useDelta && lastSnapshot && revision > 0) {
    const newline = lastSnapshot.indexOf("\n");
    let header;
    try { if (newline >= 0) header = JSON.parse(lastSnapshot.slice(0, newline)); } catch { /* Full snapshot validation handles legacy files. */ }
    if (header?.type !== "session" || header.version !== 3 || !header.id) revision = 0;
  }
  request.sessionJSONL = undefined;
  const deliverSnapshot = async (sessionJSONL, final = false) => {
    if (lastSnapshot === sessionJSONL) return;
    const started = performance.now();
    // Parent sessions have no revision in this run. Migration or a changed
    // prefix also needs the original, server-validated full snapshot path.
    const delta = useDelta && Number.isSafeInteger(revision) && revision > 0
      && lastSnapshot.endsWith("\n") && sessionJSONL.endsWith("\n") && sessionJSONL.startsWith(lastSnapshot);
    const content = delta ? sessionJSONL.slice(lastSnapshot.length) : sessionJSONL;
    const bytes = Buffer.byteLength(content);
    if (delta && !prefixHash) {
      prefixHash = createHash("sha256").update(lastSnapshot);
      prefixBytes = Buffer.byteLength(lastSnapshot);
    }
    const packet = delta ? {
      type: "session_snapshot_delta", baseRevision: revision, baseBytes: prefixBytes,
      baseHash: prefixHash.copy().digest("hex"), append: content, final,
    } : { type: "session_snapshot", sessionJSONL };
    packet.contextUsage = session.getContextUsage();
    const ack = await bridge(request, "/event", packet, undefined, metrics);
    if (delta && (ack.ok !== true || ack.revision !== revision + 1)) {
      // An uncertain ACK is never a license to overwrite a newer runner.
      throw new Error("Agent snapshot delta was not acknowledged");
    }
    if (useDelta) {
      if (!Number.isSafeInteger(ack.revision) || ack.revision <= 0 || ack.ok !== true) {
        useDelta = false;
      } else {
        revision = ack.revision;
        if (!delta) {
          prefixHash = createHash("sha256");
          prefixBytes = 0;
        }
        prefixHash.update(content);
        prefixBytes += bytes;
      }
    }
    if (metrics) {
      const duration = performance.now() - started;
      metrics.snapshotMs += duration;
      metrics.snapshotBytes += bytes;
      metrics.snapshots++;
      if (delta) metrics.snapshotDeltaCount++;
      if (toolSnapshotPending) metrics.toolSnapshotMs += duration;
    }
    toolSnapshotPending = false;
    lastSnapshot = sessionJSONL;
  };
  const readSnapshot = async file => {
    const started = performance.now();
    const body = await readFile(file, "utf8");
    if (metrics) metrics.snapshotReadMs += performance.now() - started;
    return body;
  };
  const enqueueEvent = (payload) => {
    const pending = eventChain.current.then(() => bridge(request, "/event", payload));
    eventChain.current = pending;
    return pending;
  };
  const enqueueSessionSnapshot = () => {
    if (snapshotQueued) return;
    snapshotQueued = true;
    eventChain.current = eventChain.current.then(async () => {
      snapshotQueued = false;
      const sessionFile = sessionManager.getSessionFile();
      if (!sessionFile) return;
      let sessionJSONL;
      try {
        sessionJSONL = await readSnapshot(sessionFile);
      } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
      }
      await deliverSnapshot(sessionJSONL);
    });
  };

  // Only aggregate SDK diagnostics. Tool start/end can also describe skipped calls.
  const sdkEvents = { text_delta: 0, thinking_delta: 0, tool_execution_start: 0, tool_execution_update: 0, tool_execution_end: 0 };
  let assistantOpen = false;
  session.subscribe((event) => {
    // The provider already publishes browser deltas in Go. Pi's nested updates
    // are provisional, never execution receipts or another source of UI text.
    if (event.type === "message_update") {
      const type = event.assistantMessageEvent.type;
      if (type === "text_delta" || type === "thinking_delta") sdkEvents[type]++;
    } else if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      sdkEvents[event.type]++;
    } else if (event.type === "message_start" && event.message?.role === "assistant" && !pausedForApproval) {
      assistantOpen = true;
      enqueueEvent({ type: "message_start", role: "assistant" });
    } else if (event.type === "message_end") {
      const message = event.message;
      if (message?.role === "toolResult" && message.isError && !executedToolCalls.has(message.toolCallId)) {
        const error = message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
        const call = calls.get(message.toolCallId);
        if (pausedCallId && call && call.index > calls.get(pausedCallId)?.index &&
            call.name === message.toolName && error === "Operation aborted") {
          // AgentSession persists this message immediately after its synchronous listeners.
          // Match one batch only. Go cross-checks the pause and any actual receipts.
          message.details = { ...message.details, deferredByCallId: pausedCallId };
        } else if (!pausedForApproval && call && call.name === message.toolName &&
            (!names.has(call.name) || error.startsWith("Validation failed for tool "))) {
          enqueueEvent({
            type: "tool_validation_failed",
            modelTaskId,
            callId: message.toolCallId,
            toolName: message.toolName,
            arguments: call.arguments,
            error: names.has(call.name) ? error.split("\n\nReceived arguments:")[0] : "undeclared_tool",
          });
        }
      }
      if (message?.role !== "assistant" || !assistantOpen) return;
      assistantOpen = false;
      if (pausedForApproval) {
        enqueueEvent({ type: "message_end", role: "assistant", interrupted: true });
        return;
      }
      if (message.stopReason === "error" || message.stopReason === "aborted" || message.errorMessage) {
        runtimeError = new Error(message.errorMessage || "Agent assistant message failed");
        enqueueEvent({ type: "message_end", role: "assistant", interrupted: true });
        return;
      }
      // Reset only for a completed assistant message. Overflow can recover in this prompt.
      runtimeError = null;
      executedToolCalls.clear();
      calls = new Map(message.content.filter(part => part.type === "toolCall")
        .map((call, index) => [call.id, { name: call.name, arguments: call.arguments, index }]));
      enqueueEvent({ type: "message_end", role: "assistant", contextUsage: session.getContextUsage() });
    } else if (event.type === "turn_end" && event.toolResults?.length) {
      // Ordinary messages are persisted without entry_appended. Flush a complete
      // batch before the next /model, never once per tool event or partial token.
      toolSnapshotPending = true;
      enqueueSessionSnapshot();
    } else if (event.type === "entry_appended") {
      enqueueSessionSnapshot();
    } else if (event.type === "compaction_start" || event.type === "compaction_end") {
      // Persist the compaction entry before reporting it to the server. If event
      // delivery fails, the summary and retained tail are still recoverable.
      if (event.type === "compaction_start") activeCompaction = { id: crypto.randomUUID(), phase: "summarizing", started: performance.now() };
      const compaction = activeCompaction;
      if (event.type === "compaction_end" && compaction) {
        if (metrics) metrics.compactionMs += performance.now() - compaction.started;
        compaction.phase = "closing";
      }
      if (event.type === "compaction_end") enqueueSessionSnapshot();
      const eventDelivery = enqueueEvent({
        type: event.type,
        compactionId: compaction?.id,
        reason: event.reason,
        aborted: event.aborted,
        willRetry: event.willRetry,
        errorMessage: event.errorMessage,
        hasResult: Boolean(event.result),
        tokensBefore: event.result?.tokensBefore,
        estimatedTokensAfter: event.result?.estimatedTokensAfter,
        contextUsage: session.getContextUsage(),
      });
      if (event.type === "compaction_end" && compaction) {
        eventDelivery.then(
          () => {
            if (activeCompaction === compaction) activeCompaction = null;
          },
          () => {
            if (activeCompaction === compaction) activeCompaction = null;
          },
        );
      }
    }
  });

  try {
    await session.prompt(request.prompt);
  } catch (error) {
    if (!pausedForApproval) throw error;
  }
  await aborting;
  await eventChain.current;
  if (runtimeError && !pausedForApproval) throw runtimeError;
  const sessionFile = sessionManager.getSessionFile();
  await deliverSnapshot(await readSnapshot(sessionFile), true);
  return {
    sdkEvents,
    contextUsage: session.getContextUsage(),
    entries: sessionManager.getEntries().length,
  };
}

export function startAgent(prewarm = false) {
  let sdkBundleState = "unknown";
  return run(prewarm, state => {
    sdkBundleState = state;
    // Only the independent service requests a one-shot status message.
    // No prompt or user data has been read at this point.
    if (process.env.YINGCE_AGENT_BUNDLE_STATUS === "1" && process.connected) {
      process.send(state, () => { if (process.connected) process.disconnect(); });
    }
  }).catch((error) => {
    emit("runtime_error", { sdkBundleState, message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  });
}

if (import.meta.main) await startAgent();
