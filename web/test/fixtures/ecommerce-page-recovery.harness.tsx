import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import localforage from "localforage";
import type { EcommerceDraft, EcommerceMCPScript, EcommercePlan, EcommerceProject, EcommerceRound } from "../../src/services/api/ecommerce";
import type { RemakeMediaAnalysis } from "../../src/services/api/remake-media";
import type { GenerationTask } from "../../src/services/api/task-center";
import type { RemoteResource } from "../../src/services/api/resources";

const dom = new Window({ url: "http://localhost:3000/ecommerce" });
Object.defineProperty(dom.HTMLElement.prototype, "animate", { configurable: true, value: undefined });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    sessionStorage: dom.sessionStorage,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    MouseEvent: dom.MouseEvent,
    PointerEvent: dom.PointerEvent,
    ResizeObserver: dom.ResizeObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const React = await import("react");
const { act } = React;
const localForageValues = new Map<string, unknown>();
const originalLocalForageMethods = { getItem: localforage.getItem, setItem: localforage.setItem, removeItem: localforage.removeItem };
localforage.getItem = (async (key: string) => localForageValues.get(key) ?? null) as typeof localforage.getItem;
localforage.setItem = (async (key: string, value: unknown) => {
    localForageValues.set(key, value);
    return value;
}) as typeof localforage.setItem;
localforage.removeItem = async (key: string) => {
    localForageValues.delete(key);
};
mock.module("../../src/components/canvas/canvas-viewport", () => ({
    CanvasViewport: ({ children, onCanvasMouseDown }: { children: React.ReactNode; onCanvasMouseDown?: React.PointerEventHandler<HTMLDivElement> }) => React.createElement("div", { "data-canvas-viewport": "", onPointerDown: onCanvasMouseDown }, children),
}));
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route, useNavigate, useLocation } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const { App, message, modal, notification } = await import("antd");
const { emptyEcommerceDraft } = await import("../../src/services/api/ecommerce");
const { http } = await import("../../src/services/api/request");
const taskApi = await import("../../src/services/api/task-center");
const generationApi = await import("../../src/services/api/generation-task");
const pricing = await import("../../src/lib/model-pricing");
const quotes = await import("../../src/services/api/logical-models");
const capabilities = await import("../../src/lib/model-capabilities");
const imageLoader = await import("../../src/services/canvas-image-loader");
const configStore = await import("../../src/stores/use-config-store");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { scopedStorageKey, setActiveUserScope } = await import("../../src/lib/user-scope");
const sessions = await import("../../src/services/ecommerce-session");
const modelPicker = await import("../../src/components/model-picker");
const skillPicker = await import("../../src/pages/ecommerce/skill-picker");
const ecommerceModelPicker = await import("../../src/pages/ecommerce/model-picker");
const rollingCredits = await import("../../src/components/rolling-credit-text");
const referenceMedia = await import("../../src/pages/ecommerce/long-reference-media");
const resourceApi = await import("../../src/services/api/resources");
const workbenchApi = await import("../../src/services/api/workbench");
const exportApi = await import("../../src/pages/ecommerce/export");
const voiceGeneration = await import("../../src/services/voice-generation");
const musicGeneration = await import("../../src/services/music-generation");
const videoMix = await import("../../src/pages/ecommerce/video-mix");
const { VideoSoundtrack } = await import("../../src/pages/ecommerce/video-soundtrack");
const assetSync = await import("../../src/services/project-asset-sync");
const fileStorage = await import("../../src/services/file-storage");
const { commerceInputSignature } = await import("../../src/pages/ecommerce/planner");
const { default: EcommercePage } = await import("../../src/pages/ecommerce/index");
// 在挂载测试的 API spy 之前加载真实视频模块，避免异步模块加载跨越多次 mock.restore()。
await import("../../src/pages/workbench/image-workbench-page");
const { mockEcommerceImageDelivery } = await import("../helpers/ecommerce-media-fixture");

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
let scope: string;
let route = "";
let navigate: ReturnType<typeof useNavigate>;
let config = configStore.defaultConfig;
let draft: EcommerceDraft;
const projects = new Map<string, EcommerceProject>();
const scriptSnapshots = new Map<string, EcommerceMCPScript>();
const rounds = new Map<string, EcommerceRound[]>();
const saveBodies: Array<Record<string, unknown>> = [];
let roundsServer = false;
let beforeRounds: ((id: string) => Promise<void>) | undefined;
const tasks = new Map<string, GenerationTask>();
const fetched: string[] = [];
const errors: string[] = [];
const paidSubmissions: unknown[] = [];
const additionalScopes: string[] = [];
const observers = new Map<string, Set<(task: GenerationTask) => void>>();
let completeCreateTask: ((value: GenerationTask) => void) | undefined;
let delayTaskCreation = false;
let failedSaves = 0;
const originalUser = useUserStore.getState();

function project(value: EcommerceDraft): EcommerceProject {
    return { id: crypto.randomUUID(), name: value.productName, status: value.planningTaskId ? "planning" : "draft", revision: 1, draftJson: JSON.stringify(value), planJson: "{}", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
function roundRecord(projectId: string, ordinal: number, plan: EcommercePlan, version = 1): EcommerceRound {
    const now = new Date().toISOString();
    return { id: `round-${projectId}-${ordinal}`, projectId, ordinal, imageCount: plan.images.length, version, createdAt: now, updatedAt: now, plan: structuredClone(plan) };
}
function planImage(id: string, taskId: string): EcommercePlan["images"][number] {
    return {
        id,
        taskId,
        imageType: "detail",
        platform: draft.platform,
        language: draft.language,
        goal: "详情",
        theme: id,
        composition: "上图下文",
        mainVisual: "商品",
        verifiedClaims: "",
        copy: "",
        lighting: "柔光",
        fidelity: "保持真实外观",
        prompt: `提示词 ${id}`,
        negativePrompt: "",
        imageModel: draft.imageModel,
        ratio: draft.ratio,
        resolution: draft.resolution,
        deliveryStatus: "delivered",
    };
}
function runningTask(id: string): GenerationTask {
    return { id, projectId: "", type: "canvas_text", status: "running", prompt: "", attempts: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
function Harness() {
    navigate = useNavigate();
    const location = useLocation();
    route = `${location.pathname}${location.search}`;
    return (
        <QueryClientProvider client={client}>
            <Routes>
                <Route path="/ecommerce" element={<EcommercePage />} />
                <Route path="/canvas" element={null} />
                <Route path="/other" element={<div>其他页面</div>} />
            </Routes>
        </QueryClientProvider>
    );
}
async function render(path = "/ecommerce?mode=quick") {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
        root!.render(
            <MemoryRouter initialEntries={[path]}>
                <Harness />
            </MemoryRouter>,
        );
    });
}
async function refresh() {
    await act(async () => {
        root!.render(
            <MemoryRouter>
                <Harness />
            </MemoryRouter>,
        );
    });
}
async function press(text: string) {
    const button = Array.from(host.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === text);
    expect(button).toBeDefined();
    await act(async () => {
        button!.click();
    });
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((entry) => entry.textContent?.trim().startsWith("确认并"));
    if (confirm)
        await act(async () => {
            confirm.click();
        });
}
const productInput = () => host.querySelector<HTMLInputElement>('input[placeholder="例如：便携式香薰机"]');
const planningProgress = () => host.querySelector<HTMLElement>(".commerce-assistant-progress[role=status]");
async function openImageCount() {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="图片规格设置"]')!;
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    return panel.querySelector<HTMLElement>('[role="group"][aria-label="图片张数"]')!;
}
async function selectOption(label: string, text: string) {
    const input = host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
    expect(input).not.toBeNull();
    await act(async () => {
        input!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    const option = Array.from(document.querySelectorAll<HTMLElement>(".ant-select-item-option")).find((entry) => entry.textContent?.trim() === text);
    expect(option).toBeDefined();
    await act(async () => {
        option!.click();
    });
}
function uploadedImage(id: string, userId = scope): RemoteResource {
    return {
        id,
        userId,
        kind: "image",
        status: "ready",
        provider: "local",
        endpoint: "",
        bucket: "",
        objectKey: `${id}.png`,
        publicUrl: "",
        mimeType: "image/png",
        size: 128,
        width: 800,
        height: 800,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
}
async function uploadModeFile(name = "新参考图.png", selector = '[aria-label="参考方式设置"] input[type="file"]') {
    const input = host.querySelector<HTMLInputElement>(selector);
    expect(input).not.toBeNull();
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["image-test-data"], name, { type: "image/png" })] });
    await act(async () => {
        input!.dispatchEvent(new Event("change", { bubbles: true }));
    });
}

beforeEach(async () => {
    mockEcommerceImageDelivery();
    scope = crypto.randomUUID();
    setActiveUserScope(scope);
    // 电商创作默认关闭；页面生命周期用例在管理员已开放的前提下运行。
    useUserStore.setState({ user: { id: scope, username: "test", displayName: "测试", role: "user", status: "active" }, features: { ...originalUser.features, ecommerceEnabled: true, ecommerceVideoEnabled: false, videoWorkbenchEnabled: false } });
    projects.clear();
    scriptSnapshots.clear();
    rounds.clear();
    saveBodies.length = 0;
    roundsServer = false;
    beforeRounds = undefined;
    tasks.clear();
    fetched.length = 0;
    errors.length = 0;
    paidSubmissions.length = 0;
    observers.clear();
    additionalScopes.length = 0;
    completeCreateTask = undefined;
    delayTaskCreation = false;
    failedSaves = 0;
    route = "";
    draft = { ...emptyEcommerceDraft(), productName: "蓝色测试商品", count: 1, agentModel: "test::vision", imageModel: "test::image", ratio: "1:1", resolution: "1k", references: [{ resourceId: "owned-product", role: "primary" }] };
    config = { ...configStore.defaultConfig };
    spyOn(configStore, "useEffectiveConfig").mockImplementation(() => config);
    spyOn(configStore, "selectableModelsByCapability").mockImplementation((_, capability) => (capability === "text" ? ["test::vision"] : capability === "image" ? ["test::image"] : []));
    const profile = capabilities.defaultModelCapabilityConfig();
    profile.text!.references.maxImages = 24;
    profile.image!.references.maxImages = 24;
    profile.image!.size.values = ["1:1"];
    profile.image!.size.default = "1:1";
    profile.image!.resolution.supported = true;
    profile.image!.resolution.values = ["1k"];
    profile.image!.resolution.default = "1k";
    spyOn(capabilities, "modelCapabilityConfigFor").mockReturnValue(profile);
    spyOn(pricing, "modelQuoteRequest").mockReturnValue({ channelId: "test", modelKey: "vision" } as ReturnType<typeof pricing.modelQuoteRequest>);
    spyOn(pricing, "systemModelQuoteRequest").mockReturnValue({ channelId: "test", modelKey: "vision" } as ReturnType<typeof pricing.systemModelQuoteRequest>);
    // 页面改用 App 上下文的 message（跟随主题并去重）；这里仍把它接到被监听的 message 上收集提示。
    spyOn(App, "useApp").mockImplementation(() => ({ message, modal, notification }) as unknown as ReturnType<typeof App.useApp>);
    spyOn(quotes, "quoteModel").mockResolvedValue({ quote: { amountMicrocredits: 1_000_000 } } as Awaited<ReturnType<typeof quotes.quoteModel>>);
    // Keep the real page and router lifecycle; avoid unrelated model/skill catalog network and animation effects.
    spyOn(modelPicker, "ModelPicker").mockImplementation(() => <span>模型选择</span>);
    spyOn(skillPicker, "EcommerceSkillPicker").mockImplementation(() => <span>技能选择</span>);
    spyOn(ecommerceModelPicker, "EcommerceModelPicker").mockImplementation(() => <span>模特选择</span>);
    spyOn(rollingCredits, "RollingCreditAmount").mockImplementation(({ value }) => <span>{value}</span>);
    for (const method of ["error", "warning", "success", "info"] as const)
        spyOn(message, method).mockImplementation(((value: unknown) => {
            errors.push(String(value));
            return () => {};
        }) as (typeof message)[typeof method]);
    spyOn(http, "get").mockImplementation((async (path: string) => {
        if (path === "/official-assets") return { items: [], total: 0 };
        if (path === "/assets") {
            const assets = ["front", "side", "front-copy", "style"].map((id) => ({
                id,
                title: id,
                kind: "image",
                coverUrl: "",
                tags: [],
                createdAt: "",
                updatedAt: "",
                data: { storageKey: `resource:${id === "front-copy" ? "front" : id}`, dataUrl: "", width: 800, height: 800, bytes: 128, mimeType: "image/png" },
            }));
            return { assets, total: assets.length, page: 1, pageSize: 40 };
        }
        if (path === "/ecommerce/agent-setting") return { logicalModelId: "" };
        if (path === "/tasks") return [...tasks.values()];
        if (path === "/workbench/tasks") return [...tasks.values()];
        if (path === "/workbench/tools") return { tools: [] };
        if (path === "/ecommerce/projects") return { projects: [...projects.values()].reverse() };
        if (path.startsWith("/ecommerce/projects?")) {
            const query = new URLSearchParams(path.split("?")[1]);
            const page = Number(query.get("page"));
            const pageSize = Number(query.get("pageSize"));
            const all = [...projects.values()].reverse();
            return { projects: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize };
        }
        const roundsMatch = path.match(/^\/ecommerce\/projects\/([^/?]+)\/rounds(?:\?(.*))?$/);
        if (roundsMatch) {
            const id = decodeURIComponent(roundsMatch[1]);
            await beforeRounds?.(id);
            if (!projects.has(id)) throw new Error("project missing");
            const query = new URLSearchParams(roundsMatch[2] || "");
            const limit = Math.min(Number(query.get("limit")) || 10, 20);
            const before = Number(query.get("before")) || 0;
            const all = (rounds.get(id) || []).slice().sort((left, right) => right.ordinal - left.ordinal);
            const list = all.filter((round) => !before || round.ordinal < before).slice(0, limit);
            return {
                rounds: list.map((round) => ({
                    ...structuredClone(round),
                    plan: round.plan ? { ...structuredClone(round.plan), images: round.plan.images.map((image) => ({ ...image, roundId: round.id })) } : null,
                })),
                total: all.length,
                hasMore: (list.at(-1)?.ordinal || 0) > 1,
            };
        }
        if (path.endsWith("/mcp-script")) return scriptSnapshots.get(path) ?? { sharedAt: "", shots: [] };
        if (path.endsWith("/deliverables")) return [];
        if (path.startsWith("/ecommerce/projects/")) {
            const id = path.split("/").at(-1)!;
            fetched.push(id);
            const value = projects.get(id);
            if (!value) throw new Error("project missing");
            return structuredClone(value);
        }
        throw new Error(`unexpected GET ${path}`);
    }) as typeof http.get);
    spyOn(http, "post").mockImplementation((async (path: string, body?: { revision?: number }) => {
        if (path.endsWith("/deliverables/verify")) return { valid: true };
        if (path === "/ecommerce/projects") {
            const value = project(emptyEcommerceDraft());
            projects.set(value.id, value);
            return structuredClone(value);
        }
        const convertMatch = path.match(/^\/ecommerce\/projects\/([^/?]+)\/rounds-convert$/);
        if (roundsServer && convertMatch) {
            const id = decodeURIComponent(convertMatch[1]);
            const current = projects.get(id);
            if (!current) throw new Error("project missing");
            if (current.revision !== body?.revision) throw new Error("stale revision");
            const plan = JSON.parse(current.planJson) as EcommercePlan;
            const groups = new Map<string, EcommercePlan["images"]>();
            for (const image of plan.previousImages || []) {
                const key = image.sourceDraft ? JSON.stringify(image.sourceDraft) : "{}";
                groups.set(key, [...(groups.get(key) || []), image]);
            }
            const list = rounds.get(id) || [];
            let ordinal = Math.max(0, ...list.map((round) => round.ordinal));
            let createdRounds = 0;
            let totalImages = 0;
            for (const images of groups.values()) {
                if (list.some((round) => round.plan && JSON.stringify(round.plan.images) === JSON.stringify(images))) continue;
                ordinal += 1;
                createdRounds += 1;
                totalImages += images.length;
                list.push(roundRecord(id, ordinal, { ...plan, images, previousImages: undefined }));
            }
            rounds.set(id, list);
            const saved = { ...current, activeRoundId: current.activeRoundId || `active-${id}`, revision: current.revision + 1, planJson: JSON.stringify({ ...plan, previousImages: undefined }) };
            projects.set(id, saved);
            return { project: structuredClone(saved), conversion: { createdRounds, totalRounds: list.length, totalImages } };
        }
        throw new Error(`unexpected POST ${path}`);
    }) as typeof http.post);
    spyOn(http, "put").mockImplementation((async (
        path: string,
        body: { revision: number; draft: EcommerceDraft; plan?: EcommercePlan | null; name: string; historyMode?: "rounds"; advanceRound?: boolean; activeRoundId?: string } | { expectedSharedAt: string; shots: EcommerceMCPScript["shots"] },
    ) => {
        if ("expectedSharedAt" in body) {
            if (!path.endsWith("/mcp-script") || body.expectedSharedAt !== (scriptSnapshots.get(path)?.sharedAt ?? "")) throw new Error("wrong version");
            const next = { sharedAt: new Date().toISOString(), shots: body.shots };
            scriptSnapshots.set(path, next);
            return next;
        }
        saveBodies.push(body as unknown as Record<string, unknown>);
        if (failedSaves > 0) {
            failedSaves--;
            throw new Error("保存连接暂时中断");
        }
        const id = path.split("/").at(-1)!;
        const current = projects.get(id)!;
        if (current.revision !== body.revision) throw new Error("stale revision");
        let saved: EcommerceProject;
        if (roundsServer && body.historyMode === "rounds") {
            if (body.activeRoundId && current.activeRoundId && body.activeRoundId !== current.activeRoundId) throw new Error("stale active round");
            if (body.plan?.previousImages?.length) throw new Error("round save carried archived history");
            let activeRoundId = current.activeRoundId || `active-${id}`;
            if (body.advanceRound) {
                const stored = JSON.parse(current.planJson) as EcommercePlan;
                const admitted = (stored.images || []).filter((image) => image.taskId);
                if (admitted.length) {
                    const list = rounds.get(id) || [];
                    if (!list.some((round) => round.plan && JSON.stringify(round.plan.images) === JSON.stringify(admitted))) {
                        list.push(roundRecord(id, Math.max(0, ...list.map((round) => round.ordinal)) + 1, { ...stored, images: admitted, previousImages: undefined }));
                        rounds.set(id, list);
                    }
                    activeRoundId = `active-${id}-${current.revision + 1}`;
                }
            }
            saved = { ...current, revision: current.revision + 1, name: body.name, draftJson: JSON.stringify(body.draft), planJson: JSON.stringify(body.plan || {}), activeRoundId };
        } else {
            saved = { ...current, revision: current.revision + 1, name: body.name, draftJson: JSON.stringify(body.draft), planJson: JSON.stringify(body.plan || {}) };
        }
        projects.set(id, saved);
        return structuredClone(saved);
    }) as typeof http.put);
    spyOn(http, "patch").mockImplementation((async (path: string, body: { version: number; image?: EcommercePlan["images"][number]; remove?: boolean }) => {
        const match = path.match(/^\/ecommerce\/projects\/([^/?]+)\/rounds\/([^/?]+)\/images\/([^/?]+)$/);
        if (!match) throw new Error(`unexpected PATCH ${path}`);
        const [projectId, roundId, imageId] = match.slice(1).map(decodeURIComponent);
        const list = rounds.get(projectId) || [];
        const round = list.find((entry) => entry.id === roundId);
        if (!round?.plan) throw new Error("round missing");
        if (round.version !== body.version) throw new Error("stale version");
        const next = structuredClone(round.plan);
        const index = next.images.findIndex((image) => image.id === imageId);
        if (body.remove) {
            if (index >= 0) next.images.splice(index, 1);
        } else {
            if (index < 0) throw new Error("image missing");
            next.images[index] = { ...body.image!, id: imageId, roundId: undefined };
        }
        const updated = { ...round, plan: next, imageCount: next.images.length, version: round.version + 1, updatedAt: new Date().toISOString() };
        rounds.set(
            projectId,
            list.map((entry) => (entry.id === roundId ? updated : entry)),
        );
        return structuredClone(updated);
    }) as typeof http.patch);
    spyOn(http, "deleteWithBody").mockImplementation((async (path: string, body: { ids?: string[]; all?: boolean; expectedTotal: number }) => {
        if (path !== "/ecommerce/projects") throw new Error(`unexpected DELETE ${path}`);
        const ids = body.all ? [...projects.keys()] : body.ids || [];
        if (ids.length !== body.expectedTotal || ids.some((id) => !projects.has(id))) throw new Error("项目列表已变化，请刷新后重新确认删除");
        ids.forEach((id) => projects.delete(id));
        return { deleted: ids.length };
    }) as typeof http.deleteWithBody);
    spyOn(generationApi, "prepareBackendGenerationTask").mockImplementation(async (value) => value as unknown as Awaited<ReturnType<typeof generationApi.prepareBackendGenerationTask>>);
    spyOn(taskApi, "createGenerationTask").mockImplementation(async (value) => {
        paidSubmissions.push(value);
        if (delayTaskCreation)
            return new Promise((resolve) => {
                completeCreateTask = resolve;
            });
        const task = runningTask(crypto.randomUUID());
        tasks.set(task.id, task);
        return task;
    });
    spyOn(taskApi, "queryGenerationTask").mockImplementation(async (id) => {
        const task = tasks.get(id);
        if (!task) throw new Error("task missing");
        return structuredClone(task);
    });
    spyOn(taskApi, "subscribeGenerationTasks").mockImplementation((ids, listener) => {
        for (const id of ids) {
            const subscribers = observers.get(id) || new Set();
            subscribers.add(listener);
            observers.set(id, subscribers);
        }
        return () => {
            for (const id of ids) observers.get(id)?.delete(listener);
        };
    });
});
afterEach(async () => {
    await act(async () => {
        root?.unmount();
    });
    root = undefined;
    host?.remove();
    client.clear();
    useUserStore.setState({ hydrated: originalUser.hydrated });
    await sessions.clearEcommerceWorkspace(scope);
    for (const account of additionalScopes) await sessions.clearEcommerceWorkspace(account);
    localForageValues.clear();
    mock.restore();
});
afterAll(() => {
    useUserStore.setState(originalUser);
    dom.happyDOM.abort();
    localforage.getItem = originalLocalForageMethods.getItem;
    localforage.setItem = originalLocalForageMethods.setItem;
    localforage.removeItem = originalLocalForageMethods.removeItem;
    for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function pickImages(trigger: HTMLButtonElement | null, ...titles: string[]) {
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    for (let attempt = 0; attempt < 40 && !document.querySelector(".asset-picker-card-action"); attempt++)
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
        });
    for (const title of titles) {
        const card = document.querySelector<HTMLButtonElement>(`.asset-picker-card-action[title="${title}"]`);
        expect(card, document.querySelector(".asset-picker-grid-wrap")?.textContent || title).not.toBeNull();
        await act(async () => card!.click());
    }
    await act(async () => document.querySelector<HTMLButtonElement>(".asset-picker-actions .ant-btn-primary")!.click());
    expect(document.querySelector(".asset-picker-footer-error")?.textContent).toBeUndefined();
}

describe("真实电商页面生命周期", () => {
    type SavedShot = Pick<import("../../src/pages/ecommerce/video-script-plan").ScriptShot, "id" | "voiceover" | "versions" | "adoptedTaskId">;
    async function renderVoiceScript(projectId: string, shots: SavedShot[], submit?: import("../../src/pages/workbench/workbench-batches").ProductShotSubmit) {
        const { ProductVideoScript } = await import("../../src/pages/ecommerce/video-script");
        const mixes: Array<Parameters<NonNullable<Parameters<typeof ProductVideoScript>[0]["onSoundtrack"]>>[0]> = [];
        localForageValues.set(scopedStorageKey("ecommerce-video-script:" + projectId), JSON.stringify({ brief: "", duration: 15, shots: shots.map((shot) => ({ ...shot, seconds: 5, goal: "展示商品", description: "商品外观", camera: "" })) }));
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        await act(async () => {
            root!.render(
                <QueryClientProvider client={client}>
                    <ProductVideoScript
                        projectId={projectId}
                        draft={draft}
                        plan={null}
                        active
                        collapsed={false}
                        planningModel={draft.agentModel}
                        sources={[]}
                        productDisabled={false}
                        onProductChange={() => {}}
                        onUseShot={() => {}}
                        onSoundtrack={(source) => mixes.push(source)}
                        shotSubmitRef={{ current: submit || null }}
                    />
                </QueryClientProvider>,
            );
        });
        return mixes;
    }

    function mockVoice() {
        spyOn(generationApi, "prepareBackendGenerationTask").mockImplementation(async ({ projectId, prompt, metadata, clientOperationId }) => ({ projectId, prompt, input: { config: { audioMode: "tts" }, metadata: { ...metadata, clientOperationId } } }));
        spyOn(voiceGeneration, "ttsModels").mockReturnValue(["test::tts"]);
        spyOn(voiceGeneration, "ttsPlan").mockImplementation((base, text, settings = {}) => ({
            config: base,
            model: "test::tts",
            prompt: text.trim(),
            text: text.trim(),
            signature: JSON.stringify([text.trim(), settings.audioModel, settings.audioVoice, settings.audioSpeed]),
            issue: "",
            capability: undefined,
        }));
        const quote = spyOn(voiceGeneration, "quoteTts").mockResolvedValue("1 积分");
        spyOn(assetSync, "materializeGenerationTaskAssets").mockImplementation(async (task) => task);
        spyOn(fileStorage, "resolveMediaUrl").mockResolvedValue("/voice.mp3");
        const submitted: Array<{ idempotencyKey: string; projectId: string; prompt: string; metadata: Record<string, string> }> = [];
        let loseReceipt = false;
        spyOn(taskApi, "createGenerationTask").mockImplementation(async (input) => {
            const request = { ...input, metadata: input.input?.metadata } as (typeof submitted)[number];
            submitted.push(request);
            if (loseReceipt) {
                loseReceipt = false;
                throw new Error("网络中断");
            }
            return { ...runningTask("voice-" + request.idempotencyKey), projectId: request.projectId };
        });
        spyOn(taskApi, "waitForGenerationTask").mockImplementation(async (id) => {
            const request = submitted.find((item) => "voice-" + item.idempotencyKey === id)!;
            return {
                ...runningTask(id),
                status: "succeeded",
                projectId: request.projectId,
                inputJson: JSON.stringify({ metadata: { ...request.metadata, clientOperationId: request.idempotencyKey } }),
                resultJson: JSON.stringify({ audio: { dataUrl: "", storageKey: "resource:voice", durationMs: 2000 } }),
            };
        });
        return {
            submitted,
            quote,
            loseNextReceipt: () => {
                loseReceipt = true;
            },
        };
    }

    async function confirmVoice() {
        await act(async () => document.querySelector<HTMLButtonElement>(".ant-modal-footer .ant-btn-primary")!.click());
    }

    async function renderSoundtrack(projectId: string) {
        spyOn(fileStorage, "resolveMediaUrl").mockImplementation(async (key) => (key === "resource:music" ? "/music.mp3" : "/video.mp4"));
        spyOn(await import("../../src/lib/media-metadata"), "probeMediaUrlDurationMs").mockResolvedValue(5200);
        const source = { clips: [{ id: "one", taskId: "task", name: "商品展示", resourceId: "clip", ratio: "9:16" }] };
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        await act(async () => root!.render(<VideoSoundtrack scope={scope} projectId={projectId} draft={draft} source={source} onClose={() => {}} />));
        const panel = document.querySelector<HTMLElement>(".ecs-soundtrack")!;
        expect(panel.textContent).toContain("5.2 秒");
        return panel;
    }

    async function pressSoundtrack(label: string) {
        const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".ant-modal button")).find((item) => item.textContent?.trim() === label);
        expect(button?.disabled, label).toBe(false);
        await act(async () => button!.click());
    }

    test("没有作曲模型仍能调原声、试听混音、合成 MP4 和保存素材，调整后清除旧预览", async () => {
        spyOn(musicGeneration, "musicModels").mockReturnValue([]);
        const blob = new Blob(["video"], { type: "video/mp4" });
        const render = spyOn(videoMix, "renderMix").mockResolvedValue({ blob, durationMs: 5200 });
        const save = spyOn(videoMix, "saveMix").mockResolvedValue({ assetId: "finished" });
        const download = spyOn(await import("../../src/services/drama-cut-media"), "downloadCutFile").mockImplementation(() => {});
        const panel = await renderSoundtrack(crypto.randomUUID());
        expect(panel.textContent).toContain("暂无可用的作曲模型");
        const original = panel.querySelector<HTMLInputElement>('input[aria-label="视频原声"]')!;
        const volume = (value: string) =>
            act(async () => {
                Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(original, value);
                original.dispatchEvent(new Event("input", { bubbles: true }));
            });
        await volume("45");
        await pressSoundtrack("试听混音");
        expect(panel.querySelector('audio[aria-label="混音试听"]')).not.toBeNull();
        await pressSoundtrack("合成视频");
        expect(render.mock.calls.map(([, settings, , , audioOnly]) => [settings.original, audioOnly])).toEqual([
            [0.45, true],
            [0.45, false],
        ]);
        expect(panel.querySelector('video[aria-label="成片预览"]')).not.toBeNull();
        await pressSoundtrack("下载 MP4");
        await pressSoundtrack("保存到素材库");
        expect(download.mock.calls[0][0]).toBe(blob);
        expect(save.mock.calls[0]).toEqual([blob, download.mock.calls[0][1], 5200]);
        expect(panel.textContent).toContain("成片已保存到素材库");
        await volume("80");
        expect(panel.querySelector('video[aria-label="成片预览"]')).toBeNull();
        expect(paidSubmissions).toHaveLength(0);
    });

    test("AI 配乐确认报价后提交，丢回执用同一操作号找回，试听后手动采用", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, creditsEnabled: true } });
        const projectId = crypto.randomUUID();
        const library = () => JSON.parse(String(localForageValues.get(scopedStorageKey("ecommerce-video-music:" + projectId))));
        spyOn(musicGeneration, "musicModels").mockReturnValue(["test::music"]);
        spyOn(musicGeneration, "musicPlan").mockImplementation((base, model, prompt, ms) => ({ config: base, prompt, signature: JSON.stringify([model, prompt, ms]), issue: "" }));
        const quote = spyOn(musicGeneration, "quoteMusic").mockResolvedValue("预计消耗 2 积分");
        spyOn(musicGeneration, "prepareMusicTask").mockImplementation(async (plan, projectId, operationId) => ({ projectId, prompt: plan.prompt, idempotencyKey: operationId }));
        const submit = spyOn(taskApi, "createGenerationTask")
            .mockRejectedValueOnce(new Error("网络中断"))
            .mockResolvedValue({ ...runningTask("music-task"), projectId });
        const finish = spyOn(musicGeneration, "finishMusicTask").mockResolvedValue([{ storageKey: "resource:music", durationMs: 6000 }]);
        const panel = await renderSoundtrack(projectId);
        await pressSoundtrack("AI 生成配乐");
        expect(document.body.textContent).toContain("预计消耗 2 积分");
        expect(submit).not.toHaveBeenCalled();
        await pressSoundtrack("确认生成");
        const pending = library().pending;
        expect(pending.operationId).toBeTruthy();
        expect(pending.durationMs).toBe(5200);
        expect(submit.mock.calls[0][0].idempotencyKey).toBe(pending.operationId);
        await pressSoundtrack("找回音乐任务");
        expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0]);
        expect(quote).toHaveBeenCalledTimes(1);
        expect(finish.mock.calls[0].slice(0, 3)).toEqual(["music-task", projectId, pending.operationId]);
        expect(library().pending).toBeUndefined();
        expect(panel.querySelector('audio[aria-label="配乐试听"]')).not.toBeNull();
        const music = panel.querySelector<HTMLInputElement>('input[aria-label="背景音乐"]')!;
        expect(music.disabled).toBe(true);
        await pressSoundtrack("采用配乐");
        expect(music.disabled).toBe(false);
        expect(panel.textContent).toContain("当前配乐 · AI 配乐 1");
        expect(submit).toHaveBeenCalledTimes(2);
    });

    const videoVersion = (taskId: string) => ({ taskId, status: "succeeded" as const, seconds: 5, resourceId: "video-" + taskId, ratio: "9:16" });

    function enableScriptSync() {
        useUserStore.setState({ hydrated: true, features: { ...useUserStore.getState().features, ecommerceVideoEnabled: true } });
    }
    async function waitForScriptStatus(text: string, ready = () => true) {
        for (let attempt = 0; attempt < 80 && (!ready() || !host.textContent?.includes(text)); attempt++) {
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 25));
            });
        }
        expect(host.textContent).toContain(text);
        expect(ready()).toBe(true);
    }

    test("打开本机分镜和调序后自动同步五项公开字段，完整视频版本留在本机", async () => {
        enableScriptSync();
        const projectId = crypto.randomUUID();
        const url = `/ecommerce/projects/${projectId}/mcp-script`;
        const put = spyOn(http, "put");
        const first = { goal: "展示商品", seconds: 5, description: "商品外观", camera: "", voiceover: "第一句" };
        const second = { ...first, voiceover: "第二句" };
        await renderVoiceScript(projectId, [
            { id: "first", voiceover: first.voiceover, versions: [videoVersion("private-result")], adoptedTaskId: "private-result" },
            { id: "second", voiceover: second.voiceover },
        ]);
        await waitForScriptStatus("分镜已同步", () => put.mock.calls.length > 0);
        expect(host.textContent).not.toContain("MCP 共享");
        expect(put.mock.calls[0].slice(0, 2)).toEqual([url, { expectedSharedAt: "", shots: [first, second] }]);
        const version = scriptSnapshots.get(url)!.sharedAt;
        await press("后移");
        await waitForScriptStatus("分镜已同步", () => put.mock.calls.length > 1);
        expect(put).toHaveBeenCalledTimes(2);
        expect(put.mock.calls[1].slice(0, 2)).toEqual([url, { expectedSharedAt: version, shots: [second, first] }]);
        const saved = JSON.parse(String(localForageValues.get(scopedStorageKey("ecommerce-video-script:" + projectId))));
        expect(saved.shots[1]).toMatchObject({ id: "first", versions: [videoVersion("private-result")], adoptedTaskId: "private-result" });
        // 编辑后立即离开分镜页，最后一次修改也要在卸载时送出。
        await press("前移");
        await act(async () => root!.unmount());
        root = undefined;
        expect(put).toHaveBeenCalledTimes(3);
        expect(scriptSnapshots.get(url)?.shots).toEqual([first, second]);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("本机无分镜不清空远端，未建立同步基线的不同版本不相互覆盖", async () => {
        enableScriptSync();
        const projectId = crypto.randomUUID();
        const url = `/ecommerce/projects/${projectId}/mcp-script`;
        const remote = { sharedAt: "2026-12-01T01:04:00Z", shots: [{ goal: "展示商品", seconds: 5, description: "商品外观", camera: "", voiceover: "其他设备" }] };
        scriptSnapshots.set(url, remote);
        const put = spyOn(http, "put");
        const remove = spyOn(http, "deleteWithBody").mockResolvedValue({ sharedAt: "", shots: [] });
        // 分别跨过自动保存的防抖窗口，确保没有延迟写入。
        const settle = () =>
            act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 750));
            });
        await renderVoiceScript(projectId, []);
        await settle();
        expect(put).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        await act(async () => root!.unmount());
        host.remove();
        await renderVoiceScript(projectId, [{ id: "first", voiceover: "本机内容" }]);
        await waitForScriptStatus("本机分镜与服务器版本不同");
        await settle();
        expect(put).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(scriptSnapshots.get(url)).toEqual(remote);
        expect(String(localForageValues.get(scopedStorageKey("ecommerce-video-script:" + projectId)))).toContain("本机内容");
    });

    test("自动同步回执丢失后先重读，已落库的同一版本不再次写入", async () => {
        enableScriptSync();
        const projectId = crypto.randomUUID();
        const url = `/ecommerce/projects/${projectId}/mcp-script`;
        const calls: string[] = [];
        spyOn(http, "get").mockImplementation((async (path: string) => {
            if (path !== url) throw new Error(path);
            calls.push("GET");
            return scriptSnapshots.get(path) ?? { sharedAt: "", shots: [] };
        }) as typeof http.get);
        spyOn(http, "put").mockImplementation((async (path: string, body: { shots: EcommerceMCPScript["shots"] }) => {
            if (path !== url) throw new Error(path);
            calls.push("PUT");
            scriptSnapshots.set(path, { sharedAt: "2026-12-01T01:04:00Z", shots: body.shots });
            throw new Error("disconnected");
        }) as typeof http.put);
        await renderVoiceScript(projectId, [{ id: "first", voiceover: "新口播" }]);
        await waitForScriptStatus("分镜已同步");
        expect(calls).toEqual(["GET", "PUT", "GET"]);
    });

    test("合成按分镜带入采用视频或最近成功版本和逐镜配音，缺镜头时保留在分镜并提示序号", async () => {
        const projectId = crypto.randomUUID();
        mockVoice();
        const voice = { taskId: "voice", storageKey: "resource:voice", text: "原口播", durationMs: 2200 };
        localForageValues.set(scopedStorageKey("ecommerce-video-voice:" + projectId), JSON.stringify({ settings: {}, mode: "shot", entries: { first: { adoptedTaskId: "voice", versions: [voice] } } }));
        const mixes = await renderVoiceScript(projectId, [
            { id: "first", voiceover: "修改后的口播", adoptedTaskId: "chosen", versions: [videoVersion("chosen"), videoVersion("newer")] },
            { id: "second", voiceover: "", versions: [videoVersion("old"), videoVersion("recent"), { taskId: "last", status: "failed", seconds: 5 }] },
        ]);
        await press("合成完整视频");
        expect(mixes[0].clips.map((clip) => [clip.id, clip.taskId, clip.resourceId])).toEqual([
            ["first", "chosen", "video-chosen"],
            ["second", "recent", "video-recent"],
        ]);
        expect(mixes[0].clips[0].voice).toMatchObject({ storageKey: voice.storageKey, durationMs: 2200 });
        expect(mixes[0].clips[1].voice).toBeUndefined();
        expect(mixes[0].warnings?.join("")).toContain("镜头 1 的口播已更改");
        await press("添加镜头");
        await press("合成完整视频");
        expect(host.textContent).toContain("镜头 2 还没有可用的视频");
        expect(mixes).toHaveLength(1);
    });

    test("整篇旁白只按有口播的镜头顺序带入，交换口播位置后提示并跳过旧旁白", async () => {
        const projectId = crypto.randomUUID();
        mockVoice();
        const narration = { taskId: "full", storageKey: "resource:full", text: "第一句\n第二句", shotIds: ["first", "second"], durationMs: 7000 };
        localForageValues.set(scopedStorageKey("ecommerce-video-voice:" + projectId), JSON.stringify({ settings: {}, mode: "full", entries: { __full__: { adoptedTaskId: "full", versions: [narration] } } }));
        const mixes = await renderVoiceScript(projectId, [
            { id: "first", voiceover: "第一句", versions: [videoVersion("one")] },
            { id: "second", voiceover: "第二句", versions: [videoVersion("two")] },
            { id: "silent", voiceover: "", versions: [videoVersion("three")] },
        ]);
        await press("合成完整视频");
        expect(mixes[0].narration).toMatchObject({ storageKey: narration.storageKey, durationMs: 7000, shotIds: narration.shotIds });
        expect(mixes[0].clips.every((clip) => !clip.voice)).toBe(true);
        await act(async () =>
            Array.from(host.querySelectorAll("button"))
                .find((button) => button.textContent?.replace(/\s/g, "") === "后移")!
                .click(),
        );
        await press("合成完整视频");
        expect(mixes[1].clips.map((clip) => clip.id)).toEqual(["second", "first", "silent"]);
        expect(mixes[1].narration).toBeUndefined();
        expect(mixes[1].warnings?.join("")).toContain("未带入旧旁白");
    });

    test("逐镜批量跳过空口播与已有配音，整篇采用后视频生成标记独立配音", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, creditsEnabled: true } });
        const projectId = crypto.randomUUID();
        const voiceKey = scopedStorageKey("ecommerce-video-voice:" + projectId);
        localForageValues.set(voiceKey, JSON.stringify({ settings: { audioModel: "test::tts", audioVoice: "", audioSpeed: "1" }, mode: "none", entries: { first: { versions: [{ taskId: "existing", text: "第一句", storageKey: "resource:existing" }] } } }));
        const mocked = mockVoice();
        const requests: import("../../src/pages/workbench/workbench-batches").ProductShotRequest[][] = [];
        await renderVoiceScript(
            projectId,
            [
                { id: "first", voiceover: "第一句" },
                { id: "empty", voiceover: "" },
                { id: "third", voiceover: "第三句" },
            ],
            async (items) => {
                requests.push(items);
            },
        );
        await press("批量补齐 1 镜");
        expect(mocked.quote.mock.calls[0][0].map((item) => item.prompt)).toEqual(["第三句"]);
        await confirmVoice();
        expect(mocked.submitted.map((item) => item.prompt)).toEqual(["第三句"]);
        expect(mocked.submitted[0].metadata.shotId).toBe("third");
        await press("整篇旁白");
        await press("生成整篇");
        expect(mocked.quote.mock.calls[1][0].map((item) => item.prompt)).toEqual(["第一句\n第三句"]);
        await confirmVoice();
        await press("采用配音");
        const saved = JSON.parse(String(localForageValues.get(voiceKey)));
        expect(saved.mode).toBe("full");
        expect(saved.entries.__full__.versions[0].shotIds).toEqual(["first", "third"]);
        expect(host.querySelector('[aria-label="全部镜头"]')?.textContent?.match(/已采用配音/g)).toHaveLength(2);
        await press("生成全部 3 镜");
        expect(requests[0].map((item) => Boolean(item.independentVoice))).toEqual([true, false, true]);
    });

    test("配音提交回执丢失保留操作号，手动找回复用原操作并可采用", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, creditsEnabled: true } });
        const projectId = crypto.randomUUID();
        const voiceKey = scopedStorageKey("ecommerce-video-voice:" + projectId);
        const mocked = mockVoice();
        mocked.loseNextReceipt();
        await renderVoiceScript(projectId, [{ id: "first", voiceover: "商品介绍" }]);
        await press("试配当前镜头");
        await confirmVoice();
        const pending = JSON.parse(String(localForageValues.get(voiceKey))).entries.first.pending;
        expect(pending.operationId).toBe(mocked.submitted[0].idempotencyKey);
        expect(pending.taskId).toBeUndefined();
        expect(host.textContent).toContain("提交结果待核实");
        await press("找回任务");
        expect(mocked.submitted).toHaveLength(2);
        expect(mocked.submitted[1].idempotencyKey).toBe(pending.operationId);
        expect(JSON.parse(String(localForageValues.get(voiceKey))).entries.first.pending).toBeUndefined();
        await press("采用配音");
        const adopted = JSON.parse(String(localForageValues.get(voiceKey)));
        expect(adopted.mode).toBe("shot");
        await press("停用独立配音");
        const stopped = JSON.parse(String(localForageValues.get(voiceKey)));
        expect(stopped.mode).toBe("none");
        expect(stopped.entries.first.versions).toEqual(adopted.entries.first.versions);
        expect(stopped.entries.first.adoptedTaskId).toBe(adopted.entries.first.adoptedTaskId);
        expect(host.querySelector('[aria-label="全部镜头"]')?.textContent).not.toContain("已采用配音");
    });

    test("本机操作号保存失败时不发起配音，恢复后仍可试配", async () => {
        const projectId = crypto.randomUUID();
        const voiceKey = scopedStorageKey("ecommerce-video-voice:" + projectId);
        const mocked = mockVoice();
        await renderVoiceScript(projectId, [{ id: "first", voiceover: "商品介绍" }]);
        const write = localforage.setItem;
        localforage.setItem = (async (key: string, value: unknown) => {
            if (key === voiceKey) throw new Error("存储空间不足");
            return write(key, value);
        }) as typeof localforage.setItem;
        try {
            await press("试配当前镜头");
            await confirmVoice();
            expect(mocked.submitted).toHaveLength(0);
            expect(host.textContent).toContain("本次未提交");
            expect(host.textContent).not.toContain("找回任务");
        } finally {
            localforage.setItem = write;
        }
        await press("试配当前镜头");
        await confirmVoice();
        expect(mocked.submitted).toHaveLength(1);
        expect(host.textContent).toContain("采用配音");
    });

    test("配音记录读取失败仍允许按原声设置生成视频，恢复读取不会自动提交配音", async () => {
        const projectId = crypto.randomUUID();
        const voiceKey = scopedStorageKey("ecommerce-video-voice:" + projectId);
        const mocked = mockVoice();
        localForageValues.set(voiceKey, "{");
        const requests: import("../../src/pages/workbench/workbench-batches").ProductShotRequest[] = [];
        await renderVoiceScript(projectId, [{ id: "first", voiceover: "商品介绍" }], async (items) => {
            requests.push(...items);
        });
        expect(host.textContent).toContain("本机配音读取失败");
        await press("试做这一镜");
        expect(requests).toHaveLength(1);
        expect(requests[0].independentVoice).toBeUndefined();
        expect(requests[0].prompt).toContain("商品介绍");
        localForageValues.delete(voiceKey);
        await press("重试读取配音记录");
        expect(host.textContent).not.toContain("本机配音读取失败");
        expect(mocked.submitted).toHaveLength(0);
    });

    test("切换商品后不串用独立配音，切回原商品恢复已采用版本", async () => {
        const { ProductVideoScript } = await import("../../src/pages/ecommerce/video-script");
        const firstProject = crypto.randomUUID();
        const secondProject = crypto.randomUUID();
        const script = { brief: "", duration: 5, shots: [{ id: "shared-shot", voiceover: "商品介绍", seconds: 5, goal: "展示商品", description: "商品外观", camera: "" }] };
        for (const projectId of [firstProject, secondProject]) localForageValues.set(scopedStorageKey("ecommerce-video-script:" + projectId), JSON.stringify(script));
        const voiceKey = scopedStorageKey("ecommerce-video-voice:" + firstProject);
        const saved = {
            settings: { audioModel: "test::tts", audioVoice: "", audioSpeed: "1" },
            mode: "shot",
            entries: { "shared-shot": { adoptedTaskId: "first-voice", versions: [{ taskId: "first-voice", text: "商品介绍", storageKey: "resource:first-voice" }] } },
        };
        localForageValues.set(voiceKey, JSON.stringify(saved));
        const mocked = mockVoice();
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        const show = async (projectId: string) => {
            await act(async () =>
                root!.render(
                    <QueryClientProvider client={client}>
                        <ProductVideoScript projectId={projectId} draft={draft} plan={null} active collapsed={false} planningModel={draft.agentModel} sources={[]} productDisabled={false} onProductChange={() => {}} onUseShot={() => {}} />
                    </QueryClientProvider>,
                ),
            );
        };
        await show(firstProject);
        expect(host.querySelector('[aria-label="全部镜头"]')?.textContent).toContain("已采用配音");
        await show(secondProject);
        expect(host.querySelector('[aria-label="全部镜头"]')?.textContent).not.toContain("已采用配音");
        expect(host.querySelector('[aria-label="AI 配音"]')?.textContent).toContain("尚未采用");
        expect(host.querySelector('[aria-label="配音版本"]')).toBeNull();
        expect(JSON.parse(String(localForageValues.get(voiceKey)))).toEqual(saved);
        await show(firstProject);
        expect(host.querySelector('[aria-label="全部镜头"]')?.textContent).toContain("已采用配音");
        expect(host.querySelector('[aria-label="配音版本"]')?.textContent).toContain("已采用");
        expect(mocked.submitted).toHaveLength(0);
    });

    test("复刻分镜以片段起点换算原片时间，拒绝越界区间且只按商品素材编号选首帧", async () => {
        const { readVideoRemake, videoRemakePrompt, shotPrompt } = await import("../../src/pages/ecommerce/video-script-plan");
        const source = { resourceId: "reference-video", name: "参考片", startMs: 4250, endMs: 9500, ratio: "9:16" };
        const script = { brief: "展示蓝色外观", duration: 8, shots: [] };
        const prompt = videoRemakePrompt(draft, null, script, [{ label: "商品图", group: "主图", resourceId: "owned-product" }], 1, source, "运镜", "先展示颜色");
        expect(prompt).toContain("先展示颜色");
        expect(prompt).toContain("5.25 秒");
        const shots = [
            { sourceStartSeconds: 0, sourceEndSeconds: 2.5, original: "参考品牌画面", originalCaption: "原片文字", source: 1, seconds: 5, description: "蓝色商品特写" },
            { sourceStartSeconds: 2.5, sourceEndSeconds: 5.25, original: "包装", source: 0, resourceId: "reference-video", frameName: "原片", seconds: 3, description: "开箱展示" },
        ];
        const parse = () => readVideoRemake(JSON.stringify({ summary: "开场特写", shots }), ["owned-product"], source, script);
        const [first, second] = parse().script.shots;
        expect(first).toMatchObject({ seconds: 5, resourceId: "owned-product", original: { startMs: 4250, endMs: 6750, caption: "原片文字", voiceover: "" } });
        expect(second.original).toMatchObject({ startMs: 6750, endMs: 9500 });
        expect(second.resourceId).toBeUndefined();
        expect(shotPrompt(first, draft, null)).not.toContain("参考品牌");
        shots[1].sourceEndSeconds = 9;
        expect(parse).toThrow("有效时间范围");
    });

    test("采用视频复刻后按镜头提交，保留已采用的试做结果，仅重试失败镜头并恢复本机分镜", async () => {
        const { readVideoRemake } = await import("../../src/pages/ecommerce/video-script-plan");
        const { ProductVideoScript } = await import("../../src/pages/ecommerce/video-script");
        const projectId = crypto.randomUUID();
        const key = scopedStorageKey("ecommerce-video-script:" + projectId);
        const old = { brief: "", duration: 10, shots: [{ id: "old", seconds: 10, goal: "展示", description: "原有手改内容", camera: "", voiceover: "" }] };
        localForageValues.set(key, JSON.stringify(old));
        const raw = JSON.stringify({
            summary: "两镜展示",
            shots: [
                { sourceStartSeconds: 0, sourceEndSeconds: 3, original: "参考开场", description: "商品特写", source: 1, seconds: 4 },
                { sourceStartSeconds: 3, sourceEndSeconds: 8, original: "参考收尾", description: "包装展示", source: 0, seconds: 6 },
            ],
        });
        const candidate = readVideoRemake(raw, ["owned-product"], { resourceId: "reference-video", name: "参考片", startMs: 5000, endMs: 13000, ratio: "9:16" }, { brief: "", duration: 10, shots: [] });
        const requests: Array<import("../../src/pages/workbench/workbench-batches").ProductShotRequest[]> = [];
        const submit: import("../../src/pages/workbench/workbench-batches").ProductShotSubmit = async (shots, onCreated) => {
            requests.push(shots);
            for (const shot of shots) onCreated(shot, { ...runningTask("shot-" + requests.length), projectId, type: "canvas_video" });
        };
        const finish = async (id: string, status: "succeeded" | "failed") => {
            expect(observers.get(id)?.size).toBe(1);
            await act(async () => {
                for (const observe of observers.get(id)!) observe({ ...runningTask(id), projectId, type: "canvas_video", status, resultJson: JSON.stringify({ video: { resourceId: "video-result" } }) });
            });
        };
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        const show = async (remake?: typeof candidate) => {
            await act(async () => {
                root!.render(
                    <QueryClientProvider client={client}>
                        <ProductVideoScript
                            projectId={projectId}
                            draft={draft}
                            plan={null}
                            active
                            collapsed={false}
                            planningModel={draft.agentModel}
                            sources={[{ resourceId: "owned-product", label: "商品", group: "主图" }]}
                            productDisabled={false}
                            onProductChange={() => {}}
                            onUseShot={() => {}}
                            remake={remake}
                            shotSubmitRef={{ current: submit }}
                        />
                    </QueryClientProvider>,
                );
            });
        };
        const saved = () => JSON.parse(String(localForageValues.get(key)));
        await show();
        expect(saved().shots[0].description).toBe("原有手改内容");
        await show(candidate);
        expect(host.textContent).toContain("原片 · 5–8 秒");
        expect(requests).toHaveLength(0);
        await press("试做这一镜");
        expect(requests[0]).toHaveLength(1);
        expect(requests[0][0]).toMatchObject({ ordinal: 1, seconds: 4, ratio: "9:16", resourceId: "owned-product" });
        await finish("shot-1", "succeeded");
        await press("采用此版本");
        await press("生成剩余 1 镜");
        expect(requests[1]).toHaveLength(1);
        expect(requests[1][0]).toMatchObject({ ordinal: 2, seconds: 6 });
        expect(requests[1][0].resourceId).toBeUndefined();
        expect(requests[1][0].prompt).toContain("包装展示");
        await finish("shot-2", "failed");
        await act(async () => host.querySelectorAll<HTMLButtonElement>('[aria-label="全部镜头"] button')[1].click());
        await press("重试这一镜");
        expect(requests[2]).toEqual(requests[1]);
        await act(async () => root!.unmount());
        root = createRoot(host);
        await show();
        expect(saved().shots[0].adoptedTaskId).toBe("shot-1");
        expect(saved().shots[1].versions).toHaveLength(2);
        expect(host.textContent).toContain("原片 · 8–13 秒");
        expect(host.textContent).toContain("生成中");
        expect(requests).toHaveLength(3);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("从素材库按点击顺序添加商品图并去重，借鉴图仅进入参考设置", async () => {
        useUserStore.setState({ hydrated: true });
        const upload = spyOn(resourceApi, "uploadResourceFile").mockRejectedValue(new Error("已同步素材不应重新上传"));
        const refresh = spyOn(resourceApi, "refreshResource").mockImplementation(async (id) => uploadedImage(id));
        await render();
        await pickImages(host.querySelector('[aria-label="从素材库选择商品图"]'), "side", "front", "front-copy");
        const current = () => sessions.peekEcommerceWorkspace(scope)?.draft;
        expect(current()?.references.map((ref) => ref.resourceId)).toEqual(["side", "front"]);
        await selectOption("参考方式", "参考风格与排版");
        await pickImages(host.querySelector('[aria-label="从素材库选择风格与排版参考图"]'), "style");
        expect(current()?.layoutReferences?.map((ref) => [ref.resourceId, ref.role])).toEqual([["style", "style"]]);
        expect(current()?.references.map((ref) => ref.resourceId)).toEqual(["side", "front"]);
        expect(refresh.mock.calls.map(([id]) => id)).toEqual(["side", "front", "style"]);
        expect(upload).not.toHaveBeenCalled();
        expect(paidSubmissions).toHaveLength(0);
    });

    test("从素材库更换首帧仅保存到当前分镜，重开项目可恢复和移除", async () => {
        useUserStore.setState({ hydrated: true, features: { ...useUserStore.getState().features, ecommerceVideoEnabled: true } });
        spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        spyOn(resourceApi, "refreshResource").mockImplementation(async (id) => uploadedImage(id));
        const saved = project(draft);
        projects.set(saved.id, saved);
        const key = scopedStorageKey("ecommerce-video-script:" + saved.id);
        const shots = ["one", "two"].map((id) => ({ id, seconds: 5, goal: "展示", camera: "推进", description: id, voiceover: "", resourceId: "owned-product" }));
        localForageValues.set(key, JSON.stringify({ brief: "", duration: 10, shots }));
        const readShots = () => JSON.parse(String(localForageValues.get(key))).shots;
        const openScript = async () => {
            await press("商品视频");
            await press("脚本与分镜");
            for (let attempt = 0; attempt < 40 && !host.querySelector(".ecs-video-frame-field"); attempt++)
                await act(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 25));
                });
        };
        const url = `/ecommerce?project=${saved.id}`;
        await render(url);
        await openScript();
        const library = Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-video-frame-field button")).find((button) => button.textContent?.trim() === "素材库");
        await pickImages(library ?? null, "front");
        expect(readShots()[0]).toMatchObject({ resourceId: "front", frameName: "front" });
        expect(readShots()[1]).toEqual(shots[1]);
        await act(async () => navigate("/other"));
        await act(async () => navigate(url));
        await openScript();
        expect(host.querySelector(".ecs-video-caption")?.textContent).toBe("front");
        await press("移除首帧");
        expect(readShots()[0].resourceId).toBeUndefined();
        expect(readShots()[1]).toEqual(shots[1]);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references).toEqual(draft.references);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("发送后从对话反复拖图复用原资源，连续导入不清空对话且刷新保留已发送快照", async () => {
        const observer = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
        Object.defineProperty(globalThis, "IntersectionObserver", { value: undefined, configurable: true });
        try {
            draft.instruction = "原来已经发送的商品需求";
            await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
            spyOn(resourceApi, "getResourceAccess").mockResolvedValue({ url: "/original-reference.png" } as Awaited<ReturnType<typeof resourceApi.getResourceAccess>>);
            spyOn(imageLoader, "prepareCanvasImage").mockResolvedValue(undefined as unknown as Awaited<ReturnType<typeof imageLoader.prepareCanvasImage>>);
            const upload = spyOn(resourceApi, "uploadResourceFile").mockRejectedValue(new Error("不应重新上传站内缩略图"));
            let resolveFirst!: (resource: RemoteResource) => void;
            const refreshed: string[] = [];
            spyOn(resourceApi, "refreshResource").mockImplementation(async (id) => {
                refreshed.push(id);
                return id === "queued-one"
                    ? new Promise<RemoteResource>((resolve) => {
                          resolveFirst = resolve;
                      })
                    : uploadedImage(id);
            });
            await render();
            await act(async () => {
                host.querySelector<HTMLButtonElement>(".ecs-submit")!.click();
            });
            const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith("确认并"));
            await act(async () => {
                confirm!.click();
            });
            expect(paidSubmissions).toHaveLength(1);
            const previousMessage = host.querySelector(".commerce-request-message")!.textContent;
            const drop = (id: string, fromMessage = false) => {
                const data: Record<string, string> = {};
                const transfer = {
                    files: [new File(["thumbnail"], "preview.png", { type: "image/png" })],
                    items: [],
                    types: ["Files", "application/x-yingce-image-resource"],
                    getData: (type: string) => data[type] || "",
                    setData: (type: string, value: string) => {
                        data[type] = value;
                    },
                };
                if (fromMessage) {
                    const start = new Event("dragstart", { bubbles: true });
                    Object.defineProperty(start, "dataTransfer", { value: transfer });
                    host.querySelector(".commerce-request-references img")!.dispatchEvent(start);
                    expect(JSON.parse(data["application/x-yingce-image-resource"]).resourceId).toBe("owned-product");
                } else transfer.setData("application/x-yingce-image-resource", JSON.stringify({ resourceId: id }));
                const event = new Event("drop", { bubbles: true, cancelable: true });
                Object.defineProperty(event, "dataTransfer", { value: transfer });
                host.querySelector(".ecs-prompt textarea")!.dispatchEvent(event);
            };
            await act(async () => {
                drop("owned-product", true);
            });
            expect(host.querySelector(".commerce-request-message")!.textContent).toBe(previousMessage);
            await act(async () => {
                drop("queued-one");
                drop("queued-two");
            });
            expect(refreshed).toEqual(["queued-one"]);
            await act(async () => {
                resolveFirst(uploadedImage("queued-one"));
            });
            expect(refreshed).toEqual(["queued-one", "queued-two"]);
            await act(async () => {
                drop("queued-two");
            });
            expect(sessions.peekEcommerceWorkspace(scope)?.draft.references.map((ref) => ref.resourceId)).toEqual(["owned-product", "queued-one", "queued-two"]);
            expect(host.querySelector(".commerce-request-message")!.textContent).toBe(previousMessage);
            expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')!.value).toBe("");
            expect(upload).not.toHaveBeenCalled();
            expect(errors.filter((error) => !error.startsWith("已添加"))).toEqual([]);
            await act(async () => {
                Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
                    .find((button) => button.textContent?.trim() === "保存草稿")!
                    .click();
            });
            expect(paidSubmissions).toHaveLength(1);
            expect(sessions.peekEcommerceWorkspace(scope)?.draft.references).toHaveLength(3);
            const id = sessions.peekEcommerceWorkspace(scope)!.project!.id;
            await act(async () => {
                navigate("/other");
            });
            await act(async () => {
                navigate(`/ecommerce?project=${id}`);
            });
            expect(host.querySelector(".commerce-request-message")!.textContent).toBe(previousMessage);
            expect(sessions.peekEcommerceWorkspace(scope)?.draft.references).toHaveLength(3);
            expect(paidSubmissions).toHaveLength(1);
        } finally {
            if (observer) Object.defineProperty(globalThis, "IntersectionObserver", observer);
            else Reflect.deleteProperty(globalThis, "IntersectionObserver");
        }
    });

    test("风格分析提交后立刻切页，返回恢复同一任务与四个方向，不重复付费", async () => {
        draft.instruction = "按真实商品推荐详情页风格";
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        delayTaskCreation = true;
        await render();
        const send = host.querySelector<HTMLButtonElement>(".ecs-submit")!;
        expect(send.disabled).toBe(false);
        await act(async () => {
            send.click();
        });
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith("确认并"));
        expect(confirm).toBeDefined();
        await act(async () => {
            confirm!.click();
        });
        expect(paidSubmissions).toHaveLength(1);
        // 发送后立即清空输入框，不等服务端回执；提交失败时才恢复（见“提交失败时保留输入内容供用户重试”）。
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')?.value).toBe("");
        const submission = paidSubmissions[0] as { projectId: string; metadata: { stage: string; ecommerceProjectId: string; ecommerceDraft: EcommerceDraft } };
        expect(submission.metadata.stage).toBe("creative-directions");
        expect(submission.projectId).toBe(submission.metadata.ecommerceProjectId);
        await act(async () => {
            navigate("/other");
        });
        const task = { ...runningTask("durable-directions"), inputJson: JSON.stringify({ metadata: submission.metadata }) };
        tasks.set(task.id, task);
        await act(async () => {
            completeCreateTask!(task);
        });
        expect(route).toBe("/other");
        await act(async () => {
            navigate("/ecommerce");
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.directionsTaskId).toBe(task.id);
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')?.value).toBe("");
        expect(host.querySelector(".ecs-submit")?.getAttribute("aria-busy")).toBe("false");
        expect(host.querySelector(".ecs-submit .commerce-planning-spin")).toBeNull();
        await act(async () => {
            navigate("/other");
        });
        const response = {
            recommendationId: "ecr-durable",
            directions: Array.from({ length: 4 }, (_, i) => ({ id: `direction-${i}`, name: `恢复风格${i}`, summary: "真实商品的完整美术风格", tags: [] })),
            evidence: [],
            retrievalStatus: "ready",
            productCategory: "商品",
        };
        tasks.set(task.id, { ...task, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(response) }) });
        await act(async () => {
            navigate("/ecommerce");
        });
        expect(host.textContent).toContain("恢复风格0");
        expect(host.textContent).toContain("恢复风格3");
        expect(paidSubmissions).toHaveLength(1);
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate("/ecommerce");
        });
        expect(host.textContent).toContain("恢复风格0");
        expect(paidSubmissions).toHaveLength(1);
    });

    test("首张图片完成后恢复发送箭头，修改商品需求可开启新一轮创作", async () => {
        const first = {
            id: "first-image",
            taskId: "first-task",
            imageType: "single",
            platform: draft.platform,
            language: draft.language,
            goal: "主视觉",
            theme: "商品",
            composition: "居中",
            mainVisual: "耳机",
            verifiedClaims: "",
            copy: "日常聆听",
            lighting: "柔光",
            fidelity: "保持真实外观",
            prompt: "保持商品外观",
            negativePrompt: "黑边",
            imageModel: draft.imageModel,
            ratio: draft.ratio,
            resolution: draft.resolution,
        };
        const second = { ...first, id: "second-image", taskId: "second-task", goal: "细节" };
        const saved = project(draft);
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "耳机", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "街头画报", images: [first, second] });
        projects.set(saved.id, saved);
        tasks.set("first-task", { ...runningTask("first-task"), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: "first-asset" }], resultJson: JSON.stringify({ images: [{ dataUrl: "/first.png" }] }) });
        tasks.set("second-task", runningTask("second-task"));
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            for (const id of ["first-task", "second-task"]) observers.get(id)?.forEach((listener) => listener(tasks.get(id)!));
        });
        const send = () => host.querySelector<HTMLButtonElement>(".ecs-submit")!;
        expect(send().disabled).toBe(true);
        expect(send().getAttribute("aria-busy")).toBe("false");
        expect(send().querySelector(".commerce-planning-spin")).toBeNull();
        expect(host.querySelector<HTMLInputElement>('[aria-label="添加商品参考图"]')?.disabled).toBe(false);
        const editor = host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')!;
        const setter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!;
        await act(async () => {
            setter.call(editor, "换一款商品继续生成");
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(send().disabled).toBe(false);
        await act(async () => {
            send().click();
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(errors).toEqual([]);
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith("确认并"));
        expect(confirm).toBeDefined();
        await act(async () => {
            confirm!.click();
        });
        const nextSubmission = paidSubmissions.at(-1) as { projectId: string; metadata: { stage: string; ecommerceDraft: EcommerceDraft } };
        expect(nextSubmission.metadata.stage).toBe("creative-directions");
        expect(nextSubmission.projectId).toBe(saved.id);
        expect(nextSubmission.metadata.ecommerceDraft.instruction).toBe("换一款商品继续生成");
        expect(JSON.parse(projects.get(saved.id)!.planJson).previousImages.map((image: { id: string }) => image.id)).toEqual([first.id, second.id]);
        expect(host.querySelectorAll("[data-ecommerce-image-id]")).toHaveLength(2);
    });

    test("三张参考图完成五张后，续写详情继承商品且普通输入不会反复报价或替换结果按钮", async () => {
        draft = { ...draft, imageType: "set", count: 5, instruction: "五张主副图", references: ["product-a", "product-b", "product-c"].map((resourceId) => ({ resourceId, role: "primary" as const })) };
        const images = Array.from({ length: 5 }, (_, index) => ({
            id: `memory-${index}`,
            taskId: `memory-task-${index}`,
            imageType: "main",
            platform: draft.platform,
            language: draft.language,
            goal: "主视觉",
            theme: "商品",
            composition: "居中",
            mainVisual: "商品",
            verifiedClaims: "",
            copy: `第${index}张文案`,
            lighting: "柔光",
            fidelity: "保持真实外观",
            prompt: "保持商品外观",
            negativePrompt: "黑边",
            imageModel: draft.imageModel,
            ratio: draft.ratio,
            resolution: draft.resolution,
        }));
        const saved = project(draft);
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "真实商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "自然生活", images });
        projects.set(saved.id, saved);
        for (const image of images)
            tasks.set(image.taskId, { ...runningTask(image.taskId), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: `asset-${image.id}` }], resultJson: JSON.stringify({ images: [{ dataUrl: "/completed.png" }] }) });
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            for (const image of images) observers.get(image.taskId)?.forEach((listener) => listener(tasks.get(image.taskId)!));
        });
        const editor = host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')!;
        const button = host.querySelector(".commerce-output-card footer button");
        expect(button).not.toBeNull();
        const quoteCount = (quotes.quoteModel as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
        for (const text of ["继", "继续", "继续生成"])
            await act(async () => {
                Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, text);
                editor.dispatchEvent(new Event("input", { bubbles: true }));
            });
        expect((quotes.quoteModel as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(quoteCount);
        expect(host.querySelector(".commerce-output-card footer button")).toBe(button);
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "继续生成九张详情页，最后一张介绍产品");
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const next = sessions.peekEcommerceWorkspace(scope)?.draft;
        expect(next).toMatchObject({ imageType: "set", count: 5, instruction: "继续生成九张详情页，最后一张介绍产品" });
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".ecs-submit")!.click();
        });
        expect(document.querySelector(".commerce-confirm-grid")?.textContent).toContain("详情图");
        expect(document.querySelector(".commerce-confirm-grid")?.textContent).toContain("9 张");
        await act(async () => {
            Array.from(document.querySelectorAll<HTMLButtonElement>(".commerce-confirm-footer button"))
                .find((el) => el.textContent?.replace(/\s/g, "") === "取消")!
                .click();
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ imageType: "set", count: 5 });
        expect(next?.references).toEqual(draft.references);
        expect(host.querySelectorAll(".commerce-output-card")).toHaveLength(5);
        expect(paidSubmissions).toHaveLength(0);
    });
    test("已完成图片的后台风格推荐不占用发送状态，新商品与旧作品隔离", async () => {
        draft.instruction = "生成详情页";
        const image = {
            id: "completed-image",
            taskId: "completed-task",
            imageType: "single",
            platform: draft.platform,
            language: draft.language,
            goal: "主视觉",
            theme: "商品",
            composition: "居中",
            mainVisual: "耳机",
            verifiedClaims: "",
            copy: "日常聆听",
            lighting: "柔光",
            fidelity: "保持真实外观",
            prompt: "保持商品外观",
            negativePrompt: "黑边",
            imageModel: draft.imageModel,
            ratio: draft.ratio,
            resolution: draft.resolution,
        };
        const saved = project({ ...draft, directionsTaskId: "followup-task" });
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "耳机", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "街头画报", images: [image] });
        projects.set(saved.id, saved);
        tasks.set(image.taskId, { ...runningTask(image.taskId), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: "completed-asset" }], resultJson: JSON.stringify({ images: [{ dataUrl: "/completed.png" }] }) });
        tasks.set("followup-task", runningTask("followup-task"));
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            observers.get(image.taskId)?.forEach((listener) => listener(tasks.get(image.taskId)!));
        });
        const send = () => host.querySelector<HTMLButtonElement>(".ecs-submit")!;
        expect(send().getAttribute("aria-busy")).toBe("false");
        expect(send().querySelector(".commerce-planning-spin")).toBeNull();
        expect(host.querySelector<HTMLInputElement>('[aria-label="添加商品参考图"]')?.disabled).toBe(false);
        const exporting = spyOn(exportApi, "downloadEcommerceImage")
            .mockResolvedValue({ blob: new Blob(["image-test"], { type: "image/png" }), fileName: "耳机.png" })
            .mockRejectedValueOnce(new Error("下载连接暂时中断"));
        const exportButton = () => host.querySelector<HTMLButtonElement>('[aria-label^="导出图片"]')!;
        await act(async () => exportButton().click());
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("下载连接暂时中断");
        await act(async () => exportButton().click());
        const download = host.querySelector<HTMLAnchorElement>('a[download="耳机.png"]');
        expect(download?.href.startsWith("blob:")).toBe(true);
        expect(download?.textContent).toContain("下载已打包文件");
        expect(host.querySelector('[role="alert"]')).toBeNull();
        expect(exporting).toHaveBeenCalledTimes(2);
        const editor = host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "换一款商品继续生成");
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(send().disabled).toBe(false);
        await act(async () => {
            send().click();
        });
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith("确认并"));
        expect(confirm).toBeDefined();
        await act(async () => {
            confirm!.click();
        });
        expect(paidSubmissions).toHaveLength(1);
        const submission = paidSubmissions[0] as { projectId: string; metadata: { stage: string; ecommerceDraft: EcommerceDraft } };
        expect(submission.projectId).toBe(saved.id);
        expect(submission.metadata.stage).toBe("creative-directions");
        expect(submission.metadata.ecommerceDraft.directionsTaskId).toBeUndefined();
        expect(JSON.parse(projects.get(saved.id)!.planJson).previousImages[0].taskId).toBe(image.taskId);
        expect(tasks.get("followup-task")?.status).toBe("running");
    });

    test("打开和刷新已完成项目只恢复结果，不提交付费任务也不新建项目", async () => {
        draft = { ...draft, instruction: "生成详情页", creativeDirectionId: "chosen", creativeRecommendationId: "rec-done" };
        const images = Array.from({ length: 9 }, (_, index) => ({
            id: `done-${index}`,
            taskId: `done-task-${index}`,
            imageType: "detail",
            platform: draft.platform,
            language: draft.language,
            goal: "详情",
            theme: `第 ${index + 1} 屏`,
            composition: "构图",
            mainVisual: "商品",
            verifiedClaims: "",
            copy: "",
            lighting: "柔光",
            fidelity: "保持真实外观",
            prompt: `第 ${index + 1} 屏提示词`,
            negativePrompt: "",
            imageModel: draft.imageModel,
            ratio: draft.ratio,
            resolution: draft.resolution,
        }));
        const saved = project(draft);
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "方向", images });
        projects.set(saved.id, saved);
        for (const image of images)
            tasks.set(image.taskId, { ...runningTask(image.taskId), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: `asset-${image.id}` }], resultJson: JSON.stringify({ images: [{ dataUrl: `/${image.id}.png` }] }) });
        const post = spyOn(http, "post").mockImplementation((async (path: string) => {
            throw new Error(`unexpected POST ${path}`);
        }) as typeof http.post);
        const imageTasks = spyOn(workbenchApi, "createWorkbenchTask").mockImplementation(async () => {
            throw new Error("unexpected image task");
        });
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            for (const image of images) observers.get(image.taskId)?.forEach((listener) => listener(tasks.get(image.taskId)!));
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await refresh();
        await act(async () => {
            for (const image of images) observers.get(image.taskId)?.forEach((listener) => listener(tasks.get(image.taskId)!));
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(paidSubmissions).toHaveLength(0);
        expect(imageTasks).not.toHaveBeenCalled();
        // 旧服务端没有轮次接口：页面只尝试幂等转换，失败后留在整包兼容模式，依然不建项目、不提交付费任务。
        const attempted = post.mock.calls.map(([path]) => String(path)).filter((path) => path !== "/resources/access");
        expect(attempted.every((path) => path.endsWith("/rounds-convert"))).toBe(true);
        expect(projects.size).toBe(1);
        expect(route).toContain(saved.id);
        expect(projects.get(saved.id)?.planJson).toBe(saved.planJson);
        expect(Array.from(host.querySelectorAll("button")).some((button) => button.textContent?.includes("推荐下一组视觉方向"))).toBe(true);
    });

    test("对比后采用已保存的候选版本，按新顺序编排详情页，刷新后不重复生成", async () => {
        draft = { ...draft, imageType: "detail", count: 2 };
        const saved = project(draft);
        const first = planImage("a", "original");
        first.versions = ["original", "candidate"].map((taskId) => ({ ...first, id: taskId, taskId, copy: taskId === "candidate" ? "新版配文" : "原版配文" }));
        const images = [first, planImage("b", "second")];
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "自然光", images });
        projects.set(saved.id, saved);
        for (const id of ["original", "candidate", "second"])
            tasks.set(id, {
                ...runningTask(id),
                status: "succeeded",
                outputs: [{ outputIndex: 0, materializedAssetId: "asset-" + id }],
                resultJson: JSON.stringify({ images: [{ storageKey: resourceApi.resourceStorageKey("image-" + id), dataUrl: "/" + id + ".png" }] }),
            });
        const generate = spyOn(workbenchApi, "createWorkbenchTask").mockImplementation(async () => {
            throw new Error("操作不应生成图片");
        });
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            for (const [id, task] of tasks) observers.get(id)?.forEach((listener) => listener(task));
        });
        const clickButton = async (label: string, container: ParentNode = document) => {
            const button = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.replace(/\s/g, "").startsWith(label));
            expect(button).toBeDefined();
            expect(button!.disabled).toBe(false);
            await act(async () => button!.click());
        };
        const checkbox = () => host.querySelector<HTMLInputElement>('[aria-label="选择第 1 张图片用于交付"]')!;
        await act(async () => checkbox().click());
        expect(checkbox().checked).toBe(true);
        await clickButton("对比版本");
        await clickButton("采用此版本");
        expect(checkbox().checked).toBe(true);
        expect(host.querySelector('[aria-label="交付商品作品"]')?.textContent).toContain("导出已选 1 张");
        expect(JSON.parse(projects.get(saved.id)!.planJson).images[0]).toMatchObject({ id: "a", taskId: "candidate", copy: "新版配文" });
        await clickButton("只看已选");
        expect(host.querySelectorAll(".commerce-output-gallery [data-ecommerce-image-id]")).toHaveLength(1);
        await clickButton("查看全部作品");
        await clickButton("清空选择");
        await clickButton("整套预览");
        const preview = document.querySelector('[aria-label="整套商品预览"]')!;
        expect(preview.querySelectorAll("[data-delivery-page]")).toHaveLength(2);
        await act(async () => preview.querySelector<HTMLButtonElement>('[aria-label="下移第 1 张"]')!.click());
        expect(preview.querySelector(".ecs-delivery-row")?.textContent).toContain("版本 1");
        expect(preview.querySelectorAll(".ecs-delivery-row")[1]?.textContent).toContain("版本 2");
        await act(async () => preview.querySelector<HTMLButtonElement>('[aria-label="从交付中移除第 1 张"]')!.click());
        expect(preview.querySelectorAll(".ecs-delivery-row")).toHaveLength(1);
        expect(JSON.parse(projects.get(saved.id)!.planJson).images.map((image: { id: string }) => image.id)).toEqual(["a", "b"]);
        await act(async () => preview.closest(".ant-modal")!.querySelector<HTMLButtonElement>(".ant-modal-close")!.click());
        await clickButton("连续预览详情页");
        const controls = document.querySelector('[aria-label="当前屏编辑"]')!;
        await clickButton("下移", controls);
        expect(controls.querySelector('[role="alert"]')?.textContent).toBeUndefined();
        expect(JSON.parse(projects.get(saved.id)!.planJson).images.map((image: { id: string }) => image.id)).toEqual(["b", "a"]);
        expect(host.querySelector<HTMLInputElement>('[aria-label="选择第 2 张图片用于交付"]')?.checked).toBe(true);
        await refresh();
        expect(sessions.peekEcommerceWorkspace(scope)?.plan?.images.map((image) => image.taskId)).toEqual(["second", "candidate"]);
        expect(generate).not.toHaveBeenCalled();
        await act(async () => {
            for (const [id, task] of tasks) observers.get(id)?.forEach((listener) => listener(task));
        });
        await clickButton("全选当前结果");
        await clickButton("批量修改");
        const editor = document.querySelector('[aria-label="批量修改画面"]')!;
        const request = editor.querySelector<HTMLTextAreaElement>('textarea[aria-label="统一修改要求"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(request, "统一换成米色背景");
            request.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(generate).not.toHaveBeenCalled();
        spyOn(configStore, "resolveModelChannel").mockReturnValue({ id: "test" } as ReturnType<typeof configStore.resolveModelChannel>);
        let sequence = 0;
        generate.mockImplementation(async () => runningTask("batch-edit-" + ++sequence));
        await clickButton("生成修改版本", editor);
        expect(generate.mock.calls.length, editor.textContent || "").toBe(2);
        // 交付清单保留了候选图，追加全选后它仍排在前面。详情页另有自己的屏序。
        expect(generate.mock.calls.map(([request]) => request.references?.[0]?.resourceId)).toEqual(["image-candidate", "image-second"]);
        const output = JSON.parse(projects.get(saved.id)!.planJson) as EcommercePlan;
        expect(output.images.map((image) => image.taskId)).toEqual(["second", "candidate"]);
        expect(output.images.map((image) => image.versions?.at(-1)?.taskId)).toEqual(["batch-edit-2", "batch-edit-1"]);
    });

    test.each([
        [0, false],
        [0, true],
        [4, false],
    ] as const)("9 屏详情页，已提交 %i 张，采用样稿 %j，试做和续交均需确认且不会重交", async (initial, adopt) => {
        draft = { ...draft, count: 9, imageType: "detail", noText: true, instruction: "生成详情页", creativeDirectionId: "chosen", creativeRecommendationId: "rec-partial" };
        if (adopt) draft.references.push({ resourceId: "product-side", role: "detail", name: "商品侧面" });
        const images = Array.from({ length: 9 }, (_, index) => ({
            id: `part-${index}`,
            ...(index < initial ? { taskId: `part-task-${index}` } : {}),
            imageType: "detail",
            platform: draft.platform,
            language: draft.language,
            goal: "详情",
            theme: `第 ${index + 1} 屏`,
            composition: "构图",
            mainVisual: "商品",
            verifiedClaims: "",
            copy: "",
            lighting: "柔光",
            fidelity: "保持真实外观",
            prompt: `第 ${index + 1} 屏提示词`,
            negativePrompt: "",
            imageModel: draft.imageModel,
            ratio: draft.ratio,
            resolution: draft.resolution,
        }));
        const saved = project(draft);
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "方向", images });
        projects.set(saved.id, saved);
        for (const image of images)
            if (image.taskId)
                tasks.set(image.taskId, { ...runningTask(image.taskId), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: `asset-${image.id}` }], resultJson: JSON.stringify({ images: [{ dataUrl: `/${image.id}.png` }] }) });
        const imageTasks = spyOn(workbenchApi, "createWorkbenchTask").mockImplementation(async () => {
            throw new Error("unexpected image task");
        });
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            for (const image of images) if (image.taskId) observers.get(image.taskId)?.forEach((listener) => listener(tasks.get(image.taskId!)!));
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await refresh();
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(paidSubmissions).toHaveLength(0);
        if (initial === 0) {
            expect(host.querySelector(".ecs-shell")?.getAttribute("data-view")).toBe("plan");
            if (adopt) {
                await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="调整第 3 张参考素材"]')!.click());
                await act(async () => document.querySelector<HTMLInputElement>('[aria-label="参考素材 2 · 商品侧面"]')!.click());
                await act(async () => document.querySelector<HTMLButtonElement>(".ecs-ref-picker-footer .ant-btn-primary")!.click());
                expect(sessions.peekEcommerceWorkspace(scope)?.plan?.images[2].productReferenceIds).toEqual(["owned-product"]);
                expect(sessions.peekEcommerceWorkspace(scope)?.plan?.images[1].productReferenceIds).toBeUndefined();
            }
            const trialButton = host.querySelectorAll<HTMLButtonElement>(".ecs-trial")[2];
            await act(async () => trialButton.click());
            expect(imageTasks).not.toHaveBeenCalled();
            const confirmTrial = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === "确认试做")!;
            expect(confirmTrial().disabled).toBe(false);
            spyOn(configStore, "resolveModelChannel").mockReturnValue({ id: "test" } as ReturnType<typeof configStore.resolveModelChannel>);
            imageTasks.mockImplementation(async () => runningTask("trial-third"));
            await act(async () => confirmTrial().click());
            expect(imageTasks).toHaveBeenCalledTimes(1);
            expect(sessions.peekEcommerceWorkspace(scope)?.plan?.images[2].taskId).toBe("trial-third");
            expect(host.querySelector(".ecs-shell")?.getAttribute("data-view")).toBe("works");
            const done = {
                ...runningTask("trial-third"),
                status: "succeeded" as const,
                outputs: [{ outputIndex: 0, materializedAssetId: "asset-trial" }],
                resultJson: JSON.stringify({ images: [{ dataUrl: "/trial.png", storageKey: resourceApi.resourceStorageKey("trial-resource") }] }),
            };
            await act(async () => {
                tasks.set(done.id, done);
                observers.get(done.id)?.forEach((listener) => listener(done));
            });
            if (adopt) {
                await press("采用样稿，核对余图");
                expect(sessions.peekEcommerceWorkspace(scope)?.plan?.sample?.taskId).toBe("trial-third");
            } else await press("继续制作剩余 8 张");
            expect(host.querySelector(".ecs-shell")?.getAttribute("data-view")).toBe("plan");
            expect(host.querySelector(".ecs-order")?.textContent).toContain("继续生成剩余 8 张");
            expect(host.querySelector(".ecs-order")?.textContent).toContain("约 8 积分");
            expect(host.querySelector('[aria-label="生成第 3 张"]')).toBeNull();
            expect(imageTasks).toHaveBeenCalledTimes(1);
            let nextIndex = 0;
            imageTasks.mockImplementation(async () => {
                const task = { ...done, id: `rest-${++nextIndex}` };
                tasks.set(task.id, task);
                return task;
            });
            await act(async () => host.querySelector<HTMLButtonElement>(".ecs-order button")!.click());
            expect(imageTasks).toHaveBeenCalledTimes(9);
            for (const [input] of imageTasks.mock.calls.slice(1)) {
                expect(input.ecommerceSampleTaskId).toBe(adopt ? "trial-third" : undefined);
                expect(input.references?.some((ref) => ref.resourceId === "trial-resource")).toBe(adopt);
            }
            const ids = sessions.peekEcommerceWorkspace(scope)?.plan?.images.map((image) => image.taskId);
            expect(ids).toEqual(["rest-1", "rest-2", "trial-third", "rest-3", "rest-4", "rest-5", "rest-6", "rest-7", "rest-8"]);
            expect(host.querySelector(".ecs-order")).toBeNull();
            await act(async () => host.querySelector<HTMLButtonElement>(".ecs-followup button")!.click());
            const changeScene = async (label: string) =>
                act(async () =>
                    Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-scene"))
                        .find((el) => el.textContent?.includes(label))!
                        .click(),
                );
            await changeScene("白底图");
            expect(host.querySelector(".ecs-mode [aria-checked=true]")?.textContent).toContain("精准出图");
            await changeScene("产品套图");
            expect(host.querySelector(".ecs-mode [aria-checked=true]")?.textContent).toContain("智能创作");
            expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ imageType: "set", count: 8, references: draft.references });
            expect(imageTasks).toHaveBeenCalledTimes(9);
            expect(paidSubmissions).toHaveLength(0);
            return;
        }
        expect(imageTasks).not.toHaveBeenCalled();
        expect(projects.size).toBe(1);
        expect(Array.from(host.querySelectorAll("button")).some((button) => button.textContent?.includes("继续生成剩余 5 张图片"))).toBe(true);
        const picks = host.querySelectorAll<HTMLInputElement>(".ecs-pick-plan input");
        expect(picks.length).toBe(5);
        expect(host.querySelectorAll(".commerce-output-card-check input")).toHaveLength(4);
        await act(async () => {
            for (const pick of picks) pick.click();
        });
        const orderButton = host.querySelector<HTMLButtonElement>(".ecs-order button")!;
        expect(orderButton.disabled).toBe(true);
        await act(async () => {
            picks[0].click();
        });
        expect(orderButton.textContent).toContain("生成已选 1 张");
        expect(host.querySelector(".ecs-order")!.textContent).toContain("约 1 积分");
        // 报价在点击之后改变时，不能按旧授权创建图片任务。
        spyOn(quotes, "quoteModel").mockResolvedValue({ quote: { amountMicrocredits: 2_000_000 } } as Awaited<ReturnType<typeof quotes.quoteModel>>);
        await act(async () => {
            orderButton.click();
        });
        expect(imageTasks).not.toHaveBeenCalled();
        expect(host.querySelector(".ecs-order")!.textContent).toContain("约 2 积分");
        expect(host.textContent).toContain("尚未提交图片任务");
        spyOn(configStore, "resolveModelChannel").mockReturnValue({ id: "test" } as ReturnType<typeof configStore.resolveModelChannel>);
        imageTasks.mockImplementation(async () => runningTask("partial-approved"));
        await act(async () => {
            orderButton.click();
        });
        expect(imageTasks).toHaveBeenCalledTimes(1);
        expect(sessions.peekEcommerceWorkspace(scope)?.plan?.images[4]?.taskId).toBe("partial-approved");
    });
    test("已选方向策划失败后输入框保持清空仍能确认重试", async () => {
        draft = { ...draft, references: [], instruction: "为蓝色耳机生成详情页", creativeDirectionId: "dark-style", creativeRecommendationId: "dark-rec" };
        const saved = project(draft);
        projects.set(saved.id, saved);
        spyOn(http, "post").mockImplementation((async (path: string) => {
            if (path === "/ecommerce/creative-directions/dark-rec/select") return { recommendationId: "dark-rec", directionId: "dark-style", status: "selected", planningContext: { knowledgeContext: [] } };
            throw new Error(`unexpected POST ${path}`);
        }) as typeof http.post);
        await render(`/ecommerce?project=${saved.id}`);
        await press("按已选方向重新策划");
        expect(paidSubmissions).toHaveLength(1);
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')?.value).toBe("");
        const taskId = sessions.peekEcommerceWorkspace(scope)!.draft.planningTaskId!;
        await act(async () => {
            const failed = { ...tasks.get(taskId)!, status: "failed" as const, error: "上游暂时不可用" };
            tasks.set(taskId, failed);
            observers.get(taskId)?.forEach((listener) => listener(failed));
        });
        expect(host.textContent).toContain("上游暂时不可用");
        await press("按已选方向重新策划");
        expect(paidSubmissions).toHaveLength(2);
        const retry = paidSubmissions[1] as { metadata: { stage: string; ecommerceDraft: EcommerceDraft } };
        expect(retry.metadata.stage).toBe("planning");
        expect(retry.metadata.ecommerceDraft.creativeDirectionId).toBe("dark-style");
        expect(retry.metadata.ecommerceDraft.instruction).toBe(draft.instruction);
    });

    test("已有商品主图可直接策划，图片与资料均为空时禁用发送", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        expect(host.querySelector<HTMLButtonElement>(".ecs-submit")!.disabled).toBe(false);
        await press("示例");
        expect(host.querySelector<HTMLButtonElement>(".ecs-submit")!.disabled).toBe(false);
        const editor = host.querySelector<HTMLTextAreaElement>(".flylep-composer textarea") || host.querySelector<HTMLTextAreaElement>("textarea");
        expect(editor).not.toBeNull();
        const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!;
        await act(async () => {
            setValue.call(editor, "   ");
            editor!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(host.querySelector<HTMLButtonElement>(".ecs-submit")!.disabled).toBe(false);
        await press("新建项目");
        expect(host.querySelector<HTMLButtonElement>(".ecs-submit")!.disabled).toBe(true);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ imageType: "single", count: 1 });
        expect(paidSubmissions).toHaveLength(0);
    });

    test("返回项目时分析失败会恢复真实错误，旧参数结果不会覆盖新需求", async () => {
        const source = { ...draft, instruction: "原始需求" };
        const saved = project({ ...source, directionsTaskId: "failed-directions" });
        projects.set(saved.id, saved);
        tasks.set("failed-directions", { ...runningTask("failed-directions"), status: "failed", error: "模型服务响应超时，请稍后重试" });
        await render(`/ecommerce?project=${saved.id}`);
        expect(host.textContent).toContain("模型服务响应超时");
        expect(host.querySelector(".ecs-submit")?.getAttribute("aria-busy")).toBe("false");
        await act(async () => {
            navigate("/other");
        });
        const changed = { ...source, instruction: "新需求", directionsTaskId: "stale-directions" };
        const next = { ...saved, revision: 2, draftJson: JSON.stringify(changed) };
        projects.set(next.id, next);
        tasks.set("stale-directions", {
            ...runningTask("stale-directions"),
            status: "succeeded",
            inputJson: JSON.stringify({ metadata: { ecommerceDraft: source } }),
            resultJson: JSON.stringify({ text: JSON.stringify({ recommendationId: "old", directions: Array.from({ length: 4 }, () => ({ id: "old", name: "不该显示的旧风格", summary: "旧结果", tags: [] })) }) }),
        });
        await act(async () => {
            navigate(`/ecommerce?project=${saved.id}`);
        });
        expect(host.textContent).toContain("参数已修改");
        expect(host.textContent).not.toContain("不该显示的旧风格");
        expect(paidSubmissions).toHaveLength(0);
    });

    test("生成前展示服务端报价确认，取消不会创建付费任务", async () => {
        draft = { ...draft, references: [], instruction: "为测试商品设计白底图" };
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".ecs-submit")!.click();
        });
        expect(document.body.textContent).toContain("确认生成配置");
        expect(document.body.textContent).toContain("预估消耗");
        expect(paidSubmissions).toHaveLength(0);
        const cancel = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.replace(/\s/g, "") === "取消");
        expect(cancel).toBeDefined();
        await act(async () => {
            cancel!.click();
        });
        expect(paidSubmissions).toHaveLength(0);
    });
    test("提交失败时保留输入内容供用户重试", async () => {
        draft = { ...draft, instruction: "保留这次商品需求" };
        spyOn(taskApi, "createGenerationTask").mockRejectedValueOnce(new Error("提交失败"));
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".ecs-submit")!.click();
        });
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith("确认并"));
        await act(async () => {
            confirm!.click();
        });
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')?.value).toBe("保留这次商品需求");
    });
    test.each(["review", "generate"])("方向选择本身不扣费，确认 %s 后按授权范围执行策划或出图", async (intent) => {
        draft = { ...draft, references: [], noText: true, instruction: "为蓝色耳机创作" };
        const post = spyOn(http, "post").mockImplementation((async (path: string) => {
            if (path === "/ecommerce/projects") {
                const value = project(emptyEcommerceDraft());
                projects.set(value.id, value);
                return structuredClone(value);
            }
            if (path === "/ecommerce/creative-directions/rec-test/select") return { recommendationId: "rec-test", directionId: "direction-1", status: "selected", planningContext: { knowledgeContext: [{ content: "不可虚构性能数据" }] } };
            throw new Error(`unexpected POST ${path}`);
        }) as typeof http.post);
        spyOn(configStore, "resolveModelChannel").mockReturnValue({ id: "test" } as ReturnType<typeof configStore.resolveModelChannel>);
        const images = spyOn(workbenchApi, "createWorkbenchTask").mockImplementation(async () => runningTask("generated-image"));
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".ecs-submit")!.click();
        });
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((entry) => entry.textContent?.trim().startsWith("确认并"));
        expect(confirm).toBeDefined();
        await act(async () => {
            confirm!.click();
        });
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')?.value).toBe("");
        expect(paidSubmissions).toHaveLength(1);
        const directionTaskId = sessions.peekEcommerceWorkspace(scope)!.draft.directionsTaskId!;
        const directionTask = { ...tasks.get(directionTaskId)!, inputJson: JSON.stringify({ metadata: (paidSubmissions[0] as { metadata: unknown }).metadata }) };
        const directionResult = {
            recommendationId: "rec-test",
            directions: Array.from({ length: 4 }, (_, index) => ({ id: `direction-${index}`, name: `方向 ${index}`, summary: "检索到的视觉策略", tags: ["商品保真"] })),
            evidence: [],
            retrievalStatus: "ready",
            productCategory: "耳机",
        };
        await act(async () => {
            const completed = { ...directionTask, status: "succeeded" as const, resultJson: JSON.stringify({ text: JSON.stringify(directionResult) }) };
            tasks.set(directionTaskId, completed);
            observers.get(directionTaskId)?.forEach((listener) => listener(completed));
        });
        expect(host.querySelectorAll(".ecs-stage .flylep-direction-card")).toHaveLength(4);
        await act(async () => {
            host.querySelector<HTMLButtonElement>('[aria-label="编辑第 2 个风格"]')!.click();
        });
        const nameEditor = host.querySelector<HTMLInputElement>('[aria-label="第 2 个风格名称"]')!;
        const editor = host.querySelector<HTMLTextAreaElement>('[aria-label="第 2 个风格描述"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(nameEditor, "极简方向");
            nameEditor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "保留蓝色耳机真实外观");
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            Array.from(host.querySelectorAll<HTMLButtonElement>(".commerce-direction-edit-actions button"))
                .find((button) => button.textContent?.includes("保存"))!
                .click();
        });
        const cards = host.querySelectorAll<HTMLButtonElement>(".ecs-stage .flylep-direction-card");
        expect(cards).toHaveLength(4);
        expect(cards[1].textContent).toContain("极简方向");
        await act(async () => {
            cards[1].click();
        });
        expect(paidSubmissions).toHaveLength(1);
        expect(images).not.toHaveBeenCalled();
        const chooseDirection = host.querySelector<HTMLButtonElement>(intent === "review" ? ".commerce-direction-confirm" : ".commerce-direction-generate")!;
        expect(chooseDirection.disabled).toBe(false);
        await act(async () => {
            chooseDirection.click();
        });
        expect(post.mock.calls.filter(([path]) => path.endsWith("/select"))).toHaveLength(1);
        expect(host.querySelector(".commerce-direction-choice")?.textContent).toContain("极简方向");
        expect(errors).toEqual([]);
        expect(paidSubmissions).toHaveLength(2);
        const submission = paidSubmissions[1] as { prompt: string; metadata: { stage: string; ecommerceDraft: EcommerceDraft } };
        expect(submission.metadata.stage).toBe("planning");
        expect(submission.prompt).toContain("不可虚构性能数据");
        expect(submission.prompt).toContain("保留蓝色耳机真实外观");
        expect(submission.metadata.ecommerceDraft.instruction).toBe(draft.instruction);
        expect(submission.metadata.ecommerceDraft.creativeDirectionId).toBe("direction-1");
        const plan = {
            productSummary: "蓝色耳机",
            confirmedFacts: [],
            uncertainFacts: [],
            qualityChecks: [],
            visualStrategy: "按已选方向展示商品",
            images: [
                {
                    id: "planned-image",
                    imageType: "main",
                    platform: draft.platform,
                    language: draft.language,
                    goal: "展示商品",
                    theme: "商品主视觉",
                    composition: "商品居中",
                    mainVisual: "蓝色耳机",
                    verifiedClaims: "",
                    copy: "",
                    lighting: "柔光",
                    fidelity: "保持结构",
                    prompt: "真实蓝色耳机居中展示，保持商品真实外观",
                    negativePrompt: "虚构功能",
                    imageModel: draft.imageModel,
                    ratio: draft.ratio,
                    resolution: draft.resolution,
                },
            ],
        };
        const id = sessions.peekEcommerceWorkspace(scope)!.draft.planningTaskId!;
        await act(async () => {
            const done = { ...tasks.get(id)!, status: "succeeded" as const, resultJson: JSON.stringify({ text: JSON.stringify(plan) }), inputJson: JSON.stringify({ metadata: submission.metadata }) };
            tasks.set(id, done);
            observers.get(id)?.forEach((listener) => listener(done));
        });
        expect(errors).toEqual([]);
        if (intent === "review") {
            expect(images).not.toHaveBeenCalled();
            expect(host.querySelector(".ecs-shell")?.getAttribute("data-view")).toBe("plan");
            expect(host.querySelector(".ecs-order")?.textContent).toContain("按方案生成");
            return;
        }
        if (!images.mock.calls.length) throw new Error(host.querySelector(".commerce-assistant-status")?.textContent || JSON.stringify([...observers.keys()]));
        expect(images).toHaveBeenCalledTimes(1);
        expect(host.querySelector('.commerce-output-card[data-status="working"]')).not.toBeNull();
        const finishedImage = { ...runningTask("generated-image"), status: "succeeded" as const, resultJson: JSON.stringify({ images: [{ dataUrl: "/finished-image.png" }] }), outputs: [{ outputIndex: 0, materializedAssetId: "finished-asset" }] };
        await act(async () => {
            tasks.set(finishedImage.id, finishedImage);
            observers.get(finishedImage.id)?.forEach((listener) => listener(finishedImage));
        });
        expect(host.querySelector(".commerce-output-card img")).not.toBeNull();
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".commerce-output-card-media")!.click();
        });
        expect(document.querySelector(".commerce-output-preview")).not.toBeNull();
        // Finishing a set never starts another paid analysis without a click.
        expect(paidSubmissions).toHaveLength(2);
        expect(host.querySelector(".commerce-direction-message.is-followup")).toBeNull();
        expect(planningProgress()).toBeNull();
        expect(host.querySelector('.commerce-output-card[data-status="done"]')).not.toBeNull();
        expect(paidSubmissions).toHaveLength(2);
        expect(images).toHaveBeenCalledTimes(1);
        expect(sessions.peekEcommerceWorkspace(scope)?.plan?.images[0]?.taskId).toBe("generated-image");
    });
    test("平台图标与语言旗帜可选中并保留用户张数，不触发生图", async () => {
        draft = { ...draft, count: 4 };
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await press("淘宝 · 简体中文");
        const dialog = document.querySelector<HTMLElement>('[aria-label="电商平台与语言"]')!;
        const amazon = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".commerce-market-grid button")).find((entry) => entry.textContent === "Amazon")!;
        expect(amazon.querySelector("img")?.getAttribute("src")).toBe("/commerce/platforms/amazon.svg");
        await act(async () => amazon.click());
        expect(amazon.getAttribute("aria-pressed")).toBe("true");
        await act(async () => dialog.querySelector<HTMLButtonElement>(".commerce-language-trigger")!.click());
        const russian = Array.from(dialog.querySelectorAll<HTMLButtonElement>("[role=option]")).find((entry) => entry.textContent === "俄语")!;
        expect(russian.querySelector("img")?.getAttribute("src")).toBe("/commerce/flags/ru.svg");
        await act(async () => russian.click());
        expect(dialog.querySelector(".commerce-language-trigger")?.textContent).toContain("俄语");
        expect(dialog.querySelector("[role=listbox]")).toBeNull();
        await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭参数"]')!.click());
        expect(document.querySelector('[aria-label="电商平台与语言"]')).toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ platform: "amazon", language: "ru", count: 4 });
        expect(paidSubmissions).toHaveLength(0);
    });
    test("创作场景区分视频灰度项，主副图和张数步进更新真实草稿", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        // 未开放商品视频时不放永远点不了的按钮。
        expect(host.querySelector(".ecs-kind-switch")?.textContent).not.toContain("商品视频");
        const mainSecondary = Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-scene")).find((button) => button.textContent?.includes("主副图"))!;
        await act(async () => {
            mainSecondary.click();
        });
        expect(mainSecondary.getAttribute("aria-pressed")).toBe("true");
        expect(host.querySelector(".ecs-project-line")?.textContent).toContain("主副图");
        expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ imageType: "set", count: 2, typeOptions: { distribution: "主图 1 张、副图 1 张" } });
        const count = await openImageCount();
        await act(async () => {
            count.querySelector<HTMLButtonElement>('[aria-label="增加一张"]')!.click();
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.count).toBe(3);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.typeOptions?.distribution).toBe("");
        expect(count.querySelector("output")?.textContent).toBe("3 张");
        expect(paidSubmissions).toHaveLength(0);
    });
    test("图片工具沿用商品主图，作品范围可切换，历史图片可以接到本商品视频首帧", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, imageWorkbenchEnabled: true, ecommerceVideoEnabled: true, videoWorkbenchEnabled: false } });
        const directory = spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        const history = spyOn(workbenchApi, "listWorkbenchTasks").mockImplementation(async (kind, _limit, _active, _signal, id) =>
            kind === "image" && !id ? [{ ...runningTask("past-image"), type: "canvas_image", status: "succeeded", resultJson: JSON.stringify({ images: [{ resourceId: "old-output" }] }) }] : [],
        );
        spyOn(workbenchApi, "resolveWorkbenchResourceURL").mockImplementation(async (id) => `https://media.example/${id}.png`);
        const submit = spyOn(workbenchApi, "createWorkbenchTask").mockImplementation(async () => runningTask("unexpected"));
        const profile = capabilities.defaultModelCapabilityConfig();
        profile.image!.references.maxImages = 1;
        profile.video!.references.maxImages = 1;
        spyOn(capabilities, "modelCapabilityConfigFor").mockReturnValue(profile);
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await press("图片工具");
        const image = '.wb-shell[data-kind="image"]';
        for (let attempt = 0; attempt < 40 && !host.querySelector(`${image} .wb-ref img`); attempt++)
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 25));
            });
        const id = [...projects.keys()][0];
        expect(id).toBeTruthy();
        expect(directory.mock.calls.at(-1)?.[0]).toBe("image");
        expect(directory.mock.calls.at(-1)?.[3]).toBe(id);
        expect(host.querySelector(`${image} .wb-ref img`)?.getAttribute("src")).toContain("owned-product");
        expect(host.querySelector(`${image} .wb-product-actions`)?.textContent).not.toContain("首帧");
        await press("作品");
        expect(history.mock.calls.at(-1)?.[4]).toBe(id);
        await press("全部历史");
        expect(history.mock.calls.at(-1)?.[4]).toBeUndefined();
        const makeVideo = host.querySelector<HTMLButtonElement>(`${image} button[aria-label="做成视频"]`);
        expect(makeVideo).not.toBeNull();
        await act(async () => {
            makeVideo!.click();
        });
        const video = '.wb-shell[data-kind="video"]';
        expect(host.querySelector(`${video} .wb-ref img`)?.getAttribute("src")).toContain("old-output");
        expect(host.querySelector(`${video} .wb-ref-role`)?.textContent).toContain("首帧");
        expect(directory.mock.calls.at(-1)?.[3]).toBe(id);
        expect(projects.size).toBe(1);
        expect(submit).not.toHaveBeenCalled();
    });
    test("旧图片链接优先带入指定参考图，切换商品后仅用新商品的主图提交", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, imageWorkbenchEnabled: true } });
        config = {
            ...configStore.defaultConfig,
            model: "test::image",
            imageModel: "test::image",
            channels: [
                configStore.createModelChannel({ id: "test", scope: "system", baseUrl: "/api", apiKey: "fixture-only", models: ["image"], modelCosts: [{ model: "image", capability: "image", billingMode: "fixed_request", unitPriceMicrocredits: 0 }] }),
            ],
        };
        const submit = spyOn(workbenchApi, "createWorkbenchTask").mockImplementation(async () => ({ ...runningTask("image-batch"), type: "canvas_image" }));
        spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        spyOn(workbenchApi, "resolveWorkbenchResourceURL").mockImplementation(async (id) => `https://media.example/${id}.png`);
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render("/ecommerce?mode=image-tools&ref=specified-image");
        expect(route).toMatch(/^\/ecommerce\?project=/);
        expect(host.querySelector(".wb-ref img")?.getAttribute("src")).toContain("specified-image");
        const other = project({ ...draft, references: [{ role: "primary", resourceId: "other-product" }] });
        projects.set(other.id, other);
        await act(async () => {
            await navigate(`/ecommerce?project=${other.id}`);
        });
        expect(host.querySelector(".wb-page")).toBeNull();
        await press("图片工具");
        expect(host.querySelector(".wb-ref img")?.getAttribute("src")).toContain("other-product");
        expect(submit).not.toHaveBeenCalled();
        const editor = host.querySelector<HTMLElement>('.wb-composer [role="textbox"]')!;
        await act(async () => {
            editor.textContent = "白底产品照";
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".wb-submit")!.click();
        });
        expect(submit.mock.calls, JSON.stringify({ errors, footer: host.querySelector(".wb-footer")?.textContent })).toHaveLength(1);
        expect(submit.mock.calls[0][0]).toMatchObject({ kind: "image", ecommerceProjectId: other.id, prompt: "白底产品照", references: [{ resourceId: "other-product", kind: "image", role: "reference" }] });
        expect(host.querySelector(".wb-shell")?.getAttribute("data-works")).toBe("true");
    });
    test("影视创作关闭时商品视频在电商页内打开，往返保留两侧编辑状态", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, ecommerceVideoEnabled: true, videoWorkbenchEnabled: false } });
        const directory = spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        const imagePanel = host.querySelector(".ecommerce-page");
        await press("商品视频");
        for (let attempt = 0; attempt < 40 && !host.querySelector(".wb-page"); attempt++)
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 25));
            });
        const videoPanel = host.querySelector<HTMLElement>(".wb-page");
        expect(videoPanel, JSON.stringify({ route, errors, text: host.textContent?.slice(-700) })).not.toBeNull();
        expect(route).toMatch(/^\/ecommerce\?project=/);
        expect(route).not.toContain("toolbox");
        expect(projects.size).toBe(1);
        const projectId = [...projects.keys()][0];
        expect(directory.mock.calls.at(-1)?.[3]).toBe(projectId);
        const textarea = videoPanel!.querySelector<HTMLTextAreaElement>("textarea")!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "商品视频草稿");
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            [...host.querySelectorAll<HTMLButtonElement>(".ecs-video-studio .ecs-kind-switch button")].find((button) => button.textContent?.trim() === "商品图片")!.click();
        });
        expect(host.querySelector(".ecommerce-page")).toBe(imagePanel);
        expect(imagePanel!.closest("[hidden]")).toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.productName).toBe(draft.productName);
        await press("商品视频");
        expect(host.querySelector(".wb-page")).toBe(videoPanel);
        expect(textarea.value).toBe("商品视频草稿");
        expect(projects.size).toBe(1);
        expect(paidSubmissions).toHaveLength(0);
    });
    test("商品视频首次保存失败保持图片草稿，重试不会创建第二个项目", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, ecommerceVideoEnabled: true } });
        spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        failedSaves = 1;
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await press("商品视频");
        expect(host.querySelector(".wb-page")).toBeNull();
        expect(host.querySelector(".ecommerce-page")!.closest("[hidden]")).toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.productName).toBe(draft.productName);
        expect(projects.size).toBe(1);
        await press("商品视频");
        for (let attempt = 0; attempt < 40 && !host.querySelector(".wb-page"); attempt++)
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 25));
            });
        expect(host.querySelector(".wb-page"), JSON.stringify({ route, errors, text: host.textContent?.slice(-700) })).not.toBeNull();
        expect(projects.size).toBe(1);
        expect(paidSubmissions).toHaveLength(0);
    });
    test("商品作品反复做视频只替换首帧，失败保留原图且不超出模型单图限制", async () => {
        useUserStore.setState({ features: { ...useUserStore.getState().features, ecommerceVideoEnabled: true } });
        spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        const profile = capabilities.defaultModelCapabilityConfig();
        profile.image!.references.maxImages = 24;
        profile.video!.references.maxImages = 1;
        spyOn(capabilities, "modelCapabilityConfigFor").mockReturnValue(profile);
        let failReference = false;
        spyOn(workbenchApi, "resolveWorkbenchResourceURL").mockImplementation(async (id) => (failReference ? undefined : `https://media.example/${id}.png`));
        const saved = project(draft);
        const images = [planImage("a", "task-a"), planImage("b", "task-b")];
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], images });
        projects.set(saved.id, saved);
        for (const image of images) {
            tasks.set(image.taskId!, {
                ...runningTask(image.taskId!),
                status: "succeeded",
                outputs: [{ outputIndex: 0, materializedAssetId: `asset-${image.id}` }],
                resultJson: JSON.stringify({ images: [{ dataUrl: `/${image.id}.png`, storageKey: resourceApi.resourceStorageKey(`frame-${image.id}`) }] }),
            });
        }
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            for (const image of images) observers.get(image.taskId!)?.forEach((listener) => listener(tasks.get(image.taskId!)!));
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        const openFromCard = async (index: number) => {
            const card = host.querySelectorAll(".commerce-output-card")[index];
            const button = [...card.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === "做成视频");
            expect(button).toBeDefined();
            await act(async () => {
                button!.click();
                await new Promise((resolve) => setTimeout(resolve, 30));
            });
            for (let attempt = 0; attempt < 40 && !host.querySelector(".wb-ref img"); attempt++)
                await act(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 25));
                });
        };
        const back = async () => {
            const button = [...host.querySelectorAll<HTMLButtonElement>(".ecs-video-studio .ecs-kind-switch button")].find((entry) => entry.textContent?.trim() === "商品图片")!;
            await act(async () => button.click());
        };
        await openFromCard(0);
        expect(host.querySelector(".wb-ref img")?.getAttribute("src")).toContain("frame-a");
        await back();
        await openFromCard(1);
        expect(host.querySelectorAll(".wb-ref")).toHaveLength(1);
        expect(host.querySelector(".wb-ref img")?.getAttribute("src")).toContain("frame-b");
        expect(host.querySelector(".wb-ref-role")?.textContent).toContain("首帧");
        await back();
        failReference = true;
        await openFromCard(0);
        expect(host.querySelectorAll(".wb-ref")).toHaveLength(1);
        expect(host.querySelector(".wb-ref img")?.getAttribute("src")).toContain("frame-b");
        expect(errors).toContain("商品图暂时无法读取，原首帧已保留");
        expect(route).toBe(`/ecommerce?project=${saved.id}`);
        expect(paidSubmissions).toHaveLength(0);
    });
    test("场景短语写入描述并可再次点击移除，不触发生图", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft: { ...draft, instruction: "" }, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        const chip = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-phrase-chips .ecs-chip")).find((button) => button.textContent === "柔和棚拍光");
        await act(async () => {
            Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-phrase-tabs button"))
                .find((button) => button.textContent === "光线")!
                .click();
        });
        await act(async () => {
            chip()!.click();
        });
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')!.value).toBe("柔和棚拍光");
        expect(chip()!.getAttribute("aria-pressed")).toBe("true");
        await act(async () => {
            chip()!.click();
        });
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="电商创作输入"]')!.value).toBe("");
        expect(paidSubmissions).toHaveLength(0);
    });
    test("电商 Agent 分析模型由后台固定：页面不展示选择，提交使用后台识图与策划模型", async () => {
        const choices = ["test::vision", "test::admin-vision", "test::admin-planner"];
        spyOn(configStore, "selectableModelsByCapability").mockImplementation((_, capability) => (capability === "text" ? choices : ["test::image"]));
        // 后台按渠道模型行 ID 保存阶段模型；前台按目录里的同一行 ID 找回可选模型，不借道报价路由。
        config = {
            ...configStore.defaultConfig,
            channels: [
                configStore.createModelChannel({
                    id: "test",
                    name: "",
                    scope: "system",
                    models: ["vision", "admin-vision", "admin-planner"],
                    modelCosts: ["vision", "admin-vision", "admin-planner"].map((model) => ({
                        model,
                        capability: "text" as const,
                        billingMode: "fixed_request" as const,
                        unitPriceMicrocredits: 1000,
                        channelModelId: model === "admin-vision" ? "vision" : model === "admin-planner" ? "planner" : "plain",
                        channelId: "test",
                        modelKey: model,
                    })),
                }),
            ],
        };
        spyOn(http, "get").mockImplementation((async (path: string) => {
            if (path === "/ecommerce/agent-setting") return { logicalModelId: "", channelModelId: "planner", channelId: "test", modelKey: "admin-planner", vision: { channelModelId: "vision", channelId: "test", modelKey: "admin-vision" } };
            if (path.startsWith("/ecommerce/projects")) return { projects: [] };
            throw new Error(`unexpected GET ${path}`);
        }) as typeof http.get);
        // A draft saved while users could still pick a model keeps that value
        // until the next submission, which is stamped with the administrator's model.
        draft = { ...draft, agentModel: "test::vision", references: [], instruction: "生成商品风格" };
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        expect(host.querySelector('[aria-label="选择电商 Agent 大模型"]')).toBeNull();
        expect(host.querySelector(".ecs-composer")!.textContent).not.toContain("电商 Agent");
        localStorage.removeItem(`ecommerce-confirm-skip:${scope}`);
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".ecs-submit")!.click();
        });
        expect(errors).toEqual([]);
        const grid = document.querySelector(".commerce-confirm-grid")!.textContent;
        for (const hidden of ["电商 Agent", "商品识图", "视觉策划"]) expect(grid).not.toContain(hidden);
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith("确认并"));
        expect(confirm).toBeDefined();
        await act(async () => {
            confirm!.click();
        });
        expect(errors).toEqual([]);
        expect(paidSubmissions).toHaveLength(1);
        const submitted = paidSubmissions[0] as { config: { model: string }; metadata: { stage: string; ecommerceDraft: EcommerceDraft } };
        expect(submitted.metadata.stage).toBe("creative-directions");
        expect(submitted.config.model).toBe("test::admin-vision");
        expect(submitted.metadata.ecommerceDraft.agentModel).toBe("test::admin-planner");
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.agentModel).toBe("test::admin-planner");
    });
    test("按已选方向重新策划时，收费策划任务使用后台策划模型而不是草稿里的旧模型", async () => {
        const choices = ["test::vision", "test::admin-vision", "test::admin-planner"];
        spyOn(configStore, "selectableModelsByCapability").mockImplementation((_, capability) => (capability === "text" ? choices : ["test::image"]));
        // 后台按渠道模型行 ID 保存阶段模型；前台按目录里的同一行 ID 找回可选模型，不借道报价路由。
        config = {
            ...configStore.defaultConfig,
            channels: [
                configStore.createModelChannel({
                    id: "test",
                    name: "",
                    scope: "system",
                    models: ["vision", "admin-vision", "admin-planner"],
                    modelCosts: ["vision", "admin-vision", "admin-planner"].map((model) => ({
                        model,
                        capability: "text" as const,
                        billingMode: "fixed_request" as const,
                        unitPriceMicrocredits: 1000,
                        channelModelId: model === "admin-vision" ? "vision" : model === "admin-planner" ? "planner" : "plain",
                        channelId: "test",
                        modelKey: model,
                    })),
                }),
            ],
        };
        spyOn(http, "get").mockImplementation((async (path: string) => {
            if (path === "/ecommerce/agent-setting") return { logicalModelId: "", channelModelId: "planner", channelId: "test", modelKey: "admin-planner", vision: { channelModelId: "vision", channelId: "test", modelKey: "admin-vision" } };
            if (path.startsWith("/ecommerce/projects")) return { projects: [] };
            throw new Error(`unexpected GET ${path}`);
        }) as typeof http.get);
        spyOn(http, "post").mockImplementation((async (path: string) => {
            if (path === "/ecommerce/projects") {
                const value = project(emptyEcommerceDraft());
                projects.set(value.id, value);
                return structuredClone(value);
            }
            if (path === "/ecommerce/creative-directions/rec-1/select") return { recommendationId: "rec-1", directionId: "direction-1", planningContext: { imageCount: 1 } };
            throw new Error(`unexpected POST ${path}`);
        }) as typeof http.post);
        draft = { ...draft, agentModel: "test::vision", creativeRecommendationId: "rec-1", creativeDirectionId: "direction-1", instruction: "按已选方向策划" };
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        localStorage.removeItem(`ecommerce-confirm-skip:${scope}`);
        await press("按已选方向重新策划");
        expect(errors).toEqual([]);
        expect(paidSubmissions).toHaveLength(1);
        const submitted = paidSubmissions[0] as { config: { model: string }; metadata: { stage: string; ecommerceDraft: EcommerceDraft } };
        expect(submitted.metadata.stage).toBe("planning");
        expect(submitted.config.model).toBe("test::admin-planner");
        expect(submitted.metadata.ecommerceDraft.agentModel).toBe("test::admin-planner");
    });
    test("详情图默认九张，手动张数在保存与页面恢复后保留", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        const detail = Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-scene")).find((button) => button.textContent?.includes("详情图"))!;
        await act(async () => {
            detail.click();
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ imageType: "detail", count: 9 });
        const count = await openImageCount();
        expect(count.querySelector("output")?.textContent).toBe("9 张");
        for (let step = 0; step < 3; step++)
            await act(async () => {
                count.querySelector<HTMLButtonElement>('[aria-label="减少一张"]')!.click();
            });
        expect(count.querySelector("output")?.textContent).toBe("6 张");
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.count).toBe(6);
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft).toMatchObject({ imageType: "detail", count: 6 });
        expect(paidSubmissions).toHaveLength(0);
    });
    test("整块输入区可点击编辑，示例有预览，多张商品图横向列出", async () => {
        draft = {
            ...draft,
            references: [
                { resourceId: "product-a", role: "primary", name: "主图" },
                { resourceId: "product-b", role: "detail", name: "细节" },
            ],
        };
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        const promptBox = host.querySelector<HTMLElement>(".ecs-prompt")!;
        await act(async () => {
            promptBox.click();
        });
        expect(document.activeElement).toBe(host.querySelector('textarea[aria-label="电商创作输入"]'));
        expect(host.querySelector(".commerce-example-preview img")?.getAttribute("src")).toBe("/commerce/examples/diffuser-white-v1.png");
        const row = host.querySelector(".ecs-product-slot .commerce-reference-list")!;
        const actions = row.firstElementChild!;
        expect(actions.querySelector('.commerce-reference-add input[aria-label="添加商品参考图"]')).not.toBeNull();
        expect(actions.querySelector('button[aria-label="从素材库选择商品图"]')).not.toBeNull();
        expect(row.querySelectorAll(".commerce-reference-item")).toHaveLength(2);
        const toggle = () => row.querySelector<HTMLInputElement>('[aria-label="本轮使用第 2 张商品素材"]')!;
        await act(async () => toggle().click());
        expect(toggle().checked).toBe(false);
        expect(row.querySelectorAll(".commerce-reference-item")).toHaveLength(2);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references.map((ref) => ref.resourceId)).toEqual(["product-a"]);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.reserveReferences?.map((ref) => ref.resourceId)).toEqual(["product-b"]);
        await act(async () => toggle().click());
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references.map((ref) => ref.resourceId)).toEqual(["product-a", "product-b"]);
        const first = () => row.querySelector<HTMLInputElement>('[aria-label="本轮使用第 1 张商品素材"]')!;
        await act(async () => first().click());
        expect(first().checked).toBe(false);
        expect(toggle().checked).toBe(true);
        await act(async () => first().click());
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references.map((ref) => ref.resourceId)).toEqual(["product-a", "product-b"]);
        expect(paidSubmissions).toHaveLength(0);
    });
    test.each(["product", "style"] as const)("%s 模式需要 21 张参考时，只有可逐张调整的商品模式允许先看方案", async (mode) => {
        draft =
            mode === "product"
                ? { ...draft, references: [...draft.references, ...Array.from({ length: 20 }, (_, index) => ({ resourceId: `product-detail-${index}`, role: "detail" as const }))] }
                : { ...draft, referenceMode: "style", layoutReferences: Array.from({ length: 20 }, (_, index) => ({ resourceId: `style-${index}`, role: "style" as const })) };
        const mediaPreparation = spyOn(referenceMedia, "prepareCommerceReferenceViews").mockImplementation(async (source) => ({ draft: source, views: [] }));
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await press("开始策划");
        if (mode === "product") {
            expect(paidSubmissions).toHaveLength(1);
            expect(paidSubmissions[0]).toMatchObject({ metadata: { stage: "planning" } });
            return;
        }
        expect(errors.some((message) => message.includes("平台单次生图最多接收 20 张") && message.includes("21 张"))).toBe(true);
        expect(mediaPreparation).not.toHaveBeenCalled();
        expect(paidSubmissions).toHaveLength(0);
        expect(projects.size).toBe(0);
    });

    test("逐屏模式可保存 24 张素材，并按商品图加单屏裁片的实际需求提交策划", async () => {
        draft = { ...draft, referenceMode: "detail", imageType: "detail", layoutReferences: Array.from({ length: 23 }, (_, index) => ({ resourceId: `long-${index}`, role: "style" as const })) };
        spyOn(referenceMedia, "prepareCommerceReferenceViews").mockImplementation(async (source) => ({ draft: source, views: [] }));
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await press("开始策划");
        expect(paidSubmissions).toHaveLength(1);
        const input = paidSubmissions[0] as { referenceImages: unknown[]; metadata: { ecommerceDraft: EcommerceDraft } };
        expect(input.referenceImages).toHaveLength(24);
        expect(input.metadata.ecommerceDraft.layoutReferences).toHaveLength(23);
        expect(input.metadata.ecommerceDraft.references).toHaveLength(1);
    });

    test.each([
        ["style", "参考风格与排版", "style"],
        ["detail", "长图详情页逐屏参考", "style"],
    ] as const)("%s 上传卡的图片角色和来源进入保存及后端策划快照", async (mode, label, role) => {
        const upload = spyOn(resourceApi, "uploadResourceFile").mockResolvedValue(uploadedImage(`uploaded-${mode}`));
        spyOn(referenceMedia, "prepareCommerceReferenceViews").mockImplementation(async (source, _maximum, assertCurrent) => {
            assertCurrent?.();
            return { draft: source, views: [] };
        });
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await selectOption("参考方式", label);
        await uploadModeFile(`${mode}.png`);
        expect(upload).toHaveBeenCalledTimes(1);
        expect(paidSubmissions).toHaveLength(0);
        expect(projects.size).toBe(0);
        await press("保存草稿");
        const stored = JSON.parse([...projects.values()][0].draftJson) as EcommerceDraft;
        expect(stored.references).toEqual(draft.references);
        expect(stored.layoutReferences).toEqual([{ resourceId: `uploaded-${mode}`, role, name: `${mode}.png`, width: 800, height: 800 }]);
        expect(stored.referenceMode || "product").toBe(mode);
        if (mode === "detail") expect(stored.imageType).toBe("detail");
        await press("开始策划");
        expect(paidSubmissions).toHaveLength(1);
        const submission = paidSubmissions[0] as { prompt: string; referenceImages: Array<{ id: string }>; metadata: { ecommerceDraft: EcommerceDraft } };
        expect(submission.metadata.ecommerceDraft.references).toEqual(stored.references);
        expect(submission.metadata.ecommerceDraft.layoutReferences).toEqual(stored.layoutReferences);
        expect(submission.referenceImages.map((reference) => reference.id)).toEqual(["owned-product", `uploaded-${mode}`]);
        expect(submission.prompt).toContain(`"referenceMode":"${mode}"`);
    });

    test("追加借鉴图保留已有来源、商品与Logo且不删除服务器资源", async () => {
        draft = { ...draft, referenceMode: "style", layoutReferences: [{ resourceId: "old-style", role: "style", name: "旧参考.png" }], references: [...draft.references, { resourceId: "brand-logo", role: "logo", name: "品牌.png" }] };
        spyOn(resourceApi, "uploadResourceFile").mockResolvedValue(uploadedImage("new-style"));
        const deletion = spyOn(http, "delete").mockResolvedValue(undefined);
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await uploadModeFile();
        await press("保存草稿");
        const stored = JSON.parse([...projects.values()][0].draftJson) as EcommerceDraft;
        expect(stored.layoutReferences?.map((ref) => ref.resourceId)).toEqual(["old-style", "new-style"]);
        expect(stored.references.map((reference) => [reference.resourceId, reference.role])).toEqual([
            ["owned-product", "primary"],
            ["brand-logo", "logo"],
        ]);
        expect(deletion).not.toHaveBeenCalled();
        expect(paidSubmissions).toHaveLength(0);
    });

    test("上传失败保留原参考图和绑定，不保存半成品或触发分析", async () => {
        draft = { ...draft, referenceMode: "detail", imageType: "detail", layoutReferences: [{ resourceId: "original-long", role: "style", name: "原详情长图.png" }] };
        spyOn(resourceApi, "uploadResourceFile").mockRejectedValue(new Error("图片上传失败"));
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await uploadModeFile();
        expect(host.querySelector('[aria-label="参考方式设置"] [role="alert"]')?.textContent).toContain("图片上传失败");
        expect(projects.size).toBe(0);
        await press("保存草稿");
        const stored = JSON.parse([...projects.values()][0].draftJson) as EcommerceDraft;
        expect(stored.references).toEqual(draft.references);
        expect(stored.layoutReferences).toEqual(draft.layoutReferences);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("一次选择两张借鉴图按顺序追加，独立移除后保存并跨页恢复", async () => {
        draft = { ...draft, referenceMode: "style" };
        let uploads = 0;
        spyOn(resourceApi, "uploadResourceFile").mockImplementation(async () => uploadedImage(`batch-${++uploads}`));
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        const input = host.querySelector<HTMLInputElement>('[aria-label="参考方式设置"] input[type="file"]')!;
        expect(input.multiple).toBe(true);
        Object.defineProperty(input, "files", { configurable: true, value: ["一.png", "二.png"].map((name) => new File(["test-image"], name, { type: "image/png" })) });
        await act(async () => {
            input.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(uploads).toBe(2);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references).toEqual(draft.references);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.layoutReferences?.map((ref) => ref.resourceId)).toEqual(["batch-1", "batch-2"]);
        expect(host.querySelector('[aria-label="参考方式设置"]')?.textContent).not.toContain("也可从已上传图片中选择");
        await act(async () => {
            host.querySelector<HTMLButtonElement>('[aria-label="移除一.png"]')!.click();
        });
        await press("保存草稿");
        const id = [...projects.keys()][0];
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate(`/ecommerce?project=${id}`);
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references).toEqual(draft.references);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.layoutReferences?.map((ref) => ref.resourceId)).toEqual(["batch-2"]);
        expect(host.querySelector('[aria-label="已上传借鉴图片"]')?.textContent).toContain("二.png");
        expect(paidSubmissions).toHaveLength(0);
    });

    test.each(["追加", "移除"] as const)("逐屏结果%s借鉴来源后保存，旧图与任务保留在同一项目", async (change) => {
        draft = {
            ...draft,
            referenceMode: "detail",
            imageType: "detail",
            count: 2,
            layoutReferences: [
                { resourceId: "first-layout", role: "style", name: "参考一.png" },
                { resourceId: "second-layout", role: "style", name: "参考二.png" },
            ],
        };
        const originalPlan: EcommercePlan = {
            productSummary: "自己的蓝色商品",
            confirmedFacts: [],
            uncertainFacts: [],
            qualityChecks: [],
            visualStrategy: "按参考图逐屏展示真实商品",
            referenceSummary: "两张借鉴图各包含一屏",
            inputSignature: commerceInputSignature(draft),
            images: draft.layoutReferences!.map((source, index) => ({
                id: `screen-${index + 1}`,
                imageType: "detail",
                platform: draft.platform,
                language: draft.language,
                goal: "展示商品",
                theme: "蓝色日常",
                composition: "上文下图",
                mainVisual: "真实商品",
                verifiedClaims: "",
                copy: "看见日常里的蓝色",
                lighting: "自然光",
                fidelity: "保留真实商品",
                prompt: "按该屏图文位置展示自己的商品",
                negativePrompt: "不替换商品",
                imageModel: draft.imageModel,
                ratio: draft.ratio,
                resolution: draft.resolution,
                taskId: `existing-image-${index + 1}`,
                referenceScreen: { sourceResourceId: source.resourceId, screenIndex: index + 1, top: 0, bottom: 1, content: "商品展示", layout: "上文下图", visual: "浅蓝背景", resourceId: `existing-crop-${index + 1}` },
            })),
        };
        const original = { ...project(draft), planJson: JSON.stringify(originalPlan), status: "completed" };
        const snapshot = structuredClone(original);
        projects.set(original.id, original);
        spyOn(resourceApi, "uploadResourceFile").mockResolvedValue(uploadedImage("third-layout"));
        await render(`/ecommerce?project=${original.id}`);
        if (change === "追加") await uploadModeFile("参考三.png");
        else
            await act(async () => {
                host.querySelector<HTMLButtonElement>('[aria-label="已上传借鉴图片"] li button')!.click();
            });
        expect(host.textContent).toContain("配置已更新");
        const expectedIds = change === "追加" ? ["first-layout", "second-layout", "third-layout"] : ["second-layout"];
        await press("保存草稿");
        expect(projects.get(original.id)?.revision).toBeGreaterThan(snapshot.revision);
        expect(projects.size).toBe(1);
        const fresh = projects.get(original.id)!;
        const savedDraft = JSON.parse(fresh.draftJson) as EcommerceDraft;
        expect(savedDraft.layoutReferences!.map((source) => source.resourceId)).toEqual(expectedIds);
        expect(savedDraft.references).toEqual(draft.references);
        expect(savedDraft.planningTaskId).toBeUndefined();
        expect(JSON.parse(fresh.planJson).images).toEqual([]);
        expect(JSON.parse(fresh.planJson).previousImages.map((image: EcommercePlan["images"][number]) => image.taskId)).toEqual(originalPlan.images.map((image) => image.taskId));
        expect(route).toBe(`/ecommerce?project=${fresh.id}`);
        expect(sessions.peekEcommerceWorkspace(scope)?.plan?.previousImages).toHaveLength(originalPlan.images.length);
        expect(host.textContent).toContain("原有图片保留在当前画布");
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate(`/ecommerce?project=${fresh.id}`);
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.layoutReferences!.map((source) => source.resourceId)).toEqual(expectedIds);
        expect(sessions.peekEcommerceWorkspace(scope)?.plan?.previousImages).toHaveLength(originalPlan.images.length);
        await act(async () => {
            navigate(`/ecommerce?project=${original.id}`);
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.plan?.previousImages?.map((image) => image.taskId)).toEqual(originalPlan.images.map((image) => image.taskId));
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.layoutReferences!.map((source) => source.resourceId)).toEqual(expectedIds);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("上传期间保存草稿被禁用，完成后保存包含本次新增图片", async () => {
        draft = { ...draft, referenceMode: "style" };
        let finishUpload!: (resource: RemoteResource) => void;
        spyOn(resourceApi, "uploadResourceFile").mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishUpload = resolve;
                }),
        );
        const original = project(draft);
        projects.set(original.id, original);
        await render(`/ecommerce?project=${original.id}`);
        await uploadModeFile();
        const save = Array.from(host.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === "保存草稿")!;
        expect(save.disabled).toBe(true);
        await act(async () => {
            save.click();
        });
        expect(projects.get(original.id)?.revision).toBe(1);
        await act(async () => {
            finishUpload(uploadedImage("new-layout"));
        });
        await press("保存草稿");
        expect(JSON.parse(projects.get(original.id)!.draftJson).layoutReferences.map((reference: { resourceId: string }) => reference.resourceId)).toEqual(["new-layout"]);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("上传尚未结束时切换项目，旧上传结果不写入任何项目", async () => {
        draft = { ...draft, referenceMode: "style" };
        let finishUpload!: (resource: RemoteResource) => void;
        spyOn(resourceApi, "uploadResourceFile").mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishUpload = resolve;
                }),
        );
        const original = project(draft);
        const otherDraft = { ...draft, productName: "另一个项目", references: [{ resourceId: "other-product", role: "primary" as const }] };
        const other = project(otherDraft);
        projects.set(original.id, original);
        projects.set(other.id, other);
        await render(`/ecommerce?project=${original.id}`);
        await uploadModeFile();
        expect(finishUpload).toBeDefined();
        await act(async () => {
            navigate(`/ecommerce?project=${other.id}`);
        });
        expect(productInput()?.value).toBe(otherDraft.productName);
        await act(async () => {
            finishUpload(uploadedImage("late-original-upload"));
        });
        await press("保存草稿");
        expect(JSON.parse(projects.get(original.id)!.draftJson).references).toEqual(draft.references);
        expect(JSON.parse(projects.get(other.id)!.draftJson).references).toEqual(otherDraft.references);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.references).toEqual(otherDraft.references);
        expect(route).toBe(`/ecommerce?project=${other.id}`);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("上传尚未结束时切换账号，旧账号资源不进入新账号草稿或保存请求", async () => {
        draft = { ...draft, referenceMode: "style" };
        let finishUpload!: (resource: RemoteResource) => void;
        spyOn(resourceApi, "uploadResourceFile").mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishUpload = resolve;
                }),
        );
        const original = project(draft);
        projects.set(original.id, original);
        await render(`/ecommerce?project=${original.id}`);
        await uploadModeFile();
        expect(finishUpload).toBeDefined();
        const nextScope = crypto.randomUUID();
        additionalScopes.push(nextScope);
        const otherDraft = { ...draft, productName: "新账号商品", references: [{ resourceId: "new-account-product", role: "primary" as const }] };
        const other = project(otherDraft);
        projects.set(other.id, other);
        await act(async () => {
            setActiveUserScope(nextScope);
            useUserStore.setState({ user: { id: nextScope, username: "other", displayName: "另一账号", role: "user", status: "active" } });
            navigate(`/ecommerce?project=${other.id}`);
        });
        expect(productInput()?.value).toBe(otherDraft.productName);
        await act(async () => {
            finishUpload(uploadedImage("old-account-upload", scope));
        });
        await press("保存草稿");
        expect(JSON.parse(projects.get(original.id)!.draftJson).references).toEqual(draft.references);
        expect(JSON.parse(projects.get(other.id)!.draftJson).references).toEqual(otherDraft.references);
        expect(sessions.peekEcommerceWorkspace(nextScope)?.draft.references).toEqual(otherDraft.references);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("图片复刻先保留原稿，断线只恢复原任务，采用后才保存对应的方案", async () => {
        const saved = project(draft);
        const original = { productSummary: "原商品说明", visualStrategy: "原手改方案", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], images: [{ ...planImage("old", ""), imageType: "main" }], inputSignature: commerceInputSignature(draft) };
        saved.planJson = JSON.stringify(original);
        projects.set(saved.id, saved);
        spyOn(referenceMedia, "prepareCommerceReferenceViews").mockImplementation(async (source) => ({ draft: source, views: [] }));
        spyOn(resourceApi, "uploadResourceFile").mockResolvedValue(uploadedImage("my-layout"));
        const result = { ...original, referenceSummary: "案例是左文右图", visualStrategy: "采用留白", images: [{ ...planImage("new", ""), imageType: "single", copy: "蓝色测试商品", layoutReferenceId: "forged" }] };
        const wait = spyOn(taskApi, "waitForGenerationTask")
            .mockRejectedValueOnce(new Error("暂时断线"))
            .mockImplementation(async (id) => ({
                ...runningTask(id),
                projectId: saved.id,
                status: "succeeded",
                inputJson: JSON.stringify(paidSubmissions[0]),
                resultJson: JSON.stringify({ text: JSON.stringify(result) }),
            }));
        await render("/ecommerce?project=" + saved.id);
        expect(host.querySelector(".ecs-view-tabs")?.textContent).not.toContain("爆款复刻");
        await press("创作");
        expect(host.querySelector(".ecs-creation-method")?.textContent).toContain("使用模板");
        await press("参考案例");
        for (let n = 0; n < 40 && !host.querySelector(".ecs-remake"); n++)
            await act(async () => {
                await new Promise((r) => setTimeout(r, 25));
            });
        await uploadModeFile("案例.png", '.ecs-remake [aria-label="复刻参考图片"] input[type="file"]');
        expect(host.querySelector('.ecs-remake a[href^="/remake?"]')?.getAttribute("href")).toBe("/remake?kind=image&resourceId=my-layout");
        const submit = host.querySelector<HTMLButtonElement>(".ecs-remake-footer button")!;
        expect(submit.disabled, host.querySelector(".ecs-remake-footer")?.textContent || "").toBe(false);
        await act(async () => submit.click());
        expect(paidSubmissions).toHaveLength(1);
        expect(paidSubmissions[0]).toMatchObject({
            projectId: saved.id,
            metadata: { stage: "planning", ecommerceDraft: { cloneOptions: { kind: "single" }, references: [{ resourceId: "owned-product" }], layoutReferences: [{ resourceId: "my-layout" }] } },
        });
        await press("重新连接分析任务");
        expect(wait.mock.calls[1][0]).toBe(wait.mock.calls[0][0]);
        expect(host.querySelector(".ecs-remake-summary")?.textContent, host.querySelector(".ecs-remake-footer")?.textContent || "").toContain("案例是左文右图");
        expect(JSON.parse(projects.get(saved.id)!.planJson).visualStrategy).toBe("原手改方案");
        await press("采用并编辑图片方案");
        expect(saveBodies).toHaveLength(0);
        const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>(".ant-modal button")).find((button) => button.textContent?.includes("确认采用"));
        expect(confirm).toBeDefined();
        await act(async () => confirm!.click());
        expect(JSON.parse(projects.get(saved.id)!.planJson).images[0]).toMatchObject({ layoutReferenceId: "my-layout", id: "new" });
        expect(paidSubmissions).toHaveLength(1);
    });

    test("套图复刻从本轮移除第一张后保留第二张的参考，继续创作恢复普通模式", async () => {
        draft = {
            ...draft,
            imageType: "set",
            count: 2,
            referenceMode: "style",
            layoutReferenceId: "left",
            layoutReferences: ["left", "right"].map((resourceId) => ({ role: "style", resourceId })),
            cloneOptions: { kind: "set", focus: "layout", copyMode: "rewrite", ratioMode: "follow" },
        };
        const saved = project(draft);
        const images = ["left", "right"].map((key) => ({ ...planImage(key, "task-" + key), imageType: "scene", layoutReferenceId: key }));
        saved.planJson = JSON.stringify({ inputSignature: commerceInputSignature(draft), productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "自然光", referenceSummary: "两张案例", images });
        projects.set(saved.id, saved);
        for (const { taskId } of images) {
            tasks.set(taskId!, {
                ...runningTask(taskId!),
                status: "succeeded",
                outputs: [{ outputIndex: 0, materializedAssetId: "asset-" + taskId }],
                resultJson: JSON.stringify({ images: [{ storageKey: resourceApi.resourceStorageKey("image-" + taskId) }] }),
            });
        }
        await render("/ecommerce?project=" + saved.id);
        await act(async () => {
            for (const [id, task] of tasks) observers.get(id)?.forEach((listener) => listener(task));
        });
        await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="从本轮移除第 1 张"]')!.click());
        const updated = projects.get(saved.id)!;
        expect(JSON.parse(updated.draftJson)).toMatchObject({ count: 1, layoutReferenceId: "right", layoutReferences: [{ resourceId: "right" }] });
        expect(JSON.parse(updated.planJson).images.map((image: EcommercePlan["images"][number]) => image.layoutReferenceId)).toEqual(["right"]);
        await act(async () => host.querySelector<HTMLButtonElement>(".ecs-followup button")!.click());
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.cloneOptions).toBeUndefined();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.referenceMode).toBe("product");
        expect(paidSubmissions).toHaveLength(0);
    });

    test("视频复刻使用真实视频并单独传商品图，提交分析不创建视频生成任务", async () => {
        useUserStore.setState({ hydrated: true, features: { ...useUserStore.getState().features, ecommerceVideoEnabled: true } });
        spyOn(workbenchApi, "listWorkbenchTools").mockResolvedValue({ tools: [] });
        const profile = capabilities.modelCapabilityConfigFor(config, "test::vision");
        profile.text!.references.maxVideos = 1;
        const saved = project(draft);
        projects.set(saved.id, saved);
        const filmId = crypto.randomUUID().replaceAll("-", "");
        spyOn(resourceApi, "uploadResourceFile").mockResolvedValue({ ...uploadedImage(filmId), kind: "video", durationMs: 5200, width: 720, height: 1280, mimeType: "video/mp4" });
        spyOn(taskApi, "waitForGenerationTask").mockRejectedValue(new Error("等待回执"));
        await render("/ecommerce?project=" + saved.id);
        await press("商品视频");
        expect(host.querySelector(".ecs-video-studio .ecs-view-tabs")?.textContent).not.toContain("爆款复刻");
        expect(host.querySelector(".ecs-video-studio .ecs-creation-method")?.textContent).toContain("使用模板");
        const tab = Array.from(host.querySelectorAll<HTMLButtonElement>(".ecs-video-studio .ecs-creation-method button")).find((button) => button.textContent === "参考视频");
        await act(async () => tab!.click());
        for (let n = 0; n < 40 && !host.querySelector(".ecs-remake"); n++)
            await act(async () => {
                await new Promise((r) => setTimeout(r, 25));
            });
        const input = host.querySelector<HTMLInputElement>('.ecs-remake input[type="file"][accept="video/*"]')!;
        Object.defineProperty(input, "files", { configurable: true, value: [new File(["video"], "参考片.mp4", { type: "video/mp4" })] });
        await act(async () => {
            input.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(host.querySelector('.ecs-remake a[href^="/remake?"]')?.getAttribute("href")).toBe(`/remake?kind=video&resourceId=${filmId}`);
        const submit = host.querySelector<HTMLButtonElement>(".ecs-remake-footer button")!;
        expect(submit.disabled, host.querySelector(".ecs-remake-footer")?.textContent || "").toBe(false);
        const result: RemakeMediaAnalysis = {
            resourceId: filmId,
            durationMs: 5200,
            width: 720,
            height: 1280,
            fps: 25,
            hasAudio: true,
            silences: [],
            shots: [{ index: 1, startMs: 0, endMs: 5200, first: { resourceId: "first", timeMs: 0 }, middle: { resourceId: "middle", timeMs: 2600 }, last: { resourceId: "last", timeMs: 5160 } }],
            enhancement: { requestedMode: "professional", actualMode: "professional", status: "ready" },
        };
        const post = spyOn(http, "post").mockResolvedValueOnce({ id: "remake-media", status: "completed", result });
        await act(async () => submit.click());
        expect(post).toHaveBeenCalledWith("/remake/media", { resourceId: filmId, extractAudio: false, analysisMode: "professional" }, expect.anything());
        expect(paidSubmissions, host.querySelector(".ecs-remake-footer")?.textContent || "").toHaveLength(1);
        expect(paidSubmissions[0]).toMatchObject({
            projectId: saved.id,
            mode: "text",
            prompt: expect.stringContaining("首镜起点与各镜终点 0,5.2"),
            metadata: { stage: "video-script" },
            referenceImages: [{ id: "owned-product" }],
            referenceVideos: [{ id: filmId, storageKey: `resource:${filmId}`, durationMs: 5200 }],
        });
    });

    test("左侧逐屏模式保存并传图，跨页恢复实际屏数和参考摘要，文案与提示词可编辑保存", async () => {
        draft = { ...draft, count: 9, layoutReferences: [{ resourceId: "owned-layout", role: "style", name: "耳机详情长图.png" }] };
        const preparedInputs: EcommerceDraft[] = [];
        // Pixel cropping and resource ownership are covered by the media tests; keep the real page and payload assembly.
        spyOn(referenceMedia, "prepareCommerceReferenceViews").mockImplementation(async (source, maximum, assertCurrent) => {
            assertCurrent?.();
            preparedInputs.push(source);
            expect(maximum).toBe(24);
            return {
                draft: { ...source, layoutReferences: source.layoutReferences?.map((reference) => ({ ...reference, width: 790, height: 5100 })) },
                views: Array.from({ length: 3 }, (_, index) => ({ resourceId: `reading-window-${index + 1}`, sourceResourceId: "owned-layout", role: "style" as const, name: `长图阅读窗 ${index + 1}`, top: index / 3, bottom: (index + 1) / 3 })),
            };
        });
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await selectOption("参考方式", "长图详情页逐屏参考");
        await press("保存草稿");
        const savedId = [...projects.values()][0].id;
        const selectedDraft = JSON.parse(projects.get(savedId)!.draftJson) as EcommerceDraft;
        expect(selectedDraft.referenceMode).toBe("detail");
        expect(selectedDraft.layoutReferences?.[0].resourceId).toBe("owned-layout");
        expect(selectedDraft.imageType).toBe("detail");
        await press("开始策划");
        expect(preparedInputs).toHaveLength(1);
        expect(preparedInputs[0].layoutReferences?.[0].resourceId).toBe("owned-layout");
        const submission = paidSubmissions[0] as { prompt: string; referenceImages: Array<{ id: string; storageKey: string }>; metadata: { ecommerceDraft: EcommerceDraft } };
        expect(submission.metadata.ecommerceDraft.referenceMode).toBe("detail");
        expect(submission.metadata.ecommerceDraft.layoutReferences?.[0].resourceId).toBe("owned-layout");
        expect(submission.referenceImages.map((image) => image.id)).toEqual(["owned-product", "owned-layout", "reading-window-1", "reading-window-2", "reading-window-3"]);
        expect(submission.referenceImages.every((image) => image.storageKey.startsWith("resource:"))).toBe(true);
        expect(submission.prompt).toContain("长图局部阅读映射");
        expect(submission.prompt).toContain('"sourceResourceId":"owned-layout"');
        expect(submission.prompt).not.toContain("images 必须恰好 9 项");

        const plan: EcommercePlan = {
            productSummary: "参考图中的蓝色头戴式耳机",
            confirmedFacts: [],
            uncertainFacts: [],
            qualityChecks: ["逐屏核对主题与版式"],
            visualStrategy: "保留浅蓝背景与深色标题的清晰层级",
            referenceSummary: "识别为两屏：第一屏产品主视觉，第二屏桌边听歌情境。",
            images: Array.from({ length: 2 }, (_, index) => ({
                id: `screen-${index + 1}`,
                imageType: "detail",
                platform: draft.platform,
                language: draft.language,
                goal: index ? "桌边听歌情境" : "产品主视觉",
                theme: `日常音乐时刻 ${index + 1}`,
                performanceAngle: index ? "场景体验｜桌边听歌的日常感受，不承诺未核实音质参数" : "可见设计｜蓝色头戴外观与佩戴造型，以参考图为依据",
                informationComponent: index ? "场景注释｜场景旁排短说明，保留手机阅读留白" : "标题导语｜上方短标题与居中商品拉开间距",
                composition: "上方标题，产品居中",
                mainVisual: "蓝色头戴式耳机",
                verifiedClaims: "",
                copy: "把喜欢的旋律带进日常\n留一段桌边听歌时光",
                lighting: "窗边柔光",
                fidelity: "保留耳机外观",
                prompt: "浅蓝背景，按这一屏图文比例展示真实耳机",
                negativePrompt: "不虚构产品功能",
                imageModel: draft.imageModel,
                ratio: draft.ratio,
                resolution: draft.resolution,
                referenceScreen: {
                    sourceResourceId: "owned-layout",
                    screenIndex: index + 1,
                    top: index / 2,
                    bottom: (index + 1) / 2,
                    content: index ? "桌边场景" : "产品展示",
                    layout: "上方标题与居中产品",
                    visual: "浅蓝背景，柔和光线",
                    sourceCopy: "参考原文仅用于理解布局",
                },
            })),
        };
        const taskId = sessions.peekEcommerceWorkspace(scope)!.draft.planningTaskId!;
        await act(async () => {
            navigate("/other");
        });
        tasks.set(taskId, { ...tasks.get(taskId)!, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(plan) }), inputJson: JSON.stringify({ metadata: submission.metadata }) });
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        const restoredDraft = JSON.parse(projects.get(savedId)!.draftJson) as EcommerceDraft;
        const restoredPlan = JSON.parse(projects.get(savedId)!.planJson) as EcommercePlan;
        expect(restoredDraft.count).toBe(2);
        expect(restoredDraft.referenceMode).toBe("detail");
        expect(restoredDraft.layoutReferences?.[0].resourceId).toBe("owned-layout");
        expect(restoredPlan.images).toHaveLength(2);
        expect(restoredPlan.inputSignature).toBe(commerceInputSignature(restoredDraft));
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.count).toBe(2);
        expect(host.textContent).toContain("参考图分析");
        expect(host.textContent).toContain(plan.referenceSummary!);
        expect(host.querySelector('[aria-label="原长图第 2 屏识别"]')).not.toBeNull();
        expect(paidSubmissions).toHaveLength(1);

        const firstCard = host.querySelector(".ecommerce-plan-list section")!;
        const editors = ["画面描述", "成品文案"].map((label) => firstCard.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!);
        expect(editors).toHaveLength(2);
        expect(editors[0].readOnly).toBe(false);
        expect(editors[1].readOnly).toBe(false);
        const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!;
        await act(async () => {
            setValue.call(editors[0], "用户修改：耳机放在左侧，右侧保留标题");
            editors[0].dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            setValue.call(editors[1], "用户新标题\n属于自己的音乐时刻");
            editors[1].dispatchEvent(new Event("input", { bubbles: true }));
        });
        await press("保存草稿");
        const edited = JSON.parse(projects.get(savedId)!.planJson) as EcommercePlan;
        expect(edited.images[0].prompt).toBe("用户修改：耳机放在左侧，右侧保留标题");
        expect(edited.images[0].copy).toBe("用户新标题\n属于自己的音乐时刻");
        expect(edited.images[0].referenceScreen).toEqual(restoredPlan.images[0].referenceScreen);
        expect(edited.inputSignature).toBe(commerceInputSignature(restoredDraft));
        expect(paidSubmissions).toHaveLength(1);
    });

    test("六项文案视觉参数可选择、保存恢复，并进入后端分析提交", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await selectOption("图中文字", "丰富图文");
        await selectOption("文案风格", "生活场景");
        await selectOption("字体风格", "现代黑体");
        await selectOption("色彩节奏", "深浅交替");
        await selectOption("信息密度", "详解丰富");
        await selectOption("排版方向", "卖点模块");
        const expected = { textMode: "rich", copyTone: "lifestyle", fontStyle: "modern-sans", colorRhythm: "alternating", informationDensity: "detailed", layoutStyle: "feature-cards" };
        await press("保存草稿");
        expect(JSON.parse([...projects.values()][0].draftJson).creativeOptions).toEqual(expected);
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.creativeOptions).toEqual(expected);
        expect(host.querySelector('[aria-label="文案与视觉参数"]')?.textContent).toContain("深浅交替");
        await press("开始策划");
        const submission = paidSubmissions[0] as { prompt: string; metadata: { ecommerceDraft: EcommerceDraft } };
        expect(submission.metadata.ecommerceDraft.creativeOptions).toEqual(expected);
        expect(submission.prompt).toContain('"colorRhythm":"alternating"');
        expect(submission.prompt).toContain("字体风格 · 现代黑体");
    });

    test("纯图模式同步开关并保留其他创作参数，切回图文后恢复", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render();
        await selectOption("字体风格", "现代黑体");
        await selectOption("图中文字", "纯图无字");
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.noText).toBe(true);
        expect(host.querySelector('[aria-label="字体风格"]')?.closest(".ant-select")?.classList.contains("ant-select-disabled")).toBe(true);
        await selectOption("图中文字", "丰富图文");
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.noText).toBe(false);
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.creativeOptions?.fontStyle).toBe("modern-sans");
    });

    test("裸入口恢复进行中的项目；配置刷新和重入均不重复提交付费分析", async () => {
        const task = runningTask("existing-planning-task");
        tasks.set(task.id, task);
        const saved = project({ ...draft, planningTaskId: task.id });
        projects.set(saved.id, saved);
        sessions.setEcommerceActiveProject(scope, saved.id);
        await render();
        expect(productInput()?.value).toBe(draft.productName);
        expect(planningProgress()).not.toBeNull();
        expect(fetched).toEqual([saved.id]);
        expect(paidSubmissions).toHaveLength(0);
        config = { ...config };
        await refresh();
        expect(fetched).toEqual([saved.id]);
        await act(async () => {
            navigate("/other");
        });
        expect(host.textContent).toBe("其他页面");
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        expect(productInput()?.value).toBe(draft.productName);
        expect(planningProgress()).not.toBeNull();
        expect(paidSubmissions).toHaveLength(0);
    });

    test("分析提交中切走后不会被异步保存拉回，重入接续同一任务", async () => {
        const checkpoint = { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai" as const, autoGenerate: false };
        await sessions.writeEcommerceWorkspace(scope, checkpoint);
        delayTaskCreation = true;
        await render();
        await press("开始策划");
        expect(paidSubmissions).toHaveLength(1);
        expect(completeCreateTask).toBeDefined();
        await act(async () => {
            navigate("/other");
        });
        const task = runningTask("submitted-after-leaving");
        tasks.set(task.id, task);
        await act(async () => {
            completeCreateTask!(task);
        });
        expect(route).toBe("/other");
        expect(host.textContent).toBe("其他页面");
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        expect(productInput()?.value).toBe(draft.productName);
        expect(planningProgress()).not.toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.planningTaskId).toBe(task.id);
        expect(paidSubmissions).toHaveLength(1);
        expect(projects.size).toBe(1);
    });

    test("用户主动新建后保持空白项目，离开再回来不会恢复旧分析", async () => {
        const task = runningTask("old-planning-task");
        tasks.set(task.id, task);
        const saved = project({ ...draft, planningTaskId: task.id });
        projects.set(saved.id, saved);
        sessions.setEcommerceActiveProject(scope, saved.id);
        await render();
        await press("新建项目");
        expect(host.querySelector(".ecs-start")).not.toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.productName).toBe("");
        expect(planningProgress()).toBeNull();
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        expect(host.querySelector(".ecs-start")).not.toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.productName).toBe("");
        expect(planningProgress()).toBeNull();
        expect(paidSubmissions).toHaveLength(0);
        expect(fetched).toEqual([saved.id]);
    });

    test("提交请求尚未返回时重入，不能重复提交同一轮付费分析", async () => {
        await sessions.writeEcommerceWorkspace(scope, { sessionId: crypto.randomUUID(), draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        delayTaskCreation = true;
        await render();
        await press("开始策划");
        const finishOriginal = completeCreateTask!;
        await act(async () => {
            navigate("/other");
        });
        await act(async () => {
            navigate("/ecommerce?mode=quick");
        });
        await act(async () => {
            host.querySelector<HTMLButtonElement>(".ecommerce-plan-button")!.click();
        });
        const submissions = paidSubmissions.length;
        const task = runningTask("pending-response-task");
        tasks.set(task.id, task);
        await act(async () => {
            finishOriginal(task);
        });
        expect(submissions).toBe(1);
        expect(planningProgress()).not.toBeNull();
    });

    test("刷新新建项目的同一 URL 时恢复该草稿，不清空已填写商品资料", async () => {
        const sessionId = crypto.randomUUID();
        const oldProject = project({ ...draft, productName: "旧项目" });
        projects.set(oldProject.id, oldProject);
        sessions.setEcommerceActiveProject(scope, oldProject.id);
        await sessions.writeEcommerceWorkspace(scope, { sessionId, draft, plan: null, project: null, creationMode: "ai", autoGenerate: false });
        await render(`/ecommerce?new=${sessionId}`);
        expect(productInput()?.value).toBe(draft.productName);
        expect(fetched).toEqual([]);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("历史列表停留期间项目更新，打开时读取最新服务端资料和分析任务", async () => {
        const saved = project(draft);
        projects.set(saved.id, saved);
        await render(`/ecommerce?new=${crypto.randomUUID()}`);
        const task = runningTask("newer-server-task");
        tasks.set(task.id, task);
        projects.set(saved.id, { ...saved, revision: 2, draftJson: JSON.stringify({ ...draft, productName: "服务器上的最新商品", planningTaskId: task.id }) });
        await press("历史项目");
        expect(document.querySelector(".ecommerce-project-card img")?.getAttribute("src")).toContain("/resources/owned-product/file");
        expect(document.querySelector(".ecommerce-project-card")?.textContent).toContain("草稿");
        await act(async () => {
            document.querySelector(".ecommerce-project-card img")!.dispatchEvent(new Event("error"));
        });
        expect(document.querySelector(".ecommerce-project-card")?.textContent).toContain("封面暂不可用");
        await act(async () => {
            document.querySelector<HTMLButtonElement>(".ecommerce-project-card")!.click();
        });
        expect(fetched).toEqual([saved.id]);
        expect(productInput()?.value).toBe("服务器上的最新商品");
        expect(planningProgress()).not.toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.draft.planningTaskId).toBe(task.id);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("历史项目弹窗按 20、50、100 项分页并可选择后续页项目", async () => {
        for (let index = 0; index < 52; index++) {
            const value = project({ ...draft, productName: `商品 ${index + 1}` });
            projects.set(value.id, value);
        }
        await render(`/ecommerce?new=${crypto.randomUUID()}`);
        await press("历史项目");
        expect(document.querySelectorAll(".ecommerce-project-card")).toHaveLength(20);
        expect(document.querySelector(".ecommerce-history-count")?.textContent).toContain("52");
        await act(async () => {
            document.querySelector<HTMLButtonElement>('[aria-label="第 2 页"]')!.click();
        });
        expect(document.querySelectorAll(".ecommerce-project-card")).toHaveLength(20);
        expect(document.querySelector(".ecommerce-history-footer")?.textContent).toContain("21–40 / 52");
        const select = document.querySelector<HTMLSelectElement>('[aria-label="每页项目数"]')!;
        await act(async () => {
            select.value = "50";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(document.querySelectorAll(".ecommerce-project-card")).toHaveLength(50);
        await act(async () => {
            select.value = "100";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(document.querySelectorAll(".ecommerce-project-card")).toHaveLength(52);
        await act(async () => {
            document.querySelector<HTMLButtonElement>('[aria-label="关闭历史项目"]')!.click();
        });
        expect(host.querySelector('[aria-expanded="false"]')).not.toBeNull();
        await press("历史项目");
        const reopenedSelect = document.querySelector<HTMLSelectElement>('[aria-label="每页项目数"]')!;
        await act(async () => {
            reopenedSelect.value = "20";
            reopenedSelect.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await act(async () => {
            document.querySelector<HTMLButtonElement>('[aria-label="第 3 页"]')!.click();
        });
        const selected = document.querySelector<HTMLButtonElement>(".ecommerce-project-card")!;
        const selectedId = [...projects.values()].reverse()[40].id;
        await act(async () => {
            selected.click();
        });
        expect(fetched).toContain(selectedId);
    });

    test("多选跨页删除与全部删除均需确认，取消不会删除", async () => {
        for (let index = 0; index < 24; index++) {
            const value = project({ ...draft, productName: `待整理商品 ${index + 1}` });
            projects.set(value.id, value);
        }
        await render(`/ecommerce?new=${crypto.randomUUID()}`);
        await press("历史项目");
        const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((entry) => entry.textContent?.trim() === label)!;
        const chosenFirst = [...projects.values()].reverse()[0].id;
        const chosenSecond = [...projects.values()].reverse()[20].id;
        await act(async () => {
            button("多选管理").click();
        });
        await act(async () => {
            document.querySelector<HTMLButtonElement>(".ecommerce-project-card")!.click();
        });
        await act(async () => {
            document.querySelector<HTMLButtonElement>('[aria-label="第 2 页"]')!.click();
        });
        await act(async () => {
            document.querySelector<HTMLButtonElement>(".ecommerce-project-card")!.click();
        });
        expect(document.querySelector(".ecommerce-history-selected")?.textContent).toContain("2");
        await act(async () => {
            button("删除所选").click();
        });
        expect(document.querySelector(".ecommerce-delete-confirm")?.textContent).toContain("跨页选中的 2 个");
        await act(async () => {
            document.querySelector<HTMLButtonElement>(".ecommerce-delete-confirm .ant-modal-footer .ant-btn-default")!.click();
        });
        expect(projects.size).toBe(24);
        await act(async () => {
            button("删除所选").click();
        });
        await act(async () => {
            document.querySelector<HTMLButtonElement>(".ecommerce-delete-confirm .ant-modal-footer .ant-btn-primary")!.click();
        });
        expect(projects.has(chosenFirst)).toBe(false);
        expect(projects.has(chosenSecond)).toBe(false);
        expect(projects.size).toBe(22);
        await act(async () => {
            button("删除全部").click();
        });
        expect(document.querySelector(".ecommerce-delete-confirm")?.textContent).toContain("全部 22 个");
        await act(async () => {
            document.querySelector<HTMLButtonElement>(".ecommerce-delete-confirm .ant-modal-footer .ant-btn-primary")!.click();
        });
        expect(projects.size).toBe(0);
        expect(document.querySelector(".ecommerce-history-count")?.textContent).toContain("0");
    });

    test("删除当前项目后清除当前工作区与本地恢复指针", async () => {
        const saved = project(draft);
        projects.set(saved.id, saved);
        sessions.setEcommerceActiveProject(scope, saved.id);
        await render(`/ecommerce?project=${saved.id}`);
        await press("历史项目");
        await act(async () => {
            document.querySelector<HTMLButtonElement>(`[aria-label="删除项目：${saved.name}"]`)!.click();
        });
        const confirm = document.querySelector<HTMLButtonElement>(".ecommerce-delete-confirm .ant-modal-footer .ant-btn-primary")!;
        await act(async () => {
            confirm.click();
        });
        expect(projects.has(saved.id)).toBe(false);
        expect(route).toContain("/ecommerce?new=");
        expect(sessions.getEcommerceActiveProject(scope)).toBeNull();
        expect(sessions.peekEcommerceWorkspace(scope)?.project).toBeNull();
    });
    test("恢复已完成分析时保存失败，可重试保存结果且不再提交收费任务", async () => {
        const plan = {
            productSummary: "产品图中的蓝色商品",
            confirmedFacts: [],
            uncertainFacts: [],
            qualityChecks: ["核对产品结构"],
            visualStrategy: "浅蓝色背景与深色标题统一",
            images: [
                {
                    id: "planned-image",
                    imageType: "main",
                    platform: draft.platform,
                    language: draft.language,
                    goal: "展示产品外观",
                    theme: "商品主视觉",
                    composition: "上方标题，完整商品居中",
                    mainVisual: "参考图中的完整商品",
                    verifiedClaims: "",
                    copy: "看见产品细节",
                    lighting: "柔和侧光",
                    fidelity: "保留产品结构",
                    prompt: "浅蓝色背景，产品正面居中，完整保留真实结构",
                    negativePrompt: "虚构产品功能",
                    imageModel: draft.imageModel,
                    ratio: draft.ratio,
                    resolution: draft.resolution,
                },
            ],
        };
        const task = { ...runningTask("completed-planning-task"), status: "succeeded" as const, resultJson: JSON.stringify({ text: JSON.stringify(plan) }), inputJson: JSON.stringify({ metadata: { ecommerceDraft: draft } }) };
        tasks.set(task.id, task);
        const saved = project({ ...draft, planningTaskId: task.id });
        projects.set(saved.id, saved);
        sessions.setEcommerceActiveProject(scope, saved.id);
        sessions.setEcommercePlanningReceipt(scope, saved.id, task.id);
        failedSaves = 1;
        await render();
        expect(host.textContent).toContain("重试保存分析结果");
        expect(sessions.getEcommercePlanningReceipt(scope, saved.id)).toBe(task.id);
        expect(paidSubmissions).toHaveLength(0);
        await press("重试保存分析结果");
        expect(host.querySelector('[aria-label="商品分析"]')?.textContent).toContain(plan.productSummary);
        expect(host.textContent).toContain(plan.productSummary);
        expect(planningProgress()).toBeNull();
        expect(sessions.getEcommercePlanningReceipt(scope, saved.id)).toBeNull();
        expect(JSON.parse(projects.get(saved.id)!.planJson).images).toHaveLength(1);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("先恢复商品并允许编辑，慢历史响应不覆盖新输入或抢走当前视图", async () => {
        const current = { ...project(draft), activeRoundId: "now" };
        const plan: EcommercePlan = { productSummary: "本轮", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "", images: [] };
        current.planJson = JSON.stringify(plan);
        projects.set(current.id, current);
        rounds.set(current.id, [roundRecord(current.id, 1, { ...plan, images: [planImage("old", "old-task")] })]);
        let finish!: () => void;
        beforeRounds = () =>
            new Promise<void>((resolve) => {
                finish = resolve;
            });
        await render(`/ecommerce?project=${current.id}`);
        expect(finish).toBeDefined();
        expect(productInput()?.disabled).toBe(false);
        expect(productInput()?.value).toBe(draft.productName);
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(productInput(), "等待时输入的新商品");
            productInput()!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => finish());
        expect(productInput()?.value).toBe("等待时输入的新商品");
        expect(host.querySelector('[aria-label="之前的商品作品"]')?.textContent).toContain("1 张");
        expect(host.querySelector<HTMLElement>(".ecs-works")?.hidden).toBe(true);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("切换商品后忽略先前的历史响应，历史首次读取失败可重试", async () => {
        const plan: EcommercePlan = { productSummary: "本轮", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "", images: [planImage("new", "now-task")] };
        const first = { ...project(draft), activeRoundId: "first", planJson: JSON.stringify(plan) };
        const second = { ...project({ ...draft, productName: "第二个商品" }), activeRoundId: "second", planJson: JSON.stringify(plan) };
        for (const item of [first, second]) {
            projects.set(item.id, item);
            rounds.set(item.id, [roundRecord(item.id, 1, { ...plan, images: [planImage(item.activeRoundId, item.activeRoundId + "-task")] })]);
        }
        let finish!: () => void;
        beforeRounds = async (id) => {
            if (id === first.id)
                return new Promise<void>((resolve) => {
                    finish = resolve;
                });
            throw new Error("暂时无法读取作品");
        };
        await render(`/ecommerce?project=${first.id}`);
        expect(finish).toBeDefined();
        await act(async () => navigate(`/ecommerce?project=${second.id}`));
        expect(productInput()?.value).toBe("第二个商品");
        expect(errors).toContain("暂时无法读取作品");
        beforeRounds = undefined;
        await press("加载更早的作品");
        await act(async () => finish());
        expect(productInput()?.value).toBe("第二个商品");
        expect(observers.get("second-task")?.size).toBeGreaterThan(0);
        expect(observers.get("first-task")?.size || 0).toBe(0);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("成品检查失败后可重试，重复回执不重查，转到画布只带已采用成品", async () => {
        const saved = project(draft);
        const image = planImage("detail", "photo");
        saved.planJson = JSON.stringify({ productSummary: "耳机", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "详情", inputSignature: commerceInputSignature(draft), images: [image] });
        projects.set(saved.id, saved);
        const task: GenerationTask = {
            ...runningTask("photo"),
            projectId: saved.id,
            status: "succeeded",
            outputs: [{ outputIndex: 0, materializedAssetId: "original" }],
            resultJson: JSON.stringify({ images: [{ storageKey: "resource:base", dataUrl: "/photo.png" }] }),
        };
        tasks.set(task.id, task);
        spyOn(await import("../../src/services/api/ecommerce-delivery"), "listEcommerceDeliverables").mockResolvedValue([
            {
                id: "layout-1",
                imageId: image.id,
                roundId: saved.activeRoundId ?? "",
                outputIndex: 0,
                selectionRevision: 1,
                projectId: saved.id,
                taskId: task.id,
                sourceResourceId: "base",
                resourceId: "rendered",
                assetId: "approved",
                version: 1,
                adopted: true,
                createdAt: saved.createdAt,
                layout: { copy: "耳机", position: "top", font: "sans", size: 40 },
            },
        ]);
        const reads = spyOn(await import("../../src/services/api/user-data"), "getRemoteAsset")
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValue({
                asset: {
                    id: "approved",
                    kind: "image",
                    title: "成品",
                    coverUrl: "",
                    tags: [],
                    createdAt: saved.createdAt,
                    updatedAt: saved.updatedAt,
                    data: { dataUrl: "", storageKey: "resource:rendered", width: 900, height: 1600, bytes: 420000, mimeType: "image/png" },
                },
            });
        const publish = () => act(async () => observers.get(task.id)?.forEach((listener) => listener({ ...task })));
        const waitForCheck = async (text: string) => {
            for (let n = 0; n < 40 && !host.textContent?.includes(text); n++)
                await act(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                });
            expect(host.textContent).toContain(text);
        };
        await render(`/ecommerce?project=${saved.id}`);
        await publish();
        await waitForCheck("重试检查");
        expect(reads.mock.calls).toEqual([["approved"]]);
        await press("重试检查");
        await waitForCheck("比例与设定 1:1 不符");
        await publish();
        await act(async () => host.querySelector<HTMLInputElement>(".commerce-output-card-check input")!.click());
        const verify = spyOn(await import("../../src/services/api/ecommerce-delivery"), "verifyEcommerceDeliverySelection").mockResolvedValue(undefined);
        await press("转到画布");
        expect(verify.mock.calls[0]).toEqual([saved.id, [{ roundId: saved.activeRoundId ?? "", imageId: image.id, taskId: task.id, outputIndex: 0, sourceResourceId: "base", deliverableId: "layout-1", expectedSelectionRevision: 1 }]]);
        expect(route).toBe("/canvas?mode=handoff&asset=approved");
        expect(reads.mock.calls).toEqual([["approved"], ["approved"]]);
        expect(paidSubmissions).toHaveLength(0);
    });

    test("作品预览保留完整长提示词，商品文案、规格和下载操作独立于滚动区", async () => {
        const image = { ...planImage("product", "photo"), copy: "日常聆听\n蓝色款", prompt: "① 保持商品真实外观。\n② 使用柔和侧光。\n".repeat(60) };
        const saved = project(draft);
        saved.planJson = JSON.stringify({ productSummary: "耳机", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "主图", inputSignature: commerceInputSignature(draft), images: [image] });
        projects.set(saved.id, saved);
        tasks.set("photo", { ...runningTask("photo"), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: "asset" }], resultJson: JSON.stringify({ images: [{ dataUrl: "/photo.png" }] }) });
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            observers.get("photo")?.forEach((listener) => listener(tasks.get("photo")!));
        });
        await act(async () => {
            host.querySelector<HTMLButtonElement>('[aria-label="预览第 1 张图片"]')!.click();
        });
        const preview = document.querySelector(".commerce-output-preview")!;
        const fold = preview.querySelector<HTMLDetailsElement>("details.ecs-fold")!;
        expect(fold.open).toBe(false);
        fold.querySelector("summary")!.click();
        expect(fold.open).toBe(true);
        const prompt = preview.querySelector<HTMLElement>('[role="region"][aria-label="生成提示词"]')!;
        expect(prompt.textContent).toBe(image.prompt);
        expect(prompt.tabIndex).toBe(0);
        expect(preview.querySelector("p")?.textContent).toBe(image.copy);
        expect(preview.querySelector("dl")?.textContent).toContain(image.imageModel);
        expect(preview.querySelector("button.ant-btn-primary")?.textContent).toContain("下载原图");
        expect(prompt.querySelector("p, dl, button")).toBeNull();
        expect(paidSubmissions).toHaveLength(0);
    });

    test("历史轮次按页加载；保存与开新轮只提交本轮计划，不回传整包历史", async () => {
        roundsServer = true;
        const active = planImage("active-image", "active-task");
        const basePlan: EcommercePlan = { productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "方向", inputSignature: commerceInputSignature(draft), images: [] };
        const saved = { ...project(draft), activeRoundId: "active-current" };
        saved.planJson = JSON.stringify({ ...basePlan, images: [active] });
        projects.set(saved.id, saved);
        rounds.set(
            saved.id,
            Array.from({ length: 12 }, (_, index) => roundRecord(saved.id, index + 1, { ...basePlan, images: [planImage(`history-image-${index}`, `history-task-${index}`)] })),
        );
        for (const image of [active, ...Array.from({ length: 12 }, (_, index) => planImage(`history-image-${index}`, `history-task-${index}`))])
            tasks.set(image.taskId!, { ...runningTask(image.taskId!), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: `asset-${image.id}` }], resultJson: JSON.stringify({ images: [{ dataUrl: `/${image.id}.png` }] }) });
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
        });
        const previous = () => host.querySelector('[aria-label="之前的商品作品"]');
        expect(previous()?.textContent).toContain("10 张");
        const more = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === "加载更早的作品");
        expect(more).toBeDefined();
        await act(async () => {
            more!.click();
            await new Promise((resolve) => setTimeout(resolve, 30));
        });
        expect(previous()?.textContent).toContain("12 张");
        await act(async () => {
            for (const task of tasks.values()) observers.get(task.id)?.forEach((listener) => listener(task));
        });
        expect(host.querySelector('[aria-label="导出图片，共 1 张"]')?.textContent).toContain("导出本轮");
        await act(async () => {
            previous()!.querySelector<HTMLInputElement>(".commerce-output-card-check input")!.click();
        });
        expect(host.querySelector('[aria-label="导出图片，共 1 张"]')?.textContent).toContain("导出已选");
        expect(Array.from(host.querySelectorAll<HTMLButtonElement>("button")).some((button) => button.textContent?.trim() === "加载更早的作品")).toBe(false);

        await press("保存草稿");
        const plain = saveBodies.at(-1)!;
        expect(plain.historyMode).toBe("rounds");
        expect(plain.advanceRound).toBe(false);
        expect((plain.plan as EcommercePlan).images.map((image) => image.id)).toEqual([active.id]);
        expect((plain.plan as EcommercePlan).previousImages).toBeUndefined();
        expect(JSON.stringify(plain)).not.toContain("history-task-0");
        expect(rounds.get(saved.id)).toHaveLength(12);

        const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
        await act(async () => {
            setter.call(productInput(), "换一款商品继续");
            productInput()!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await press("保存草稿");
        const advanced = saveBodies.at(-1)!;
        expect(advanced.advanceRound).toBe(true);
        expect((advanced.plan as EcommercePlan).previousImages).toBeUndefined();
        expect(JSON.stringify(advanced)).not.toContain("history-task-0");
        const archived = rounds.get(saved.id)!;
        expect(archived).toHaveLength(13);
        expect(archived.find((round) => round.ordinal === 13)?.plan?.images.map((image) => image.id)).toEqual([active.id]);
        expect(projects.get(saved.id)?.activeRoundId).not.toBe("active-current");
        expect(paidSubmissions).toHaveLength(0);
    });

    test("移除历史作品只修改对应轮次，当前轮计划与历史参数保持不变", async () => {
        roundsServer = true;
        const active = planImage("active-image", "active-task");
        const historical = planImage("history-image", "history-task");
        const basePlan: EcommercePlan = { productSummary: "商品", confirmedFacts: [], uncertainFacts: [], qualityChecks: [], visualStrategy: "方向", inputSignature: commerceInputSignature(draft), images: [] };
        const saved = { ...project(draft), activeRoundId: "active-current" };
        saved.planJson = JSON.stringify({ ...basePlan, images: [active] });
        projects.set(saved.id, saved);
        rounds.set(saved.id, [roundRecord(saved.id, 1, { ...basePlan, images: [historical] })]);
        for (const image of [active, historical])
            tasks.set(image.taskId!, { ...runningTask(image.taskId!), status: "succeeded", outputs: [{ outputIndex: 0, materializedAssetId: `asset-${image.id}` }], resultJson: JSON.stringify({ images: [{ dataUrl: `/${image.id}.png` }] }) });
        const planBefore = projects.get(saved.id)!.planJson;
        await render(`/ecommerce?project=${saved.id}`);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
        });
        const previous = host.querySelector('[aria-label="之前的商品作品"]')!;
        expect(previous.textContent).toContain("1 张");
        const removed = { ...historical };
        await act(async () => {
            previous.querySelector<HTMLButtonElement>('[aria-label="从历史移除第 1 张"]')!.click();
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        const round = rounds.get(saved.id)![0];
        expect(round.version).toBe(2);
        expect(round.plan?.images).toEqual([]);
        expect(removed.prompt).toBe(historical.prompt);
        expect(projects.get(saved.id)!.planJson).toBe(planBefore);
        expect(projects.get(saved.id)!.activeRoundId).toBe("active-current");
        expect(saveBodies).toHaveLength(0);
        expect(paidSubmissions).toHaveLength(0);
    });
});
