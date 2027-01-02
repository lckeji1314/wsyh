import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { AuthView } from "../../src/lib/auth-entry";
import type { AuthLoginResult, AuthSessionPayload, AuthSettings, LocalUser } from "../../src/services/api/auth";

const dom = new Window({ url: "http://localhost/", settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const antd = await import("antd");
const notifications: { kind: string; message: string }[] = [];
const message = Object.fromEntries(["success", "error", "warning"].map((kind) => [kind, (message: string) => notifications.push({ kind, message })]));
mock.module("antd", () => ({ ...antd, App: { ...antd.App, useApp: () => ({ message }) } }));
const applied: AuthSessionPayload[] = [];
mock.module("@/lib/user-session", () => ({ applyUserSession: async (payload: AuthSessionPayload) => applied.push(payload) }));
const { AuthLoginForm } = await import("../../src/components/auth/auth-login-form");
const { AuthRegisterForm } = await import("../../src/components/auth/auth-register-form");
const { AuthTOTPForm } = await import("../../src/components/auth/auth-totp-form");
const { AuthRecoveryForm } = await import("../../src/components/auth/auth-recovery-form");
const { ProfilePhone } = await import("../../src/pages/settings/profile-phone");
const { ApiError, http } = await import("../../src/services/api/request");
const { invalidateAuthSessionCache } = await import("../../src/services/api/auth");
const { i18n } = await import("../../src/i18n");
const { useAuthSettingsStore } = await import("../../src/stores/use-auth-settings-store");

const user: LocalUser = { id: "registration-fixture", username: "new-user", displayName: "Test", role: "user", status: "active", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const settings: AuthSettings = {
    firstUser: false,
    registrationEnabled: true,
    linuxdoEnabled: false,
    emailEnabled: false,
    emailCodeRequired: false,
    emailVerificationRequired: false,
    smsBindingAvailable: false,
    emailBindingAvailable: false,
    captcha: { provider: "none" },
    smsLogin: false,
    emailLogin: false,
    smsRegistration: false,
    emailRegistration: false,
    smsAndEmailRegistration: false,
    agreementTitle: "测试服务协议",
};
let root: ReturnType<typeof createRoot> | undefined;
let get: ReturnType<typeof spyOn>;
let post: ReturnType<typeof spyOn>;
let registrations = 0;
let logins = 0;
let sessions = 0;
let authenticated = 0;
let loginExisting = false;
let registerResponse: () => Promise<AuthLoginResult>;
let sessionResponse: () => Promise<AuthSessionPayload>;
let challenges: Array<Record<string, unknown>> = [];

beforeEach(async () => {
    window.sessionStorage.clear();
    useAuthSettingsStore.setState({ settings: null, status: "idle", loadedAt: 0 });
    delete window.initGeetest4;
    registrations = logins = sessions = authenticated = 0;
    loginExisting = false;
    notifications.length = applied.length = 0;
    challenges = [];
    window.turnstile = {
        render: (_container, options) => {
            challenges.push(options);
            return challenges.length;
        },
        reset: () => {},
        remove: () => {},
    };
    invalidateAuthSessionCache();
    registerResponse = async () => ({ user });
    sessionResponse = async () => ({ user });
    post = spyOn(http, "post").mockImplementation(async (path) => {
        if (path === "/auth/login") {
            logins++;
            if (loginExisting) return { user };
            throw new ApiError("账号或密码不正确", { status: 401 });
        }
        if (path === "/auth/register") {
            registrations++;
            return registerResponse();
        }
        throw new Error(`Unexpected write: ${String(path)}`);
    });
    get = spyOn(http, "get").mockImplementation(async (path) => {
        if (path !== "/auth/session") throw new Error(`Unexpected read: ${String(path)}`);
        sessions++;
        return sessionResponse();
    });
    await i18n.changeLanguage("zh-CN");
});
afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    document.body.innerHTML = "";
    get.mockRestore();
    post.mockRestore();
    invalidateAuthSessionCache();
});
afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, value] of originals) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
});

async function input(label: string, value: string) {
    const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    expect(node).toBeTruthy();
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(node, value);
        node.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
}
async function submit() {
    await act(async () => document.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
}
function agreementCheckbox() {
    return document.querySelector<HTMLInputElement>('.auth-agreement-row input[type="checkbox"]')!;
}
type LoginMethod = "password" | "email" | "sms";

function expectLoginMethod(method: LoginMethod) {
    expect(document.querySelector("form.auth-login")?.getAttribute("data-method")).toBe(method);
    expect(document.querySelector(`.auth-providers [data-login-method="${method}"]`)).toBeNull();
}

function loginAlternative(method: LoginMethod) {
    const button = document.querySelector<HTMLButtonElement>(`.auth-providers button[data-login-method="${method}"]`)!;
    expect(button).toBeTruthy();
    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-label")).toBe(i18n.t(method === "password" ? "auth.login.password" : method === "email" ? "auth.login.emailTab" : "auth.login.smsTab"));
    return button;
}

async function chooseLoginMethod(method: LoginMethod) {
    await act(async () => loginAlternative(method).click());
    expectLoginMethod(method);
}

function expectFieldError(label: string) {
    const field = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    expect(field?.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);
    const error = document.querySelector(".auth-field-error");
    expect(error?.textContent?.trim()).toBeTruthy();
    expect(field?.getAttribute("aria-describedby")).toBe(error?.id);
}

function LoginSteps({ overrides, next = "/" }: { overrides: Partial<AuthSettings> | null; next?: string }) {
    const [view, setView] = useState<AuthView>("login");
    const [pending, setPending] = useState(false);
    if (pending)
        return (
            <AuthTOTPForm
                onAuthenticated={() => authenticated++}
                onCancel={() => {
                    setPending(false);
                    setView("login");
                }}
            />
        );
    const currentSettings = overrides === null ? null : { ...settings, ...overrides };
    if (view === "recovery") return <AuthRecoveryForm settings={currentSettings} onViewChange={setView} />;
    const Form = view === "register" ? AuthRegisterForm : AuthLoginForm;
    return <Form settings={currentSettings} settingsFailed={false} onReloadSettings={() => {}} next={next} onAuthenticated={() => authenticated++} onTOTP={() => setPending(true)} onViewChange={setView} />;
}
async function acceptAgreement() {
    const checkbox = agreementCheckbox();
    expect(checkbox).toBeTruthy();
    if (!checkbox.checked) await act(async () => checkbox.click());
}
async function showLogin(overrides: Partial<AuthSettings> = {}) {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
        root!.render(
            <antd.ConfigProvider theme={{ token: { motion: false } }}>
                <LoginSteps overrides={overrides} />
            </antd.ConfigProvider>,
        );
    });
    await input("用户名 / 邮箱", "new-user");
    await input("密码", "local-test-only-password");
    expect(agreementCheckbox().checked).toBe(false);
    await acceptAgreement();
}
async function completeChallenge(token: string) {
    const callback = challenges.at(-1)?.callback as (token: string) => void;
    expect(callback).toBeFunction();
    await act(async () => callback(token));
}

function buttonByText(label: string) {
    const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
    if (!button) throw new Error("Missing button: " + label);
    return button;
}

async function openRegistration() {
    await act(async () => buttonByText(i18n.t("auth.login.toRegister")).click());
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="用户名"]')!.value).toBe("");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="密码"]')!.value).toBe("");
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeTruthy();
    expect(agreementCheckbox().checked).toBe(false);
}

async function enterRegistrationCredentials(username = "new-user") {
    await input("用户名", username);
    await input("密码", "local-test-only-password");
    await input("确认密码", "local-test-only-password");
}

test("后台可在同一页查看三种登录入口并独立保存短信找回开关", async () => {
    const { default: SMSSettingsPanel } = await import("../../src/pages/admin/components/sms-settings-panel");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { MemoryRouter } = await import("react-router");
    let saved = { smsLogin: true, emailLogin: true, smsRegistration: false, emailRegistration: true, smsAndEmailRegistration: false, smsPasswordReset: false };
    get.mockImplementation(async (path) => {
        if (path === "/admin/sms/channels") return [{ id: "test", name: "测试渠道", provider: "aliyun", enabled: true, pluginEnabled: true, dailyLimit: 50, templates: [{ purpose: "login" }, { purpose: "password_reset" }] }];
        if (path === "/admin/settings/auth-policy") return saved;
        if (path === "/admin/sms/records") return { items: [], total: 0 };
        if (path === "/admin/plugins") return { plugins: [], states: {} };
        if (path === "/auth/settings") return { ...settings, ...saved, emailEnabled: true, wechatEnabled: true };
        throw Error("Unexpected request: " + path);
    });
    const put = spyOn(http, "put").mockImplementation(async (path, body) => {
        expect(path).toBe("/admin/settings/auth-policy");
        saved = { ...saved, ...(body as typeof saved) };
        return saved;
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
        document.body.innerHTML = "<main></main>";
        root = createRoot(document.querySelector("main")!);
        await act(async () =>
            root!.render(
                <MemoryRouter>
                    <QueryClientProvider client={client}>
                        <SMSSettingsPanel />
                    </QueryClientProvider>
                </MemoryRouter>,
            ),
        );
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(document.body.textContent).toContain("配置微信登录");
        const label = Array.from(document.querySelectorAll("label")).find((el) => el.textContent?.includes("短信找回密码"));
        expect(label).toBeTruthy();
        await act(async () => label!.querySelector("input")!.click());
        await act(async () => buttonByText("保存认证策略").click());
        expect(saved).toMatchObject({ smsPasswordReset: true, smsLogin: true, emailLogin: true, smsRegistration: false });
    } finally {
        put.mockRestore();
        client.clear();
    }
});

test("短信、邮箱和微信可同时登录，手机号注册使用独立票据并接受协议", async () => {
    const writes: { path: string; body: unknown }[] = [];
    post.mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body });
        return path === "/auth/verification" ? { ticket: "signup-ticket", retryAfter: 60, expiresIn: 600 } : { user };
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<LoginSteps overrides={{ smsLogin: true, emailLogin: true, wechatEnabled: true, smsRegistration: true }} />));
    expectLoginMethod("password");
    await chooseLoginMethod("sms");
    expect(document.querySelector('input[aria-label="手机号"]')).toBeTruthy();
    expect(document.querySelector('a[href*="/auth/wechat/start"]')).toBeNull();
    await acceptAgreement();
    expect(document.querySelector('a[href*="/auth/wechat/start"]')).toBeTruthy();
    await chooseLoginMethod("email");
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    expect(document.querySelector('input[type="email"]')).toBeTruthy();
    await openRegistration();
    await act(async () => buttonByText("手机号注册").click());
    expect(document.body.textContent).not.toContain("忘记密码？");
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    await enterRegistrationCredentials("phone-user");
    await input("手机号", "13800138000");
    await act(async () => buttonByText("获取验证码").click());
    await input("短信验证码", "123456");
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await submit();
    expect(writes.map((w) => w.path)).toEqual(["/auth/verification", "/auth/register"]);
    expect(writes[0].body).toMatchObject({ purpose: "register", method: "sms", phone: "13800138000" });
    expect(writes[1].body).toMatchObject({ ticket: "signup-ticket", smsCode: "123456", acceptedTerms: true, username: "phone-user" });
});

test("关闭注册时，密码、短信和邮箱登录均可直接找回密码且入口不重复", async () => {
    const views: string[] = [];
    const loginSettings = { ...settings, registrationEnabled: false, smsLogin: true, emailLogin: true };
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<AuthLoginForm settings={loginSettings} settingsFailed={false} onReloadSettings={() => {}} next="/" onAuthenticated={() => {}} onTOTP={() => {}} onViewChange={(view) => views.push(view)} />));
    for (const method of ["password", "sms", "email"] as const) {
        if (method !== "password") await chooseLoginMethod(method);
        expect(document.body.textContent).not.toContain(i18n.t("auth.login.toRegister"));
        const links = Array.from(document.querySelectorAll("button")).filter((button) => button.textContent?.trim() === "忘记密码？");
        expect(links).toHaveLength(1);
        await act(async () => links[0]!.click());
    }
    expect(views).toEqual(["recovery", "recovery", "recovery"]);
    expect(post).not.toHaveBeenCalled();
});

test("邮箱关闭时，手机找回密码仍可发码并重置", async () => {
    const writes: { path: string; body: unknown }[] = [];
    let view = "";
    post.mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body });
        return { ticket: "recovery-ticket", retryAfter: 60, expiresIn: 600 };
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () =>
        root!.render(
            <AuthRecoveryForm
                settings={{ ...settings, emailEnabled: false, smsPasswordReset: true }}
                onViewChange={(v) => {
                    view = v;
                }}
            />,
        ),
    );
    await input("手机号", "13800138000");
    await act(async () => buttonByText("获取验证码").click());
    await input("短信验证码", "123456");
    await input("新密码", "changed-password");
    await input("确认密码", "changed-password");
    await submit();
    expect(notifications).toContainEqual({ kind: "success", message: i18n.t("auth.verification.sentLogin") });
    expect(writes[0].body).toMatchObject({ purpose: "password_reset", method: "sms" });
    expect(writes[1]).toEqual({ path: "/auth/password-reset", body: { ticket: "recovery-ticket", phone: "13800138000", smsCode: "123456", password: "changed-password" } });
    expect(view).toBe("login");
});

test("个人中心换绑先使用当前密码申请绑定票据，再确认新手机号", async () => {
    const writes: { path: string; body: unknown }[] = [];
    get.mockImplementation(async () => ({ ...settings, smsBindingAvailable: true }));
    post.mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body });
        return path === "/auth/verification" ? { ticket: "bind-ticket", retryAfter: 60, expiresIn: 600 } : { user: { ...user, phone: "+8613900000000" } };
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    let saved: LocalUser | undefined;
    await act(async () =>
        root!.render(
            <ProfilePhone
                profile={{ user: { ...user, phone: "+8613800000000", phoneVerifiedAt: "2025-01-01" }, hasPassword: true, emailEnabled: false, linuxdoEnabled: false }}
                onSaved={(value) => {
                    saved = value;
                }}
            />,
        ),
    );
    await act(async () => buttonByText("更换手机号").click());
    await input("当前密码", "local-test-password");
    await input("手机号", "13900000000");
    await act(async () => buttonByText("获取验证码").click());
    await input("短信验证码", "123456");
    await submit();
    expect(writes[0].body).toMatchObject({ purpose: "bind", method: "sms", phone: "13900000000", password: "local-test-password" });
    expect(writes[1].path).toBe("/auth/verification/bind");
    expect(saved?.phone).toBe("+8613900000000");
});
async function beginRegistration(overrides: Partial<AuthSettings> = {}) {
    await showLogin(overrides);
    await openRegistration();
    expect(post).not.toHaveBeenCalled();
    await enterRegistrationCredentials();
    await acceptAgreement();
}

test("异步加载短信和邮箱登录配置后，仍选中密码登录并保留已输入的账号", async () => {
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<LoginSteps overrides={null} />));
    await input("用户名 / 邮箱", "new-user");
    await act(async () => root!.render(<LoginSteps overrides={{ emailLogin: true, smsLogin: true }} />));
    expectLoginMethod("password");
    expect(document.querySelector('form.auth-login [role="tablist"]')).toBeNull();
    expect(document.querySelector('form.auth-login button[type="submit"] ~ .auth-form-divider')?.textContent).toContain(i18n.t("auth.login.otherMethods"));
    expect(document.querySelector("form.auth-login .auth-form-divider ~ .auth-providers")).toBeTruthy();
    expect(document.querySelector(".auth-providers")?.getAttribute("data-count")).toBe("2");
    expect(loginAlternative("sms").querySelector(".auth-provider-label")?.textContent).toBe("手机验证码");
    expect(loginAlternative("email").querySelector(".auth-provider-label")?.textContent).toBe("邮箱验证码");
    await chooseLoginMethod("email");
    expect(loginAlternative("password").querySelector(".auth-provider-label")?.textContent).toBe("密码登录");
    await chooseLoginMethod("password");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="用户名 / 邮箱"]')!.value).toBe("new-user");
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
});

test("登录未填写时聚焦第一个无效字段，输入后清除行内提示，未启用其他方式时隐藏分隔线", async () => {
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<LoginSteps overrides={{}} />));
    expect(document.querySelector("form.auth-login")?.hasAttribute("novalidate")).toBe(true);
    expect(document.querySelector(".auth-form-divider")).toBeNull();
    expect(document.querySelector(".auth-providers")).toBeNull();
    await submit();
    expectFieldError("用户名 / 邮箱");
    await input("用户名 / 邮箱", "new-user");
    expect(document.querySelector('[aria-label="用户名 / 邮箱"]')?.getAttribute("aria-invalid")).not.toBe("true");
    await submit();
    expectFieldError("密码");
    expect(post).not.toHaveBeenCalled();
});

test("注册校验密码长度和确认密码，校验错误时不创建账号", async () => {
    await showLogin();
    await openRegistration();
    await input("用户名", "new-user");
    await input("密码", "short");
    await input("确认密码", "other-password");
    await acceptAgreement();
    await submit();
    expectFieldError("密码");
    await input("密码", "correct-length-password");
    await submit();
    expectFieldError("确认密码");
    expect(post).not.toHaveBeenCalled();
});

test("独立注册时手动取消同意后，提交只提示并保留未勾选状态", async () => {
    await beginRegistration();
    expect(agreementCheckbox().checked).toBe(true);
    await act(async () => agreementCheckbox().click());
    await submit();
    expect(agreementCheckbox().checked).toBe(false);
    expect(registrations).toBe(0);
    expect(notifications.some((notice) => notice.kind === "warning" && notice.message.includes("测试服务协议"))).toBe(true);
});

function expectTOTPInput() {
    const form = document.querySelector(".auth-totp-form")!;
    expect(form.querySelectorAll("input")).toHaveLength(1);
    const field = form.querySelector<HTMLInputElement>('input[aria-label="6 位动态码"]')!;
    expect(field.getAttribute("autocomplete")).toBe("one-time-code");
    expect(field.getAttribute("inputmode")).toBe("numeric");
    const cells = Array.from(form.querySelectorAll(".ui-otpc__box, .ui-otpc__sep"));
    expect(cells.map((cell) => (cell.classList.contains("ui-otpc__sep") ? "-" : "0")).join("")).toBe("000-000");
    return field;
}

test("密码登录待验证时不恢复会话，错误码可重试，恢复码成功后不重复提交", async () => {
    const writes: unknown[] = [];
    post.mockImplementation(async (path, body) => {
        if (path === "/auth/login") return { totp: "verify" };
        expect(path).toBe("/auth/totp/verify");
        writes.push(body);
        if (writes.length === 1) throw new ApiError("动态码错误", { status: 400 });
        return { user };
    });
    get.mockImplementation(async (path) => {
        if (path === "/auth/totp/challenge") return { totp: "verify" };
        expect(path).toBe("/auth/session");
        sessions++;
        return { user: sessions === 1 ? { ...user, id: "other-account" } : user };
    });
    await showLogin();
    await submit();
    expect(sessions).toBe(0);
    const field = expectTOTPInput();
    await input("6 位动态码", "88");
    const clipboardData = new dom.DataTransfer();
    clipboardData.setData("text/plain", " 010-203 ");
    await act(async () => {
        field.dispatchEvent(new dom.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }) as unknown as Event);
    });
    expect(field.value).toBe("010203");
    expect(writes).toHaveLength(0);
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("动态码错误");
    expect(sessions).toBe(0);
    await input("6 位动态码", "42");
    const toggle = [...document.querySelectorAll("button")].find((button) => button.textContent === "使用恢复码")!;
    await act(async () => toggle.click());
    expect(document.querySelector(".ui-otpc__box")).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="一次性恢复码"]')?.value).toBe("");
    await input("一次性恢复码", "abcd ef01 2345 6789");
    expect(writes).toHaveLength(1);
    await submit();
    expect(sessions).toBe(1);
    expect(applied).toEqual([]);
    await submit();
    expect(writes).toEqual([{ code: "010203" }, { code: "ABCD-EF01-2345-6789" }]);
    expect(sessions).toBe(2);
    expect(applied).toEqual([{ user }]);
    expect(authenticated).toBe(1);
});

test("强制绑定时先确认动态码，保存恢复码后才进入，不重新注册", async () => {
    const codes = ["0123-4567-89AB-CDEF", "CDEF-89AB-4567-0123"];
    registerResponse = async () => ({ totp: "setup" });
    get.mockImplementation(async (path) => {
        if (path === "/auth/totp/challenge") return { totp: "setup", secret: "TEST", uri: "otpauth://totp/test?secret=TEST" };
        expect(path).toBe("/auth/session");
        sessions++;
        return { user };
    });
    await beginRegistration({ firstUser: true });
    await submit();
    expect(registrations).toBe(1);
    expect(document.querySelector('[role="img"][aria-label="身份验证器绑定二维码"] svg')).toBeTruthy();
    expect(document.body.textContent).not.toContain("使用恢复码");
    post.mockImplementation(async (path, body) => {
        expect(path).toBe("/auth/totp/verify");
        expect(body).toEqual({ code: "100001" });
        return { user, recoveryCodes: codes };
    });
    expectTOTPInput();
    await input("6 位动态码", "100001");
    expect(document.body.textContent).not.toContain(codes[0]);
    await submit();
    expect(document.body.textContent).toContain(codes[0]);
    expect(document.querySelector("details")).toBeNull();
    expect(sessions).toBe(0);
    expect(authenticated).toBe(0);
    await submit();
    expect(sessions).toBe(1);
    expect(authenticated).toBe(1);
    expect(registrations).toBe(1);
});

test("过期的两步验证只能返回登录", async () => {
    post.mockImplementation(async () => ({ totp: "verify" }));
    get.mockImplementation(async () => {
        throw new ApiError("两步验证已过期", { status: 410 });
    });
    await showLogin();
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("两步验证已过期");
    expect(document.querySelector('button[type="submit"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>("form button")!.click());
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    expect(authenticated).toBe(0);
});

test("注册成功后多次会话失败只重试读取，最后正常进入", async () => {
    sessionResponse = async () => {
        if (sessions < 3) throw new Error("暂时离线");
        return { user };
    };
    await beginRegistration();
    await submit();
    expect(document.body.textContent).toContain("账号已创建");
    expect(document.activeElement).toBe(document.querySelector('[role="status"]'));
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeNull();
    expect(authenticated).toBe(0);
    await submit();
    expect(authenticated).toBe(0);
    await submit();
    expect(registrations).toBe(1);
    expect(logins).toBe(0);
    expect(sessions).toBe(3);
    expect(applied).toEqual([{ user }]);
    expect(authenticated).toBe(1);
    expect(notifications.filter((notice) => notice.kind === "success")).toEqual([{ kind: "success", message: "注册成功" }]);
});

for (const scenario of ["guest", "401", "wrong-account", "disabled"] as const) {
    test(`恢复会话 ${scenario} 不会虚报登录成功或重复注册`, async () => {
        sessionResponse = async () => {
            if (scenario === "401") throw new ApiError("登录已失效", { status: 401 });
            return { user: scenario === "guest" ? null : scenario === "disabled" ? { ...user, status: "disabled" } : { ...user, id: "other-account" } };
        };
        await beginRegistration();
        await submit();
        await submit();
        expect(registrations).toBe(1);
        expect(sessions).toBe(2);
        expect(authenticated).toBe(0);
        expect(applied).toEqual([]);
        expect(notifications.some((notice) => notice.kind === "success")).toBe(false);
        expect(document.body.textContent).toContain("账号已创建");
    });
}

test("恢复失败可以回到密码登录，账号、密码和协议勾选均重置", async () => {
    sessionResponse = async () => {
        throw new Error("会话读取失败");
    };
    await beginRegistration();
    await submit();
    const back = [...document.querySelectorAll("button")].find((button) => button.textContent?.replace(/\s/g, "") === "去登录")!;
    await act(async () => back.click());
    expect(document.querySelector<HTMLInputElement>('input[aria-label="用户名 / 邮箱"]')!.value).toBe("");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="密码"]')!.value).toBe("");
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    loginExisting = true;
    sessionResponse = async () => ({ user });
    await input("用户名 / 邮箱", "new-user");
    await input("密码", "local-test-only-password");
    await submit();
    expect(logins).toBe(0);
    expect(notifications.some((notice) => notice.kind === "warning" && notice.message.includes("测试服务协议"))).toBe(true);
    await acceptAgreement();
    await submit();
    expect(logins).toBe(1);
    expect(registrations).toBe(1);
    expect(authenticated).toBe(1);
});

test("注册请求失败仍可修正后重试，首位管理员保留成功提示", async () => {
    registerResponse = async () => {
        if (registrations === 1) throw new Error("注册请求失败");
        return { user: { ...user, role: "admin" } };
    };
    sessionResponse = async () => ({ user: { ...user, role: "admin" } });
    await beginRegistration({ firstUser: true });
    await submit();
    expect(document.querySelector('input[aria-label="确认密码"]')).not.toBeNull();
    expect(sessions).toBe(0);
    await submit();
    expect(registrations).toBe(2);
    expect(authenticated).toBe(1);
    expect(notifications.filter((notice) => notice.kind === "success")).toEqual([{ kind: "success", message: "管理员账号已创建" }]);
});

test("同一轮快速提交和恢复中重复提交不会重复发请求", async () => {
    let resolveRegistration!: (value: { user: LocalUser }) => void;
    let resolveSession!: (value: AuthSessionPayload) => void;
    registerResponse = () => new Promise((resolve) => (resolveRegistration = resolve));
    sessionResponse = () => new Promise((resolve) => (resolveSession = resolve));
    await beginRegistration();
    await act(async () => {
        const form = document.querySelector("form")!;
        form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(registrations).toBe(1);
    await act(async () => resolveRegistration({ user }));
    await submit();
    expect(sessions).toBe(1);
    expect(registrations).toBe(1);
    await act(async () => resolveSession({ user }));
    expect(authenticated).toBe(1);
});

test("Turnstile 手动切到注册需重新验证，注册失败可重试，已创建后仅恢复会话", async () => {
    const tokens: unknown[] = [];
    post.mockImplementation(async (path, body) => {
        tokens.push((body as { turnstileToken?: string }).turnstileToken);
        if (path === "/auth/login") {
            logins++;
            throw new ApiError("尚未注册", { status: 404, reason: "account_not_registered", details: { accountKind: "username" } });
        }
        expect(path).toBe("/auth/register");
        registrations++;
        if (registrations === 1) throw new Error("暂时离线");
        return { user };
    });
    sessionResponse = async () => {
        if (sessions === 1) throw new Error("会话暂时离线");
        return { user };
    };
    await showLogin({ captcha: { provider: "turnstile", siteKey: "test-site" } });
    await completeChallenge("test-login-token");
    await submit();
    expect(logins).toBe(1);
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    await openRegistration();
    await enterRegistrationCredentials();
    await acceptAgreement();
    await submit();
    expect(registrations).toBe(0);
    await completeChallenge("registration-token-1");
    await submit();
    expect(registrations).toBe(1);
    await submit();
    expect(registrations).toBe(1);
    await completeChallenge("registration-token-2");
    await submit();
    expect(document.body.textContent).toContain("账号已创建");
    expect(document.querySelector(".auth-turnstile")).toBeNull();
    await submit();
    expect(tokens).toEqual(["test-login-token", "registration-token-1", "registration-token-2"]);
    expect(registrations).toBe(2);
    expect(sessions).toBe(2);
    expect(authenticated).toBe(1);
});

function installGeetest() {
    const instances: Array<{ callbacks: Partial<Record<"ready" | "success" | "fail" | "error" | "close", () => void>>; shown: number }> = [];
    window.initGeetest4 = (_config, callback) => {
        const state = { callbacks: {} as Partial<Record<"ready" | "success" | "fail" | "error" | "close", () => void>>, shown: 0 };
        instances.push(state);
        const lot = `lot-${instances.length}`;
        const instance = {
            onReady(fn: () => void) {
                state.callbacks.ready = fn;
                return instance;
            },
            onSuccess(fn: () => void) {
                state.callbacks.success = fn;
                return instance;
            },
            onFail(fn: () => void) {
                state.callbacks.fail = fn;
                return instance;
            },
            onError(fn: () => void) {
                state.callbacks.error = fn;
                return instance;
            },
            onClose(fn: () => void) {
                state.callbacks.close = fn;
                return instance;
            },
            showCaptcha() {
                state.shown++;
            },
            getValidate() {
                return { lot_number: lot, captcha_output: "output", pass_token: "pass", gen_time: "1796500000" };
            },
            destroy() {},
        };
        callback(instance);
    };
    return instances;
}

test("极验登录与独立注册分别携带证明，创建后恢复会话不重新挑战", async () => {
    const instances = installGeetest();
    const bodies: Array<{ geetest?: { lot_number: string } }> = [];
    post.mockImplementation(async (path, body) => {
        bodies.push(body as { geetest?: { lot_number: string } });
        if (path === "/auth/login") {
            logins++;
            throw new ApiError("尚未注册", { status: 404, reason: "account_not_registered", details: { accountKind: "username" } });
        }
        expect(path).toBe("/auth/register");
        registrations++;
        return { user };
    });
    sessionResponse = async () => {
        if (sessions === 1) throw new Error("会话暂时离线");
        return { user };
    };
    await showLogin({ captcha: { provider: "geetest", captchaId: "captcha" } });
    await act(async () => instances[0].callbacks.ready!());
    await submit();
    await submit();
    expect(logins).toBe(0);
    expect(instances[0].shown).toBe(1);
    await act(async () => instances[0].callbacks.success!());
    expect(logins).toBe(1);
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    await openRegistration();
    await enterRegistrationCredentials();
    await acceptAgreement();
    const registration = instances.at(-1)!;
    await act(async () => registration.callbacks.ready!());
    await submit();
    expect(registrations).toBe(0);
    await act(async () => registration.callbacks.success!());
    expect(registrations).toBe(1);
    expect(bodies[0].geetest?.lot_number).toBeTruthy();
    expect(bodies[1].geetest?.lot_number).not.toBe(bodies[0].geetest?.lot_number);
    expect(document.body.textContent).toContain("账号已创建");
    const count = instances.length;
    await submit();
    expect(instances).toHaveLength(count);
    expect(registrations).toBe(1);
    expect(authenticated).toBe(1);
});

test("关闭注册后已有账号仍可验证码登录，发码与提交各自验证，取消发码不会启动倒计时", async () => {
    const instances = installGeetest();
    const writes: Array<{ path: string; body: unknown }> = [];
    post.mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body });
        if (path === "/auth/verification") return { ticket: "ticket", retryAfter: 60, expiresIn: 600 };
        if (path === "/auth/verification/login") return { user };
        throw new Error(`Unexpected write: ${String(path)}`);
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<LoginSteps overrides={{ registrationEnabled: false, emailLogin: true, emailRegistration: true, captcha: { provider: "geetest", captchaId: "captcha" } }} />));
    expectLoginMethod("password");
    await chooseLoginMethod("email");
    await input("邮箱", "login@example.com");
    const firstSend = instances.at(-1)!;
    await act(async () => firstSend.callbacks.ready!());
    const send = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("获取验证码"))!;
    await act(async () => send().click());
    expect(firstSend.shown).toBe(1);
    await act(async () => firstSend.callbacks.close!());
    expect(writes).toEqual([]);
    expect(send()).toBeTruthy();
    const codeChallenge = instances.at(-1)!;
    await act(async () => codeChallenge.callbacks.ready!());
    await act(async () => send().click());
    await act(async () => codeChallenge.callbacks.success!());
    expect(writes.map((value) => value.path)).toEqual(["/auth/verification"]);
    expect(writes[0].body).not.toHaveProperty("autoRegister");
    expect(notifications).toContainEqual({ kind: "success", message: i18n.t("auth.verification.sentLogin") });
    expect(agreementCheckbox().checked).toBe(false);
    await input("邮件验证码", "123456");
    await submit();
    expect(writes).toHaveLength(1);
    expect(notifications.some((notice) => notice.kind === "warning" && notice.message.includes("测试服务协议"))).toBe(true);
    await acceptAgreement();
    const loginChallenge = instances.at(-1)!;
    await act(async () => loginChallenge.callbacks.ready!());
    await submit();
    expect(writes).toHaveLength(1);
    await act(async () => loginChallenge.callbacks.success!());
    expect(agreementCheckbox().checked).toBe(true);
    expect(writes.map((value) => value.path)).toEqual(["/auth/verification", "/auth/verification/login"]);
    expect(writes[1].body).toMatchObject({ acceptedTerms: true, emailCode: "123456", ticket: "ticket" });
    expect(writes.every((value) => Boolean((value.body as { geetest?: unknown }).geetest))).toBe(true);
    expect(authenticated).toBe(1);
});

async function beginCodeRegistration(method: "email" | "sms", dual: boolean) {
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    post.mockImplementation(async (path, body) => {
        const request = body as Record<string, unknown>;
        writes.push({ path: String(path), body: request });
        if (path === "/auth/verification") return { ticket: request.purpose === "login" ? "login-ticket" : "registration-ticket", retryAfter: 60, expiresIn: 600 };
        if (path === "/auth/verification/login") {
            // 即使服务端返回旧的补注册结果，登录表单也不能自行切换视图或恢复会话。
            if (method === "email") return { registration: { registrationTicket: "unexpected-ticket", verifiedMethod: "email", email: "new@example.com" } };
            throw new ApiError("验证码无效", { status: 400 });
        }
        if (path === "/auth/register") return { user };
        throw new Error(`Unexpected write: ${String(path)}`);
    });
    await showLogin({ emailEnabled: true, emailLogin: true, smsLogin: true, emailVerificationRequired: true, emailRegistration: !dual, smsAndEmailRegistration: dual });
    await chooseLoginMethod(method);
    if (method === "email") await input("邮箱", "New@example.com");
    else await input("手机号", "13800138000");
    await act(async () => buttonByText("获取验证码").click());
    expect(notifications).toContainEqual({ kind: "success", message: i18n.t("auth.verification.sentLogin") });
    await input(method === "email" ? "邮件验证码" : "短信验证码", "123456");
    await acceptAgreement();
    await submit();
    expect(writes).toMatchObject([
        { path: "/auth/verification", body: { purpose: "login", method } },
        { path: "/auth/verification/login", body: { ticket: "login-ticket", acceptedTerms: true, [method === "email" ? "emailCode" : "smsCode"]: "123456" } },
    ]);
    for (const { body } of writes) expect(body).not.toHaveProperty("autoRegister");
    expect(sessions).toBe(0);
    expect(authenticated).toBe(0);
    expectLoginMethod(method);
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeNull();
    await openRegistration();
    expect(document.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!.value).toBe("");
    await enterRegistrationCredentials();
    return writes;
}

test("邮箱验证码登录不转注册，手动注册须单独发码和同意协议", async () => {
    const writes = await beginCodeRegistration("email", false);
    const account = document.querySelector<HTMLInputElement>('input[aria-label="邮箱"]')!;
    expect(account.readOnly).toBe(false);
    expect(account.value).toBe("");
    await input("邮箱", "new@example.com");
    await act(async () => buttonByText("获取验证码").click());
    expect(writes[2]).toMatchObject({ path: "/auth/verification", body: { purpose: "register", method: "email", email: "new@example.com" } });
    expect(writes[2].body).not.toHaveProperty("registrationTicket");
    await input("邮件验证码", "654321");
    await submit();
    expect(writes).toHaveLength(3);
    await acceptAgreement();
    await submit();
    expect(writes).toHaveLength(4);
    expect(writes[3]).toMatchObject({ path: "/auth/register", body: { email: "new@example.com", username: "new-user", ticket: "registration-ticket", emailCode: "654321", acceptedTerms: true } });
    expect(writes[3].body).not.toHaveProperty("registrationTicket");
    expect(authenticated).toBe(1);
});

test("手机验证码登录失败后，独立双验注册使用新的短信和邮箱联合票据", async () => {
    const writes = await beginCodeRegistration("sms", true);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="手机号"]')!.value).toBe("");
    await input("手机号", "13800138000");
    await input("邮箱", "second@example.com");
    await acceptAgreement();
    await submit();
    expect(writes).toHaveLength(2);
    await act(async () => buttonByText("获取验证码").click());
    expect(writes[2]).toMatchObject({ path: "/auth/verification", body: { purpose: "register", method: "sms_email", email: "second@example.com", phone: "13800138000" } });
    expect(writes[2].body).not.toHaveProperty("registrationTicket");
    await input("短信验证码", "789012");
    await input("邮件验证码", "654321");
    await submit();
    expect(writes).toHaveLength(4);
    expect(writes[3]).toMatchObject({
        path: "/auth/register",
        body: { username: "new-user", phone: "13800138000", email: "second@example.com", ticket: "registration-ticket", emailCode: "654321", smsCode: "789012", acceptedTerms: true },
    });
    expect(writes[3].body).not.toHaveProperty("registrationTicket");
    expect(authenticated).toBe(1);
});

test("邮箱找回在同一表单校验邮箱、发送验证码、校验六位验证码并提交新密码", async () => {
    const views: string[] = [];
    post.mockImplementation(async (path) => (path === "/auth/password-reset-code" ? { sent: true } : { reset: true }));
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<AuthRecoveryForm settings={{ ...settings, emailEnabled: true }} onViewChange={(view) => views.push(view)} />));
    const form = document.querySelector("form")!;
    expect(form.hasAttribute("novalidate")).toBe(true);
    expect(form.querySelector(".auth-recovery-steps")).toBeNull();
    expect(form.querySelector('input[autocomplete="one-time-code"]')).toBeTruthy();
    expect(form.querySelectorAll('input[autocomplete="new-password"]')).toHaveLength(2);
    const send = buttonByText(i18n.t("auth.recovery.send"));
    expect(send.type).toBe("button");
    await input("账号邮箱", "bad-address");
    await act(async () => send.click());
    expectFieldError("账号邮箱");
    expect(post).not.toHaveBeenCalled();
    await input("账号邮箱", "reset@example.com");
    await act(async () => send.click());
    expect(post.mock.calls[0].slice(0, 2)).toEqual(["/auth/password-reset-code", { email: "reset@example.com" }]);
    expect(document.querySelector("form")).toBe(form);
    await input("邮箱验证码", "12345");
    await input("新密码", "changed-password");
    await input("确认密码", "changed-password");
    await submit();
    expectFieldError("邮箱验证码");
    expect(post).toHaveBeenCalledTimes(1);
    await input("邮箱验证码", "123456");
    await submit();
    expect(post.mock.calls[1].slice(0, 2)).toEqual(["/auth/password-reset", { email: "reset@example.com", emailCode: "123456", password: "changed-password" }]);
    expect(views).toEqual(["login"]);
});

test("邮箱找回发码由极验保护，取消不发邮件，通过后在原表单继续重置", async () => {
    const instances = installGeetest();
    const bodies: unknown[] = [];
    post.mockImplementation(async (path, body) => {
        expect(path).toBe("/auth/password-reset-code");
        bodies.push(body);
        return { sent: true };
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<AuthRecoveryForm settings={{ ...settings, emailEnabled: true, captcha: { provider: "geetest", captchaId: "captcha" } }} onViewChange={() => {}} />));
    await input("账号邮箱", "recover@example.com");
    await act(async () => instances[0].callbacks.ready!());
    await act(async () => buttonByText(i18n.t("auth.recovery.send")).click());
    await act(async () => instances[0].callbacks.close!());
    expect(bodies).toEqual([]);
    const next = instances.at(-1)!;
    await act(async () => next.callbacks.ready!());
    await act(async () => buttonByText(i18n.t("auth.recovery.send")).click());
    await act(async () => next.callbacks.success!());
    expect(bodies).toMatchObject([{ email: "recover@example.com", geetest: { pass_token: "pass" } }]);
    expect(notifications).toContainEqual({ kind: "success", message: "如果该邮箱已注册，验证码将发送至邮箱。尚未注册？请先注册。" });
    expect(document.querySelector('input[autocomplete="one-time-code"]')).not.toBeNull();
});

test("切换登录方式后，旧发码响应不能覆盖当前验证码票据", async () => {
    let finishSend!: (value: { ticket: string; retryAfter: number; expiresIn: number }) => void;
    const writes: string[] = [];
    post.mockImplementation(async (path) => {
        writes.push(String(path));
        if (path === "/auth/verification")
            return new Promise((resolve) => {
                finishSend = resolve;
            });
        return { user };
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    const renderLogin = async (emailLogin: boolean) => act(async () => root!.render(<LoginSteps overrides={{ emailLogin, smsLogin: !emailLogin }} />));
    await renderLogin(true);
    await chooseLoginMethod("email");
    await input("邮箱", "old@example.com");
    const send = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("获取验证码"))!;
    await act(async () => send.click());
    await renderLogin(false);
    expectLoginMethod("password");
    await chooseLoginMethod("sms");
    await act(async () => finishSend({ ticket: "stale-email-ticket", retryAfter: 60, expiresIn: 600 }));
    await input("手机号", "13800138000");
    await input("短信验证码", "654321");
    await acceptAgreement();
    await submit();
    expect(writes).toEqual(["/auth/verification"]);
    expect(authenticated).toBe(0);
});

test("登录不显示邀请码也不发送 referralCode；注册支持预填、编辑、清空、无效提示且不阻断注册", async () => {
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    post.mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body: body as Record<string, unknown> });
        if (path === "/auth/login") {
            logins++;
            throw new ApiError("尚未注册", { status: 404, reason: "account_not_registered", details: { accountKind: "username" } });
        }
        if (path === "/auth/register") {
            registrations++;
            return { user };
        }
        throw new Error(`Unexpected write: ${String(path)}`);
    });
    window.sessionStorage.setItem("yingce:referral-code", "abcd2345");
    await showLogin();
    // 登录阶段不应显示邀请码输入框，也不应发送 referralCode
    expect(document.querySelector('input[aria-label="推广码（选填）"]')).toBeNull();
    await submit();
    expect(writes[0].path).toBe("/auth/login");
    expect(writes[0].body.referralCode).toBeUndefined();

    expect(document.querySelector('input[aria-label="推广码（选填）"]')).toBeNull();
    await openRegistration();
    await enterRegistrationCredentials();
    // 进入注册步骤后，应从 sessionStorage 预填并允许编辑
    const referralInput = document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]');
    expect(referralInput).toBeTruthy();
    expect(referralInput!.value).toBe("abcd2345");

    // 覆盖为无效格式时显示非阻断提示，仍可完成注册
    await input("推广码（选填）", "bad1");
    expect(referralInput!.value).toBe("BAD1");
    expect(document.body.textContent).toContain("推广码应为 8 位字母或数字");

    // 清空后 rerender 不恢复 sessionStorage 中的旧值，提交时不发送 referralCode
    await input("推广码（选填）", "");
    expect(referralInput!.value).toBe("");
    await act(async () => {
        root!.render(
            <antd.ConfigProvider theme={{ token: { motion: false } }}>
                <LoginSteps overrides={{}} />
            </antd.ConfigProvider>,
        );
    });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]')!.value).toBe("");
    await acceptAgreement();
    await submit();
    expect(writes[1].path).toBe("/auth/register");
    expect(writes[1].body.referralCode).toBeUndefined();
    expect(authenticated).toBe(1);
});

test("注册手填有效小写推广码时自动转大写并随注册提交", async () => {
    await beginRegistration();
    await input("推广码（选填）", "ab23cd45");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]')!.value).toBe("AB23CD45");
    await submit();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe("/auth/register");
    expect(post.mock.calls[0][1]).toMatchObject({ referralCode: "AB23CD45" });
    expect(window.sessionStorage.getItem("yingce:referral-code")).toBeNull();
    expect(authenticated).toBe(1);
});

test("未勾选协议时三种 OAuth 入口无 href 且点击提示，勾选后才生成同意跳转链接", async () => {
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<LoginSteps overrides={{ linuxdoEnabled: true, oidcEnabled: true, wechatEnabled: true }} next="/projects?tab=mine" />));
    const labels = [
        ["使用 Linux.do 登录", "Linux.do"],
        ["使用 OIDC 登录", "OIDC"],
        ["使用微信登录", "微信"],
    ];
    expect(document.querySelector(".auth-providers")?.getAttribute("data-count")).toBe("3");
    for (const [label, shortLabel] of labels) {
        const button = document.querySelector<HTMLButtonElement>(`.auth-providers button[aria-label="${label}"]`)!;
        expect(button.querySelector(".auth-provider-label")?.textContent).toBe(shortLabel);
        expect(button.getAttribute("href")).toBeNull();
        expect(button.tagName).toBe("BUTTON");
        await act(async () => button.click());
    }
    expect(notifications.filter((notice) => notice.kind === "warning" && notice.message.includes("测试服务协议"))).toHaveLength(3);
    expect(document.querySelector('a[href*="/auth/linuxdo/start"]')).toBeNull();
    expect(document.querySelector('a[href*="/auth/oidc/start"]')).toBeNull();
    expect(document.querySelector('a[href*="/auth/wechat/start"]')).toBeNull();
    await acceptAgreement();
    const linuxdo = document.querySelector<HTMLAnchorElement>('a[href*="/auth/linuxdo/start"]');
    const oidc = document.querySelector<HTMLAnchorElement>('a[href*="/auth/oidc/start"]');
    const wechat = document.querySelector<HTMLAnchorElement>('a[href*="/auth/wechat/start"]');
    expect(linuxdo?.getAttribute("href")).toContain("acceptedTerms=true");
    expect(oidc?.getAttribute("href")).toContain("acceptedTerms=true");
    expect(wechat?.getAttribute("href")).toContain("acceptedTerms=true");

    await act(async () => root!.render(<LoginSteps overrides={{ emailLogin: true, linuxdoEnabled: true, oidcEnabled: true, wechatEnabled: true }} next="/projects?tab=mine" />));
    expect(document.querySelector(".auth-providers")?.getAttribute("data-count")).toBe("4");
    expect(document.querySelector(".auth-provider-label")).toBeNull();
    expect(loginAlternative("email").textContent).toBe("");
    for (const [label] of labels) {
        expect(document.querySelector(`.auth-providers a[aria-label="${label}"]`)?.getAttribute("href")).toContain("acceptedTerms=true");
    }
});

test("未勾选协议提交密码登录无请求并提示，切换步骤与进入注册均重置为未勾选", async () => {
    const writes: Array<{ path: string; body: unknown }> = [];
    post.mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body });
        if (path === "/auth/login") {
            logins++;
            throw new ApiError("尚未注册", { status: 404, reason: "account_not_registered", details: { accountKind: "username" } });
        }
        if (path === "/auth/register") {
            registrations++;
            return { user };
        }
        throw new Error(`Unexpected write: ${String(path)}`);
    });
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () =>
        root!.render(
            <antd.ConfigProvider theme={{ token: { motion: false } }}>
                <LoginSteps overrides={{ emailLogin: true, registrationEnabled: true }} />
            </antd.ConfigProvider>,
        ),
    );
    expectLoginMethod("password");
    await input("用户名 / 邮箱", "new-user");
    await input("密码", "local-test-only-password");
    await submit();
    expect(writes).toEqual([]);
    expect(notifications.some((notice) => notice.kind === "warning" && notice.message.includes("测试服务协议"))).toBe(true);
    await acceptAgreement();
    await chooseLoginMethod("email");
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    await acceptAgreement();
    await chooseLoginMethod("password");
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    await acceptAgreement();
    await submit();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ path: "/auth/login", body: { acceptedTerms: true } });
    expect(writes[0].body).not.toHaveProperty("autoRegister");
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeNull();
    await openRegistration();
    await enterRegistrationCredentials();
    await submit();
    expect(writes).toHaveLength(1);
    await acceptAgreement();
    await submit();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ path: "/auth/register", body: { acceptedTerms: true, username: "new-user" } });
    expect(authenticated).toBe(1);
});
