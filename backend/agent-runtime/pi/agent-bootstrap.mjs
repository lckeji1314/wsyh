// The parent authorizes prewarming only for an isolated, single-use child.
// The compatibility entry never emits a readiness line to older parents.
import { externalSDKFiles, loadSDKBundle, sdkBundleInputs, startAgent } from "./agent-runtime.mjs";

// Bun is used only by the optional image build stage. All four roots are
// public exports, resolved against the same npm ci tree as the fallback.
const sdkEntry = `
export { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
export { createAssistantMessageEventStream, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
export { Type } from "typebox";
export { Agent, setGlobalDispatcher } from "undici";
`;

// https://github.com/earendil-works/pi/blob/v1.12.0/LICENSE
// The npm tarballs declare MIT but do not include this notice.
const piLicense = `MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const photon = "@silvia-odwyer/photon-node";

async function buildSDK(output) {
  const { mkdir, readFile, readdir, writeFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { createHash } = await import("node:crypto");
  const { isAbsolute, join } = await import("node:path");
  if (!globalThis.Bun || !output || !isAbsolute(output)) {
    throw new Error("Use bun agent-bootstrap.mjs --build-sdk-bundle <absolute output directory>");
  }
  const root = fileURLToPath(new URL(".", import.meta.url));
  const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
  const notices = [
    "Agent SDK bundle. Original works are combined into a Node ESM build. Full installed packages are retained under node_modules.",
    "Pi 1.12.0 packages, https://github.com/earendil-works/pi/blob/v1.12.0/LICENSE",
    piLicense,
  ];
  for (const [path, pinned] of Object.entries(lock.packages)) {
    if (!path) continue;
    const dir = join(root, path);
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    if (pkg.version !== pinned.version) throw new Error(`Unpinned SDK dependency: ${path}`);
    if (pkg.name?.startsWith("@earendil-works/pi-") && pkg.version !== "1.12.0") {
      throw new Error("Review the Pi SDK bundle attribution before changing Pi versions");
    }
    const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
    notices.push([path, pkg.version, pkg.license, author, pkg.repository?.url].filter(Boolean).join(" | "));
    if (pkg.name === "data-uri-to-buffer") {
      const readme = await readFile(join(dir, "README.md"), "utf8");
      const offset = readme.indexOf("(The MIT License)");
      if (offset < 0) throw new Error("Missing data-uri-to-buffer license");
      notices.push(readme.slice(offset));
    }
    for (const file of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (file.isFile() && /^(licen[cs]e|copying|notice|copyright|authors)([._-]|$)/i.test(file.name)) {
        notices.push(await readFile(join(dir, file.name), "utf8"));
      }
    }
  }
  const { publicPath, sha256: externals } = await externalSDKFiles();
  const build = await Bun.build({
    entrypoints: [fileURLToPath(import.meta.url)], target: "node", format: "esm", env: "disable",
    external: ["standardwebhooks", photon],
    plugins: [{
      name: "agent-sdk-entry",
      setup(builder) {
        builder.onLoad({ filter: /[/\\]agent-bootstrap\.mjs$/ }, () => ({ contents: sdkEntry, loader: "js" }));
      },
    }],
  });
  if (!build.success || build.outputs.length !== 1) throw new Error(`Agent SDK build failed: ${build.logs.join("\n")}`);
  // Bun 1.3.9 preserves the bare specifier on external dynamic imports,
  // even when onResolve returns a different path. Change only this import
  // and fail the build if a new SDK or bundler changes its shape.
  const parts = (await build.outputs[0].text()).split(`import("${photon}")`);
  if (parts.length !== 2) throw new Error("Unexpected Photon dynamic import count");
  const bytes = Buffer.from(parts.join(`import(${JSON.stringify(publicPath)})`));
  const text = notices.join("\n\n") + "\n";
  const meta = {
    format: 1, bun: Bun.version, inputs: await sdkBundleInputs(), externals,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    notice: createHash("sha256").update(text).digest("hex"),
  };
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "agent-sdk.NOTICE.txt"), text);
  await writeFile(join(output, "agent-sdk.bundle.mjs"), bytes);
  await writeFile(join(output, "agent-sdk.bundle.json"), JSON.stringify(meta) + "\n");
}

// This subcommand runs as the final image user, offline and without stdin.
// Probe the in-memory configuration and the real WASM codec, then exit
// without creating an Agent session or accepting a bridge request.
async function verifySDK() {
  process.env.PI_OFFLINE = "1";
  const { sdkBundleState, bundle, publicPath } = await loadSDKBundle(true);
  if (!bundle) return sdkBundleState;
  if (typeof bundle.createAgentSession !== "function" ||
      typeof bundle.Type?.Object !== "function" || typeof bundle.getCurrentTools !== "function") return "invalid";
  const hooks = await import("standardwebhooks");
  if (typeof hooks.Webhook !== "function") return "invalid";
  const { PhotonImage } = (await import(publicPath)).default;
  const pixel = Uint8Array.of(28, 56, 112, 255);
  const image = new PhotonImage(pixel.slice(), 1, 1);
  let decoded;
  try {
    decoded = PhotonImage.new_from_byteslice(image.get_bytes());
    if (decoded.get_width() !== 1 || decoded.get_height() !== 1 ||
        !Buffer.from(decoded.get_raw_pixels()).equals(pixel)) return "invalid";
  } finally {
    decoded?.free();
    image.free();
  }
  const runtime = await bundle.ModelRuntime.create({
    credentials: new bundle.InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  });
  await runtime.dispose();
  return "ready";
}

// A killed owner cannot abort a bridge fetch or reap its child. An idle
// child normally observes EOF immediately. A bound child may already have
// consumed all input and be waiting minutes for a response. Only consecutive
// positive evidence of owner loss should terminate it. This timer does not
// keep an otherwise finished runtime alive.
async function start() {
  const owner = process.ppid;
  let misses = 0;
  const monitor = setInterval(() => {
    let missing = process.platform !== "win32" && process.ppid !== owner;
    if (!missing && owner > 0) {
      try {
        process.kill(owner, 0);
      } catch (error) {
        missing = error.code === "ESRCH";
      }
    }
    misses = missing ? misses + 1 : 0;
    if (misses >= 2) process.exit(1);
  }, 1000).unref();

  try {
    await startAgent(process.env.YINGCE_AGENT_PREWARM === "1");
  } finally {
    clearInterval(monitor);
  }
}

if (process.argv[2] === "--build-sdk-bundle") await buildSDK(process.argv[3]);
else if (process.argv[2] === "--verify-sdk-bundle") {
  const sdkBundleState = await verifySDK().catch(() => "invalid");
  process.stdout.write(JSON.stringify({ sdkBundleState }) + "\n");
  if (sdkBundleState !== "ready") process.exitCode = 1;
} else await start();
