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
    if (result.error || ![0, 1].includes(result.status)) throw new Error("Git 操作失败：merge-base");
    return result.status === 0;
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

function schemaVersion(cwd, ref) {
    const source = git(cwd, ["show", `${ref}:backend/internal/database/migrations.go`]);
    const readVersion = (name, fallback) => {
        const match = source.match(new RegExp(`^\\s*const\\s+${name}\\s+int64\\s*=\\s*(\\d+)\\s*$`, "m"));
        if (!match) {
            if (fallback !== undefined && !new RegExp(`\\bconst\\s+${name}\\b`).test(source)) return fallback;
            throw new Error(`无法读取 ${ref} 的 ${name}。`);
        }
        const value = Number(match[1]);
        if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${ref} 的 ${name} 无效。`);
        return value;
    };
    const version = readVersion("CurrentSchemaVersion");
    const format = readVersion("SchemaLedgerFormat", 1);
    if (format === 2) return { format, official: version, custom: readVersion("CurrentCustomSchemaVersion") };
    if (format !== 1 || version > 130) throw new Error(`${ref} 使用未识别的数据库账本格式或历史版本，不能自动判断升级关系。`);
    if (version <= 100) return { format, official: version, custom: 0 };

    const hasMigration = (number, name) => new RegExp(`\\{\\s*version:\\s*${number},\\s*name:\\s*"${name}"`).test(source);
    if (!hasMigration(101, "user_inspirations")) {
        if (version <= 108 && hasMigration(101, "creation_conversation_history")) return { format, official: version, custom: 0 };
        throw new Error(`${ref} 的历史迁移身份未知，不能自动判断升级关系。`);
    }
    if (version <= 122) return { format, official: 100, custom: version };

    // Only the released mixed ledger used this exact block of relocated upstream migrations.
    const relocated = ["creation_conversation_history", "wechat_oauth", "mcp_tenant_boundaries", "agent_storage_limits", "image_usage_billing", "team_workspaces", "company_workgroups", "shared_workspace_content"];
    if (!relocated.slice(0, version - 122).every((name, index) => hasMigration(123 + index, name))) {
        throw new Error(`${ref} 的历史官方迁移身份未知，不能自动判断升级关系。`);
    }
    return { format, official: version - 22, custom: 122 };
}

function changeRecordBlobs(cwd, refs) {
    const records = new Map();
    for (const value of refs || []) {
        const ref = typeof value === "string" ? value : value?.ref;
        if (!ref) continue;
        const entries = git(cwd, ["ls-tree", "-r", "-z", ref, "--", ".changes/"])
            .split("\0")
            .filter(Boolean);
        for (const entry of entries) {
            const [metadata, filename] = entry.split("\t");
            if (!filename || filename === ".changes/README.md" || !RECORD.test(filename)) continue;
            const parts = metadata.split(" ");
            const blob = parts[2];
            if (!blob) continue;
            const previous = records.get(filename);
            if (previous && previous !== blob) throw new Error(`已发布的更新记录内容不一致：${filename}`);
            records.set(filename, blob);
        }
    }
    return records;
}

export function collectReleaseNotes({ cwd = ROOT, base = null, head = "HEAD", publishedRefs = [] } = {}) {
    const headSha = git(cwd, ["rev-parse", "--verify", "--end-of-options", `${head}^{commit}`]).trim();
    const baseSha = base ? git(cwd, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim() : null;
    if (baseSha) git(cwd, ["merge-base", "--is-ancestor", baseSha, headSha]);
    if (baseSha) {
        const packages = git(cwd, ["diff", "--no-renames", "--diff-filter=M", "--name-only", "-z", baseSha, headSha, "--", "plugin-packages/*.yingce-plugin"]).split("\0").filter(Boolean);
        for (const filename of packages) {
            const manifestPath = filename.replace(/\.yingce-plugin$/, "/manifest.json");
            const previous = JSON.parse(git(cwd, ["show", `${baseSha}:${manifestPath}`]));
            const next = JSON.parse(git(cwd, ["show", `${headSha}:${manifestPath}`]));
            if (previous.contributes?.providers?.length && previous.id === next.id && previous.version === next.version) {
                throw new Error(`请求插件 ${next.id}@${next.version} 内容已改变但版本号未递增，旧站点将拒绝升级；请更新插件版本并重新打包。`);
            }
        }
    }
    const publishedBlobs = changeRecordBlobs(cwd, publishedRefs);
    const currentBlobs = changeRecordBlobs(cwd, [headSha]);
    for (const [filename, blob] of publishedBlobs) {
        if (currentBlobs.get(filename) !== blob) throw new Error(`已发布的更新记录不能修改或删除：${filename}`);
    }
    const changes = baseSha
        ? git(cwd, ["diff", "--no-renames", "--name-status", "-z", baseSha, headSha, "--", ".changes/"]).split("\0").filter(Boolean)
        : git(cwd, ["ls-tree", "-r", "--name-only", "-z", headSha, "--", ".changes/"]).split("\0").filter(Boolean).flatMap((file) => ["A", file]);
    const files = [];
    for (let index = 0; index < changes.length; index += 2) {
        const [status, filename] = changes.slice(index, index + 2);
        if (filename === ".changes/README.md") continue;
        if (!RECORD.test(filename)) throw new Error(`更新记录路径无效：${filename}`);
        if (status !== "A") throw new Error(`已发布的更新记录只能保留，请新增更正记录：${filename}`);
        if (publishedBlobs.has(filename)) continue;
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
    const headSchema = schemaVersion(cwd, headSha);
    const releases = [];
    let complete = false;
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
        const responseReleases = await response.json();
        if (!Array.isArray(responseReleases)) throw new Error("GitHub Release 响应格式无效。");
        for (const release of responseReleases) {
            if (release.draft || release.prerelease || !VERSION.test(release.tag_name)) continue;
            if (compareVersions(release.tag_name, version) >= 0) throw new Error("目标版本必须高于所有已发布版本。");
            releases.push(release);
        }
        if (responseReleases.length < 100) {
            complete = true;
            break;
        }
    }
    if (!complete) throw new Error("Release 数量超出查询上限，未生成更新说明。");

    const published = releases.map((release) => ({ ref: release.tag_name, schema: schemaVersion(cwd, release.tag_name) }));
    for (const release of published) {
        for (const [key, label] of [["format", "账本格式"], ["official", "官方结构"], ["custom", "定制结构"]]) {
            if (headSchema[key] < release.schema[key]) {
                throw new Error(`目标提交支持的数据库${label}版本 ${headSchema[key]} 低于已发布版本 ${release.ref} 的 ${release.schema[key]}。`);
            }
        }
    }

    const reachable = published
        .filter((release) => isAncestor(cwd, release.ref, headSha))
        .sort((left, right) => compareVersions(right.ref, left.ref));
    if (published.length && !reachable.length) throw new Error("已发布版本均不是目标提交的祖先，停止发布。");
    return {
        base: reachable[0]?.ref || null,
        publishedRefs: published.map((release) => release.ref),
    };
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
    let base = options.base;
    let publishedRefs = [];
    if (options.github) {
        const release = await findReleaseBase({
            repository: process.env.GITHUB_REPOSITORY,
            version: options.version,
            token: process.env.GH_TOKEN,
            head: options.head,
        });
        base = release.base;
        publishedRefs = release.publishedRefs;
    }
    const result = collectReleaseNotes({ base, head: options.head, publishedRefs });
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
