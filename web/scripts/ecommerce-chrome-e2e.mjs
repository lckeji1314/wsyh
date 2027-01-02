/** Real Chrome test for the production ecommerce route, backed only by local fixtures.
 * Run from web/ with node scripts/ecommerce-chrome-e2e.mjs (requires Chrome, Bun and local frontend dependencies).
 * A test copy under .local/tmp keeps IndexedDB and downloads separate.
 * Default --all uses in-process HTTP fixtures. Only use --go-fixture with WSYH_QA_GO=39173
 * and the disposable Go TestEcommerceBrowserAcceptance fixture already listening.
 * That test requires WSYH_ECOMMERCE_QA_BROWSER=1 and a timeout over 35 minutes.
 * Bundling reuses web/node_modules/.vite/deps/_metadata.json from project dependencies.
 * --continue-approved only resumes the same Go fixture after explicit approval of its source image.
 * The optional --watch mode accepts a single action via .local/tmp/wsqa-browser/control.json.
 */
import WebSocket, { WebSocketServer } from "ws";

import { createServer as createHttpServer } from "node:http";
import { sep, extname } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join, relative } from "node:path";
import fs from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const scripts = dirname(fileURLToPath(import.meta.url)),
    root = resolve(scripts, "../.."),
    scratch = join(root, ".local/tmp/wsqa-browser"),
    web = join(scratch, "web");
const watch = process.argv.includes("--watch");
const browser = process.env.CHROME_BIN || join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe");
const log = (...v) => console.log(new Date().toISOString().slice(11, 19), ...v);
function rules(p) {
    let dir = dirname(p);
    assert(!relative(root, dir).startsWith(".."));
    for (;;) {
        for (const f of ["AGENTS.md", "AGENTS.override.md"]) if (fs.existsSync(join(dir, f))) fs.readFileSync(join(dir, f), "utf8");
        if (dir === root) break;
        dir = dirname(dir);
    }
}
function save(p, content) {
    rules(p);
    fs.writeFileSync(p, content);
}
function folder(p) {
    if (!fs.existsSync(p)) {
        rules(p);
        fs.mkdirSync(p, { recursive: true });
    }
    return p;
}
function copy() {
    folder(scratch);
    for (const part of ["web/src", "web/build", "backend/internal"]) {
        const src = join(root, part),
            dst = join(scratch, part);
        fs.cpSync(src, dst, {
            recursive: true,
            filter: (p, q) => {
                if (part === "backend/internal" && !fs.statSync(p).isDirectory() && !p.endsWith(".json") && !p.endsWith(".json.gz")) return false;
                rules(q);
                return true;
            },
        });
    }
    for (const f of ["web/index.html", "web/package.json", "web/tsconfig.json", "web/postcss.config.mjs", "web/vite.config.ts", "VERSION", "CHANGELOG.md"]) save(join(scratch, f), fs.readFileSync(join(root, f)));
    const deps = join(web, "node_modules");
    if (!fs.existsSync(deps)) {
        rules(deps);
        fs.symlinkSync(join(root, "web/node_modules"), deps, "junction");
    }
}
const reuse = process.argv.includes("--reuse-site");
if (!reuse) {
    copy();
    const exe =
        process.env.BUN_BIN ||
        (process.platform === "win32"
            ? (process.env.PATH || "")
                  .split(";")
                  .flatMap((folder) => [join(folder, "bun.exe"), join(folder, "node_modules/bun/bin/bun.exe")])
                  .find((f) => fs.existsSync(f))
            : undefined) ||
        "bun";
    const result = spawnSync(exe, [join(scripts, "ecommerce-bun-e2e.mjs")], { cwd: root, windowsHide: true, stdio: "inherit", timeout: 420000 });
    if (result.status !== 0) throw result.error || Error("Offline build failed");
}
assert(fs.existsSync(join(scratch, "site/index.html")), "Missing isolated site");

function png(i) {
    const w = 1024,
        h = 1024,
        b = Buffer.alloc(h * (3 * w + 1));
    for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
            const k = y * (3 * w + 1) + 1 + 3 * x,
                edge = Math.abs(x - 512);
            let rgb = [247, 246, 242];
            const body = y > 285 && y < 878 && edge < 198 && Math.hypot(Math.max(0, edge - 155), Math.max(0, Math.abs(y - 582) - 251)) < 43;
            if (body) rgb = i === 1 ? [31, 115, 162] : [23, 83, 128];
            if (edge < 100 && y >= 176 && y <= 324) rgb = [38, 69, 88];
            if (edge < 119 && y > 142 && y < 246) rgb = [57, 78, 98];
            if (body && Math.hypot(x - 512, y - 522) < 67) rgb = [233, 237, 240];
            if (body && edge < 89 && y > 639 && y < 651) rgb = [229, 235, 240];
            if (body && i === 2 && edge < 70 && y > 671 && y < 681) rgb = [175, 218, 212];
            for (let j = 0; j < 3; j++) b[k + j] = rgb[j] + (body ? Math.round((x - 512) / 18) : 0);
        }
    const chunk = (n, v) => {
        const raw = Buffer.concat([Buffer.from(n), v]),
            q = Buffer.alloc(raw.length + 8);
        q.writeUInt32BE(v.length);
        raw.copy(q, 4);
        q.writeUInt32BE(crc32(raw), raw.length + 4);
        return q;
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(w);
    head.writeUInt32BE(h, 4);
    head[8] = 8;
    head[9] = 2;
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(b)), chunk("IEND", Buffer.alloc(0))]);
}
const photos = ["蓝色水瓶-正面", "蓝色水瓶-侧面", "蓝色水瓶-细节"].map((n, i) => {
    const path = join(scratch, n + ".png");
    save(path, png(i));
    return path;
});
const ctx = { userId: "qa-user", photos, projects: new Map(), tasks: new Map(), assets: new Map(), resources: new Map(), files: new Map(), counters: {}, requests: [] };
let useGo = false,
    base = "",
    server;
const modules = ["associations", "batch", "task", "project", "media", "shell"];
async function load(name) {
    const f = join(scripts, "ecommerce-" + name + "-e2e.mjs");
    if (!fs.existsSync(f)) return {};
    return import("./ecommerce-" + name + "-e2e.mjs?r=" + fs.statSync(f).mtimeMs);
}
const unknown = new Set();
async function api(request, res) {
    const url = new URL(request.url, base || "http://127.0.0.1");
    if (!url.pathname.startsWith("/api/")) throw Error("non-API path");
    const items = [];
    for await (const item of request) items.push(item);
    const raw = Buffer.concat(items),
        headers = request.headers;
    const path = url.pathname.slice(4),
        method = request.method,
        query = url.searchParams;
    ctx.requests.push(method + " " + path);
    if (method !== "GET" && !path.includes("/access")) log("HTTP", method, path);
    if (useGo) {
        const target = "http://127.0.0.1:39173" + url.pathname + url.search;
        const h = new Headers();
        for (const name of ["content-type", "accept", "cookie", "range", "if-none-match", "x-request-id", "x-canvas-expected-user", "x-idempotency-key", "idempotency-key"]) if (headers[name]) h.set(name, headers[name]);
        const result = await fetch(target, { method, body: raw.length ? raw : undefined, headers: h, redirect: "error" });
        return send(result, res);
    }
    const body = raw.length && String(headers["content-type"]).includes("json") ? JSON.parse(raw.toString()) : null;
    for (const key of modules) {
        const handler = (await load(key))[key + "Response"];
        if (!handler) continue;
        const response = await handler({ method, path, body, raw, headers, query }, ctx);
        if (response === undefined) continue;
        if (response instanceof Response) return send(response, res);
        return send(Response.json({ code: 0, data: response, msg: "ok" }), res);
    }
    if (!unknown.has(method + path)) {
        unknown.add(method + path);
        log("UNHANDLED", method, path);
    }
    return send(Response.json({ code: 404, msg: "未知离线测试路径", data: null }, { status: 404 }), res);
}
async function send(r, res) {
    for (const [key, value] of r.headers) if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(key)) res.setHeader(key, value);
    const cookies = r.headers.getSetCookie?.();
    if (cookies?.length) res.setHeader("set-cookie", cookies);
    if (!r.ok) log("RESPONSE", r.status, res.req.url.split("?")[0]);
    res.statusCode = r.status;
    const body = Buffer.from(await r.arrayBuffer());
    res.setHeader("content-length", body.length);
    res.end(body);
}
async function start() {
    const dir = join(root, "web/node_modules/.vite/deps");
    const allowed = new Set(fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".js")) : []);
    const outputDir = join(scratch, "site");
    const serve = createHttpServer(async (req, res) => {
        try {
            const p = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
            res.setHeader("Content-Security-Policy", "connect-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; frame-src 'self' blob:");
            if (p.startsWith("/api/")) return await api(req, res);
            let file;
            if (p.startsWith("/qa-deps/") && allowed.has(p.slice(9))) file = join(dir, p.slice(9));
            else {
                for (const basePath of [outputDir, join(root, "web/public")]) {
                    const f = resolve(basePath, "." + p);
                    if (f.startsWith(resolve(basePath) + sep) && fs.existsSync(f) && fs.statSync(f).isFile()) {
                        file = f;
                        break;
                    }
                }
                if (!file && !extname(p)) file = join(outputDir, "index.html");
            }
            if (!file) {
                res.writeHead(404);
                res.end();
                return;
            }
            const type =
                {
                    ".js": "text/javascript",
                    ".html": "text/html",
                    ".css": "text/css",
                    ".woff2": "font/woff2",
                    ".woff": "font/woff",
                    ".png": "image/png",
                    ".svg": "image/svg+xml",
                    ".json": "application/json",
                    ".webp": "image/webp",
                    ".wasm": "application/wasm",
                }[extname(file)] || "application/octet-stream";
            res.writeHead(200, { "content-type": type, "cache-control": "private,max-age=120" });
            fs.createReadStream(file).pipe(res);
        } catch (e) {
            log("QA server", e.message);
            if (!res.headersSent) res.writeHead(500);
            res.end();
        }
    });
    const realtime = new WebSocketServer({ noServer: true });
    serve.on("upgrade", (req, socket, head) => {
        if (useGo || !/^\/api\/canvas-projects\/[a-zA-Z0-9_-]+\/realtime(?:\?|$)/.test(req.url)) return socket.destroy();
        realtime.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ type: "welcome", selfId: "local-test", peers: [] })));
    });
    await new Promise((ok, fail) => {
        serve.once("error", fail);
        serve.listen(0, "127.0.0.1", ok);
    });
    base = "http://127.0.0.1:" + serve.address().port;
    server = {
        close: () =>
            new Promise((done) => {
                for (const ws of realtime.clients) ws.terminate();
                realtime.close();
                serve.closeAllConnections();
                serve.close(done);
            }),
    };
    log("URL", base);
}

const pages = [];
async function pageFor(id) {
    const profile = folder(join(scratch, "profile-" + id + "-" + Date.now())),
        downloadDir = folder(join(scratch, "downloads-" + id + "-" + Date.now()));
    const child = spawn(
        browser,
        [
            "--headless=new",
            "--disable-gpu",
            "--disable-crash-reporter",
            "--renderer-process-limit=2",
            "--disable-dev-shm-usage",
            "--remote-debugging-port=0",
            "--user-data-dir=" + profile,
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-sync",
            "--no-proxy-server",
            "--disable-extensions",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            "--window-size=1520,1040",
            "--disable-component-update",
            "about:blank",
        ],
        { windowsHide: true, stdio: "ignore" },
    );
    child.once("exit", (code, signal) => log("chrome exit", code, signal));
    const active = join(profile, "DevToolsActivePort");
    let url;
    for (let i = 0; i < 300 && !url; i++) {
        await sleep(150);
        if (child.exitCode !== null) throw Error("Chrome closed " + child.exitCode);
        try {
            const port = Number(fs.readFileSync(active, "utf8").split("\n")[0]);
            const ls = await fetch("http://127.0.0.1:" + port + "/json/list").then((r) => r.json());
            url = ls.find((v) => v.type === "page" && v.url === "about:blank")?.webSocketDebuggerUrl;
        } catch {}
    }
    if (!url) {
        child.kill();
        throw Error("no browser target");
    }
    log("chrome connected", id);
    const socket = new WebSocket(url);
    await new Promise((ok, err) => {
        socket.onopen = ok;
        socket.onerror = err;
    });
    let seq = 0;
    const pending = new Map(),
        errors = [];
    const call = (method, params = {}) =>
        new Promise((ok, err) => {
            if (socket.readyState !== WebSocket.OPEN) return err(Error("Browser disconnected"));
            const key = ++seq;
            const timer = setTimeout(() => {
                pending.delete(key);
                err(Error("timeout " + method));
            }, 65000);
            pending.set(key, { ok, err, timer });
            socket.send(JSON.stringify({ id: key, method, params }));
        });
    socket.onclose = () => {
        for (const v of pending.values()) {
            clearTimeout(v.timer);
            v.err(Error("Chrome session ended"));
        }
        pending.clear();
    };
    socket.onmessage = (e) => {
        const v = JSON.parse(e.data);
        if (v.id) {
            const pair = pending.get(v.id);
            if (!pair) return;
            pending.delete(v.id);
            clearTimeout(pair.timer);
            if (v.error) pair.err(Error(v.error.message));
            else pair.ok(v.result);
        }
        if (v.method === "Runtime.exceptionThrown") {
            const msg = v.params.exceptionDetails.exception?.description || v.params.exceptionDetails.text;
            errors.push(msg);
            log("browser error", msg.slice(0, 330));
        }
        if (v.method === "Runtime.consoleAPICalled" && v.params.type === "error")
            log(
                "console",
                v.params.args
                    .map((x) => x.value || x.description || "")
                    .join(" ")
                    .slice(0, 250),
            );
    };
    const evaluate = async (expression) => {
        const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
        if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result?.value;
    };
    const wait = async (expression, timeoutMs = 20000) => {
        const until = Date.now() + timeoutMs;
        let last;
        while (Date.now() < until) {
            try {
                const r = await evaluate(expression);
                if (r) return r;
            } catch (e) {
                last = e;
            }
            await sleep(125);
        }
        throw Error("wait " + expression.slice(0, 190) + " " + (last?.message || ""));
    };
    const q = JSON.stringify;
    const matches = (target, selector, exact) =>
        "Array.from(document.querySelectorAll(" +
        q(selector) +
        ")).filter(el=>el.getClientRects().length && getComputedStyle(el).visibility!=='hidden'&&!el.closest('[inert],[aria-hidden=true]')).find(el=>{const t=(el.innerText||el.textContent||'').replace(/\\s+/g,'');return " +
        (exact ? "t===" : "t.includes(") +
        q(target.replace(/\s+/g, "")) +
        (exact ? "" : ")") +
        "})";
    async function hit(expression) {
        const point = await wait(
            "(()=>{const el=" +
                expression +
                ";if(!el||el.disabled||!el.getClientRects().length)return null;el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()",
            22000,
        );
        await call("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
        await call("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
        await call("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
        await sleep(540);
    }
    const css = (selector) => "document.querySelector(" + q(selector) + ")";
    const page = {
        eval: evaluate,
        wait,
        call,
        sleep,
        log,
        downloadDir,
        errors,
        child,
        socket,
        id,
        async goto(path) {
            assert(path.startsWith("/") && !path.startsWith("//"));
            await call("Page.navigate", { url: base + path });
            await wait("location.origin===" + q(base) + "&&document.readyState!=='loading'", 180000);
            await sleep(430);
        },
        async reload() {
            // Page.reload acknowledges navigation while previous controls may still match.
            const previous = await evaluate("performance.timeOrigin");
            await call("Page.reload", { ignoreCache: true });
            await wait("performance.timeOrigin !== " + q(previous) + " && location.origin === " + q(base) + " && document.readyState !== 'loading'", 120000);
        },
        async click(selector) {
            await hit(css(selector));
        },
        async text(t, selector = "button", exact = true) {
            const expr = matches(t, selector, exact);
            await wait("(()=>{const el=" + expr + ";if(!el||el.disabled||el.getAttribute('aria-disabled')==='true')return false;el.scrollIntoView({block:'center',behavior:'instant'});el.click();return true})()", 30000);
            await sleep(420);
        },
        async fill(selector, value) {
            await wait(css(selector) + "?.getClientRects().length>0");
            await evaluate("(()=>{const x=" + css(selector) + ";x.focus();x.select?.()})()");
            await call("Input.insertText", { text: String(value) });
            await sleep(155);
        },
        async expectWallet(ledger) {
            const { availableMicrocredits, imageAvailableMicrocredits = 0, videoAvailableMicrocredits = 0 } = ledger.account;
            const expected = ((availableMicrocredits + imageAvailableMicrocredits + videoAvailableMicrocredits) / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
            const field = "document.querySelector('.app-workspace-sidebar-checkin-balance .rolling-credit-text .sr-only')?.textContent";
            await wait(field + "===" + q(expected), 15000);
            log("PASS 侧栏余额与服务端一致", id, expected);
        },
        async upload(selector, files) {
            const node = await call("Runtime.evaluate", { expression: css(selector) });
            if (!node.result.objectId) throw Error("No file input " + selector);
            await call("DOM.setFileInputFiles", { files, objectId: node.result.objectId });
            await sleep(360);
        },
        async shot(name) {
            assert(/^[\w-]+$/.test(name));
            await sleep(380);
            const { data } = await call("Page.captureScreenshot", { format: "png", fromSurface: true });
            save(join(scratch, name + ".png"), Buffer.from(data, "base64"));
            log("shot", name);
        },
        async close() {
            if (child.exitCode !== null || child.signalCode) return;
            if (socket.readyState === WebSocket.OPEN)
                try {
                    await Promise.race([call("Browser.close"), sleep(2100)]);
                } catch {}
            socket.close();
            await sleep(420);
            if (child.exitCode === null && !child.signalCode) child.kill();
        },
    };
    pages.push(page);
    await call("Page.enable");
    await call("Runtime.enable");
    await call("Network.enable");
    await call("Network.setBlockedURLs", { urls: ["https://*", "wss://*", "ftp://*"] });
    await call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir });
    await call("Emulation.setDeviceMetricsOverride", { width: 1520, height: 1000, deviceScaleFactor: 1, mobile: false });
    return page;
}
async function report(page) {
    const info = await page.eval(
        "({route:location.pathname+location.search,title:document.title,text:document.body.innerText.substring(0,1100),buttons:[...document.querySelectorAll('button')].filter(e=>e.offsetWidth>0&&!e.closest('[inert]')).map(e=>[e.innerText||e.ariaLabel||e.title,e.disabled]).slice(-42),inputs:[...document.querySelectorAll('input,textarea')].filter(e=>e.offsetWidth>0||e.type==='file').map(e=>[e.type,e.placeholder,e.ariaLabel,e.className,e.value?.substring(0,30)]).slice(-23)})",
    );
    log("screen", JSON.stringify(info));
    log("state", JSON.stringify({ projects: [...ctx.projects.keys()], assets: ctx.assets.size, resources: ctx.resources.size, tasks: ctx.tasks.size, counters: ctx.counters }));
}
const stop = async () => {
    for (const p of pages) await p.close().catch(() => {});
    if (server) await server.close();
};
const current = join(scratch, "control.json");
try {
    await start();
    let page = await pageFor("a");
    let other;
    log("chrome started");
    await page.goto("/ecommerce");
    log("ready");
    const reopen = async () => {
        await other.close();
        other = await pageFor("b");
        return other;
    };
    const run = async (cmd) => {
        log("START", cmd.action);
        if (cmd.action === "go") {
            if (process.env.WSYH_QA_GO !== "39173") throw Error("Go target is disabled");
            const response = await fetch("http://127.0.0.1:39173/api/qa/counts", { redirect: "error", signal: AbortSignal.timeout(5000) });
            const counter = (await response.json())?.data;
            if (cmd.afterApproval) assert.deepEqual(counter, { checks: 2, images: 2, plans: 1 });
            else assert(counter && counter.checks === 1 && counter.images === 1 && counter.plans === 0, "Expected a fresh Go test process with one isolated image and one controlled check");
            await page.close();
            if (other) {
                await other.close();
                other = undefined;
            }
            page = await pageFor("go");
            useGo = true;
            await page.call("Network.clearBrowserCookies");
            await page.call("Storage.clearDataForOrigin", { origin: base, storageTypes: "all" });
            await page.goto("/api/qa/session?device=a");
            const apiRead = async (path) => page.eval("fetch(" + JSON.stringify("/api/" + path) + ",{credentials:'same-origin'}).then(r=>r.json()).then(row=>row.data)");
            const user = await apiRead("auth/session");
            assert.equal(user.user.id, "qa-buyer");
            const { projects } = await apiRead("ecommerce/projects");
            if (cmd.afterApproval) {
                const own = projects.filter((item) => JSON.parse(item.draftJson || "{}").productName === "海岚随行水瓶");
                assert.equal(own.length, 1);
                const prior = await apiRead("ecommerce/projects/" + encodeURIComponent(own[0].id) + "/deliverables");
                assert.equal(prior.length, 0, "no earlier deliverable may be replaced");
                await page.goto("/ecommerce?project=" + encodeURIComponent(own[0].id));
                await page.wait("document.querySelector('.commerce-output-card')?.innerText.includes('人工已接受')", 120000);
                await page.expectWallet(await apiRead("wallet"));
                assert.deepEqual(await apiRead("qa/counts"), counter);
                log("PASS 继续已确认原图，不重新策划或生成");
                return;
            }
            const target = projects.find((item) => JSON.parse(item.draftJson || "{}").productName === "测试商品") || projects[0];
            assert.ok(target?.id);
            await page.goto("/ecommerce?project=" + encodeURIComponent(target.id));
            await page.wait("document.body.innerText.includes('商品质检')", 55000);
            await page.text("商品质检", "button", false);
            await page.wait("document.body.innerText.includes('存在风险')", 35000);
            await page.shot("go-checked");
            const after = await apiRead("qa/counts");
            assert.deepEqual(after, counter);
            log("PASS Go 真实受控项目回读，检查不重扣", counter);
        } else if (cmd.action === "go-concurrent") {
            if (!useGo || process.env.WSYH_QA_GO !== "39173") throw Error("Go fixture is disabled");
            other ||= await pageFor("b");
            await (await load("batch")).concurrentReview(page, other, ctx);
        } else if (cmd.action === "main") {
            if ((cmd.step === "go-check" || cmd.step === "go-resume" || cmd.step === "go-layout") !== useGo) throw Error("Unexpected fixture mode");
            await (await load("image")).imageJourney(page, ctx, cmd.step);
        } else if (cmd.action === "associations") await (await load("associations")).associations(page, ctx, (other ||= await pageFor("b")));
        else if (cmd.action === "queues") {
            other ||= await pageFor("b");
            await (await load("batch")).queueJourney(other, ctx, reopen);
        } else if (cmd.action === "batch") {
            other ||= await pageFor("b");
            await (await load("batch")).batchJourney(page, ctx, other);
        } else if (cmd.action === "responsive") await (await load("image")).responsive(page);
        else if (cmd.action === "inspect") await report(cmd.other ? other : page);
        else if (cmd.action === "screenshot") await (cmd.other ? other : page).shot(cmd.name);
        else if (cmd.action === "fresh") {
            await page.close();
            page = await pageFor("a");
            await page.goto("/ecommerce");
        } else if (cmd.action === "restart") await page.goto("/ecommerce");
        else if (cmd.action === "all") {
            await (await load("image")).imageJourney(page, ctx);
            await (await load("image")).responsive(page);
            other ||= await pageFor("b");
            await (await load("batch")).batchJourney(page, ctx, other);
            await (await load("batch")).queueJourney(other, ctx, reopen);
            await (await load("associations")).associations(page, ctx, other);
            assert.equal(pages.flatMap((p) => p.errors).length, 0);
            log("all passed", JSON.stringify(ctx.counters));
        }
        log("DONE", cmd.action);
    };
    if (!watch) {
        if (process.argv.includes("--go-fixture")) {
            const afterApproval = process.argv.includes("--continue-approved");
            await run({ action: "go", afterApproval });
            if (!afterApproval) await run({ action: "main", step: "go-check" });
            await run({ action: "main", step: "go-layout" });
            await run({ action: "go-concurrent" });
            assert.equal(pages.flatMap((p) => p.errors).length, 0);
        } else await run({ action: "all" });
    } else {
        let last = fs.existsSync(current) ? fs.readFileSync(current, "utf8") : "";
        for (let i = 0; i < 7200; i++) {
            await sleep(400);
            if (!fs.existsSync(current)) continue;
            const raw = fs.readFileSync(current, "utf8").replace(/^\uFEFF/, "");
            if (raw === last) continue;
            let cmd;
            try {
                cmd = JSON.parse(raw);
            } catch {
                continue;
            }
            last = raw;
            if (cmd.action === "stop") break;
            try {
                await run(cmd);
            } catch (e) {
                log("ERROR", e.stack);
                await report(page).catch(() => {});
                if (other) await report(other).catch(() => {});
                await page.shot("error").catch(() => {});
            }
        }
    }
} catch (e) {
    log("QA FAILED", e.stack);
    for (const p of pages)
        if (p.child.exitCode === null && !p.child.signalCode) {
            await report(p).catch(() => {});
            await p.shot("failure-" + p.id).catch(() => {});
        }
    process.exitCode = 1;
} finally {
    await stop();
}
