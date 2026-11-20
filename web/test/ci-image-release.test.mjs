import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectReleaseNotes, findReleaseBase } from "../../scripts/collect-release-notes.mjs";

const scripts = fileURLToPath(new URL("../../.github/scripts/", import.meta.url));
const temporaryDirectories = [];
const sha = "a".repeat(40);
const digest = "b".repeat(64);
afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(overrides = {}) {
    const root = mkdtempSync(path.join(os.tmpdir(), "canvas-ci-image-"));
    temporaryDirectories.push(root);
    const bin = path.join(root, "bin");
    const digests = path.join(root, "digests");
    mkdirSync(bin);
    mkdirSync(digests);
    writeFileSync(path.join(digests, digest), "");
    writeFileSync(path.join(bin, "docker"), '#!/bin/sh\nif [ "$3" = inspect ]; then\n  if [ -n "$MOCK_ERROR" ]; then printf "%s\\n" "$MOCK_ERROR" >&2; exit 1; fi\n  printf "%s\\n" "$MOCK_DIGEST"\nelse\n  printf "%s\\n" "$@" > "$MOCK_CALL"\nfi\n', {
        mode: 0o755,
    });
    writeFileSync(path.join(bin, "gh"), '#!/bin/sh\nif [ -n "$MOCK_GH_ERROR" ]; then exit 1; fi\nprintf "%s\\n" "$MOCK_MAIN"\n', { mode: 0o755 });
    const output = path.join(root, "output");
    writeFileSync(output, "");
    const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        GITHUB_SHA: sha,
        GITHUB_REF: "refs/heads/main",
        GITHUB_REPOSITORY: "fixture/repo",
        IMAGE: "ghcr.io/fixture/image",
        VERSION_TAG: "1.5.5",
        EXPECTED_DIGESTS: "1",
        DIGEST_DIR: digests,
        MOCK_DIGEST: `sha256:${digest}`,
        MOCK_ERROR: "",
        MOCK_GH_ERROR: "",
        MOCK_MAIN: sha,
        MOCK_CALL: path.join(root, "docker-call"),
        ...overrides,
    };
    return {
        run: (script, ...args) => spawnSync("bash", [path.join(scripts, script), ...args], { env, encoding: "utf8" }),
        output: () => readFileSync(output, "utf8"),
        call: () => (existsSync(env.MOCK_CALL) ? readFileSync(env.MOCK_CALL, "utf8") : ""),
    };
}

describe("commit image reuse", () => {
    test("reuses the exact existing digest", () => {
        const repo = fixture();
        expect(repo.run("resolve-image.sh", "ghcr.io/fixture/image:sha-test").status).toBe(0);
        expect(repo.output()).toBe(`found=true\ndigest=sha256:${digest}\n`);
    });
    test("only a missing manifest permits a rebuild", () => {
        const repo = fixture({ MOCK_ERROR: "ERROR: ghcr.io/fixture/image:sha-test: not found" });
        expect(repo.run("resolve-image.sh", "ghcr.io/fixture/image:sha-test").status).toBe(0);
        expect(repo.output()).toBe("found=false\n");
    });
    for (const error of ["ERROR: unauthorized", "ERROR: 429 Too Many Requests", "ERROR: dial tcp: i/o timeout", "ERROR: certificate file: not found: authentication failed"]) {
        test(`fails closed on ${error}`, () => {
            const repo = fixture({ MOCK_ERROR: error });
            expect(repo.run("resolve-image.sh", "ghcr.io/fixture/image:sha-test").status).not.toBe(0);
            expect(repo.output()).toBe("");
        });
    }
    test("rejects malformed successful responses", () => {
        const repo = fixture({ MOCK_DIGEST: "<html>error</html>" });
        expect(repo.run("resolve-image.sh", "ghcr.io/fixture/image:sha-test").status).not.toBe(0);
    });
});

describe("digest promotion", () => {
    test("current main promotes latest and SHA tags using digests", () => {
        const repo = fixture();
        expect(repo.run("promote-image.sh").status).toBe(0);
        expect(repo.call()).toContain("ghcr.io/fixture/image:latest");
        expect(repo.call()).toContain(`ghcr.io/fixture/image@sha256:${digest}`);
        expect(repo.call()).toContain(`ghcr.io/fixture/image:sha-${sha}`);
        expect(repo.call()).not.toContain("ghcr.io/fixture/image:1.5.5");
    });
    test("stale main cannot roll latest back", () => {
        const repo = fixture({ MOCK_MAIN: "c".repeat(40) });
        expect(repo.run("promote-image.sh").status).toBe(0);
        expect(repo.call()).not.toContain(":latest");
    });
    test("tag release promotes the exact version without touching latest", () => {
        const repo = fixture({ GITHUB_REF: "refs/tags/v1.5.5" });
        expect(repo.run("promote-image.sh").status).toBe(0);
        expect(repo.call()).toContain("ghcr.io/fixture/image:1.5.5");
        expect(repo.call()).not.toContain(":latest");
    });
    test("missing architecture blocks every tag update", () => {
        const repo = fixture({ EXPECTED_DIGESTS: "2" });
        expect(repo.run("promote-image.sh").status).not.toBe(0);
        expect(repo.call()).toBe("");
    });
    test("failure to resolve main blocks promotion", () => {
        const repo = fixture({ MOCK_GH_ERROR: "1" });
        expect(repo.run("promote-image.sh").status).not.toBe(0);
        expect(repo.call()).toBe("");
    });
});

function releaseSchemaFixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), "canvas-release-schema-"));
    temporaryDirectories.push(root);
    const databaseDirectory = path.join(root, "backend", "internal", "database");
    mkdirSync(databaseDirectory, { recursive: true });
    const runGit = (...args) => {
        const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
            cwd: root,
            encoding: "utf8",
            windowsHide: true,
            timeout: 15000,
        });
        if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    };
    runGit("init", "--quiet");
    return {
        commit(source, tag) {
            writeFileSync(path.join(databaseDirectory, "migrations.go"), source);
            runGit("add", "backend/internal/database/migrations.go");
            runGit("commit", "--quiet", "--allow-empty", "-m", "schema");
            if (tag) runGit("tag", tag);
        },
        find(tags) {
            return findReleaseBase({
                cwd: root,
                repository: "fixture/repo",
                version: "v2.0.0",
                token: "fixture-token",
                request: async () => ({ ok: true, json: async () => tags.map((tag_name) => ({ tag_name })) }),
            });
        },
    };
}

describe("request package release versions", () => {
    for (const requestPackage of [true, false]) {
        test(requestPackage ? "blocks changed request archives until their version changes" : "allows rebuilt payment archives without a request provider", () => {
            const root = mkdtempSync(path.join(os.tmpdir(), "canvas-release-plugin-"));
            temporaryDirectories.push(root);
            const runGit = (...args) => {
                const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000 });
                if (result.status !== 0) throw new Error(result.stderr || String(result.error));
            };
            runGit("init", "--quiet");
            mkdirSync(path.join(root, "plugin-packages", "sample"), { recursive: true });
            mkdirSync(path.join(root, ".changes"));
            const manifestPath = path.join(root, "plugin-packages", "sample", "manifest.json");
            const manifest = { id: "sample", version: "1.0.0", contributes: requestPackage ? { providers: [{ id: "sample-video" }] } : { paymentProviders: [{ id: "sample-payment" }] } };
            writeFileSync(manifestPath, JSON.stringify(manifest));
            const archivePath = path.join(root, "plugin-packages", "sample.yingce-plugin");
            writeFileSync(archivePath, "published archive bytes");
            runGit("add", ".");
            runGit("commit", "--quiet", "-m", "published");
            runGit("tag", "published");
            writeFileSync(archivePath, "changed archive bytes");
            writeFileSync(path.join(root, ".changes", "plugin-update.md"), "## 修复\n\n- 修复请求插件升级。\n");
            runGit("add", ".");
            runGit("commit", "--quiet", "-m", "changed package");
            const collect = () => collectReleaseNotes({ cwd: root, base: "published" });
            if (requestPackage) expect(collect).toThrow("内容已改变但版本号未递增");
            else expect(collect().files).toHaveLength(1);
            manifest.version = "1.0.1";
            writeFileSync(manifestPath, JSON.stringify(manifest));
            runGit("add", ".");
            runGit("commit", "--quiet", "-m", "version changed");
            expect(collect().files).toHaveLength(1);
        });
    }
});

function legacyReleaseSchema(version, local = true) {
    const migrations = [];
    if (local && version >= 101) migrations.push('{version: 101, name: "user_inspirations"}');
    const officialNames = ["creation_conversation_history", "wechat_oauth", "mcp_tenant_boundaries", "agent_storage_limits", "image_usage_billing", "team_workspaces", "company_workgroups", "shared_workspace_content"];
    const start = local ? 123 : 101;
    for (const [index, name] of officialNames.entries()) {
        if (start + index <= version) migrations.push(`{version: ${start + index}, name: "${name}"}`);
    }
    return `package database\nconst CurrentSchemaVersion int64 = ${version}\nvar schemaMigrations = []migration{\n${migrations.join(",\n")}\n}\n`;
}

function splitReleaseSchema(official = 108, custom = 122, format = 2) {
    return `package database\nconst CurrentSchemaVersion int64 = ${official}\nconst CurrentCustomSchemaVersion int64 = ${custom}\nconst SchemaLedgerFormat int64 = ${format}\n`;
}

describe("release schema ledgers", () => {
    test("accepts the old local and merged releases after splitting and selects the latest reachable release", async () => {
        const repo = releaseSchemaFixture();
        repo.commit(legacyReleaseSchema(122), "v1.0.0");
        repo.commit(legacyReleaseSchema(130), "v1.0.1");
        repo.commit(splitReleaseSchema(), "v1.0.2");
        repo.commit(splitReleaseSchema(109, 123));
        const result = await repo.find(["v1.0.1", "v1.0.0", "v1.0.2"]);
        expect(result.base).toBe("v1.0.2");
        expect(result.publishedRefs).toEqual(["v1.0.1", "v1.0.0", "v1.0.2"]);
    });

    for (const [name, previous, next, error] of [
        ["official", splitReleaseSchema(109, 122), splitReleaseSchema(108, 123), "官方结构版本"],
        ["custom", splitReleaseSchema(108, 123), splitReleaseSchema(109, 122), "定制结构版本"],
        ["format", splitReleaseSchema(), legacyReleaseSchema(130), "账本格式版本"],
        ["legacy official", legacyReleaseSchema(130), splitReleaseSchema(107, 122), "官方结构版本"],
        ["legacy custom", legacyReleaseSchema(122), splitReleaseSchema(108, 121), "定制结构版本"],
    ]) {
        test(`rejects ${name} downgrade even when another version increases`, async () => {
            const repo = releaseSchemaFixture();
            repo.commit(previous, "v1.0.0");
            repo.commit(next);
            await expect(repo.find(["v1.0.0"])).rejects.toThrow(error);
        });
    }

    test("distinguishes the official version 108 from custom version 108", async () => {
        const repo = releaseSchemaFixture();
        repo.commit(legacyReleaseSchema(108, false), "v1.0.0");
        repo.commit(splitReleaseSchema());
        expect((await repo.find(["v1.0.0"])).base).toBe("v1.0.0");
    });

    for (const [name, source] of [
        ["unknown legacy version", legacyReleaseSchema(131)],
        ["unknown ledger format", splitReleaseSchema(108, 122, 3)],
        ["missing custom version", "package database\nconst CurrentSchemaVersion int64 = 108\nconst SchemaLedgerFormat int64 = 2\n"],
        ["changed legacy identity", legacyReleaseSchema(130).replace("team_workspaces", "unknown_migration")],
    ]) {
        test(`rejects ${name}`, async () => {
            const repo = releaseSchemaFixture();
            repo.commit(source, "v1.0.0");
            repo.commit(splitReleaseSchema());
            await expect(repo.find(["v1.0.0"])).rejects.toThrow();
        });
    }
});
