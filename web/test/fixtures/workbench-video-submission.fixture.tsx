import assert from "node:assert/strict";
import { mock } from "bun:test";
import { Window } from "happy-dom";
import type { AiConfig } from "../../src/stores/use-config-store";
import type { ModelQuoteRequest } from "../../src/services/api/logical-models";
const dom = new Window({ url: "http://localhost/" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
const storage = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
mock.module("@/lib/localforage-storage", () => ({ localForageStorage: storage, localForageStorageForScope: () => storage, removeScopedStorageByPrefix: async () => {} }));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const antd = await import("antd");
const errors: string[] = [];
const app = { message: { error: (v: string) => errors.push(v), warning: (v: string) => errors.push(v), success() {} }, modal: {} };
mock.module("antd", () => ({ ...antd, App: { useApp: () => app } }));
const stores = await import("../../src/stores/use-config-store");
let config: AiConfig;
mock.module("@/stores/use-config-store", () => ({ ...stores, useEffectiveConfig: () => config }));
const api = await import("../../src/services/api/workbench");
const requests: Parameters<typeof api.createWorkbenchTask>[0][] = [];
const directoryProjects: Array<string | undefined> = [];
let submitReply: ((input: Parameters<typeof api.createWorkbenchTask>[0]) => Promise<Awaited<ReturnType<typeof api.createWorkbenchTask>>>) | undefined;
let resolveReference: (id: string) => Promise<string | undefined> = async (id) => `https://media.example/${id}.png`;
mock.module("@/services/api/workbench", () => ({
    ...api,
    listWorkbenchTools: async (_kind: string, _signal?: AbortSignal, _admin?: boolean, ecommerceProjectId?: string) => {
        directoryProjects.push(ecommerceProjectId);
        return { tools: [] };
    },
    listWorkbenchTasks: async () => [],
    resolveWorkbenchResourceURL: (id: string) => resolveReference(id),
    createWorkbenchTask: async (input: Parameters<typeof api.createWorkbenchTask>[0]) => {
        requests.push(input);
        if (submitReply) return submitReply(input);
        throw new Error("transport boundary reached");
    },
}));
const taskApi = await import("../../src/services/api/task-center");
const taskRequests: Parameters<typeof taskApi.createGenerationTask>[0][] = [];
let pendingDetail: ((task: Awaited<ReturnType<typeof taskApi.queryGenerationTask>>) => void) | undefined;
mock.module("@/services/api/task-center", () => ({
    ...taskApi,
    queryGenerationTask: () =>
        new Promise((resolve) => {
            pendingDetail = resolve;
        }),
    createGenerationTask: async (input: Parameters<typeof taskApi.createGenerationTask>[0]) => {
        taskRequests.push(input);
        throw new Error("transport boundary reached");
    },
}));
const gallery = await import("../../src/pages/workbench/workbench-gallery");
const OriginalGallery = gallery.WorkbenchGallery;
let galleryActions: Parameters<typeof OriginalGallery>[0]["actions"];
mock.module("../../src/pages/workbench/workbench-gallery", () => ({
    ...gallery,
    WorkbenchGallery: (props: Parameters<typeof OriginalGallery>[0]) => {
        galleryActions = props.actions;
        return <OriginalGallery {...props} />;
    },
}));
const quoteApi = await import("../../src/services/api/logical-models");
const quotes: ModelQuoteRequest[] = [];
mock.module("@/services/api/logical-models", () => ({
    ...quoteApi,
    quoteModel: async (input: ModelQuoteRequest) => {
        quotes.push(input);
        return { quote: { amountMicrocredits: 0 } };
    },
}));
const composer = await import("../../src/pages/workbench/workbench-composer");
let submit: undefined | (() => void);
let setPrompt: undefined | ((value: string) => void);
let currentPrompt = "";
mock.module("../../src/pages/workbench/workbench-composer", () => ({
    ...composer,
    ComposerFooter: (props: { onSubmit(): void }) => {
        submit = props.onSubmit;
        return null;
    },
}));
mock.module("@/components/canvas/canvas-resource-mention-textarea", () => ({
    CanvasResourceMentionTextarea: (props: { value: string; onChange(value: string): void }) => {
        setPrompt = props.onChange;
        currentPrompt = props.value;
        return null;
    },
}));
const { useCreationPreferencesStore } = await import("../../src/stores/use-creation-preferences-store");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { defaultModelCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { WorkbenchPage } = await import("../../src/pages/workbench/image-workbench-page");
useUserStore.setState({ features: { ...useUserStore.getState().features, creditsEnabled: true } });
try {
    for (const { supportedAudio, ecommerceProjectId, custom } of [
        { supportedAudio: false },
        { supportedAudio: true },
        { supportedAudio: true, ecommerceProjectId: "owned-commerce" },
        { supportedAudio: true, ecommerceProjectId: "owned-commerce", custom: true },
    ]) {
        const protocol = "newapi-channel-2";
        const capability = defaultModelCapabilityConfig(protocol);
        capability.video!.duration = { selection: "enum", values: [5, 10], default: 5 };
        capability.video!.ratios = ["16:9"];
        capability.video!.defaultRatio = "16:9";
        capability.video!.resolutions = ["720p"];
        capability.video!.defaultResolution = "720p";
        capability.video!.generateAudio = { supported: supportedAudio, default: false };
        capability.video!.watermark = { supported: false, default: false };
        config = {
            ...stores.defaultConfig,
            videoGenerateAudio: "true",
            videoWatermark: "true",
            model: "test::model",
            videoModel: "test::model",
            channels: [
                stores.createModelChannel({
                    id: "test",
                    scope: custom ? "user" : "system",
                    baseUrl: custom ? "https://provider.example" : "/api",
                    apiKey: "fixture-only",
                    models: ["model"],
                    modelCosts: [{ model: "model", capability: "video", protocol, capabilityConfig: capability, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
                }),
            ],
        };
        useCreationPreferencesStore.setState({ hydrated: true, preferences: { video: { seconds: "30", ratio: "21:9", videoQuality: "2K" } } });
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        try {
            await act(async () =>
                root.render(
                    <QueryClientProvider client={client}>
                        <MemoryRouter>
                            <WorkbenchPage kind="video" ecommerceProjectId={ecommerceProjectId} />
                        </MemoryRouter>
                    </QueryClientProvider>,
                ),
            );
            assert.ok(setPrompt);
            assert.ok(submit);
            await act(async () => setPrompt!("测试提示词"));
            await act(async () => submit!());
            assert.equal(directoryProjects.at(-1), ecommerceProjectId);
            if (custom) {
                const task = taskRequests.pop();
                assert.ok(task, errors.join(";"));
                assert.equal(task.projectId, ecommerceProjectId);
                const input = task.input;
                assert.equal(input.metadata.ecommerceProjectId, ecommerceProjectId);
                assert.equal(input.metadata.source, "workbench");
                continue;
            }
            const request = requests.pop();
            assert.ok(request, errors.join(";"));
            assert.equal(request.ecommerceProjectId, ecommerceProjectId);
            const expected = { seconds: 5, ratio: "16:9", resolution: "720p" };
            assert.equal(request.parameters.seconds, expected.seconds);
            assert.equal(request.parameters.ratio, expected.ratio);
            assert.equal(request.parameters.resolution, expected.resolution);
            assert.equal(request.parameters.generateAudio, supportedAudio ? true : undefined);
            assert.equal(request.parameters.watermark, undefined);
            const quote = quotes.at(-1)!;
            assert.ok(quote);
            assert.equal(quote.intent.options.videoSeconds, expected.seconds);
            assert.equal(quote.intent.options.size, expected.ratio);
            assert.equal(quote.intent.options.vquality, expected.resolution);
            assert.equal(quote.intent.options.videoGenerateAudio, supportedAudio ? true : undefined);
        } finally {
            await act(async () => root.unmount());
            client.clear();
            host.remove();
        }
    }
    config.channels[0].scope = "system";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderProject = (projectId: string, firstFrameRequest?: { id: string; resourceId: string }) =>
        root.render(
            <QueryClientProvider client={client}>
                <MemoryRouter initialEntries={["/ecommerce?project=original"]}>
                    <WorkbenchPage kind="video" ecommerceProjectId={projectId} firstFrameRequest={firstFrameRequest} />
                </MemoryRouter>
            </QueryClientProvider>,
        );
    try {
        let finishReference!: (url: string) => void;
        resolveReference = () =>
            new Promise((resolve) => {
                finishReference = resolve;
            });
        await act(async () => renderProject("project-a", { id: "first-a", resourceId: "image-a" }));
        assert.ok(finishReference);
        await act(async () => renderProject("project-b"));
        await act(async () => finishReference("https://media.example/late-a.png"));
        assert.equal(host.querySelectorAll(".wb-ref").length, 0, "late first frame must not reach another product");
        await act(async () => setPrompt!("项目 B 的视频草稿"));
        assert.equal(currentPrompt, "项目 B 的视频草稿");
        await act(async () => renderProject("project-c"));
        assert.equal(currentPrompt, "", "changing product resets the composer");

        const staleTask = { id: "old-video", type: "canvas_video", status: "succeeded" as const, prompt: "旧的复用描述", attempts: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await act(async () => galleryActions.reuse({ key: "old", tasks: [staleTask] } as Parameters<typeof galleryActions.reuse>[0]));
        assert.ok(pendingDetail);
        await act(async () => renderProject("temporary-project"));
        await act(async () => renderProject("project-c"));
        await act(async () => setPrompt!("返回 C 后的新描述"));
        await act(async () => pendingDetail!({ ...staleTask, inputJson: JSON.stringify({ metadata: { source: "workbench", workbench: { kind: "video", parameters: { seconds: 5, ratio: "16:9" }, references: [] } } }) }));
        assert.equal(currentPrompt, "返回 C 后的新描述", "A-B-A navigation must reject the earlier editor generation");

        let finishSubmission!: (task: Awaited<ReturnType<typeof api.createWorkbenchTask>>) => void;
        submitReply = () =>
            new Promise((resolve) => {
                finishSubmission = resolve;
            });
        await act(async () => setPrompt!("项目 C 提交"));
        await act(async () => submit!());
        assert.ok(finishSubmission);
        assert.equal(requests.at(-1)?.ecommerceProjectId, "project-c");
        await act(async () => renderProject("project-d"));
        await act(async () => finishSubmission({ id: "accepted-c", type: "canvas_video", status: "queued", prompt: "项目 C 提交", attempts: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
        assert.equal(currentPrompt, "");
        assert.equal(requests.at(-1)?.ecommerceProjectId, "project-c", "an in-flight batch keeps its frozen product identity");
        assert.ok(host.textContent?.includes("项目 C 提交"), "accepted receipts remain in the shared video history");
    } finally {
        await act(async () => root.unmount());
        client.clear();
        host.remove();
    }
    console.log("workbench video submission: passed");
} finally {
    dom.happyDOM.abort();
}
