import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMemoryRouter } from "react-router";

import { authCallbackFromParams, authDialogLanding, authPageURL, authViewFromPath, safeAuthNext } from "../src/lib/auth-entry";
import { bindAuthCallbackHistory, useAuthDialogStore } from "../src/stores/use-auth-dialog-store";

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

describe("登录弹窗入口", () => {
    test("普通登录和注册没有回调标记，两步验证优先于微信补全", () => {
        expect(authCallbackFromParams(new URLSearchParams("ref=AB23CD45"))).toBeNull();
        expect(authCallbackFromParams(new URLSearchParams("wechat_register=1"))).toBe("wechat");
        expect(authCallbackFromParams(new URLSearchParams("totp=1&wechat_register=1"))).toBe("totp");
    });

    for (const callback of ["wechat", "totp"] as const) {
        test(`刷新后恢复 ${callback} 回调，切换或关闭弹窗后清理历史状态`, async () => {
            const next = "/teams/crew/canvas/abc?tab=1#shot";
            const landing = { pathname: "/create", search: "?mode=video", hash: "#draft" };
            const router = createMemoryRouter([{ path: "/create" }], { initialEntries: [{ ...landing, state: { authCallback: callback, next } }] });
            const unbind = bindAuthCallbackHistory(router);
            try {
                const dialog = useAuthDialogStore.getState();
                expect(dialog).toMatchObject({ open: true, view: "login", callback, next });
                if (callback === "wechat") dialog.setView("login");
                else dialog.closeDialog();
                await Promise.resolve();
                expect(useAuthDialogStore.getState()).toMatchObject({ open: callback === "wechat", callback: null });
                expect(router.state.location).toMatchObject({ ...landing, state: null });
                expect(router.state.historyAction).toBe("REPLACE");
            } finally {
                unbind();
                useAuthDialogStore.getState().closeDialog();
                router.dispose();
            }
        });
    }

    test("直达链接只携带站内 next，回首页时省略，避免重复打开认证入口", () => {
        expect(authPageURL("login", "/")).toBe("/login");
        expect(authPageURL("login", null)).toBe("/login");
        expect(authPageURL("register", "/canvas/abc?tab=1")).toBe("/register?next=%2Fcanvas%2Fabc%3Ftab%3D1");
        expect(authPageURL("recovery", "/settings")).toBe("/forgot-password?next=%2Fsettings");
        // 外站和协议相对地址不能成为登录后的跳转目标。
        expect(authPageURL("login", "https://evil.example")).toBe("/login");
        expect(authPageURL("login", "//evil.example")).toBe("/login");
        expect(safeAuthNext("/projects")).toBe("/projects");
        expect(safeAuthNext("projects")).toBe("/");
        expect(safeAuthNext("/\\evil.example")).toBe("/");
        expect(safeAuthNext("/LOGIN/?next=/settings")).toBe("/");
        expect(safeAuthNext("/register?ref=AB23CD45")).toBe("/");
        expect(safeAuthNext("/forgot-password")).toBe("/");
    });

    test("直达 /login 时弹窗叠在可公开访问的页面上，受保护页面先回首页", () => {
        expect(authViewFromPath("/login")).toBe("login");
        expect(authViewFromPath("/register")).toBe("register");
        expect(authViewFromPath("/forgot-password")).toBe("recovery");
        expect(authViewFromPath("/canvas")).toBeNull();
        expect(authDialogLanding("/create")).toBe("/create");
        expect(authDialogLanding("/share/canvas/token?x=1")).toBe("/share/canvas/token?x=1");
        expect(authDialogLanding("/canvas/abc")).toBe("/");
        expect(authDialogLanding("//evil.example")).toBe("/");
    });

    test("站内入口统一经由登录入口分发，不再硬编码 /login", () => {
        const requireAuth = source("components/auth/require-auth.tsx");
        expect(requireAuth).toContain('authPageURL("login", location.pathname + location.search + location.hash)');
        expect(source("components/auth/auth-login-link.tsx")).toContain("openDialog(view, null)");
        for (const file of [
            "components/layout/workspace-account-menu.tsx",
            "components/layout/workspace-sidebar-nav.tsx",
            "components/layout/workspace-sidebar-footer.tsx",
            "pages/canvas/shared.tsx",
            "hooks/use-workspace-logout.ts",
            "pages/settings/profile-pane.tsx",
        ]) {
            expect(source(file), file).not.toMatch(/["`]\/login/);
        }
        // 首页未发送的内容只在内存里，原地打开登录弹窗。
        expect(source("pages/create/index.tsx")).toContain("openAuth()");
        expect(source("application.tsx")).not.toContain("AuthDialogHost");
        expect(source("components/auth/auth-dialog-host.tsx")).toContain("useNavigate()");
    });

    test("全局登录弹窗挂在根路由内，表单可以读取路由上下文", () => {
        const router = source("router.tsx");
        expect(router).toContain("<Outlet />");
        expect(router).toContain("<AuthDialogHost />");
        expect(router).toContain("bindAuthCallbackHistory(router)");
        for (const path of ["/login", "/register", "/forgot-password"]) {
            expect(router).toContain(`path: "${path}", element: fullScreenDeferred(<AuthScene />)`);
        }
        expect(router).toMatch(/createBrowserRouter\(\[\s*\{\s*element: <RootLayout \/>,\s*children: routes\b/);
    });

    test("后台和接口已移除打开方式，保留微信及注册设置", () => {
        const panel = source("pages/admin/components/access-settings-panel.tsx");
        expect(panel).not.toContain("登录与注册的打开方式");
        expect(panel).toContain("<WechatSettingsSection");
        expect(panel).toContain("updateAdminRegistrationSetting");
        for (const file of ["pages/admin/components/access-settings-panel.tsx", "services/api/admin-settings.ts", "services/api/auth.ts", "hooks/use-auth-entry.ts", "lib/auth-entry.ts"]) {
            expect(source(file), file).not.toMatch(/loginMode|AuthLoginMode|preferDialog/);
        }
    });
});
