import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { MCPConnection, MCPConnectionInput, MCPServerTemplate } from "../../src/services/api/agent-mcp";
import type { MCPAccessToken, MCPAccessTokenInput, MCPAccessTokenUpdateInput, MCPInstallationCreated } from "../../src/services/api/mcp-server";
import type { MCPClientConsent, MCPTrustClient, MCPClientTrust } from "../../src/services/api/mcp-trust";
import type { MCPWork } from "../../src/services/api/mcp-work";

const dom = new Window({ url: "http://localhost/", settings: { device: { prefersReducedMotion: "reduce" } } });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    DocumentFragment: dom.DocumentFragment,
    Event: dom.Event,
    InputEvent: dom.InputEvent,
    MouseEvent: dom.MouseEvent,
    KeyboardEvent: dom.KeyboardEvent,
    CustomEvent: dom.CustomEvent,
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
const { App, ConfigProvider } = await import("antd");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { default: MCPManager } = await import("../../src/components/mcp/mcp-manager");
const { MCPConnectionEditor } = await import("../../src/components/mcp/mcp-connection-editor");
const { AgentConnectorsBar } = await import("../../src/components/canvas/canvas-cloud-agent-connectors");
const { QuickConnect, TokenManager } = await import("../../src/pages/mcp/mcp-access-setup");
const { default: MCPAccessPage } = await import("../../src/pages/mcp");
const { MemoryRouter, useLocation } = await import("react-router");
const { MCPTrustPrompt, TrustedClients } = await import("../../src/pages/mcp/client-trust");
const { ApiError, http } = await import("../../src/services/api/request");
const { useUserStore } = await import("../../src/stores/use-user-store");
const template: MCPServerTemplate = {
    id: "example",
    name: "工单服务",
    description: "读取工单",
    homepage: "",
    transport: "streamable_http",
    serverUrl: "https://example.com/mcp",
    headers: { Authorization: "Bearer {{token}}" },
    parameters: [{ name: "token", label: "访问令牌", description: "", type: "secret", required: true }],
    published: true,
    createdAt: "",
    updatedAt: "",
};
const verified: MCPConnection = {
    id: "connection-1",
    revision: 1,
    scope: "user",
    templateId: template.id,
    name: template.name,
    transport: template.transport,
    serverUrl: template.serverUrl,
    parameters: {},
    configuredSecrets: ["token"],
    tools: [{ name: "list_issues", description: "查看工单", inputSchema: {}, readOnly: true }],
    allowedTools: [],
    enabled: false,
    lastTestAt: "2026-11-11T01:00:00Z",
    createdAt: "",
    updatedAt: "",
};
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: InstanceType<typeof QueryClient>;
let get: ReturnType<typeof spyOn>;
let post: ReturnType<typeof spyOn>;
let put: ReturnType<typeof spyOn>;
let patch: ReturnType<typeof spyOn>;
let remove: ReturnType<typeof spyOn>;

function account(id: string) {
    useUserStore.getState().setUser({ id, username: id, displayName: id, role: "admin", status: "active" });
}
beforeEach(() => {
    account("user-a");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    get = spyOn(http, "get").mockImplementation(async (path) => {
        if (String(path).endsWith("/catalog")) return { items: [template] };
        if (String(path).endsWith("/connections")) return { items: [] };
        throw new Error(`Unexpected GET ${path}`);
    });
    post = spyOn(http, "post").mockImplementation(async (path, input) => {
        if (path === "/mcp-access/capabilities/preview") return { items: [] };
        if (String(path).endsWith("/test")) return verified;
        return { ...verified, ...(input as MCPConnectionInput), parameters: {}, configuredSecrets: ["token"], tools: [], lastTestAt: undefined };
    });
    put = spyOn(http, "put").mockImplementation(async (_path, input) => ({ ...verified, ...(input as MCPConnectionInput), parameters: {}, configuredSecrets: ["token"] }));
    patch = spyOn(http, "patch").mockImplementation(async (path) => {
        throw new Error(`Unexpected PATCH ${path}`);
    });
    remove = spyOn(http, "delete").mockResolvedValue({ deleted: true });
});
afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    get.mockRestore();
    post.mockRestore();
    put.mockRestore();
    patch.mockRestore();
    remove.mockRestore();
});
afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function render(node: ReactNode = <MCPManager />) {
    await act(async () =>
        root.render(
            <ConfigProvider theme={{ token: { motion: false } }}>
                <App>
                    <QueryClientProvider client={client}>{node}</QueryClientProvider>
                </App>
            </ConfigProvider>,
        ),
    );
    await settle();
}
async function settle() {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
    });
}
function button(text: string) {
    const result = [...document.querySelectorAll("button")].find((item) => item.textContent?.replace(/\s/g, "") === text.replace(/\s/g, ""));
    expect(result).toBeTruthy();
    return result as HTMLButtonElement;
}
async function click(text: string) {
    await act(async () => button(text).click());
    await settle();
}
function modelOperation(id: string) {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    return {
        id,
        tokenId: "token-a",
        toolName: "generate_media",
        canvasId: "canvas-a",
        status: "pending_approval",
        createdAt: new Date().toISOString(),
        expiresAt,
        maxCredits: 2,
        maxChargeMicrocredits: 2_000_000,
        quote: { id: "quote-" + id, amountCredits: 1.001, amountMicrocredits: 1_001_000, billingMode: "fixed_request", estimated: false, expiresAt },
        references: [
            { nodeId: "ref1", title: "角色正面", type: "image" },
            { nodeId: "ref2", title: "角色背面", type: "image" },
        ],
        generation: {
            mode: "model",
            title: `模型 ${id}`,
            nodeId: "node-" + id,
            prompt: "",
            modelOperation: "multiview_to_model",
            modelParameters: '{"face_limit":5555,"texture":false}',
            modelReferenceViews: { ref1: "front", ref2: "back" },
            referenceNodeIds: ["ref1", "ref2"],
        },
    };
}

function emptyWorkspaceList(path: string) {
    if (path === "/mcp-access/tokens") return { items: [] };
    if (path === "/mcp-access/trust") return { pending: [], clients: [] };
    if (path === "/mcp-access/works") return { items: [], total: 0, page: 1, pageSize: 20 };
    if (path === "/mcp-access/operations") return { items: [], pendingCount: 0, page: 1, hasMore: false };
    throw new Error("Unexpected GET " + path);
}

function CurrentPath() {
    const location = useLocation();
    return <output data-mcp-test-path>{location.pathname + location.search}</output>;
}
function workspaceTab(title: string) {
    return [...host.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].find((tab) => tab.textContent?.startsWith(title));
}
test("MCP 接入共用一个工作区，设备页签跟随功能开关，审批子项切换同步更新地址", async () => {
    const { features, setFeatures } = useUserStore.getState();
    get.mockImplementation(async (path: string) => emptyWorkspaceList(path));
    try {
        setFeatures({ ...features, localBridgeEnabled: false });
        await render(
            <MemoryRouter initialEntries={["/mcp"]}>
                <MCPAccessPage />
                <CurrentPath />
            </MemoryRouter>,
        );
        expect(workspaceTab("快速接入")?.getAttribute("aria-selected")).toBe("true");
        expect(workspaceTab("已信任连接")).toBeTruthy();
        expect(workspaceTab("本地设备")).toBeUndefined();
        expect(host.querySelector('a[href*="tab=devices"]')).toBeNull();
        await act(async () => setFeatures({ ...features, localBridgeEnabled: true }));
        await settle();
        expect(workspaceTab("本地设备")).toBeTruthy();
        const choices = host.querySelector('[aria-label="接入方式"]');
        expect(choices?.textContent).toContain("远程接入");
        expect(choices?.querySelector('a[href="/mcp?tab=devices&guide=desktop"]')?.textContent).toContain("本机连接");
        expect(choices?.textContent).not.toContain("影策");
        await act(async () => workspaceTab("审批中心")!.click());
        await settle();
        const approval = (title: string) => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="审批类型"] button[role="radio"]')].find((tab) => tab.textContent?.startsWith(title));
        const path = () => host.querySelector("[data-mcp-test-path]")?.textContent;
        expect(path()).toBe("/mcp?tab=operations");
        expect(approval("画布生成")?.getAttribute("aria-checked")).toBe("true");
        await act(async () => approval("创作与协作")!.click());
        await settle();
        expect(path()).toBe("/mcp?tab=works");
        expect(approval("创作与协作")?.getAttribute("aria-checked")).toBe("true");
        expect(host.querySelector(".mcp-access-section-header h3")?.textContent).toBe("创作与协作");
        await act(async () => approval("画布生成")!.click());
        await settle();
        expect(path()).toBe("/mcp?tab=operations");
        await act(async () => workspaceTab("已信任连接")!.click());
        await settle();
        expect(path()).toBe("/mcp?tab=tokens");
        expect(get.mock.calls.some(([url]) => url === "/mcp-access/trust")).toBe(true);
    } finally {
        await act(async () => setFeatures(features));
    }
});

function trustRequest(overrides: Partial<MCPClientConsent> = {}): MCPClientConsent {
    return {
        id: "req-persona",
        credentialId: "cred-a",
        clientName: "Codex",
        tokenId: "authorization-a",
        tokenName: "创作授权",
        tokenRevision: 7,
        feature: "digital_human",
        status: "pending",
        scopes: ["digital_human_read", "digital_human_write"],
        canvasCount: 0,
        canvasIds: [],
        title: "Codex 请求访问数字人功能",
        description: "允许查看和编辑你的数字人档案及创作记录。涉及生成费用和素材使用权时仍需确认。",
        toolName: "persona_record_list",
        onceHint: "仅允许当前数字人请求",
        alwaysHint: "仅限这次安装，在授权到期前允许",
        createdAt: new Date(Date.now() - 30_000).toISOString(),
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        ...overrides,
    };
}

function trustClient(request: MCPClientConsent, grants: MCPClientConsent[] = []): MCPTrustClient {
    const { credentialId, clientName, tokenId, tokenName, tokenRevision, canvasCount, createdAt } = request;
    return { credentialId, clientName, tokenId, tokenName, tokenRevision, canvasCount, createdAt, trustMode: true, grants, expiresAt: new Date(Date.now() + 600_000).toISOString() };
}

function TrustSurface() {
    const userId = useUserStore((state) => state.user?.id);
    return userId ? (
        <>
            <MCPTrustPrompt key={userId} userId={userId} />
            <TrustedClients userId={userId} />
        </>
    ) : null;
}

async function renderTrust(data: MCPClientTrust, url = "/mcp?tab=tokens") {
    get.mockImplementation(async (path: string) => (path === "/mcp-access/trust" ? { ...data } : emptyWorkspaceList(path)));
    post.mockImplementation(async (path: string) => {
        data.pending = data.pending.filter((item) => path !== "/mcp-access/trust/requests/" + item.id + "/decision");
        data.clients = data.clients
            .filter((item) => path !== "/mcp-access/trust/clients/" + item.credentialId + "/revoke")
            .map((client) => ({ ...client, grants: client.grants.filter((item) => path !== "/mcp-access/trust/requests/" + item.id + "/revoke") }));
        return { ok: true };
    });
    await render(
        <MemoryRouter initialEntries={[url]}>
            <TrustSurface />
        </MemoryRouter>,
    );
    await settle();
}

for (const [buttonText, decision] of [
    ["拒绝", "reject"],
    ["仅本次允许", "once"],
    ["始终允许", "always"],
]) {
    test("客户端按本人选择处理申请，不触发制作或费用审批 · " + buttonText, async () => {
        const request = trustRequest();
        await renderTrust({ pending: [request], clients: [trustClient(request)] });
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog?.textContent).toContain(request.title);
        expect(dialog?.textContent).toContain(request.description);
        expect(post.mock.calls).toHaveLength(0);
        await click(buttonText);
        expect(post.mock.calls).toHaveLength(1);
        expect(post.mock.calls[0].slice(0, 2)).toEqual(["/mcp-access/trust/requests/" + request.id + "/decision", { decision, tokenRevision: request.tokenRevision }]);
    });
}

test("关闭首次连接请求不代表同意，稍后可在已信任连接重新打开并确认", async () => {
    const request = trustRequest({ id: "req-first", feature: "connection", title: "Codex 请求连接", description: "确认本次客户端安装。", toolName: "", scopes: ["read", "skills", "resources"] });
    await renderTrust({ pending: [request], clients: [trustClient(request)] });
    const close = document.querySelector<HTMLButtonElement>('[role="dialog"] .ant-modal-close')!;
    await act(async () => close.click());
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(post.mock.calls).toHaveLength(0);
    await click("查看申请");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(request.title);
    await click("始终允许");
    expect(post.mock.calls).toHaveLength(1);
    expect(post.mock.calls[0].slice(0, 2)).toEqual(["/mcp-access/trust/requests/req-first/decision", { decision: "always", tokenRevision: 7 }]);
});

test("同一授权的两份安装通过申请编号分别确认，直达链接优先于第一条待处理申请", async () => {
    const first = trustRequest();
    const next = trustRequest({ id: "req-second", credentialId: "cred-b", clientName: "Cursor", title: "Cursor 请求访问数字人功能" });
    await renderTrust({ pending: [first, next], clients: [trustClient(first), trustClient(next)] }, "/mcp?tab=tokens&accessRequest=req-second");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(next.title);
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(first.title);
    await click("仅本次允许");
    expect(post.mock.calls).toHaveLength(1);
    expect(post.mock.calls[0][0]).toBe("/mcp-access/trust/requests/req-second/decision");
});

test("已过期的申请不能继续批准", async () => {
    const expired = trustRequest({ expiresAt: new Date(Date.now() - 1_000).toISOString() });
    await renderTrust({ pending: [expired], clients: [trustClient(expired)] }, "/mcp?tab=tokens&accessRequest=req-persona");
    expect([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].some((item) => !item.disabled && item.textContent?.includes("允许"))).toBe(false);
    expect(post.mock.calls).toHaveLength(0);
});

test("切换账号后不展示旧账号迟到的连接请求与客户端", async () => {
    const request = trustRequest();
    let finish!: (value: MCPClientTrust) => void;
    const deferred = new Promise<MCPClientTrust>((resolve) => {
        finish = resolve;
    });
    get.mockImplementation(async (path: string) => {
        if (path !== "/mcp-access/trust") return emptyWorkspaceList(path);
        return useUserStore.getState().user?.id === "user-a" ? deferred : { pending: [], clients: [] };
    });
    await render(
        <MemoryRouter initialEntries={["/mcp?tab=tokens"]}>
            <TrustSurface />
        </MemoryRouter>,
    );
    expect(get.mock.calls.some(([path]) => path === "/mcp-access/trust")).toBe(true);
    await act(async () => account("user-b"));
    await settle();
    await act(async () => finish({ pending: [request], clients: [trustClient(request)] }));
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).not.toContain(request.clientName);
    expect(post.mock.calls).toHaveLength(0);
});

test("撤销单项权限和整份安装都需确认，保留同一授权的其他安装", async () => {
    const grant = trustRequest({ status: "always" });
    const other = trustRequest({ credentialId: "cred-b", clientName: "Cursor" });
    await renderTrust({ pending: [], clients: [trustClient(grant, [grant]), trustClient(other)] });
    const card = () => [...host.querySelectorAll<HTMLElement>(".mcp-trust-client")].find((item) => item.textContent?.includes(grant.clientName))!;
    const details = card().querySelector<HTMLDetailsElement>("details")!;
    if (!details.open) await act(async () => details.querySelector("summary")!.click());
    await click("撤销权限");
    expect(post.mock.calls).toHaveLength(0);
    await click("确认撤销");
    expect(post.mock.calls[0].slice(0, 2)).toEqual(["/mcp-access/trust/requests/req-persona/revoke", { tokenRevision: 7 }]);
    const revoke = [...card().querySelectorAll("button")].find((item) => item.textContent?.includes("撤销连接"))!;
    await act(async () => revoke.click());
    await settle();
    expect(post.mock.calls).toHaveLength(1);
    await click("确认撤销");
    expect(post.mock.calls).toHaveLength(2);
    expect(post.mock.calls[1].slice(0, 2)).toEqual(["/mcp-access/trust/clients/cred-a/revoke", { tokenRevision: 7, tokenId: grant.tokenId }]);
    expect(host.textContent).toContain(other.clientName);
    expect(host.textContent).not.toContain(grant.clientName);
});

test("操作记录区分最终积分与报价，提供准确的节点和审批入口", async () => {
    get.mockImplementation(async (path: string, options?: { params?: { kind?: string } }) => {
        if (path.endsWith("/tokens")) return { items: [] };
        if (path.endsWith("/operations") && options?.params?.kind === "history")
            return {
                items: [
                    { ...modelOperation("done"), title: "已结算的作品", status: "completed", source: "测试客户端", canvasId: "test-canvas", canvasAvailable: true, nodeId: "result-1", estimatedMicrocredits: 6000000, settledMicrocredits: 2500000 },
                    { ...modelOperation("pending"), status: "pending_approval", title: "试做", estimatedMicrocredits: 8000000, expiresAt: new Date(Date.now() + 600000).toISOString() },
                ],
                page: 1,
                hasMore: false,
            };
        if (path.endsWith("/operations")) return { items: [], page: 1, hasMore: false, pendingCount: 1 };
        return emptyWorkspaceList(path);
    });
    await render(
        <MemoryRouter initialEntries={["/mcp?tab=history"]}>
            <MCPAccessPage />
        </MemoryRouter>,
    );
    expect(host.textContent).toContain("实扣 2.5");
    expect(host.textContent).not.toContain("预计 6");
    expect(host.textContent).toContain("预计 8");
    expect(host.querySelector('a[href="/canvas/test-canvas?focusNodeId=result-1"]')).toBeTruthy();
    expect(host.querySelector('a[href*="operation=pending"]')).toBeTruthy();
});

test("MCP approvals show full 3D input, an independent pending count, and withdrawal", async () => {
    const item = modelOperation("a1");
    get.mockImplementation(async (path: string) => {
        if (path.endsWith("/tokens")) return { items: [] };
        if (path.endsWith("/operations")) return { items: [{ ...item, generation: undefined, title: "模型 a1" }], page: 1, hasMore: true, pendingCount: 77 };
        if (path.endsWith("/a1")) return item;
        return emptyWorkspaceList(path);
    });
    post.mockImplementation(async (_path: string, input: { decision: string }) => {
        item.status = input.decision === "approve" ? "approved" : "rejected";
        return { ...item };
    });
    await render(
        <MemoryRouter initialEntries={["/mcp?operation=a1"]}>
            <MCPAccessPage />
        </MemoryRouter>,
    );
    expect(host.querySelector(".mcp-tab-badge.is-pending")?.textContent).toBe("77");
    expect(host.textContent).toContain("多视图生成 3D");
    expect(host.textContent).toContain("背面 · 角色背面（ref2）");
    expect(host.textContent).toContain('"face_limit":5555,"texture":false');
    expect(button("授权此请求").disabled).toBe(false);
    await click("授权此请求");
    await click("撤回授权");
    expect(post.mock.calls.at(-1)?.[1]).toEqual({ decision: "reject" });
    await click("下一页");
    expect(get.mock.calls.some(([path, config]) => path === "/mcp-access/operations" && config?.params?.kind === "generation" && config?.params?.page === 2)).toBe(true);
});

test("MCP batch approval only confirms selected items and their exact sum", async () => {
    const items = [modelOperation("a1"), modelOperation("a2")];
    get.mockImplementation(async (path: string) => {
        if (path.endsWith("/batch")) return { items };
        if (path.endsWith("/operations")) return { items: [], pendingCount: 2, page: 1, hasMore: false };
        return emptyWorkspaceList(path);
    });
    post.mockResolvedValue({ count: 1, decision: "approve" });
    await render(
        <MemoryRouter initialEntries={["/mcp?batch=a1,a2"]}>
            <MCPAccessPage />
        </MemoryRouter>,
    );
    expect(button("授权所选").disabled).toBe(true);
    const controls = host.querySelectorAll<HTMLInputElement>('.mcp-batch-row input[type="checkbox"]');
    expect(controls.length).toBe(2);
    await act(async () => controls[1].click());
    await settle();
    expect(host.textContent).toContain("已选 1 项，报价合计 1.001 积分");
    await click("授权所选");
    expect(post.mock.calls[0]?.[0]).toBe("/mcp-access/operations/decision");
    expect(post.mock.calls[0]?.[1]).toEqual({ operationIds: ["a2"], decision: "approve", amountMicrocredits: 1_001_000 });
});

async function renderWorkApproval({ personConsent = true, capMicrocredits = 2_500_000, expired = false } = {}) {
    const now = Date.now();
    let work: MCPWork = {
        id: "work-a",
        workId: "work-a",
        sourceType: "mcp",
        sourceName: "创作客户端",
        toolName: "persona_generate",
        targetId: "persona-a",
        status: "pending",
        fingerprint: "current-fingerprint",
        summary: { title: "数字人试做", summary: "生成一段台词视频", amountMicrocredits: 1_250_001, capMicrocredits, estimate: false, personConsent },
        createdAt: new Date(now - 120_000).toISOString(),
        updatedAt: new Date(now - 90_000).toISOString(),
        expiresAt: new Date(now + (expired ? -60_000 : 600_000)).toISOString(),
        approvalUrl: "/mcp?work=work-a",
    };
    // 列表可能早于直达详情返回。审批必须绑定详情中实际核对的版本与金额。
    const earlier = { ...work, fingerprint: "earlier-fingerprint", summary: { ...work.summary, amountMicrocredits: 500_000, capMicrocredits: 800_000 } };
    get.mockImplementation(async (path: string) => {
        if (path === "/mcp-access/tokens") return { items: [] };
        if (path === "/mcp-access/operations") return { items: [], pendingCount: 0, page: 1, hasMore: false };
        if (path === "/mcp-access/works") return { items: [work.status === "pending" ? earlier : work], total: 1, page: 1, pageSize: 20 };
        if (path === "/mcp-access/works/work-a") return work;
        return emptyWorkspaceList(path);
    });
    post.mockImplementation(async () => {
        work = { ...work, status: "submitted" };
        return work;
    });
    await render(
        <MemoryRouter initialEntries={[work.approvalUrl]}>
            <MCPAccessPage />
        </MemoryRouter>,
    );
}

test("创作与协作直达详情核对费用上限，人物授权后仅按当前指纹和金额执行一次", async () => {
    await renderWorkApproval();
    const detail = host.querySelector('article[aria-label="工作单详情"]');
    expect(detail?.textContent).toContain("创作客户端");
    expect(detail?.textContent).toContain("本单新增费用上限");
    expect(detail?.textContent).toContain("2.5 积分");
    expect(detail?.textContent).toContain("1.250001 积分");
    const consent = detail?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(consent?.checked).toBe(false);
    expect(button("批准并立即执行").disabled).toBe(true);
    expect(button("拒绝本单").disabled).toBe(false);
    await act(async () => consent!.click());
    expect(button("批准并立即执行").disabled).toBe(false);
    expect(post.mock.calls).toHaveLength(0);
    await click("批准并立即执行");
    expect(post.mock.calls).toHaveLength(1);
    expect(post.mock.calls[0][0]).toBe("/mcp-access/works/work-a/decision");
    expect(post.mock.calls[0][1]).toEqual({ decision: "approve", fingerprint: "current-fingerprint", amountMicrocredits: 1_250_001, capMicrocredits: 2_500_000, personConsent: true });
});

test("创作与协作按截止时间拦截仍标为待审批的过期单", async () => {
    await renderWorkApproval({ expired: true, personConsent: false });
    expect(host.textContent).toContain("工作单已过期");
    expect(button("批准并立即执行").disabled).toBe(true);
    expect(button("拒绝本单").disabled).toBe(true);
    expect(post.mock.calls).toHaveLength(0);
});

test("创作与协作单项报价超出上限时只允许拒绝", async () => {
    await renderWorkApproval({ capMicrocredits: 1_250_000, personConsent: false });
    expect(host.textContent).toContain("报价超出费用上限");
    expect(button("批准并立即执行").disabled).toBe(true);
    expect(button("拒绝本单").disabled).toBe(false);
    expect(post.mock.calls).toHaveLength(0);
});

function field(label: string) {
    const target = [...document.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
    expect(target?.htmlFor).toBeTruthy();
    return document.getElementById(target!.htmlFor) as HTMLInputElement;
}
async function input(label: string, value: string) {
    const target = field(label);
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(target, value);
        target.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
}

async function textarea(label: string, value: string) {
    const target = field(label);
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(target, value);
        target.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
}

test("平台连接必须明确授权用户并填写每个工具的参数限制", async () => {
    const platform = { ...verified, scope: "platform" as const, allowedUserIds: [], toolPolicies: {} };
    await render(<MCPConnectionEditor scope="platform" connection={platform} template={template} onClose={() => {}} onSaved={() => {}} />);
    await click("全选全部 1 项");
    expect(field("list_issues 参数限制").value).toBe("");
    await click("保存并启用");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("明确填写参数限制");
    expect(put.mock.calls).toHaveLength(0);

    const policy = { type: "object", properties: { owner: { const: "approved-org" }, repo: { enum: ["approved-repo"] } }, required: ["owner", "repo"] };
    await textarea("list_issues 参数限制", JSON.stringify(policy));
    await click("保存并启用");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("用户 ID");
    await textarea("授权用户 ID", "user-a\nuser-b\nuser-a");
    await click("保存并启用");
    expect(put.mock.calls[0][0]).toBe("/admin/mcp/connections/connection-1");
    expect(put.mock.calls[0][1]).toMatchObject({ enabled: true, allowedUserIds: ["user-a", "user-b"], toolPolicies: { list_issues: policy } });
});

test("刷新工具不先保存空授权，保留未变化的平台工具和参数策略", async () => {
    const platform = { ...verified, scope: "platform" as const, enabled: true, allowedTools: ["list_issues"], allowedUserIds: ["user-a"], toolPolicies: { list_issues: { type: "object" } } };
    post.mockResolvedValue({ ...platform, toolChanges: { added: [], changed: [], removed: ["old"] } });
    await render(<MCPConnectionEditor scope="platform" connection={platform} template={template} onClose={() => {}} onSaved={() => {}} />);
    await click("刷新工具");
    expect(put.mock.calls).toHaveLength(0);
    expect(post.mock.calls[0][0]).toBe("/admin/mcp/connections/connection-1/test");
    expect(field("list_issues 参数限制").value).toContain("object");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("已移除的工具");
});

test("更换平台密钥保留授权用户并清空工具和参数授权", async () => {
    const platform = { ...verified, scope: "platform" as const, enabled: true, allowedTools: ["list_issues"], allowedUserIds: ["user-a"], toolPolicies: { list_issues: { type: "object" } } };
    post.mockResolvedValue({ ...platform, enabled: false, allowedTools: [], toolPolicies: {} });
    await render(<MCPConnectionEditor scope="platform" connection={platform} template={template} onClose={() => {}} onSaved={() => {}} />);
    await input("访问令牌", "rotated-platform-token");
    expect(document.querySelector('[aria-label="list_issues 参数限制"]')).toBeNull();
    await click("保存并检测");
    expect(put.mock.calls[0][1]).toMatchObject({ enabled: false, allowedTools: [], allowedUserIds: ["user-a"], toolPolicies: {} });
    expect(field("授权用户 ID").value).toBe("user-a");
    await click("全选全部 1 项");
    expect(field("list_issues 参数限制").value).toBe("");
});

test("旧平台连接可以立即关闭而不需要先添加授权策略", async () => {
    const platform = { ...verified, scope: "platform" as const, enabled: true, allowedTools: ["list_issues"] };
    await render(<MCPConnectionEditor scope="platform" connection={platform} template={template} onClose={() => {}} onSaved={() => {}} />);
    await act(async () => field("向授权用户开放").click());
    await click("保存");
    expect(put.mock.calls[0][1]).toMatchObject({ enabled: false, allowedTools: ["list_issues"], allowedUserIds: [], toolPolicies: {} });
});

test("连接器保留标题、真实图标列表和常驻市场跳转", async () => {
    get.mockResolvedValue({ items: [verified] });
    const destinations: string[] = [];
    await render(<AgentConnectorsBar onOpenMCP={(destination) => destinations.push(destination)} />);
    expect(host.textContent).toContain("连接器");
    const connector = host.querySelector(".agent-connector-item") as HTMLButtonElement;
    expect(connector.getAttribute("aria-label")).toContain(verified.name);
    expect(connector.textContent).toBe("");
    await click("连接器");
    await act(async () => connector.click());
    await click("浏览插件市场");
    expect(destinations).toEqual(["connections", "connections", "market"]);
});

test("市场安装在同一个弹窗内保存检测、选择工具并启用", async () => {
    await render();
    await click("MCP 市场");
    await click("安装");
    await input("访问令牌", "entered-token");
    await click("保存并检测");
    expect(post.mock.calls[0][0]).toBe("/agent/mcp/connections");
    expect(post.mock.calls[0][1]).toMatchObject({ enabled: false, allowedTools: [], parameters: { token: "entered-token" } });
    expect(post.mock.calls[1][0]).toBe("/agent/mcp/connections/connection-1/test");
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(button("保存并启用").disabled).toBe(true);
    expect(field("访问令牌").value).toBe("");
    const tool = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => tool.click());
    await click("保存并启用");
    expect(put.mock.calls[0][0]).toBe("/agent/mcp/connections/connection-1");
    expect(put.mock.calls[0][1]).toMatchObject({ enabled: true, allowedTools: ["list_issues"], parameters: { token: "" } });
});

test("修改密钥撤销旧授权；保存失败保留编辑状态", async () => {
    const existing = { ...verified, enabled: true, allowedTools: ["list_issues"] };
    put.mockRejectedValue(new Error("暂时无法保存"));
    let closed = false;
    await render(
        <MCPConnectionEditor
            scope="user"
            connection={existing}
            template={template}
            onClose={() => {
                closed = true;
            }}
            onSaved={() => {}}
        />,
    );
    await input("访问令牌", "rotated-token");
    expect(button("保存并检测")).toBeTruthy();
    const tool = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(tool.checked).toBe(false);
    expect(tool.disabled).toBe(true);
    await click("保存并检测");
    expect(put.mock.calls[0][1]).toMatchObject({ enabled: false, allowedTools: [], parameters: { token: "rotated-token" } });
    expect(closed).toBe(false);
    expect(field("访问令牌").value).toBe("rotated-token");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("暂时无法保存");
});

test("检测失败留在弹窗，重试更新同一连接且不会重复创建", async () => {
    const normalPost = post.getMockImplementation()!;
    post.mockImplementation(async (path, input) => {
        if (String(path).endsWith("/test")) throw new Error("服务暂不可用");
        return normalPost(path, input);
    });
    await render();
    await click("MCP 市场");
    await click("安装");
    await input("访问令牌", "retry-test-credential");
    await click("保存并检测");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("配置已保存，检测失败");
    expect(field("访问令牌").value).toBe("");
    post.mockResolvedValue(verified);
    await click("保存并检测");
    expect(put.mock.calls[0][0]).toBe("/agent/mcp/connections/connection-1");
    expect(post.mock.calls.filter((call) => call[0] === "/agent/mcp/connections")).toHaveLength(1);
    expect(button("保存并启用").disabled).toBe(true);
});

test("工具搜索不丢选择，全选全部包含隐藏项，取消全选后不能启用", async () => {
    const manyTools = {
        ...verified,
        tools: [...verified.tools, { name: "update_issue", description: "修改工单正文", inputSchema: {}, readOnly: false }, { name: "list_repos", description: "查看仓库", inputSchema: {}, readOnly: true }],
    };
    await render(<MCPConnectionEditor scope="user" connection={manyTools} template={template} onClose={() => {}} onSaved={() => {}} />);
    const search = document.querySelector('input[aria-label="搜索工具"]') as HTMLInputElement;
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(search, "修改工单");
        search.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
    expect(document.querySelectorAll(".mcp-tool-option")).toHaveLength(1);
    await click("全选全部 3 项");
    expect(document.querySelector(".mcp-tools-count")?.textContent).toBe("已选择 3 / 3 个工具");
    expect(button("保存并启用").disabled).toBe(false);
    await click("取消全选");
    expect(document.querySelector(".mcp-tools-count")?.textContent).toBe("已选择 0 / 3 个工具");
    expect(button("保存并启用").disabled).toBe(true);
    await click("全选全部 3 项");
    await click("保存并启用");
    expect(put.mock.calls[0][1]).toMatchObject({ enabled: true, allowedTools: ["list_issues", "update_issue", "list_repos"] });
});

test("修改配置撤销全选，重新检测前不能批量授权", async () => {
    await render(<MCPConnectionEditor scope="user" connection={verified} template={template} onClose={() => {}} onSaved={() => {}} />);
    await click("全选全部 1 项");
    await input("MCP 服务地址", "https://other.example.com/mcp");
    expect(button("全选全部 1 项").disabled).toBe(true);
    expect(button("取消全选").disabled).toBe(true);
    expect(document.querySelector(".mcp-tools-count")?.textContent).toBe("已选择 0 / 1 个工具");
    expect((document.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
});

test("检测期间禁止编辑与关闭；没有工具时不能启用", async () => {
    let finish!: (value: MCPConnection) => void;
    const normalPost = post.getMockImplementation()!;
    post.mockImplementation(async (path, input) => {
        if (String(path).endsWith("/test"))
            return new Promise<MCPConnection>((resolve) => {
                finish = resolve;
            });
        return normalPost(path, input);
    });
    await render();
    await click("MCP 市场");
    await click("安装");
    await input("访问令牌", "pending-test-credential");
    await click("保存并检测");
    expect(field("访问令牌").disabled).toBe(true);
    expect(button("关闭").disabled).toBe(true);
    await act(async () => finish({ ...verified, tools: [] }));
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("服务没有提供工具");
    expect(button("保存并启用").disabled).toBe(true);
    expect(button("刷新工具").disabled).toBe(false);
});

test("连接检测期间不能打开另一份配置，避免晚到结果覆盖草稿", async () => {
    get.mockImplementation(async (path) => ({ items: String(path).endsWith("/catalog") ? [template] : [verified] }));
    let finish!: (value: { toolCount: number }) => void;
    post.mockImplementation(
        () =>
            new Promise<{ toolCount: number }>((resolve) => {
                finish = resolve;
            }),
    );
    await render();
    await click("测试连接");
    expect(button("自定义连接").disabled).toBe(true);
    expect(button("配置").disabled).toBe(true);
    await act(async () => finish({ toolCount: 1 }));
    await settle();
    expect(post.mock.calls[0][0]).toBe("/agent/mcp/connections/connection-1/check");
    expect(put.mock.calls).toHaveLength(0);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("移除个人连接使用编码后的ID，成功后更新列表", async () => {
    get.mockImplementation(async (path) => ({ items: String(path).endsWith("/catalog") ? [template] : [{ ...verified, id: "connection/1" }] }));
    await render();
    await click("移除");
    const confirmation = document.querySelector(".ant-modal .ant-btn-dangerous") as HTMLButtonElement;
    expect(confirmation).toBeTruthy();
    await act(async () => confirmation.click());
    await settle();
    expect(remove.mock.calls[0][0]).toBe("/agent/mcp/connections/connection%2F1");
    expect(host.textContent).toContain("还没有 MCP 连接");
});

test("个人设置中的平台连接只展示工具，不提供修改或检测", async () => {
    get.mockImplementation(async (path) => ({ items: String(path).endsWith("/catalog") ? [template] : [{ ...verified, scope: "platform", enabled: true, allowedTools: ["list_issues"] }] }));
    await render();
    expect(host.textContent).toContain("平台连接");
    expect(host.textContent).toContain("list_issues");
    const labels = [...host.querySelectorAll("button")].map((item) => item.textContent?.trim());
    expect(labels).not.toContain("配置");
    expect(labels).not.toContain("测试连接");
    expect(labels).not.toContain("移除");
});

test("管理员入口使用平台接口并能维护市场", async () => {
    await render(<MCPManager scope="platform" />);
    expect(get.mock.calls.map((call) => call[0])).toContain("/admin/mcp/catalog");
    expect(get.mock.calls.map((call) => call[0])).toContain("/admin/mcp/connections");
    await click("市场管理");
    await click("添加条目");
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("清空已安装连接");
    await click("取消");
    await click("编辑");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("仅修改名称、介绍或官网会保留已安装连接");
    await input("名称", "新版工单服务");
    await click("保存");
    expect(put.mock.calls[0][0]).toBe("/admin/mcp/catalog/example");
    expect(put.mock.calls[0][1]).toMatchObject({ name: "新版工单服务", headers: { Authorization: "Bearer {{token}}" } });
});

test("切换账号不会展示上一账号晚到的连接列表", async () => {
    let resolveOld!: (value: { items: MCPConnection[] }) => void;
    const delayed = new Promise<{ items: MCPConnection[] }>((resolve) => {
        resolveOld = resolve;
    });
    get.mockImplementation(async (path) => {
        if (String(path).endsWith("/catalog")) return { items: [template] };
        return useUserStore.getState().user?.id === "user-a" ? delayed : { items: [{ ...verified, id: "new-user-connection", name: "新账号连接" }] };
    });
    await render();
    await act(async () => account("user-b"));
    await settle();
    await act(async () => resolveOld({ items: [{ ...verified, name: "旧账号连接" }] }));
    await settle();
    expect(host.textContent).toContain("新账号连接");
    expect(host.textContent).not.toContain("旧账号连接");
});

function accessAuthorization(overrides: Partial<MCPAccessToken> = {}): MCPAccessToken {
    return {
        id: "authorization-a",
        name: "已有创作 Agent",
        tokenPrefix: "wsyh_mcp_sample",
        revision: 7,
        needsReinstall: false,
        scopes: ["read", "skills", "resources"],
        canvasIds: [],
        allowedIPs: [],
        createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        ...overrides,
    };
}

function installationResult(tokenId: string): MCPInstallationCreated {
    return {
        id: "installation-a",
        tokenId,
        status: "pending",
        prompt: "请为当前 Agent 安装 MCP。一次性测试凭据 wsyh_setup_fixture_only。",
        guideURL: "http://localhost/api/mcp-install/guide/fixture",
        guideSHA256: "fixture-guide-sha256",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    };
}

function installationPrompt() {
    return document.querySelector<HTMLTextAreaElement>('textarea[aria-label="安装提示词"]');
}

function cachedAccessData() {
    return JSON.stringify(
        client
            .getQueryCache()
            .getAll()
            .map((query) => query.state.data),
    );
}

const accountScopes: MCPAccessToken["scopes"] = ["account", "drama_read", "drama_write", "remake_read", "remake_write", "digital_human_read", "digital_human_write", "transfer", "team_transfer", "bridge_read", "bridge_run"];

function authorizationChoice(value: string) {
    const input = [...document.querySelectorAll<HTMLInputElement>(".mcp-access-authorization-form input")].find((item) => item.value === value);
    expect(input, value).toBeTruthy();
    return input!;
}

function scopeTabs() {
    return [...document.querySelectorAll<HTMLElement>('.mcp-access-scopes [role="tab"]')];
}

function scopeTotal() {
    return document.querySelector<HTMLButtonElement>(".mcp-access-authorization-form button.mcp-access-scope-total")!;
}

function expectActiveScope(name: string) {
    const selected = scopeTabs().filter((tab) => tab.getAttribute("aria-selected") === "true");
    expect(selected).toHaveLength(1);
    expect(selected[0].textContent).toContain(name);
    const panels = document.querySelectorAll<HTMLElement>('.mcp-access-scopes [role="tabpanel"]:not([hidden])');
    expect(panels).toHaveLength(1);
    expect(panels[0].id).toBe(selected[0].getAttribute("aria-controls"));
    return selected[0];
}

async function toggleAuthorization(value: string) {
    const input = authorizationChoice(value);
    const panel = input.closest<HTMLElement>('[role="tabpanel"]');
    if (panel?.hidden) {
        const tab = scopeTabs().find((tab) => tab.getAttribute("aria-controls") === panel.id);
        expect(tab, value).toBeDefined();
        await act(async () => tab!.click());
        expect(panel.hidden).toBe(false);
    }
    expect(input.disabled, value).toBe(false);
    await act(async () => input.click());
    await settle();
}

async function renderQuickConnect() {
    await render(
        <MemoryRouter initialEntries={["/mcp"]}>
            <QuickConnect userId="user-a" />
        </MemoryRouter>,
    );
}

async function renderTokenManager() {
    await render(
        <MemoryRouter initialEntries={["/mcp?tab=tokens"]}>
            <TokenManager userId="user-a" onConnect={() => {}} />
        </MemoryRouter>,
    );
}

async function openAdvancedSettings() {
    const advanced = document.querySelector<HTMLDetailsElement>(".mcp-access-trust-settings")!;
    expect(advanced.open).toBe(false);
    await act(async () => advanced.querySelector("summary")!.click());
    await settle();
    expect(advanced.open).toBe(true);
}

async function newManualAuthorization() {
    await renderQuickConnect();
    await openAdvancedSettings();
    expect(authorizationChoice("confirm").checked).toBe(true);
    await toggleAuthorization("manual");
    expect(authorizationChoice("manual").checked).toBe(true);
}

function expectManualScopeSelection(editing = false) {
    const form = document.querySelector(".mcp-access-authorization-form")!;
    expect(form.textContent).not.toContain("快捷授权方案");
    const radios = [...form.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((input) => input.value).sort()).toEqual(editing ? ["all", "selected"] : ["all", "confirm", "manual", "selected"]);
}

function expectScopeGroups(selected: number, mode: "standard" | "ecommerce" | "restricted" = "standard") {
    const list = document.querySelector(".mcp-access-authorization-form .mcp-access-scopes")!;
    const canvas = ["画布与素材", "read", "write", "resources", "generate"];
    const data = ["资料与账户", "skills", "projects", "memory"];
    const expected =
        mode === "restricted"
            ? [canvas, data]
            : [
                  canvas,
                  ["专项创作", "drama_read", "drama_write", "remake_read", "remake_write", "digital_human_read", "digital_human_write"],
                  ["转交与设备", "transfer", "team_transfer", "bridge_read", "bridge_run"],
                  [...data, "account", ...(mode === "ecommerce" ? ["ecommerce"] : [])],
              ];
    const tabs = scopeTabs();
    expect(tabs).toHaveLength(expected.length);
    expect(tabs.filter((tab) => tab.getAttribute("aria-selected") === "true")).toHaveLength(1);
    for (const [index, [name, ...values]] of expected.entries()) {
        const tab = tabs[index];
        expect(tab.textContent).toContain(name);
        const panel = document.getElementById(tab.getAttribute("aria-controls")!);
        expect(panel?.getAttribute("role")).toBe("tabpanel");
        expect(panel?.hidden).toBe(tab.getAttribute("aria-selected") !== "true");
        const inputs = [...panel!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
        expect(inputs.map((input) => input.value)).toEqual(values);
        expect(tab.querySelector(".mcp-access-scope-count")?.textContent?.trim()).toBe(String(inputs.filter((input) => input.checked).length));
    }
    const choices = [...list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(choices.map((input) => input.value)).toEqual(expected.flatMap((group) => group.slice(1)));
    expect(choices.filter((input) => input.checked)).toHaveLength(selected);
    expect(scopeTotal().textContent?.replace(/\s/g, "")).toContain("已选" + selected + "/" + choices.length);
    expect(scopeTotal().getAttribute("aria-expanded")).toBe("false");
}

async function openScopeSummary() {
    await act(async () => scopeTotal().click());
    expect(scopeTotal().getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('.mcp-access-scopes [role="tabpanel"]:not([hidden])')).toBeNull();
    const summary = document.querySelector<HTMLElement>(".mcp-access-authorization-form .mcp-access-scope-summary")!;
    expect(summary.querySelector("input")).toBeNull();
    return summary;
}

test("默认按需授权先收起高级范围，切换手动不继承申请上限，指定画布约束两种设置", async () => {
    const { features, setFeatures } = useUserStore.getState();
    get.mockImplementation(async (path: string) => (path === "/canvas-projects" ? { projects: [], hasMore: false } : emptyWorkspaceList(path)));
    post.mockResolvedValue({ items: [{ name: "canvas_get_state", readOnly: true, description: "读取画布" }] });
    try {
        setFeatures({ ...features, ecommerceEnabled: true, teamsEnabled: true, localBridgeEnabled: true, shortDramaEnabled: true });
        await renderQuickConnect();
        expect(host.textContent).toContain("按需确认");
        expect(host.querySelector(".mcp-capabilities")).toBeNull();
        expect(post.mock.calls).toHaveLength(0);
        await openAdvancedSettings();
        expect(authorizationChoice("confirm").checked).toBe(true);
        expectScopeGroups(19, "ecommerce");
        expect(host.textContent).toContain("查看 1 项可申请工具");
        await toggleAuthorization("digital_human_write");
        expectScopeGroups(18, "ecommerce");
        await toggleAuthorization("manual");
        expectScopeGroups(3, "ecommerce");
        await toggleAuthorization("write");
        await toggleAuthorization("confirm");
        expectScopeGroups(18, "ecommerce");
        expect(authorizationChoice("digital_human_write").checked).toBe(false);
        await toggleAuthorization("selected");
        expectScopeGroups(7, "restricted");
        await toggleAuthorization("manual");
        expectScopeGroups(4, "restricted");
        await toggleAuthorization("all");
        await toggleAuthorization("confirm");
        expectScopeGroups(7, "ecommerce");
        expect(accountScopes.some((scope) => authorizationChoice(scope).checked)).toBe(false);
    } finally {
        await act(async () => setFeatures(features));
    }
});

test("新建按需连接排除未开放功能，安装待本人确认时展示精确申请入口并清除提示词", async () => {
    const tokens: MCPAccessToken[] = [];
    const result = installationResult("new-trust");
    get.mockImplementation(async (path: string) => {
        if (path === "/mcp-access/tokens") return { items: [...tokens] };
        if (path === "/mcp-access/installations/installation-a") return { id: result.id, tokenId: result.tokenId, status: "awaiting_trust", accessRequestId: "approve-a", clientName: "Codex", expiresAt: result.expiresAt };
        throw new Error(path);
    });
    post.mockImplementation(async (path: string, body: MCPAccessTokenInput) => {
        if (path === "/mcp-access/tokens") {
            const created = accessAuthorization({ ...body, id: result.tokenId, revision: 1 });
            tokens.push(created);
            return { accessToken: created, token: "fixture-only" };
        }
        if (path === "/mcp-access/installations") return result;
        throw new Error(path);
    });
    await renderQuickConnect();
    expect(document.querySelector<HTMLDetailsElement>(".mcp-access-trust-settings")?.open).toBe(false);
    await click("生成安装提示词");
    expect(post.mock.calls.map(([path]) => path)).toEqual(["/mcp-access/tokens", "/mcp-access/installations"]);
    const creation = post.mock.calls[0][1] as MCPAccessTokenInput;
    expect(creation.trustMode).toBe(true);
    expect([...creation.scopes].sort()).toEqual(
        ["read", "skills", "resources", "write", "generate", "projects", "memory", "account", "drama_read", "drama_write", "remake_read", "remake_write", "digital_human_read", "digital_human_write", "transfer"].sort(),
    );
    expect(host.textContent).toContain("等待本人确认");
    expect(host.querySelector("a[href='/mcp?tab=tokens&accessRequest=approve-a']")).toBeTruthy();
    expect(installationPrompt()).toBeNull();
    expect(cachedAccessData()).not.toContain(result.prompt);
    expect(host.textContent).not.toContain("已验证连接");
});

test("按需授权不接受后端降级成手动授权，不继续安装", async () => {
    get.mockResolvedValue({ items: [] });
    post.mockResolvedValue({ accessToken: accessAuthorization() });
    await renderQuickConnect();
    await click("生成安装提示词");
    expect(post.mock.calls.map(([path]) => path)).toEqual(["/mcp-access/tokens"]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("按需授权");
    expect(installationPrompt()).toBeNull();
});

test("按需授权编辑时禁止切换为手动，保存只提交用户选定的上限", async () => {
    const token = accessAuthorization({ trustMode: true, scopes: ["read", "skills", "resources", "memory"] });
    get.mockResolvedValue({ items: [token] });
    patch.mockImplementation(async (_path, payload) => ({ ...token, ...(payload as MCPAccessTokenUpdateInput), revision: token.revision + 1 }));
    await renderTokenManager();
    await click("编辑");
    await openAdvancedSettings();
    expect(document.querySelector('.mcp-access-authorization-form input[value="manual"]')).toBeNull();
    expect(document.querySelector('.mcp-access-authorization-form input[value="confirm"]')).toBeNull();
    expect(authorizationChoice("memory").checked).toBe(true);
    await toggleAuthorization("memory");
    await click("保存授权");
    expect(patch.mock.calls).toHaveLength(1);
    expect(patch.mock.calls[0][1]).toMatchObject({ scopes: ["read", "skills", "resources"], expectedRevision: token.revision });
    expect(patch.mock.calls[0][1]).not.toHaveProperty("trustMode");
});

test("MCP 权限标签支持键盘切换，汇总只列已选功能并可返回原标签或跳转到对应分组", async () => {
    get.mockResolvedValue({ items: [] });
    await newManualAuthorization();
    let tab = expectActiveScope("画布与素材");
    for (const [key, target] of [
        ["ArrowRight", "专项创作"],
        ["End", "资料与账户"],
        ["ArrowLeft", "转交与设备"],
        ["Home", "画布与素材"],
    ]) {
        await act(async () => {
            tab.focus();
            tab.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        });
        await settle();
        tab = expectActiveScope(target);
        expect(document.activeElement === tab).toBe(true);
    }
    await toggleAuthorization("drama_read");
    await toggleAuthorization("account");
    expectActiveScope("资料与账户");
    expectScopeGroups(5);
    const summary = await openScopeSummary();
    for (const label of ["读取画布", "读取素材", "读取技能", "读取短剧", "读取账户与余额"]) expect(summary.textContent).toContain(label);
    for (const label of ["编辑画布", "生成媒体", "编辑短剧", "转交与设备", "读取记忆"]) expect(summary.textContent).not.toContain(label);
    await act(async () => scopeTotal().click());
    expectActiveScope("资料与账户");
    expectScopeGroups(5);
    const reopened = await openScopeSummary();
    const drama = [...reopened.querySelectorAll("button")].find((button) => button.textContent?.includes("专项创作"));
    expect(drama).toBeDefined();
    await act(async () => drama!.click());
    expectActiveScope("专项创作");
    expectScopeGroups(5);
    for (const scope of ["drama_read", "account", "skills", "resources", "read"]) await toggleAuthorization(scope);
    expectScopeGroups(0);
    expect((await openScopeSummary()).textContent).toContain("尚未勾选功能");
});

test("MCP 授权按电商开关展示读取电商，关闭后可撤销已选权限", async () => {
    const { features, setFeatures } = useUserStore.getState();
    get.mockImplementation(async (path) => (path === "/canvas-projects" ? { projects: [], hasMore: false } : { items: [] }));
    try {
        setFeatures({ ...features, ecommerceEnabled: true });
        await newManualAuthorization();
        expectScopeGroups(3, "ecommerce");
        expect(authorizationChoice("ecommerce").checked).toBe(false);
        await toggleAuthorization("ecommerce");
        expectScopeGroups(4, "ecommerce");
        expect(authorizationChoice("ecommerce").checked).toBe(true);
        await toggleAuthorization("selected");
        expectScopeGroups(3, "restricted");
        await toggleAuthorization("all");
        expectScopeGroups(3, "ecommerce");
        expect(authorizationChoice("ecommerce").checked).toBe(false);
        await toggleAuthorization("ecommerce");
        await act(async () => setFeatures({ ...features, ecommerceEnabled: false }));
        expectScopeGroups(4, "ecommerce");
        expect(authorizationChoice("ecommerce").checked).toBe(true);
        await toggleAuthorization("ecommerce");
        expectScopeGroups(3);
    } finally {
        await act(async () => setFeatures(features));
    }
});

test("MCP 新建时切换到手动授权默认仅读取画布、技能和素材，指定画布会清除全局权限", async () => {
    get.mockImplementation(async (path) => {
        if (path === "/mcp-access/tokens") return { items: [] };
        if (path === "/canvas-projects") return { projects: [], hasMore: false };
        throw new Error(`Unexpected GET ${path}`);
    });
    post.mockImplementation(async (path, input) => {
        if (path !== "/mcp-access/capabilities/preview") throw new Error(`Unexpected POST ${path}`);
        const { scopes } = input as MCPAccessTokenInput;
        return { items: scopes.includes("account") ? [{ name: "account_balance", readOnly: true, description: "查询余额" }] : [] };
    });
    await newManualAuthorization();
    expectManualScopeSelection();
    expectScopeGroups(3);
    for (const scope of ["read", "skills", "resources"]) expect(authorizationChoice(scope).checked).toBe(true);
    await toggleAuthorization("write");
    expectScopeGroups(4);
    expect(authorizationChoice("write").checked).toBe(true);
    expect(authorizationChoice("generate").checked).toBe(false);
    await toggleAuthorization("generate");
    expectScopeGroups(5);
    expect(authorizationChoice("generate").checked).toBe(true);
    expect(accountScopes.some((scope) => authorizationChoice(scope).checked)).toBe(false);
    for (const write of ["drama_write", "remake_write", "digital_human_write", "team_transfer", "bridge_run"]) expect(authorizationChoice(write).disabled).toBe(true);
    expect(authorizationChoice("remake_write").closest("label")?.textContent).toContain("请先勾选「读取智能复刻」");
    for (const scope of accountScopes) await toggleAuthorization(scope);
    expectScopeGroups(16);
    expect(authorizationChoice("remake_write").closest("label")?.textContent).not.toContain("请先勾选");
    expect(host.textContent).toContain("将媒体传至目标电脑并写入文件");
    for (let attempt = 0; attempt < 40 && !host.querySelector(".mcp-capabilities summary"); attempt++) await settle();
    expect(host.querySelector(".mcp-capabilities summary")?.textContent).toContain("查看 1 项可用工具");
    expect(host.querySelector(".mcp-capabilities li")?.textContent).toContain("account_balance");
    expectActiveScope("转交与设备");
    await toggleAuthorization("selected");
    expectActiveScope("画布与素材");
    expectScopeGroups(5, "restricted");
    expect(post.mock.calls.at(-1)?.[1]).toEqual({ scopes: ["read", "skills", "resources", "write", "generate"], restricted: true });
    await toggleAuthorization("all");
    expectScopeGroups(5);
    expect(accountScopes.some((scope) => authorizationChoice(scope).checked)).toBe(false);
});

test("MCP 授权编辑保留明确勾选的权限，撤销读取同时移除对应写入、生成与跨空间转交", async () => {
    const token = accessAuthorization({ scopes: ["read", "write", "resources", "generate", ...accountScopes] });
    get.mockResolvedValue({ items: [token] });
    patch.mockImplementation(async (_path, input) => ({ ...token, ...(input as MCPAccessTokenUpdateInput), revision: token.revision + 1 }));
    await renderTokenManager();
    await click("编辑");
    expectManualScopeSelection(true);
    expectScopeGroups(15);
    expect(accountScopes.every((scope) => authorizationChoice(scope).checked)).toBe(true);
    for (const read of ["drama_read", "remake_read", "digital_human_read", "bridge_read", "resources"]) await toggleAuthorization(read);
    for (const scope of ["drama_write", "remake_write", "digital_human_write", "bridge_run", "transfer", "team_transfer", "generate"]) expect(authorizationChoice(scope).checked).toBe(false);
    expectScopeGroups(3);
    await toggleAuthorization("generate");
    expectScopeGroups(5);
    expect(authorizationChoice("resources").checked).toBe(true);
    expect(authorizationChoice("transfer").checked).toBe(false);
    await click("保存授权");
    const saved = patch.mock.calls[0][1] as MCPAccessTokenUpdateInput;
    expect([...saved.scopes].sort()).toEqual(["account", "generate", "read", "resources", "write"]);
});

test("快速接入新建手动授权并规范化 IP，安装提示词和原始令牌不进入缓存", async () => {
    const tokens: MCPAccessToken[] = [];
    const created = accessAuthorization({ id: "created-authorization", name: "我的 Agent", revision: 1 });
    const result = installationResult(created.id);
    const rawToken = "wsyh_mcp_fixture_raw_never_cached";
    get.mockImplementation(async (path) => {
        if (path === "/mcp-access/tokens") return { items: [...tokens] };
        if (path === "/mcp-access/network") return { visitorIP: "198.51.100.7", recognized: true };
        if (path === "/mcp-access/installations/installation-a") return { id: result.id, tokenId: result.tokenId, expiresAt: result.expiresAt, status: "pending" };
        throw new Error(`Unexpected GET ${path}`);
    });
    post.mockImplementation(async (path, payload) => {
        if (path === "/mcp-access/capabilities/preview") return { items: [{ name: "canvas_get_state", description: "读取画布", readOnly: true }] };
        if (path === "/mcp-access/tokens") {
            const input = payload as MCPAccessTokenInput;
            const token = { ...created, name: input.name, scopes: input.scopes, canvasIds: input.canvasIds, allowedIPs: input.allowedIPs };
            tokens.push(token);
            return { token: rawToken, accessToken: token };
        }
        if (path === "/mcp-access/installations") return result;
        throw new Error(`Unexpected POST ${path}`);
    });

    await newManualAuthorization();
    expect(field("授权备注").value).toBe("我的 Agent");
    for (let attempt = 0; attempt < 40 && !host.querySelector(".mcp-capabilities summary"); attempt++) await settle();
    expect(host.textContent).toContain("查看 1 项可用工具");
    expect(post.mock.calls.length).toBeGreaterThan(0);
    expect(post.mock.calls.every(([path]) => path === "/mcp-access/capabilities/preview")).toBe(true);
    expect(post.mock.calls.at(-1)?.[1]).toEqual({ scopes: ["read", "skills", "resources"], restricted: false });
    expect(host.textContent).not.toContain("Agent 客户端");
    expect(host.textContent).not.toContain("config.toml");
    expect(host.textContent).not.toContain("YINGCE_MCP_TOKEN");
    expect(host.textContent).not.toContain("复制配置");
    await act(async () => field("限制访问 IP").click());
    await settle();
    await textarea("IP 白名单", "203.0.113.8\n2001:db8::/64\n203.0.113.8");
    await click("添加当前 IP");
    await click("生成安装提示词");

    const writes = post.mock.calls.filter(([path]) => path !== "/mcp-access/capabilities/preview");
    expect(writes[0][0]).toBe("/mcp-access/tokens");
    expect(writes[0][1]).toMatchObject({ name: "我的 Agent", trustMode: false, scopes: ["read", "skills", "resources"], allowedIPs: ["203.0.113.8", "2001:db8::/64", "198.51.100.7"], canvasIds: [], expiresInDays: 30 });
    expect(writes[1][0]).toBe("/mcp-access/installations");
    expect(writes[1][1]).toMatchObject({ tokenId: created.id, expectedRevision: 1, endpoint: "http://localhost/api/mcp" });
    expect(installationPrompt()?.value).toBe(result.prompt);
    expect(host.textContent).toContain("等待 Agent 安装");
    expect(host.textContent).not.toContain(rawToken);
    expect(cachedAccessData()).not.toContain(result.prompt);
    expect(cachedAccessData()).not.toContain(rawToken);
    const persisted = Array.from({ length: localStorage.length }, (_, index) => localStorage.getItem(localStorage.key(index)!)).join("\n");
    expect(persisted).not.toContain(result.prompt);
    expect(persisted).not.toContain(rawToken);

    await click("编辑授权");
    expect(installationPrompt()).toBeNull();
});

test("快速接入复用已有授权，安装失败不显示提示词，领取不表示连接成功", async () => {
    const token = accessAuthorization();
    const result = installationResult(token.id);
    get.mockImplementation(async (path) => {
        if (path === "/mcp-access/tokens") return { items: [token] };
        if (path === "/mcp-access/installations/installation-a") return { id: result.id, tokenId: result.tokenId, expiresAt: result.expiresAt, status: "claimed", clientName: "测试 Agent" };
        throw new Error(`Unexpected GET ${path}`);
    });
    post.mockRejectedValueOnce(new Error("安装资料暂不可用")).mockResolvedValue(result);
    await renderQuickConnect();
    expect(host.textContent).toContain(token.name);
    expect(document.querySelector('input[placeholder="例如：我的创作 Agent"]')).toBeNull();
    await click("生成安装提示词");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("安装资料暂不可用");
    expect(installationPrompt()).toBeNull();
    await click("生成安装提示词");
    expect(post.mock.calls.map((call) => call[0])).toEqual(["/mcp-access/installations", "/mcp-access/installations"]);
    expect(post.mock.calls[1][1]).toMatchObject({ tokenId: token.id, expectedRevision: token.revision });
    expect(installationPrompt()).toBeNull();
    expect(host.textContent).toContain("已领取，等待连接验证");
    expect(host.textContent).not.toContain("已验证连接");
});

test("快速接入切换账号后丢弃上一账号迟到的安装提示词", async () => {
    const oldToken = accessAuthorization();
    const newToken = accessAuthorization({ id: "authorization-b", name: "新账号授权" });
    const result = installationResult(oldToken.id);
    let finish!: (value: MCPInstallationCreated) => void;
    get.mockImplementation(async (path) => {
        if (path === "/mcp-access/tokens") return { items: [useUserStore.getState().user?.id === "user-a" ? oldToken : newToken] };
        throw new Error(`Unexpected GET ${path}`);
    });
    post.mockImplementation(
        () =>
            new Promise<MCPInstallationCreated>((resolve) => {
                finish = resolve;
            }),
    );
    function AccountQuickConnect() {
        const userId = useUserStore((state) => state.user?.id);
        return userId ? <QuickConnect key={userId} userId={userId} /> : null;
    }
    await render(
        <MemoryRouter>
            <AccountQuickConnect />
        </MemoryRouter>,
    );
    await click("生成安装提示词");
    await act(async () => account("user-b"));
    await settle();
    await act(async () => finish(result));
    await settle();
    expect(host.textContent).toContain(newToken.name);
    expect(host.textContent).not.toContain(oldToken.name);
    expect(installationPrompt()).toBeNull();
    expect(cachedAccessData()).not.toContain(result.prompt);
    expect(get.mock.calls.map((call) => call[0])).not.toContain("/mcp-access/installations/installation-a");
});

test("授权编辑携带修订号，冲突后重新载入再保存且不更换凭据", async () => {
    let token = accessAuthorization();
    get.mockImplementation(async (path) => {
        if (path === "/mcp-access/tokens") return { items: [token] };
        throw new Error(`Unexpected GET ${path}`);
    });
    patch.mockRejectedValueOnce(new ApiError("授权已被修改", { status: 409 }));
    await renderTokenManager();
    await click("编辑");
    await input("授权备注", "我修改的备注");
    await click("保存授权");
    expect(patch.mock.calls[0][0]).toBe("/mcp-access/tokens/authorization-a");
    expect(patch.mock.calls[0][1]).toMatchObject({ name: "我修改的备注", expectedRevision: 7, scopes: token.scopes, allowedIPs: [], canvasIds: [] });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("授权已被修改");
    expect(button("保存授权").disabled).toBe(true);
    expect(post.mock.calls.every(([path]) => path === "/mcp-access/capabilities/preview")).toBe(true);

    token = { ...token, name: "另一端的新备注", revision: 8 };
    await click("重新载入授权");
    expect(field("授权备注").value).toBe("另一端的新备注");
    expect(button("保存授权").disabled).toBe(false);
    patch.mockImplementation(async (_path, payload) => {
        const input = payload as MCPAccessTokenUpdateInput;
        token = { ...token, name: input.name, scopes: input.scopes, canvasIds: input.canvasIds, allowedIPs: input.allowedIPs, expiresAt: input.expiresAt, revision: 9 };
        return token;
    });
    await input("授权备注", "确认后的备注");
    await click("保存授权");
    expect(patch.mock.calls[1][1]).toMatchObject({ name: "确认后的备注", expectedRevision: 8 });
    expect(post.mock.calls.every(([path]) => path === "/mcp-access/capabilities/preview")).toBe(true);
    expect(host.textContent).toContain("确认后的备注");
});

test("未识别可信访问 IP 时不提供一键添加，关闭限制保存空名单", async () => {
    get.mockImplementation(async (path) => {
        if (path === "/mcp-access/tokens") return { items: [] };
        if (path === "/mcp-access/network") return { visitorIP: "", recognized: false };
        throw new Error(`Unexpected GET ${path}`);
    });
    const token = accessAuthorization({ revision: 1 });
    post.mockImplementation(async (path, payload) => {
        if (path === "/mcp-access/capabilities/preview") return { items: [] };
        if (path === "/mcp-access/tokens") return { token: "fixture-unused-token", accessToken: { ...token, ...(payload as MCPAccessTokenInput) } };
        if (path === "/mcp-access/installations") throw new Error("结束测试安装请求");
        throw new Error(`Unexpected POST ${path}`);
    });
    await renderQuickConnect();
    await openAdvancedSettings();
    await act(async () => field("限制访问 IP").click());
    await settle();
    expect(document.body.textContent).toContain("当前网络未提供可信访问 IP");
    expect([...document.querySelectorAll("button")].some((item) => item.textContent?.includes("添加当前 IP"))).toBe(false);
    await textarea("IP 白名单", "203.0.113.9");
    await act(async () => field("限制访问 IP").click());
    await click("生成安装提示词");
    expect(post.mock.calls.find(([path]) => path === "/mcp-access/tokens")?.[1]).toMatchObject({ allowedIPs: [] });
    expect(installationPrompt()).toBeNull();
});
