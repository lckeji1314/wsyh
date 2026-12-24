import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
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
const { AuthTOTPForm } = await import("../../src/components/auth/auth-totp-form");
const { AuthRecoveryForm } = await import("../../src/components/auth/auth-recovery-form");
const { ApiError, http } = await import("../../src/services/api/request");
const { invalidateAuthSessionCache } = await import("../../src/services/api/auth");
const { i18n } = await import("../../src/i18n");

const user: LocalUser = { id: "registration-fixture", username: "new-user", displayName: "Test", role: "user", status: "active" };
const settings: AuthSettings = {
    firstUser: false,
    registrationEnabled: true,
    linuxdoEnabled: false,
    emailEnabled: false,
    emailCodeRequired: false,
    emailVerificationRequired: false,
    smsBindingAvailable: false,
    emailBindingAvailable: false,
    loginMode: "modal",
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
            throw new ApiError("尚未注册", { status: 404, reason: "account_not_registered", details: { accountKind: "username" } });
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
function loginTab(method: "password" | "email" | "sms") {
    const tab = document.querySelector<HTMLButtonElement>(`[role="tab"][id$="-tab-${method}"]`)!;
    expect(tab).toBeTruthy();
    return tab;
}
async function chooseLoginMethod(method: "email" | "sms") {
    await act(async () => loginTab(method).click());
    expect(loginTab(method).getAttribute("aria-selected")).toBe("true");
}
function LoginSteps({ overrides }: { overrides: Partial<AuthSettings> | null }) {
    const [pending, setPending] = useState(false);
    if (pending) return <AuthTOTPForm onAuthenticated={() => authenticated++} onCancel={() => setPending(false)} />;
    const currentSettings = overrides === null ? null : { ...settings, ...overrides };
    return <AuthLoginForm settings={currentSettings} settingsFailed={false} onReloadSettings={() => {}} next="/" onAuthenticated={() => authenticated++} onTOTP={() => setPending(true)} onViewChange={() => {}} />;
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
}
async function completeChallenge(token: string) {
    const callback = challenges.at(-1)?.callback as (token: string) => void;
    expect(callback).toBeFunction();
    await act(async () => callback(token));
}
async function beginRegistration(overrides: Partial<AuthSettings> = {}) {
    await showLogin(overrides);
    if (overrides.captcha?.provider === "turnstile") await completeChallenge("test-login-token");
    await submit();
    expect(document.body.textContent).toContain("该账号尚未注册");
    await input("确认密码", "local-test-only-password");
}

test("异步加载短信和邮箱登录配置后，仍选中密码登录并保留已输入的账号", async () => {
    document.body.innerHTML = "<main></main>";
    root = createRoot(document.querySelector("main")!);
    await act(async () => root!.render(<LoginSteps overrides={null} />));
    await input("用户名 / 邮箱", "new-user");
    await act(async () => root!.render(<LoginSteps overrides={{ emailLogin: true, smsLogin: true }} />));
    expect(loginTab("password").getAttribute("aria-selected")).toBe("true");
    expect(loginTab("sms").getAttribute("aria-selected")).toBe("false");
    expect(loginTab("email").getAttribute("aria-selected")).toBe("false");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="用户名 / 邮箱"]')!.value).toBe("new-user");
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
});

test("提交登录才勾选协议，补充注册时手动取消后不能自动同意", async () => {
    await beginRegistration();
    expect(agreementCheckbox().checked).toBe(true);
    await act(async () => agreementCheckbox().click());
    await submit();
    expect(agreementCheckbox().checked).toBe(false);
    expect(registrations).toBe(0);
    expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
});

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
    await input("6 位动态码", "010203");
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("动态码错误");
    expect(sessions).toBe(0);
    const toggle = [...document.querySelectorAll("button")].find((button) => button.textContent === "使用恢复码")!;
    await act(async () => toggle.click());
    await input("一次性恢复码", "abcd ef01 2345 6789");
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
    await input("6 位动态码", "100001");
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
    expect(logins).toBe(1);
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

test("恢复失败可以回到密码登录，保留账号并清除注册步骤", async () => {
    sessionResponse = async () => {
        throw new Error("会话读取失败");
    };
    await beginRegistration();
    await submit();
    const back = [...document.querySelectorAll("button")].find((button) => button.textContent?.replace(/\s/g, "") === "去登录")!;
    await act(async () => back.click());
    expect(document.querySelector<HTMLInputElement>('input[aria-label="用户名 / 邮箱"]')!.value).toBe("new-user");
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeNull();
    loginExisting = true;
    sessionResponse = async () => ({ user });
    await submit();
    expect(logins).toBe(2);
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

test("Turnstile 登录转注册重新验证，注册失败可重试，已创建后仅恢复会话", async () => {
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
    await beginRegistration({ captcha: { provider: "turnstile", siteKey: "test-site" } });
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

test("极验登录转注册分别携带证明，创建后恢复会话不重新挑战", async () => {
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
    await input("确认密码", "local-test-only-password");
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

test("验证码登录的发码与提交各自验证，取消发码不会启动倒计时", async () => {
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
    await act(async () => root!.render(<LoginSteps overrides={{ emailLogin: true, captcha: { provider: "geetest", captchaId: "captcha" } }} />));
    expect(loginTab("password").getAttribute("aria-selected")).toBe("true");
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
    expect(agreementCheckbox().checked).toBe(false);
    await input("邮件验证码", "123456");
    const loginChallenge = instances.at(-1)!;
    await act(async () => loginChallenge.callbacks.ready!());
    await submit();
    expect(writes).toHaveLength(1);
    await act(async () => loginChallenge.callbacks.success!());
    expect(agreementCheckbox().checked).toBe(true);
    expect(writes.map((value) => value.path)).toEqual(["/auth/verification", "/auth/verification/login"]);
    expect(writes.every((value) => Boolean((value.body as { geetest?: unknown }).geetest))).toBe(true);
    expect(authenticated).toBe(1);
});

test("找回密码发码由极验保护，取消不发邮件，通过后才进入重置步骤", async () => {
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
    await submit();
    await act(async () => instances[0].callbacks.close!());
    expect(bodies).toEqual([]);
    const next = instances.at(-1)!;
    await act(async () => next.callbacks.ready!());
    await submit();
    await act(async () => next.callbacks.success!());
    expect(bodies).toMatchObject([{ email: "recover@example.com", geetest: { pass_token: "pass" } }]);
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
    expect(loginTab("password").getAttribute("aria-selected")).toBe("true");
    await chooseLoginMethod("sms");
    await act(async () => finishSend({ ticket: "stale-email-ticket", retryAfter: 60, expiresIn: 600 }));
    await input("手机号", "13800138000");
    await submit();
    expect(writes).toEqual(["/auth/verification"]);
    expect(authenticated).toBe(0);
});
