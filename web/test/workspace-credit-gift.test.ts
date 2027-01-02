import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CreditStar } from "../src/components/ui/credit-star";
import enUS from "../src/i18n/catalogs/en-US";
import zhCN from "../src/i18n/catalogs/zh-CN";

describe("工作区积分标识", () => {
    test("桌面侧栏、移动顶栏和画布共用积分星标与准确的无障碍名称", () => {
        const sidebar = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-sidebar-checkin.tsx"), "utf8");
        const topBar = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-top-bar.tsx"), "utf8");
        const canvas = readFileSync(resolve(import.meta.dir, "../src/pages/canvas/canvas-project-top-bar.tsx"), "utf8");
        const mark = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-credit-gift-mark.tsx"), "utf8");
        const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");

        for (const entry of [sidebar, topBar]) {
            expect(entry).toContain("<CreditStar");
            expect(entry).toContain("useWorkspaceCredits()");
            expect(entry).toContain("aria-label={creditLabel}");
            expect(entry).toContain("title={creditLabel}");
            expect(entry).toContain("preloadWorkspaceWalletModal()");
            expect(entry).toContain("openWorkspaceWallet()");
        }
        expect(sidebar).toContain('t(teamId ? "create.shell.openTeamWallet" : "shell.openWallet", { balance: exactBalance })');
        expect(zhCN.shell.openWallet).toBe("打开积分中心，可用 {{balance}} 积分");
        expect(enUS.shell.openWallet).toBe("Open credits center, {{balance}} credits available");
        expect(zhCN.create.shell.openTeamWallet).toBe("本空间积分 {{balance}}，查看团队积分");
        expect(enUS.create.shell.openTeamWallet).toBe("View team credits, {{balance}} available in this workspace");
        expect(topBar).not.toContain("app-workspace-credit-label");
        expect(canvas).toContain('<WorkspaceCreditGiftMark className="is-compact" />');
        expect(canvas).toContain('aria-label="打开积分中心"');
        expect(canvas).toContain("openWorkspaceWallet()");
        expect(canvas).not.toContain("Coins");
        expect(mark).toContain("<CreditStar");
        expect(mark).not.toContain("useThemePack");
        expect(css).toContain("--credit-star-start:");
        expect(css).toContain("--credit-star-end:");
    });

    test("桌面侧栏与移动顶栏按同一断点分配公告、积分和账户，桌面保留对话工具挂载点", () => {
        const layout = (file: string) => readFileSync(resolve(import.meta.dir, `../src/components/layout/${file}.tsx`), "utf8");
        const shell = layout("app-top-nav");
        const nav = layout("workspace-sidebar-nav");
        const top = layout("workspace-top-bar");
        const account = layout("workspace-account-menu");
        const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");

        expect(shell).toContain('useMediaQuery("(max-width: 1023px)")');
        for (const component of ["WorkspaceSidebarNav", "WorkspaceTopBar"]) {
            expect(shell).toMatch(new RegExp(`<${component}\\b[^>]*mobileViewport=\\{mobileViewport\\}`));
        }
        expect(nav).toMatch(/!mobileViewport && user \? <SystemAnnouncementCenter [^>]*autoOpen/);
        expect(nav).toContain("notification={collapsed ? null : notification}");
        expect(nav).toContain("{collapsed && notification}");
        // 折叠时两者成为同级，使用相同的 key 会在反复展开后留下重复铃铛。
        const notificationKey = nav.match(/<SystemAnnouncementCenter key=\{(.+?)\} userId=/)?.[1];
        const balanceKey = nav.match(/<WorkspaceSidebarCheckin key=\{(.+?)\} collapsed=/)?.[1];
        expect(notificationKey).toBeTruthy();
        expect(balanceKey).toBeTruthy();
        expect(notificationKey?.replace("?.", ".")).not.toBe(balanceKey?.replace("?.", "."));
        expect(nav).toContain("<WorkspaceSidebarCheckin");
        expect(nav).toContain('<WorkspaceAccountMenu variant="sidebar"');
        expect(nav).toContain('!user && <LanguageMenu variant="sidebar"');
        expect(top).toContain("<WorkspaceTopBarExtensionSlot");
        expect(css).toMatch(/@media \(min-width: 1024px\)\s*\{\s*\.app-user-workspace \.app-workspace-stage:has\(> \.app-workspace-topbar > \.app-workspace-topbar-extension:empty\)\s*\{\s*--workspace-reference-topbar: 0px;/);
        expect(css).toMatch(/\.app-workspace-topbar:has\(> \.app-workspace-topbar-extension:empty\)\s*\{\s*display: none;/);
        expect(top).toContain("mobileViewport && <MobileWorkspaceActions");
        expect(top).toMatch(/user \? <SystemAnnouncementCenter [^>]*autoOpen \/> : <LanguageMenu/);
        expect(account).toContain('placement={sidebar ? (collapsed ? "rightBottom" : "topLeft") : "bottomRight"}');
        const language = layout("language-menu");
        expect(language).toContain('const cascade = variant === "account" && !narrow;');
        expect(language).toContain('placement={cascade ? "rightBottom"');
        expect(layout("workspace-account-card")).toMatch(/<Link to=\{settingsPath\("profile"\)\}[^>]*>[\s\S]*?<UserAvatar[\s\S]*?workspace-account-card-name[\s\S]*?<\/Link>/);
        const accountStyles = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-account-card.css"), "utf8");
        expect(accountStyles).toMatch(/\.workspace-account-popover\s*\{[^}]*width: min\(240px,/);
        expect(account).toMatch(/<LanguageMenu variant="account" \/>[\s\S]*?workspace-topbar-account-theme/);
    });

    test("多个积分图标各自引用自己的渐变，单色模式沿用文字颜色", () => {
        const markup = renderToStaticMarkup(createElement("div", null, createElement(CreditStar), createElement(CreditStar)));
        const gradients = Array.from(markup.matchAll(/<linearGradient id="([^"]+)"/g), (match) => match[1]);
        expect(new Set(gradients).size).toBe(2);
        for (const id of gradients) expect(markup).toContain(`fill="url(#${id})"`);
        expect(markup.match(/aria-hidden="true"/g)).toHaveLength(2);
        const mono = renderToStaticMarkup(createElement(CreditStar, { monochrome: true }));
        expect(mono).toContain('fill="currentColor"');
        expect(mono).not.toContain("<linearGradient");
    });
});
