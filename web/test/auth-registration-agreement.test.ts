import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(import.meta.dir, "../src", path), "utf8");

describe("注册服务协议", () => {
    test("独立登录与注册表单都要求用户主动勾选协议", () => {
        for (const form of ["auth-login-form", "auth-register-form"]) {
            const source = read(`components/auth/${form}.tsx`);
            const agreement = source.indexOf("<AuthAgreement ");
            expect(agreement).toBeGreaterThan(source.indexOf('aria-label={t("auth.login.passwordLabel")}'));
            expect(source.indexOf('htmlType="submit"', agreement)).toBeGreaterThan(agreement);
            expect(source).toContain("[agreementAccepted, setAgreementAccepted] = useState(false)");
            expect(source).not.toContain("setAgreementAccepted(true)");
            expect(source).toContain("if (!agreementAccepted)");
            expect(source).toContain("acceptedTerms: agreementAccepted");
        }
        const parts = read("components/auth/auth-form-parts.tsx");
        expect(parts).toContain("Checkbox checked={checked}");
        expect(parts).toContain('t("auth.register.agree")');
        expect(read("components/auth/auth-register-form.tsx")).toMatch(/if \([^\n]*retryCountdown > 0[^\n]*\) return;/);
    });

    test("密码登录、验证码登录、注册与三种 OAuth 入口均传递并校验同意状态", () => {
        const login = read("components/auth/auth-login-form.tsx");
        const wechat = read("components/auth/wechat-registration-form.tsx");
        const profile = read("pages/settings/profile-totp-card.tsx");
        const authApi = read("services/api/auth.ts");
        const verificationApi = read("services/api/verification.ts");

        expect(login).toContain("login({ username: username.trim(), password, acceptedTerms: agreementAccepted, ...proof })");
        expect(login).toContain("loginVerification({ ...verification, acceptedTerms: agreementAccepted, ...proof })");
        expect(login).toContain("acceptedTerms: agreementAccepted");
        expect(login).not.toContain("account_not_registered");
        expect(login + read("components/auth/verification-fields.tsx")).not.toContain("autoRegister");
        expect(login).not.toMatch(/\bregister\(\{/);
        for (const provider of ["linuxDOLoginURL", "oidcLoginURL", "wechatLoginURL"]) expect(login).toContain(`url: ${provider}`);
        expect(login).toContain("href={agreementAccepted && !busy ? url(next, true) : undefined}");
        expect(login).toContain("onClick={agreementAccepted ? undefined : warnAgreementFirst}");
        expect(login).toContain('message.warning(t("auth.register.agreeFirst", { title: agreement.title }))');
        expect(login).not.toContain("auth-form-legal");
        expect(wechat).not.toContain("setAccepted(value.acceptedTerms)");
        expect(profile).toContain("event.target.checked ? settings : null");
        expect(profile).toContain('href={accepted && !disabled ? oidcLoginURL("/settings?section=profile", true) : undefined}');
        expect(authApi).toContain("login(input: { username: string; password: string; acceptedTerms: boolean } & CaptchaProof)");
        expect(verificationApi).toContain("loginVerification(input: VerificationDraft & { acceptedTerms: boolean } & CaptchaProof)");
        expect(authApi).toContain("acceptedTerms: boolean");
    });

    test("协议标题与条款来自后台配置而不是硬编码常量", () => {
        const parts = read("components/auth/auth-form-parts.tsx");
        const login = read("components/auth/auth-login-form.tsx");

        expect(login).not.toContain("SERVICE_AGREEMENT");
        expect(parts).toContain("settings?.agreementTitle");
        expect(parts).toContain("settings?.agreementContent");
        expect(parts).toContain("title={title}");
        expect(parts).toContain("paragraphs.map");
        expect(parts).toContain("<AuthAgreementDialog open={open} title={agreement.title}");
        // 条款留空时的占位提示；断言关键词而非整句，允许后续补充指引文案。中文源文案在 zh-CN 目录。
        const zhCatalog = read("i18n/messages/zh-CN.ts");
        expect(parts).toContain('t("auth.register.agreementEmpty")');
        expect(zhCatalog).toContain("服务协议内容待补充");
    });

    test("读取设置失败时不猜协议标题，改为提示并允许重新读取", () => {
        const login = read("components/auth/auth-login-form.tsx");
        const panel = read("components/auth/auth-panel.tsx");
        const store = read("stores/use-auth-settings-store.ts");

        // 失败必须留下状态位，不能静默降级成品牌名拼接的协议名。
        expect(store).toContain('set({ status: "error" })');
        expect(panel).toContain("settingsFailed: failed");
        const zhCatalog = read("i18n/messages/zh-CN.ts");
        expect(login).toContain('t("auth.register.settingsFailed")');
        expect(zhCatalog).toContain("读取注册设置失败，暂时无法确认服务协议名称与条款。");
        expect(login).toContain("onClick={onReloadSettings}");
        // 协议入口只在拿到设置后渲染（包括关闭公开注册时），读不到配置就不展示协议名。
        expect(login).toContain("settings && !settingsFailed && <AuthAgreement");
    });

    test("公开认证设置暴露协议字段，管理接口可回传协议正文", () => {
        const auth = read("services/api/auth.ts");
        const wallet = read("services/api/admin-settings.ts");
        const panel = read("pages/admin/components/access-settings-panel.tsx");

        expect(auth).toContain("agreementTitle?: string;");
        expect(auth).toContain("agreementContent?: string;");
        expect(wallet).toContain("agreementTitle?: string");
        expect(wallet).toContain("agreementContent?: string");
        expect(panel).toContain("服务协议名称与条款");
        expect(panel).toContain("saveAgreement");
    });
});
