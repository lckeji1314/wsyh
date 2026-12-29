import { expect, test } from "bun:test";

test("password recovery keeps the approved login placement and dedicated route", async () => {
    const [loginSource, recoverySource, routerSource, panelSource, authAPISource, emailSettingsSource, zhCatalog] = await Promise.all([
        Bun.file(new URL("../src/components/auth/auth-login-form.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/components/auth/auth-recovery-form.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/router.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/components/auth/auth-panel.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/services/api/auth.ts", import.meta.url)).text(),
        Bun.file(new URL("../src/pages/admin/components/email-settings-panel.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/i18n/messages/zh-CN.ts", import.meta.url)).text(),
    ]);

    // 文案经 i18n 键渲染，中文源文案保存在 zh-CN 目录中。忘记密码入口紧跟密码框。
    const passwordIndex = loginSource.indexOf('aria-label={t("auth.login.passwordLabel")}');
    const forgotIndex = loginSource.indexOf('t("auth.login.forgot")');
    expect(passwordIndex).toBeGreaterThanOrEqual(0);
    expect(forgotIndex).toBeGreaterThan(passwordIndex);
    expect(loginSource).toContain('onViewChange("recovery")');
    expect(zhCatalog).toContain('forgot: "忘记密码？"');
    expect(routerSource).toContain('{ path: "/forgot-password"');
    expect(panelSource).toContain('t("auth.panel.recoveryTitle")');
    expect(recoverySource).toContain('t("auth.recovery.sent")');
    expect(zhCatalog).toContain("如果该邮箱已注册，验证码将发送至邮箱。尚未注册？请先注册。");
    expect(recoverySource).toContain('autoComplete="one-time-code"');
    expect(recoverySource).toContain('autoComplete="new-password"');
    expect(recoverySource).toContain('onViewChange("login")');
    expect(authAPISource).toContain('http.post<{ sent: boolean }>("/auth/password-reset-code"');
    expect(authAPISource).toContain('http.post<{ reset: boolean }>("/auth/password-reset"');
    expect(emailSettingsSource).toContain("发送登录、注册与密码找回验证码");
});
