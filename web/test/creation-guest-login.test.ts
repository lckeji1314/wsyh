import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// 执行真实页面的入口回调，确认鉴权发生在上传、素材读取和画布创建之前。
function callback(file: string, name: string, scope: Record<string, unknown>) {
    const source = readFileSync(new URL(`../src/pages/create/${file}`, import.meta.url), "utf8");
    const match = source.match(new RegExp(`    const ${name} = (?:useCallback\\(\\s*)?((?:async )?\\([^\\n]*?\\) => \\{[\\s\\S]*?\\n +\\})(?:;|,\\s*\\[)`));
    if (!match) throw new Error(`Missing callback: ${name}`);
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`const handler = ${match[1]};`);
    return new Function(...Object.keys(scope), js + "; return handler;")(...Object.values(scope));
}

function environment(user: unknown = null) {
    const events: unknown[] = [];
    const scope = {
        useUserStore: { getState: () => ({ user }) },
        setLibraryOpen: (open: boolean) => events.push(["library", open]),
        setFrameTarget: (target?: string) => events.push(["frame", target]),
        openAuth: (...args: unknown[]) => events.push(["auth", ...args]),
    };
    return { events, scope, requireCreationLogin: callback("index.tsx", "requireCreationLogin", scope) };
}

test("游客打开素材库、上传、确认选择和拖入替换均进入登录且不执行后续操作", async () => {
    for (const [name, args] of [
        ["openReferenceLibrary", []],
        ["uploadLibraryAssets", [[]]],
        ["handleLibrarySelect", [[], []]],
        ["replaceReferenceFromFiles", ["reference", []]],
    ] as const) {
        const env = environment();
        const handler = callback("index.tsx", name, { ...env.scope, requireCreationLogin: env.requireCreationLogin });
        await handler(...args);
        expect(env.events).toEqual([["library", false], ["auth"]]);
    }
});

test("已登录用户正常打开素材库", () => {
    const env = environment({ id: "user" });
    callback("index.tsx", "openReferenceLibrary", { ...env.scope, requireCreationLogin: env.requireCreationLogin })();
    expect(env.events).toEqual([
        ["frame", undefined],
        ["library", true],
    ]);
});

test("指定尾帧替换也必须先登录", () => {
    const guest = environment();
    callback("index.tsx", "openReferenceLibrary", { ...guest.scope, requireCreationLogin: guest.requireCreationLogin })("tail");
    expect(guest.events).toEqual([["library", false], ["auth"]]);
    const member = environment({ id: "user" });
    callback("index.tsx", "openReferenceLibrary", { ...member.scope, requireCreationLogin: member.requireCreationLogin })("tail");
    expect(member.events).toEqual([
        ["frame", "tail"],
        ["library", true],
    ]);
});

test("采用灵感前已有文字或附件会先确认，不能提前复制素材", () => {
    for (const [text, media] of [
        ["已有提示", []],
        ["", [{ id: "first" }]],
    ] as const) {
        const changes: unknown[] = [];
        const item = { mode: "video", prompt: "新稿" };
        const pick = callback("index.tsx", "handleUseInspiration", {
            busy: false,
            referenceReplacementBusy: false,
            referenceDropBusy: false,
            promptRef: { current: text },
            attachmentsRef: { current: media },
            setPendingChange: (change: unknown) => changes.push(change),
            applyInspiration: () => {
                throw Error("unexpected preparation");
            },
        });
        pick(item);
        expect(changes).toEqual([{ item }]);
    }
});
