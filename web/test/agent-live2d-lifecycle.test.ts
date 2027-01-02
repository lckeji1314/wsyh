import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { catalog as create } from "../src/i18n/messages/areas/create";

// 同一路径一旦被 text 加载器注册，bun 1.3.9 的模块缓存会让其它测试的具名导入失效，这里直接读源码文本。
const panelSource = readFileSync(new URL("../src/components/canvas/canvas-cloud-agent-panel.tsx", import.meta.url), "utf8");
const partsSource = readFileSync(new URL("../src/components/canvas/canvas-agent-launcher.tsx", import.meta.url), "utf8");
const avatarSource = readFileSync(new URL("../src/components/canvas/live2d-avatar.tsx", import.meta.url), "utf8");

test("Live2D launcher remains mounted while hidden by the Agent panel", () => {
    expect(panelSource).toContain("<AgentLauncher");
    // 面板展开时只隐藏入口，不卸载形象。
    expect(panelSource).toContain("hidden={open}");
    expect(panelSource).not.toContain("{!open ? <AgentLauncher");
    expect(partsSource).toContain("hidden = false");
    expect(partsSource).toContain('display: "none"');
});

test("launcher waits for appearance configuration and avatar manifest before displaying the default orb", () => {
    expect(partsSource).toContain("const appearanceResolved = useAppearanceStore((state) => state.resolved)");
    expect(partsSource).toContain("bundleManifestLoading || !appearanceResolved");
    expect(partsSource).toContain('<span className="sr-only">{t("create.shell.agentLoading")}</span>');
    expect(create["zh-CN"].shell.agentLoading).toBe("正在加载助手形象");
    expect(create["en-US"].shell.agentLoading).toBe("Loading the assistant avatar");
});

test("Live2D fallback is reserved for load or render failures and yielded render slots, not initial loading", () => {
    // 让出渲染权（另一个 Live2D 实例占用着 Cubism 着色器单例）时也显示回退形象。
    expect(avatarSource).toContain("{suspended || failed ? (");
    expect(avatarSource).toContain(") : !ready ? (");
    expect(avatarSource).not.toContain("{failed || !ready ? <span");
    expect(avatarSource).toContain("setFailed(true)");
    expect(avatarSource).toContain("callbacks.current.onError?.");
});
