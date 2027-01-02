import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("settings page drops the page header copy and audio preference blocks", () => {
    const shell = readFileSync(resolve(import.meta.dir, "../src/pages/settings/index.tsx"), "utf8");
    const preferences = readFileSync(resolve(import.meta.dir, "../src/pages/settings/preferences-pane.tsx"), "utf8");
    for (const source of [shell, preferences]) {
        expect(source).not.toContain("创作偏好");
        expect(source).not.toContain("配置默认模型、生成参数和素材存储。");
        expect(source).not.toContain("音频默认值");
        expect(source).not.toContain("音频指令");
        expect(source).not.toContain("默认音频指令");
    }
    expect(shell).toContain("<PreferencesPane />");
    expect(preferences).toContain('t("settings.preferences.imageCount")');
    expect(preferences).toContain("settings-preference-heading");
});

test("wallet tabs and preference blocks keep a visible gap from neighboring surfaces", () => {
    const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8").replace(/\r\n/g, "\n");
    const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(rule(".workspace-wallet-header")).toContain("position: sticky;");
    expect(rule(".workspace-wallet-header")).toContain("height: 52px;");
    expect(rule(".workspace-wallet-modal .ant-modal")).toContain("--wallet-sheet-top: clamp(32px, 5dvh, 48px);");
    expect(rule(".workspace-wallet-modal .ant-modal")).toContain("inset: auto 0 0;");
    expect(rule(".workspace-wallet-modal .ant-modal-container")).toContain("border-radius: 20px 20px 0 0;");
    expect(rule(".workspace-wallet-shell")).toContain("height: calc(100dvh - var(--wallet-sheet-top));");
    expect(rule(".workspace-wallet-modal .workspace-wallet-mask")).toContain("backdrop-filter: blur(4px);");
    expect(rule(".workspace-wallet-tabs")).toContain("margin: 0;");
    expect(rule(".workspace-wallet-shell")).toContain("--wallet-content-width: 1420px;");
    expect(rule(".workspace-wallet-header")).toContain("var(--wallet-content-width)");
    expect(rule(".workspace-wallet-stage")).toContain("width: min(var(--wallet-content-width)");
    expect(rule(".workspace-wallet-stats")).toContain("height: 30px;");
    expect(css.split(".settings-preference-heading {")[1]?.split("}")[0]).toContain("margin-bottom: var(--space-5);");
    expect(css).toContain(".app-user-workspace.settings-page .settings-preference-block {\n    padding: 20px 20px 12px;");
});
