import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATEGORIES = ["新增", "优化", "修复", "注意"];
const VERSION = /^v\d+(?:\.\d+){2,}$/;
const RECORD = /^\.changes\/[a-z0-9][a-z0-9-]*\.md$/;
const TECHNICAL = /基于官方版本|(?:linux|windows|darwin)\/(?:amd64|arm64|x64)|\b[0-9a-f]{7,40}\b|sha256:|(?:提交|commit)\s*[:：]|github_pat_|gh[pousr]_[A-Za-z0-9]|\b(?:web|backend|scripts)\/(?:src|internal)|[A-Z]:\\/i;

function git(cwd, args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(`Git 操作失败：${args[0]}`);
    return result.stdout;
}

function isAncestor(cwd, base, head) {
    const result = spawnSync("git", ["merge-base", "--is-ancestor", `${base}^{commit}`, `${head}^{commit}`], {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
    });
    return !result.error && result.status === 0;
}

export function parseChangeRecord(text, filename) {
    if (Buffer.byteLength(text, "utf8") > 32 * 1024) throw new Error(`更新记录过大：${filename}`);
    const entries = [];
    let category;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("## ") && CATEGORIES.includes(line.slice(3))) {
            category = line.slice(3);
            continue;
        }
        if (!category || !line.startsWith("- ")) throw new Error(`更新记录只支持分类标题和单行条目：${filename}`);
        const content = line.slice(2).trim();
        if (!content || !/\p{Script=Han}/u.test(content)) throw new Error(`请填写中文功能说明：${filename}`);
        if (TECHNICAL.test(content)) throw new Error(`更新记录包含技术尾注、提交标识或凭据：${filename}`);
        entries.push({ category, content });
    }
    if (!entries.length) throw new Error(`更新记录为空：${filename}`);
    return entries;
}

export function collectReleaseNotes({ cwd = ROOT, base = null, head = "HEAD" } = {}) {
    const headSha = git(cwd, ["rev-parse", "--verify", "--end-of-options", `${head}^{commit}`]).trim();
    const baseSha = base ? git(cwd, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim() : null;
    if (baseSha) git(cwd, ["merge-base", "--is-ancestor", baseSha, headSha]);
    const changes = baseSha
        ? git(cwd, ["diff", "--no-renames", "--name-status", "-z", baseSha, headSha, "--", ".changes/"]).split("\0").filter(Boolean)
        : git(cwd, ["ls-tree", "-r", "--name-only", "-z", headSha, "--", ".changes/"]).split("\0").filter(Boolean).flatMap((file) => ["A", file]);
    const files = [];
    for (let index = 0; index < changes.length; index += 2) {
        const [status, filename] = changes.slice(index, index + 2);
        if (filename === ".changes/README.md") continue;
        if (!RECORD.test(filename)) throw new Error(`更新记录路径无效：${filename}`);
        if (status !== "A") throw new Error(`已发布的更新记录只能保留，请新增更正记录：${filename}`);
        files.push(filename);
    }
    if (!files.length) throw new Error("没有新增更新记录，停止发布；请先在 .changes/ 中记录本次功能变化。");
    const groups = new Map(CATEGORIES.map((category) => [category, []]));
    const seen = new Set();
    for (const filename of files.sort()) {
        const entry = git(cwd, ["ls-tree", headSha, "--", filename]);
        if (!entry.startsWith("100644 blob ")) throw new Error(`更新记录必须是普通文本文件：${filename}`);
        const text = git(cwd, ["show", `${headSha}:${filename}`]);
        for (const { category, content } of parseChangeRecord(text, filename)) {
            if (seen.has(content)) continue;
            seen.add(content);
            groups.get(category).push(`- ${content}`);
        }
    }
    const body = [...groups].filter(([, lines]) => lines.length).map(([category, lines]) => `## ${category}\n\n${lines.join("\n")}`).join("\n\n") + "\n";
    if (Buffer.byteLength(body, "utf8") > 100000) throw new Error("汇总更新说明过长，请缩减记录。");
    return { body, files, baseSha, headSha };
}

function compareVersions(left, right) {
    const a = left.slice(1).split(".").map(BigInt);
    const b = right.slice(1).split(".").map(BigInt);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const x = a[index] ?? 0n;
        const y = b[index] ?? 0n;
        if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
}

export async function findReleaseBase({ cwd = ROOT, repository, version, token, head = "HEAD", request = fetch }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repository || "") || !VERSION.test(version || "")) {
        throw new Error("需要有效的仓库和目标版本。");
    }
    if (!token) throw new Error("读取私有 Release 需要 GitHub 凭据。");
    const headSha = git(cwd, ["rev-parse", "--verify", "--end-of-options", `${head}^{commit}`]).trim();
    const tags = [];
    for (let page = 1; page <= 100; page++) {
        let response;
        try {
            response = await request(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`, {
                headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
                redirect: "error",
                signal: AbortSignal.timeout(30000),
            });
        } catch {
            throw new Error("读取 GitHub Release 失败，请检查网络和凭据。");
        }
        if (!response.ok) throw new Error(`GitHub Release 返回 HTTP ${response.status}`);
        const releases = await response.json();
        if (!Array.isArray(releases)) throw new Error("GitHub Release 响应格式无效。");
        for (const release of releases) {
            if (release.draft || release.prerelease || !VERSION.test(release.tag_name)) continue;
            if (compareVersions(release.tag_name, version) >= 0) throw new Error("目标版本必须高于所有已发布版本。");
            // A rollback branch may be behind newer releases; use the newest reachable release as its base.
            if (!isAncestor(cwd, release.tag_name, headSha)) continue;
            tags.push(release.tag_name);
        }
        if (releases.length < 100) return tags.sort((a, b) => compareVersions(b, a))[0] || null;
    }
    throw new Error("Release 数量超出查询上限，未生成更新说明。");
}

async function main() {
    const options = { head: "HEAD", github: false };
    const args = process.argv.slice(2);
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--github") options.github = true;
        else if (["--base", "--head", "--version", "--output"].includes(arg)) {
            const value = args[++index];
            if (!value || value.startsWith("--")) throw new Error(`缺少参数：${arg}`);
            options[arg.slice(2)] = value;
        } else throw new Error(`未知参数：${arg}`);
    }
    if (options.github && options.base) throw new Error("--github 与 --base 不能同时使用。");
    if (!options.github && !options.base) throw new Error("请指定 --base <上次发布标签> 或 --github --version <目标版本>。");
    const base = options.github
        ? await findReleaseBase({ cwd: ROOT, repository: process.env.GITHUB_REPOSITORY, version: options.version, token: process.env.GH_TOKEN, head: options.head })
        : options.base;
    const result = collectReleaseNotes({ base, head: options.head });
    if (options.output) {
        const output = path.resolve(options.output);
        mkdirSync(path.dirname(output), { recursive: true });
        writeFileSync(output, result.body, "utf8");
        console.log(`已汇总 ${result.files.length} 份更新记录。`);
    } else process.stdout.write(result.body);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `base_sha=${result.baseSha || ""}\n`, "utf8");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
