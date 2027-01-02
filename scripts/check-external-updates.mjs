#!/usr/bin/env bun
// 只查公开版本和引用。用 --list 离线核对当前工作树，不读取已安装的 node_modules。
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = path => readFileSync(resolve(root, path), "utf8");
const json = path => JSON.parse(read(path));
const checks = new Map();
const gaps = [];
const repoName = /^[\w.-]+\/[\w.-]+$/;
const sha = /^[a-f0-9]{12,40}$/;
const version = /^v?(\d+(?:\.\d+){0,3})(?:-([a-z][\w.-]*))?(?:\+[\w.-]+)?$/i;

function add(kind, name, pin, scope, ref = "") {
    if (!name || !pin || !/^[\w@./+-]+$/.test(name) || name.includes("..") ||
        (["提交", "发布", "Action"].includes(kind) && !repoName.test(name)) ||
        (kind === "提交" || kind === "模型" ? !sha.test(pin) : !version.test(pin) && !/^v\d{4}-\d{2}$/.test(pin))) {
        gaps.push(scope + " " + name + " 缺少可比基线");
        return;
    }
    const key = [kind, name, ref].join(" ");
    if (!checks.has(key)) checks.set(key, { kind, name, ref, pins: new Map() });
    const pins = checks.get(key).pins;
    if (!pins.has(pin)) pins.set(pin, new Set());
    pins.get(pin).add(scope);
}

function collect(scope, run) {
    try { run(); } catch { gaps.push(scope + " 清单缺失或格式变化"); }
}

const ledger = read("docs/design/local-customizations.md");
const upstream = ledger.split("## 基线与证据")[1]?.match(/官方 (v[\d.]+) 对应/);
add("发布", "ddcat-ai/open-ai-canvas", upstream?.[1], "官方");
const tracked = ledger.match(/<!-- external-sources -->\s*([\s\S]+?)<!-- \/external-sources -->/)?.[1];
if (!tracked) gaps.push("未找到定制文档中的来源表");
for (const line of tracked?.split(/\r?\n/) ?? []) {
    if (!line.startsWith("| [")) continue;
    const match = line.match(/^\| \[([^\]]+)\]\(https:\/\/(github\.com|huggingface\.co|pypi\.org\/project)\/\1\/?\) \| \x60([^\x60]+)\x60 \| ([^|]+) \|/);
    if (!match) { gaps.push("来源表行无法解析 " + line.slice(0, 45)); continue; }
    const [, repo, host, pin, scope] = match;
    const kind = host === "pypi.org/project" ? "PyPI" : host === "huggingface.co" ? "模型" : sha.test(pin) ? "提交" : "发布";
    add(kind, repo, pin, scope, kind === "提交" && scope.endsWith("·main") ? "main" : "");
}

collect("内置技能", () => {
    for (const item of json("backend/builtin/curated/manifest.json"))
        add("提交", item.repo, item.commit, "内置技能", item.ref);
});
collect("电商方法", () => {
    for (const item of Object.values(json("backend/internal/ecommerceskills/catalog.json").sources))
        add("提交", item.repo, item.commit, "电商方法", item.ref);
});
collect("电商知识", () => {
    for (const item of json("backend/internal/ecommerceknowledge/bundle/manifest.json").sources)
        if (item.repository) add("提交", item.repository, item.commit, "电商知识");
});
collect("商品分类", () => {
    const source = json("backend/internal/ecommercecatalog/data/source.json");
    add("发布", "Shopify/product-taxonomy", "v" + source.version, "商品分类");
});

for (const [dir, scope, lock] of [
    ["web", "前端", "bun"],
    ["yingce-bridge-desktop", "桌面", "bun"],
    ["backend/agent-runtime/pi", "Pi", "npm"],
    ["backend/builtin/curated/packages/zen-drama-edit/assets/remotion", "技能模板", null],
]) collect(dir, () => {
    const pkg = json(dir + "/package.json");
    const packages = lock === "bun" ? Bun.JSONC.parse(read(dir + "/bun.lock")).packages :
        lock === "npm" ? json(dir + "/package-lock.json").packages : null;
    for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        const pin = lock === "bun" ? packages[name]?.[0]?.split("@").at(-1) :
            lock === "npm" ? packages["node_modules/" + name]?.version : spec;
        add("npm", name, pin, scope);
    }
});
for (const dir of ["backend", "yingce-bridge", "backend/third_party/go-sms-sender"]) collect(dir, () => {
    const mod = read(dir + "/go.mod");
    for (const [, name, pin] of mod.matchAll(/^[ \t]*(?:require\s+)?([\w./-]+)[ \t]+(v[^\s]+)[ \t]*\r?$/gm))
        add("Go", name, pin, dir);
});
collect("Rust", () => {
    const dir = "yingce-bridge-desktop/src-tauri/";
    const manifest = Bun.TOML.parse(read(dir + "Cargo.toml"));
    const pkgs = Bun.TOML.parse(read(dir + "Cargo.lock")).package;
    const deps = pkgs.find(p => p.name === manifest.package.name).dependencies;
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest["build-dependencies"] })) {
        const entry = deps.find(s => s.split(" ")[0] === name);
        const matches = pkgs.filter(p => p.name === name);
        const pin = entry?.split(" ")[1] ?? (entry && matches.length === 1 ? matches[0].version : null);
        add("Rust", name, pin, "桌面");
    }
});
for (const os of ["linux", "windows"]) collect("OCR " + os, () => {
    const req = read("backend/remake-runtime/product_ocr/requirements-" + os + ".txt");
    for (const [, name, pin] of req.matchAll(/^([\w.-]+)==(\S+)/gm)) add("PyPI", name, pin, os);
});
collect("工作流", () => {
    for (const file of readdirSync(resolve(root, ".github/workflows")).filter(n => /\.ya?ml$/.test(n))) {
        const flow = read(".github/workflows/" + file);
        for (const [, name, pin] of flow.matchAll(/^[ \t]+image: (postgres|redis):(\d+(?:\.\d+)*)\b/gm))
            add("镜像", name, pin, "CI " + file);
        for (const [, repo, pin] of flow.matchAll(/uses:\s+([\w.-]+\/[\w.-]+)@([\w.-]+)/g)) {
            if (repo === "dtolnay/rust-toolchain" && pin === "stable") {
                add("提交", repo, "e3de266d830a", "CI 观察", "stable");
            } else add("Action", repo, pin, "CI");
        }
        for (const [, pin] of flow.matchAll(/uses:\s+golangci\/golangci-lint-action@\S+\s+with:\s+version:\s+(v[\d.]+)/g))
            add("发布", "golangci/golangci-lint", pin, "CI");
    }
});
collect("Air", () => add("Go", "github.com/air-verse/air",
    read("backend/Dockerfile.dev").match(/air-verse\/air@(v[\d.]+)/)?.[1], "开发"));
for (const file of ["Dockerfile", "backend/Dockerfile", "yingce-agent/Dockerfile",
    "docker-compose.deploy.yml", "docker-compose.dev.yml", "docker-compose.server.yml"]) collect(file, () => {
    for (const [, name, pin] of read(file).matchAll(/^[ \t]*(?:FROM (?:--platform=\S+ )?|image: )([\w/-]+):(\d+(?:\.\d+)*)\b/gm))
        add("镜像", name, pin, file);
});

collect("分轨模型", () => {
    const model = read("web/src/lib/audio-stem/contracts.ts").match(/path: "([\w.-]+\/[\w.-]+)\/resolve\/([a-f0-9]{40})\//);
    add("模型", model[1], model[2], "音频");
});

const hook = process.argv.includes("--hook");
const deadline = Date.now() + (hook ? 30000 : 70000);
async function request(url, redirect = "follow") {
    const left = deadline - Date.now();
    if (left <= 0) throw Error("总时限");
    const res = await fetch(url, { redirect, signal: AbortSignal.timeout(Math.min(left, 8500)) });
    if (!res.ok && !(redirect === "manual" && res.status >= 300 && res.status < 400))
        throw Error("HTTP " + res.status);
    return res;
}
const data = async url => (await request(url)).json();

// 按数字段比较，兼容官方四段热修版和 OpenCV。预发布只在本地基线明确指定时参与。
function compare(a, b, floating = false) {
    const parse = s => version.exec(s.replace(/^v(\d{4})-(\d{2})$/, "v$1.$2"));
    const first = parse(a), second = parse(b);
    if (!first || !second || first[2]) throw Error("无可比稳定版");
    const x = first[1].split(".").map(Number), y = second[1].split(".").map(Number);
    const length = floating ? y.length : Math.max(x.length, y.length);
    for (let i = 0; i < length; i++) {
        const diff = (x[i] ?? 0) - (y[i] ?? 0);
        if (diff) return diff;
    }
    return second[2] ? 1 : 0;
}

async function latest({kind, name, ref}) {
    switch (kind) {
        case "提交": {
            // 这些仓库完整的 Git 引用列表较大，只取默认分支的近期提交。
            if (!ref && ["chromium/chromium", "mrdoob/three.js", "nexu-io/open-design"].includes(name)) {
                const feed = await (await request("https://github.com/" + name + "/commits.atom")).text();
                return feed.match(/Commit\/([a-f0-9]{40})/)?.[1];
            }
            // Git 公开引用仅用于比较分支头。无需 clone、凭据或执行上游脚本。
            const body = await (await request("https://github.com/" + name + ".git/info/refs?service=git-upload-pack")).text();
            const target = ref ? "refs/heads/" + ref : "HEAD";
            for (const [, id, branch] of body.matchAll(/([0-9a-f]{40}) (HEAD|refs\/heads\/[^\0\n]+)/g))
                if (branch === target) return id;
            throw Error("无指定分支");
        }
        case "发布": case "Action": {
            // Popost 的 GitHub Latest 可能指向 README 素材包。CLI 版本由 npm 发布。
            if (name === "PopostAI/popost") {
                const pkg = await data("https://registry.npmjs.org/popost/latest");
                if (pkg.name !== "popost" || !/^(?:git\+)?https:\/\/github\.com\/PopostAI\/popost(?:\.git)?\/?$/i.test(pkg.repository?.url))
                    throw Error("发布来源变化");
                return pkg.version;
            }
            if (name === "asticode/go-astisub")
                return (await data("https://proxy.golang.org/github.com/asticode/go-astisub/@latest")).Version;
            if (name === "FFmpeg/FFmpeg") {
                const refs = await (await request("https://github.com/FFmpeg/FFmpeg.git/info/refs?service=git-upload-pack")).text();
                const tags = [...refs.matchAll(/ refs\/tags\/n(\d+\.\d+(?:\.\d+)?)\n/g)];
                return tags.map(m => m[1]).sort((a, b) => compare(b, a))[0];
            }
            const res = await request("https://github.com/" + name + "/releases/latest", "manual");
            const tag = res.headers.get("location")?.match(/\/releases\/tag\/([^/?#]+)$/)?.[1];
            if (!tag) throw Error("无最新发布标签");
            return tag;
        }
        case "模型": return (await data("https://huggingface.co/api/models/" + name)).sha;
        case "npm": return (await data("https://registry.npmjs.org/" + encodeURIComponent(name) + "/latest")).version;
        case "Go": {
            const path = name.replace(/[A-Z]/g, c => "!" + c.toLowerCase());
            return (await data("https://proxy.golang.org/" + path + "/@latest")).Version;
        }
        case "Rust": return (await data("https://crates.io/api/v1/crates/" + name)).crate.max_stable_version;
        case "PyPI": return (await data("https://pypi.org/pypi/" + name + "/json")).info.version;
        case "镜像": {
            const repo = name.includes("/") ? name : "library/" + name;
            const tags = await data("https://hub.docker.com/v2/repositories/" + repo + "/tags?page_size=100");
            return tags.results.map(t => t.name).filter(t => /^\d+\.\d+(\.\d+)?$/.test(t))
                .sort((a,b) => compare(b,a) || b.length - a.length)[0];
        }
    }
}

const short = pin => sha.test(pin) ? pin.slice(0, 12) : pin;
const labels = (item, pin, scopes) => item.kind + " " + item.name + " [" + [...scopes].join("、") + "] " + short(pin);
async function check(item) {
    const results = [];
    try {
        const remote = await latest(item);
        const revision = item.kind === "提交" || item.kind === "模型";
        if (!remote || (revision && !/^[0-9a-f]{40}$/.test(remote))) throw Error("响应无基线");
        for (const [pin, scopes] of item.pins) {
            const label = labels(item, pin, scopes);
            if (revision) {
                if (!remote.startsWith(pin)) results.push(["变动", label + " → " + short(remote)]);
            } else {
                const diff = compare(remote, pin, item.kind === "Action" || item.kind === "镜像");
                if (diff > 0) results.push(["新版", label + " → " + remote]);
                if (diff < 0) results.push(["待核", label + " 上游返回较低版本 " + remote]);
            }
        }
    } catch (error) {
        const reason = /^(HTTP \d+|无指定分支|无最新发布标签|无可比稳定版|响应无基线|发布来源变化|总时限)$/.test(error.message)
            ? error.message : "网络、超时或响应异常";
        results.push(["待核", item.kind + " " + item.name + " " + reason]);
    }
    return results;
}

const queue = [...checks.values()];
if (process.argv.includes("--list")) {
    for (const item of queue)
        for (const [pin, scopes] of item.pins) console.log(labels(item, pin, scopes), item.ref);
    console.log("离线清单共 " + queue.length + " 个查询项，不同来源可能指向同一项目。");
} else {
    console.log("正在核对官方和外部项目，只读查询，不自动升级…");
    const rows = new Array(queue.length);
    // 交错不同域名，避免单个源响应慢时挤占其他来源的检查时间。
    const pools = Map.groupBy(queue.keys(), index => {
        const kind = queue[index].kind;
        return ["发布", "Action", "提交"].includes(kind) ? "GitHub" : kind;
    });
    const pending = [];
    while (pending.length < queue.length) {
        for (const pool of pools.values()) if (pool.length) pending.push(pool.shift());
    }
    async function worker() {
        while (pending.length) {
            const index = pending.shift();
            rows[index] = await check(queue[index]);
        }
    }
    await Promise.all(Array.from({length: 8}, worker));
    for (const type of ["新版", "变动", "待核"]) {
        const group = rows.flat().filter(([status]) => status === type).map(([, line]) => line);
        if (type === "待核") gaps.push(...group);
        else if (group.length) {
            console.log((type === "新版" ? "发现较新版本或镜像系列" : "提交不同，需核对方向和涉及文件") + "（" + group.length + "）");
            if (hook && type === "变动") {
                console.log("  " + [...new Set(group.map(line => line.split(" ")[1]))].join("、"));
            } else {
                for (const line of group) if (!hook || line.startsWith("发布 ")) console.log("  " + line);
                if (hook) {
                    const other = group.filter(line => !line.startsWith("发布 ")).map(line => line.split(" ")[0]);
                    console.log("  其余按来源统计 " + [...Map.groupBy(other, x => x)].map(([k, v]) => k + " " + v.length).join("、"));
                }
            }
        }
    }
    console.log("共 " + queue.length + " 个查询项，" + rows.filter(r => !r.length).length + " 项未发现差异。");
    if (hook) console.log("完整明细请运行 bun --no-env-file --no-install scripts/check-external-updates.mjs");
}
if (gaps.length) {
    console.warn("待核实（" + gaps.length + "），不能据此判断已是最新");
    for (const line of hook ? gaps.slice(0, 12) : gaps) console.warn("  " + line);
    if (hook && gaps.length > 12) console.warn("  另有 " + (gaps.length - 12) + " 项，请单独运行完整检查。");
    process.exitCode = 2;
}
