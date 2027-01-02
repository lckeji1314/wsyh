import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { AuthSessionPayload, AuthSettings, LocalUser } from "../../src/services/api/auth";

const dom = new Window({ url: "http://localhost/", settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
// happy-dom 取消 motion/react 动画时会 reject Animation.finished，在测试宿主中吞掉动画生命周期以避免未捕获 AbortError。
dom.HTMLElement.prototype.animate = (() => ({
    cancel() {},
    finish() {},
    play() {},
    pause() {},
    finished: Promise.resolve(),
})) as unknown as typeof Element.prototype.animate;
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

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes, useLocation } = await import("react-router");
const { MotionConfig } = await import("motion/react");
const antd = await import("antd");
const notifications: { kind: string; message: string }[] = [];
const message = Object.fromEntries(["success", "error", "warning"].map((kind) => [kind, (text: string) => notifications.push({ kind, message: text })]));
mock.module("antd", () => ({ ...antd, App: { ...antd.App, useApp: () => ({ message }) } }));
mock.module("@/lib/user-session", () => ({ applyUserSession: async () => {} }));

const { AuthScene } = await import("../../src/pages/auth/auth-scene");
const { AuthDialogHost } = await import("../../src/components/auth/auth-dialog-host");
const { referralLink } = await import("../../src/services/api/referral");
const { ApiError, http } = await import("../../src/services/api/request");
const { invalidateAuthSessionCache } = await import("../../src/services/api/auth");
const { i18n } = await import("../../src/i18n");
const { useAuthSettingsStore } = await import("../../src/stores/use-auth-settings-store");
const { useAuthDialogStore } = await import("../../src/stores/use-auth-dialog-store");
const { useUserStore } = await import("../../src/stores/use-user-store");

const user: LocalUser = {
    id: "ref-link-user",
    username: "new-user",
    displayName: "Test",
    role: "user",
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
};

const baseSettings: AuthSettings = {
    firstUser: false,
    registrationEnabled: true,
    linuxdoEnabled: false,
    emailEnabled: false,
    emailCodeRequired: false,
    emailVerificationRequired: false,
    smsBindingAvailable: false,
    emailBindingAvailable: false,
    captcha: { provider: "none" },
    smsLogin: true,
    emailLogin: true,
    smsRegistration: false,
    emailRegistration: false,
    smsAndEmailRegistration: false,
    agreementTitle: "测试服务协议",
};

let root: ReturnType<typeof createRoot> | undefined;
let get: ReturnType<typeof spyOn>;
let post: ReturnType<typeof spyOn>;
let writes: Array<{ path: string; body: Record<string, unknown> }> = [];

function LocationProbe() {
    const location = useLocation();
    return <output data-location>{location.pathname + location.search}</output>;
}

beforeEach(async () => {
    writes = [];
    notifications.length = 0;
    window.sessionStorage.clear();
    useAuthSettingsStore.setState({ settings: null, status: "idle", loadedAt: 0 });
    useAuthDialogStore.setState({ open: false, view: "login", next: null, callback: null });
    useUserStore.setState({ user: null, hydrated: true } as Partial<ReturnType<typeof useUserStore.getState>>);
    invalidateAuthSessionCache();
    post = spyOn(http, "post").mockImplementation(async (path, body) => {
        writes.push({ path: String(path), body: (body || {}) as Record<string, unknown> });
        if (path === "/auth/login") {
            throw new ApiError("账号或密码不正确", { status: 401 });
        }
        if (path === "/auth/register") {
            return { user };
        }
        throw new Error(`Unexpected write: ${String(path)}`);
    });
    get = spyOn(http, "get").mockImplementation(async (path) => {
        if (path === "/auth/session") return { user } satisfies AuthSessionPayload;
        if (path === "/auth/settings") return useAuthSettingsStore.getState().settings ?? baseSettings;
        throw new Error(`Unexpected read: ${String(path)}`);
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
    window.sessionStorage.clear();
});

afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, value] of originals) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
});

async function input(label: string, value: string) {
    const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    expect(node, `Missing input: ${label}`).toBeTruthy();
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(node!, value);
        node!.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
}

async function submitForm() {
    await act(async () => document.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
}

async function openEntry(url: URL, settings: AuthSettings = baseSettings) {
    useAuthSettingsStore.setState({ settings, status: "ready", loadedAt: Date.now() });
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
        root!.render(
            <MotionConfig reducedMotion="always">
                <antd.ConfigProvider theme={{ token: { motion: false } }}>
                    <MemoryRouter initialEntries={[url.pathname + url.search]}>
                        <LocationProbe />
                        <Routes>
                            <Route path="/register" element={<AuthScene />} />
                            <Route path="/login" element={<AuthScene />} />
                            <Route path="/" element={<div data-home>home</div>} />
                            <Route path="/projects" element={<div data-projects>projects</div>} />
                        </Routes>
                        <AuthDialogHost />
                    </MemoryRouter>
                </antd.ConfigProvider>
            </MotionConfig>,
        );
    });
    // 首次打开时等待 AuthDialog 懒加载。
    for (let i = 0; i < 50 && !document.querySelector('[role="dialog"]'); i++) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    }
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(document.querySelector("[data-location]")?.textContent).toBe("/");
}

async function switchForm(label: string) {
    const button = Array.from(document.querySelectorAll("button")).find((element) => element.textContent?.trim() === label);
    expect(button, `Missing button: ${label}`).toBeTruthy();
    await act(async () => button!.click());
}

async function agree() {
    const checkbox = document.querySelector<HTMLInputElement>('.auth-agreement-row input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    await act(async () => checkbox.click());
}

async function submitRegistration() {
    await input("用户名", "new-user");
    await input("密码", "local-test-only-password");
    await input("确认密码", "local-test-only-password");
    await agree();
    await submitForm();
}

test("推广链接直接打开注册弹窗，清空推广码后再次渲染和提交都不恢复旧值", async () => {
    const url = new URL(referralLink("ab23cd45", "http://localhost"));
    expect(url.pathname).toBe("/register");
    expect(url.searchParams.get("ref")).toBe("ab23cd45");
    await openEntry(url);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]')!.value).toBe("AB23CD45");
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeNull();

    await input("推广码（选填）", "");
    await act(async () => useAuthSettingsStore.setState({ settings: { ...baseSettings } }));
    expect(document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]')!.value).toBe("");
    await submitRegistration();

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ path: "/auth/register", body: { acceptedTerms: true, username: "new-user" } });
    expect(writes[0].body).not.toHaveProperty("referralCode");
    expect(window.sessionStorage.getItem("yingce:referral-code")).toBeNull();
    expect(useAuthDialogStore.getState().open).toBe(false);
});

test("切换登录不显示也不发送推广码，返回注册后提交并进入指定页面", async () => {
    const url = new URL(referralLink("wx23ab45", "http://localhost"));
    url.searchParams.set("next", "/projects?tab=mine");
    await openEntry(url);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]')!.value).toBe("WX23AB45");
    expect(window.sessionStorage.getItem("yingce:referral-code")).toBe("WX23AB45");
    await switchForm(i18n.t("auth.register.toLogin"));
    expect(document.querySelector('input[aria-label="推广码（选填）"]')).toBeNull();
    expect(document.querySelector("form.auth-login")?.getAttribute("data-method")).toBe("password");
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    await input("用户名 / 邮箱", "new-user");
    await input("密码", "local-test-only-password");
    await agree();
    await submitForm();

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ path: "/auth/login", body: { acceptedTerms: true } });
    expect(writes[0].body).not.toHaveProperty("referralCode");
    expect(writes[0].body).not.toHaveProperty("autoRegister");
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    expect(document.querySelector('input[aria-label="确认密码"]')).toBeNull();

    await switchForm(i18n.t("auth.login.toRegister"));
    expect(document.querySelector<HTMLInputElement>('input[aria-label="推广码（选填）"]')!.value).toBe("WX23AB45");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="密码"]')!.value).toBe("");
    await submitRegistration();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ path: "/auth/register", body: { acceptedTerms: true, referralCode: "WX23AB45" } });
    expect(window.sessionStorage.getItem("yingce:referral-code")).toBeNull();
    expect(useAuthDialogStore.getState().open).toBe(false);
    expect(document.querySelector("[data-location]")?.textContent).toBe("/projects?tab=mine");
});

test("未开放注册时，推广链接只显示关闭提示和返回登录入口", async () => {
    await openEntry(new URL(referralLink("ab23cd45", "http://localhost")), { ...baseSettings, registrationEnabled: false });
    expect(document.body.textContent).toContain(i18n.t("auth.register.closed"));
    expect(document.querySelector("form")).toBeNull();
    await switchForm(i18n.t("auth.register.toLogin"));
    expect(document.querySelector('input[autocomplete="current-password"]')).toBeTruthy();
    expect(document.body.textContent).not.toContain(i18n.t("auth.login.toRegister"));
    expect(writes).toEqual([]);
});
