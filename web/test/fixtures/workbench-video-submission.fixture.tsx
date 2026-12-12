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
    Image: dom.Image,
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
const { act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, RouterProvider, createMemoryRouter } = await import("react-router");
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
let directoryTools: api.WorkbenchTool[] = [];
let directoryFailure = "";
let submitReply: ((input: Parameters<typeof api.createWorkbenchTask>[0]) => Promise<Awaited<ReturnType<typeof api.createWorkbenchTask>>>) | undefined;
let resolveReference: (id: string) => Promise<string | undefined> = async (id) => `https://media.example/${id}.png`;
mock.module("@/services/api/workbench", () => ({
    ...api,
    listWorkbenchTools: async (_kind: string, _signal?: AbortSignal, _admin?: boolean, ecommerceProjectId?: string) => {
        directoryProjects.push(ecommerceProjectId);
        if (directoryFailure) throw new Error(directoryFailure);
        return { tools: directoryTools };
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
const { ApiError } = await import("../../src/services/api/request");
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
const templateFormModule = await import("../../src/pages/workbench/workbench-template-form");
const OriginalTemplateForm = templateFormModule.WorkbenchTemplateForm;
let templateForm: Parameters<typeof OriginalTemplateForm>[0] | undefined;
mock.module("../../src/pages/workbench/workbench-template-form", () => ({
    WorkbenchTemplateForm: (props: Parameters<typeof OriginalTemplateForm>[0]) => {
        templateForm = props;
        return <OriginalTemplateForm {...props} />;
    },
}));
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
                assert.equal(input.prompt, "测试提示词");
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
    for (const custom of [false, true]) {
        config.channels[0].scope = custom ? "user" : "system";
        directoryTools = [
            {
                id: "template-tool",
                version: 4,
                kind: "video",
                categoryId: "people",
                name: "口播模板",
                subtitle: "",
                description: "",
                sortOrder: 0,
                enabled: true,
                presets: [
                    {
                        id: "template-preset",
                        version: 2,
                        name: "人物口播",
                        promptTemplate: "说：{{台词}}。{{字幕}}；次数{{次数}}",
                        fields: [
                            { key: "台词", label: "台词", type: "textarea", required: true, defaultValue: "默认台词" },
                            { key: "字幕", label: "字幕", type: "boolean", falseText: "不加字幕" },
                            { key: "次数", label: "次数", type: "number", min: 0 },
                        ],
                    },
                ],
            },
        ];
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        try {
            await act(async () =>
                root.render(
                    <QueryClientProvider client={client}>
                        <MemoryRouter initialEntries={["/?tool=template-tool"]}>
                            <WorkbenchPage kind="video" />
                        </MemoryRouter>
                    </QueryClientProvider>,
                ),
            );
            assert.ok(templateForm);
            assert.equal(templateForm.values.台词, "默认台词");
            await act(async () => {
                templateForm!.onChange("台词", "这是{{字幕}}原文");
                templateForm!.onChange("字幕", false);
                templateForm!.onChange("次数", 0);
            });
            assert.equal(templateForm!.prompt, "说：这是{{字幕}}原文。不加字幕；次数0");
            assert.equal(host.querySelector("textarea")?.value, "这是{{字幕}}原文");
            await act(async () => submit!());
            const customTask = custom ? taskRequests.pop() : undefined;
            const intent = custom ? customTask?.input.metadata.workbench : requests.pop();
            assert.ok(intent, errors.join(";"));
            assert.equal(intent.templateMode, "template");
            assert.equal(intent.toolVersion, 4);
            assert.equal(intent.presetVersion, 2);
            assert.deepEqual(intent.templateValues, { 台词: "这是{{字幕}}原文", 字幕: false, 次数: 0 });
            if (!custom) assert.equal(intent.prompt, "说：这是{{字幕}}原文。不加字幕；次数0");
            else assert.equal(customTask!.input.prompt, "说：这是{{字幕}}原文。不加字幕；次数0");
            await act(async () => templateForm!.onFreeEdit());
            await act(async () => setPrompt!("自由编辑后的描述"));
            await act(async () => submit!());
            const customFreeTask = custom ? taskRequests.pop() : undefined;
            const freeIntent = custom ? customFreeTask?.input.metadata.workbench : requests.pop();
            assert.equal(freeIntent.templateMode, "free");
            assert.equal(freeIntent.presetVersion, 2);
            if (!custom) assert.equal(freeIntent.prompt, "自由编辑后的描述");
            else assert.equal(customFreeTask!.input.prompt, "自由编辑后的描述");
            if (!custom) {
                const oldTool = directoryTools[0];
                directoryTools = [{ ...oldTool, version: 5, presets: oldTool.presets.map((item) => ({ ...item, version: 3, promptTemplate: "新版：{{台词}}。{{字幕}}；次数{{次数}}" })) }];
                directoryFailure = "fixture directory offline";
                let conflictSubmissions = 0;
                submitReply = async () => {
                    conflictSubmissions += 1;
                    throw new ApiError("工具或模板已更新", { status: 409, code: 409, reason: "conflict" });
                };
                await act(async () => submit!());
                assert.equal(conflictSubmissions, 1, "refresh must not resubmit a paid task");
                assert.equal(currentPrompt, "自由编辑后的描述", "conflict refresh keeps manual text");
                assert.ok(host.textContent?.includes("模板列表刷新失败"));
                assert.equal(
                    Array.from(host.querySelectorAll("button")).some((button) => button.textContent === "载入当前模板"),
                    false,
                    "failed refresh cannot reload the stale list",
                );
                directoryFailure = "";
                const refreshButton = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "刷新模板列表");
                assert.ok(refreshButton);
                await act(async () => refreshButton.click());
                assert.equal(currentPrompt, "自由编辑后的描述", "successful refresh keeps current text until explicit replacement");
                assert.equal(conflictSubmissions, 1);
                const loadButton = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "载入当前模板");
                assert.ok(loadButton);
                await act(async () => loadButton.click());
                assert.deepEqual(templateForm!.values, { 台词: "这是{{字幕}}原文", 字幕: false, 次数: 0 });
                assert.equal(templateForm!.prompt, "新版：这是{{字幕}}原文。不加字幕；次数0");
                submitReply = undefined;
                await act(async () => submit!());
                assert.equal(requests.at(-1)?.toolVersion, 5);
                assert.equal(requests.at(-1)?.presetVersion, 3);
                assert.equal(requests.at(-1)?.templateMode, "template");
            }
        } finally {
            directoryFailure = "";
            submitReply = undefined;
            await act(async () => root.unmount());
            client.clear();
            host.remove();
        }
    }
    directoryTools = [];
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
    submitReply = undefined;
    directoryFailure = "";
    directoryTools = [];
    resolveReference = async (id) => `https://media.example/${id}.png`;
    const pluginApi = await import("../../src/services/api/plugin-catalog");
    mock.module("@/services/api/plugin-catalog", () => ({
        ...pluginApi,
        fetchPluginProviderCatalog: async () => [
            {
                value: "tripo-official",
                label: "Tripo",
                capability: "model",
                create: "/task",
                contentType: "application/json",
                media: "model",
                parameters: [{ name: "operation", type: "string", values: ["text_to_model", "image_to_model", "multiview_to_model"] }],
            },
        ],
    }));
    const { MediaWorkbenchPage } = await import("../../src/pages/workbench/media-workbench-page");
    useUserStore.setState({ user: { id: "media-fixture-user", username: "fixture", displayName: "Fixture", role: "user", status: "active" }, features: { ...useUserStore.getState().features, audioWorkbenchEnabled: true, modelWorkbenchEnabled: true } });
    for (const kind of ["audio", "model"] as const) {
        for (const custom of [false, true]) {
            const protocol = kind === "audio" ? "openai-audio" : "tripo-official";
            config = {
                ...stores.defaultConfig,
                model: "media::model",
                audioModel: "media::model",
                audioMode: "tts",
                channels: [
                    stores.createModelChannel({
                        id: "media",
                        scope: custom ? "user" : "system",
                        interfaceType: protocol,
                        baseUrl: custom ? "https://provider.example" : "/api",
                        apiKey: "fixture-only",
                        models: ["model"],
                        modelCosts: [{ model: "model", capability: kind, protocol, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
                    }),
                ],
            };
            const host = document.createElement("div");
            document.body.append(host);
            const root = createRoot(host);
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            const startRequests = requests.length;
            const startTaskRequests = taskRequests.length;
            try {
                await act(async () =>
                    root.render(
                        <StrictMode>
                            <QueryClientProvider client={client}>
                                <MemoryRouter initialEntries={[kind === "model" ? "/toolbox/model?ref=source-image&refKind=image&refRole=front" : "/toolbox/audio"]}>
                                    <MediaWorkbenchPage kind={kind} />
                                </MemoryRouter>
                            </QueryClientProvider>
                        </StrictMode>,
                    ),
                );
                for (let attempt = 0; attempt < 8; attempt += 1)
                    await act(async () => {
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    });
                if (kind === "audio") {
                    const textarea = host.querySelector('textarea[aria-label="配音文本或创作描述"]');
                    assert.ok(textarea);
                    await act(async () => {
                        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "清晰自然的配音文本");
                        textarea.dispatchEvent(new dom.Event("input", { bubbles: true }));
                    });
                }
                const generate = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === (kind === "audio" ? "生成音频" : "生成3D 模型"));
                assert.ok(generate, host.textContent || "missing generate action");
                assert.equal(generate.disabled, false, host.textContent || "generate remains disabled");
                await act(async () => {
                    generate.click();
                    await new Promise((resolve) => setTimeout(resolve, 10));
                });
                if (custom) {
                    assert.equal(taskRequests.length, startTaskRequests + 1, errors.join(";"));
                    const submitted = taskRequests.at(-1)!;
                    const metadata = submitted.input!.metadata as { source: string; workbenchKind: string; workbench: { parameters: Record<string, unknown>; references: Array<{ resourceId: string; role?: string }> } };
                    assert.equal(submitted.type, `canvas_${kind}`);
                    assert.equal(metadata.source, "workbench");
                    assert.equal(metadata.workbenchKind, kind);
                    if (kind === "model") {
                        assert.equal(submitted.operation, "image_to_model");
                        assert.deepEqual(metadata.workbench.references, [{ resourceId: "source-image", kind: "image", role: "front", slotKey: "front" }]);
                    } else assert.equal(submitted.prompt, "清晰自然的配音文本");
                } else {
                    assert.equal(requests.length, startRequests + 1, errors.join(";"));
                    const submitted = requests.at(-1)!;
                    assert.equal(submitted.kind, kind);
                    if (kind === "model") {
                        assert.equal(submitted.parameters!.modelOperation, "image_to_model");
                        assert.deepEqual(submitted.references, [{ resourceId: "source-image", kind: "image", role: "front", slotKey: "front" }]);
                    } else {
                        assert.equal(submitted.prompt, "清晰自然的配音文本");
                        assert.equal(submitted.parameters!.audioMode, "tts");
                    }
                }
            } finally {
                await act(async () => root.unmount());
                client.clear();
                host.remove();
            }
        }
    }
    for (const kind of ["audio", "model"] as const) {
        config = { ...stores.defaultConfig, model: "", audioModel: "", audioModels: [], models: [], channels: [] };
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        try {
            await act(async () =>
                root.render(
                    <QueryClientProvider client={client}>
                        <MemoryRouter>
                            <MediaWorkbenchPage kind={kind} />
                        </MemoryRouter>
                    </QueryClientProvider>,
                ),
            );
            assert.ok(host.textContent?.includes("当前没有可用模型"));
            assert.equal(host.querySelector('[aria-label="音频生成参数"]'), null, "missing audio model must not expose default voice settings");
            assert.equal(host.querySelector('[aria-label="3D 模型生成方式"]'), null, "missing model must not expose unsupported generation modes");
        } finally {
            await act(async () => root.unmount());
            client.clear();
            host.remove();
        }
    }
    console.log("workbench media submission under StrictMode: passed");
    const resourcesApi = await import("../../src/services/api/resources");
    const playbackRequests: string[] = [];
    const savedImages: string[][] = [];
    mock.module("@/services/api/resources", () => ({
        ...resourcesApi,
        getResource: async (id: string) => ({ id, kind: id === "clip" ? "video" : "image", status: "ready", durationMs: 12000, size: 10 }),
        getResourceAccess: async (key: string, _purpose: string, variant: string) => {
            if (variant === "playback") playbackRequests.push(key);
            return { url: variant === "playback" ? "/api/resources/" + key.slice("resource:".length) + "/file" : "data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%271%27 height=%271%27/%3E" };
        },
        uploadResourceFile: async (_file: File, kind: string, meta: resourcesApi.ResourceUploadMeta) => {
            assert.equal(kind, "image");
            assert.equal(meta.signal?.aborted, false);
            return { id: "uploaded-image", kind, status: "ready" };
        },
    }));
    const runApi = await import("../../src/services/api/workbench-runs");
    let workflow: runApi.WorkbenchRunDetail = {
        run: {
            id: "run-fixture",
            toolId: "flow-tool",
            toolVersion: 1,
            definitionId: "reference_remix",
            title: "测试参考改编",
            revision: 1,
            planVersion: 1,
            approvedPlanVersion: 0,
            status: "planning",
            input: { prompt: "制作一段镜头", referenceResourceIds: ["clip", "photo"], referenceAspects: ["camera"] },
            plan: {
                title: "测试分镜",
                shots: [
                    {
                        id: "shot-1",
                        title: "镜头一",
                        visualPrompt: "镜头缓慢推近",
                        sourceObservation: "原片中是雨后的街道",
                        continuityOut: "旅人停在门口",
                        narration: "",
                        durationSeconds: 5,
                        referenceResourceIds: [],
                        sourceResourceId: "clip",
                        sourceStartMs: 1250,
                        sourceEndMs: 3000,
                    },
                    { id: "shot-2", title: "镜头二", visualPrompt: "原有镜头", continuityFromShotId: "shot-1", narration: "", durationSeconds: 5, referenceResourceIds: [] },
                ],
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        },
        steps: [
            {
                id: "step-existing",
                runId: "run-fixture",
                kind: "video",
                shotId: "shot-2",
                planVersion: 1,
                status: "succeeded",
                model: "test::model",
                applicable: true,
                reusable: true,
                adopted: true,
                settledMicrocredits: 500000,
                expiresAt: "",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                quote: { amountMicrocredits: 1000000, billingMode: "fixed_request", estimated: false, expiresAt: "" },
                result: { durationMs: 5000, mediaKind: "video", resourceId: "resource-2" },
            },
        ],
    };
    const preparations: runApi.PrepareWorkbenchRunStepsInput[] = [];
    const approvals: string[] = [];
    const runScopes: Array<string | undefined> = [];
    const createdRuns: runApi.CreateWorkbenchRunInput[] = [];
    mock.module("@/services/api/workbench-runs", () => ({
        ...runApi,
        listWorkbenchDefinitions: async () => ({ definitions: [{ id: "reference_remix", executionMode: "pipeline", label: "参考视频改编", description: "先确认方案，再生成", version: 1, available: true }] }),
        listWorkbenchRuns: async (_signal?: AbortSignal, projectId?: string) => {
            runScopes.push(projectId);
            return { runs: [workflow.run] };
        },
        createWorkbenchRun: async (input: runApi.CreateWorkbenchRunInput) => {
            createdRuns.push(input);
            workflow = {
                run: {
                    ...workflow.run,
                    id: "run-commerce",
                    ecommerceProjectId: input.ecommerceProjectId,
                    ecommerceProjectRevision: input.ecommerceProjectRevision,
                    ecommerceRoundId: input.ecommerceRoundId,
                    input: { prompt: input.prompt, referenceResourceIds: input.referenceResourceIds, referenceAspects: input.referenceAspects },
                },
                steps: [],
            };
            return structuredClone(workflow);
        },
        getWorkbenchRun: async () => structuredClone(workflow),
        saveWorkbenchRunPlan: async (_id: string, revision: number, plan: runApi.WorkbenchRunPlan) => {
            assert.equal(revision, workflow.run.revision);
            savedImages.push([...plan.shots[0].referenceResourceIds]);
            workflow.run = { ...workflow.run, plan, planVersion: workflow.run.planVersion + 1, revision: revision + 1, approvedPlanVersion: 0 };
            return structuredClone(workflow);
        },
        approveWorkbenchRunPlan: async (_id: string, revision: number) => {
            assert.equal(revision, workflow.run.revision);
            workflow.run.revision++;
            workflow.run.approvedPlanVersion = workflow.run.planVersion;
            workflow.run.status = "ready";
            return structuredClone(workflow);
        },
        prepareWorkbenchRunSteps: async (_id: string, input: runApi.PrepareWorkbenchRunStepsInput) => {
            preparations.push(input);
            assert.equal(input.revision, workflow.run.revision);
            workflow.run.revision++;
            workflow.steps.push({
                id: "step-fixture",
                runId: workflow.run.id,
                kind: input.kind,
                shotId: "shot-1",
                planVersion: workflow.run.planVersion,
                status: "prepared",
                applicable: true,
                reusable: false,
                adopted: false,
                model: "test::model",
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                quote: { amountMicrocredits: 1_000_000, billingMode: "fixed_request", estimated: false, expiresAt: new Date(Date.now() + 600_000).toISOString() },
            });
            return structuredClone(workflow);
        },
        approveWorkbenchRunStep: async (_id: string, stepId: string, revision: number) => {
            assert.equal(revision, workflow.run.revision);
            approvals.push(stepId);
            workflow.run.revision++;
            workflow.steps.find((step) => step.id === stepId)!.status = "submitted";
            return structuredClone(workflow);
        },
    }));
    directoryTools = [
        { id: "flow-tool", version: 1, kind: "video", executionMode: "pipeline", executionDefinitionId: "reference_remix", categoryId: "short-video", name: "参考视频改编", subtitle: "", description: "", enabled: true, sortOrder: 0, presets: [] },
    ];
    const videoProfile = defaultModelCapabilityConfig("newapi-channel-2");
    videoProfile.video!.duration = { selection: "enum", values: [5], default: 5 };
    videoProfile.video!.ratios = ["16:9"];
    videoProfile.video!.defaultRatio = "16:9";
    videoProfile.video!.resolutions = ["720p"];
    videoProfile.video!.defaultResolution = "720p";
    config = {
        ...stores.defaultConfig,
        model: "test::model",
        videoModel: "test::model",
        videoSeconds: "5",
        channels: [
            stores.createModelChannel({
                id: "test",
                scope: "system",
                models: ["model"],
                modelCosts: [{ model: "model", capability: "video", protocol: "newapi-channel-2", capabilityConfig: videoProfile, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
            }),
        ],
    };
    const { default: WorkbenchRunPage } = await import("../../src/pages/workbench/workbench-run-page");
    const runHost = document.createElement("div");
    document.body.append(runHost);
    const runRoot = createRoot(runHost);
    const runClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const runButton = (label: string) => {
        const button = Array.from(runHost.querySelectorAll("button")).find((item) => item.textContent === label);
        assert.ok(button, `missing ${label}`);
        return button;
    };
    try {
        await act(async () =>
            runRoot.render(
                <StrictMode>
                    <QueryClientProvider client={runClient}>
                        <RouterProvider router={createMemoryRouter([{ path: "*", element: <WorkbenchRunPage /> }], { initialEntries: ["/toolbox/video?run=run-fixture"] })} />
                    </QueryClientProvider>
                </StrictMode>,
            ),
        );
        for (let index = 0; index < 4; index++)
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
            });
        assert.equal(runButton("准备所选镜头视频").disabled, true, "generation requires confirmed plan");
        await act(async () => {
            runButton("确认此版方案").click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        assert.equal(runButton("准备所选镜头视频").disabled, false);
        assert.equal(runButton("准备合成成片").disabled, true, "one usable shot is not a full timeline");
        assert.ok(runHost.textContent?.includes("累计已结算 0.5 积分"));
        await act(async () => {
            runButton("准备所选镜头视频").click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        assert.equal(preparations.length, 1);
        assert.equal(preparations[0].kind, "video");
        assert.deepEqual(preparations[0].shotIds, ["shot-1"]);
        assert.equal(approvals.length, 0, "preparation must not approve or submit billable generation");
        assert.ok(runHost.textContent?.includes("待确认 1 积分"));
        assert.equal(runButton("准备所选镜头视频").disabled, true, "do not duplicate pending quotes or adopted shots");
        const edit = runHost.querySelector(".wb-run-shot textarea");
        assert.ok(edit);
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(edit, "修改后的画面");
            edit.dispatchEvent(new dom.Event("input", { bubbles: true }));
        });
        assert.equal(runButton("准备所选镜头视频").disabled, true, "unsaved plan changes block generation");
        assert.equal(runButton("保存方案后再确认").disabled, true, "local unsaved changes also block approving the old prepared stage");
        await act(async () => {
            runButton("重新载入服务器方案").click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        await act(async () => {
            runButton("确认生成").click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        assert.deepEqual(approvals, ["step-fixture"]);
        assert.equal(playbackRequests.length, 0, "never load the full video when opening the run");
        const source = runHost.querySelector<HTMLButtonElement>(".wb-shot-time");
        assert.ok(source);
        await act(async () => source.click());
        assert.ok(playbackRequests.length > 0 && playbackRequests.every((key) => key === "resource:clip"));
        assert.ok(runHost.querySelector(".wb-shot-player video"));
        await act(async () => source.click());
        assert.equal(runHost.querySelector(".wb-shot-player video"), null);
        assert.equal(runHost.querySelector('[aria-label="视频用图方式"]'), null);
        const uploadShotImage = async (button: string) => {
            await act(async () => runButton(button).click());
            const imageInput = runHost.querySelector('.wb-shot-chooser input[type="file"]');
            assert.ok(imageInput);
            await act(async () => {
                Object.defineProperty(imageInput, "files", { configurable: true, value: [new File(["image"], "test.png", { type: "image/png" })] });
                imageInput.dispatchEvent(new dom.Event("change", { bubbles: true }));
                await new Promise((resolve) => setTimeout(resolve, 10));
            });
        };
        await uploadShotImage("添加图片");
        const thumb = runHost.querySelector<HTMLButtonElement>('[aria-label="编辑参考图 1"]');
        assert.ok(thumb, "uploaded image must enter the draft");
        assert.equal(savedImages.length, 0);
        await act(async () => thumb.click());
        const replacement = runHost.querySelector<HTMLButtonElement>('[aria-label="替换为本次素材 1"]');
        assert.ok(replacement);
        await act(async () => replacement.click());
        const ordinary = runButton("普通参考");
        assert.equal(ordinary.getAttribute("aria-checked"), "true");
        await act(async () => {
            ordinary.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        });
        assert.equal(runButton("首尾帧").getAttribute("aria-checked"), "true");
        assert.equal(document.activeElement, runButton("首尾帧"));
        await uploadShotImage("添加尾帧");
        const editFrame = async (label: string) => {
            const button = runHost.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]');
            assert.ok(button, label);
            await act(async () => button.click());
        };
        assert.ok(runHost.querySelector('[aria-label="编辑尾帧"]'));
        assert.ok(!runHost.querySelector(".wb-shot-toolbar")!.textContent?.includes("添加"));
        await editFrame("编辑首帧");
        await editFrame("后移参考图");
        assert.equal(runHost.querySelector('[aria-label="编辑尾帧"]')?.getAttribute("aria-expanded"), "true");
        await editFrame("编辑首帧");
        await act(async () => runButton("移除并将尾帧改为首帧").click());
        assert.equal(runHost.querySelector('[aria-label="编辑尾帧"]'), null);
        const details = runHost.querySelector<HTMLElement>(".wb-shot-direction > summary");
        assert.ok(details);
        await act(async () => details.click());
        assert.ok(runHost.textContent?.includes("原片中是雨后的街道"));
        const writeDirection = async (name: string, text: string) => {
            const field = runHost.querySelector<HTMLTextAreaElement>(".wb-shot-direction textarea[name=" + name + "]");
            assert.ok(field);
            await act(async () => {
                Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
                field.dispatchEvent(new dom.Event("input", { bubbles: true }));
            });
        };
        await writeDirection("imageGenerationPrompt", "@图片2 的旅人");
        assert.equal(runButton("保存方案修改").disabled, true);
        assert.ok(runHost.textContent?.includes("第 1 镜：@图片2 在「静帧描述」"));
        await act(async () => runButton("定位第 1 镜的问题").click());
        assert.equal(document.activeElement, runHost.querySelector(".wb-run-disclosure"));
        await writeDirection("imageGenerationPrompt", "@图片1 的旅人");
        await act(async () => runButton("动作").click());
        await writeDirection("videoMotionPrompt", "右手触到门把");
        assert.equal(runButton("保存方案修改").disabled, false);
        await act(async () => runButton("保存方案修改").click());
        assert.deepEqual(savedImages, [["photo"]]);
        assert.equal(workflow.run.plan.shots[0].videoReferenceMode, "frames");
        assert.deepEqual(workflow.run.input.referenceResourceIds, ["clip", "photo"]);
        assert.equal(workflow.run.plan.shots[0].sourceStartMs, 1250);
        assert.equal(workflow.run.plan.shots[0].sourceObservation, "原片中是雨后的街道");
        assert.equal(workflow.run.plan.shots[0].imageGenerationPrompt, "@图片1 的旅人");
        assert.equal(workflow.run.plan.shots[0].videoMotionPrompt, "右手触到门把");
        assert.equal(workflow.run.plan.shots[1].continuityFromShotId, "shot-1");
        assert.equal(workflow.run.plan.shots[1].referenceResourceIds.length, 0);
        const move = runHost.querySelector<HTMLButtonElement>('[aria-label="上移镜头2"]');
        assert.ok(move);
        await act(async () => move.click());
        assert.equal(runButton("保存方案修改").disabled, true);
        assert.ok(runHost.textContent?.includes("首镜不能承接"));
        await act(async () => runButton("取消承接").click());
        assert.equal(runButton("保存方案修改").disabled, false);
        assert.equal(preparations.length, 1, "changing references must not prepare another generation");
        assert.equal(approvals.length, 1);
    } finally {
        await act(async () => runRoot.unmount());
        runClient.clear();
        runHost.remove();
    }
    console.log("workbench run plan and approval: passed");
    const posterApi = await import("../../src/lib/video-poster");
    const uploadedMetadata: resourcesApi.ResourceUploadMeta[] = [];
    const revoked: string[] = [];
    const originalCreateURL = URL.createObjectURL;
    const originalRevokeURL = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:workbench-video-fixture";
    URL.revokeObjectURL = (url) => {
        revoked.push(url);
    };
    mock.module("@/lib/video-poster", () => ({
        ...posterApi,
        captureVideoPoster: async (_source: string, options: { signal?: AbortSignal }) => {
            assert.equal(options.signal?.aborted, false);
            return { width: 1920, height: 1080, durationMs: 12_000 };
        },
    }));
    mock.module("@/services/api/resources", () => ({
        ...resourcesApi,
        uploadResourceFile: async (_file: File, kind: string, meta: resourcesApi.ResourceUploadMeta) => {
            assert.equal(kind, "video");
            uploadedMetadata.push(meta);
            return { id: "uploaded-reference", kind, status: "ready", width: meta.width, height: meta.height, durationMs: meta.durationMs, size: 10 } as resourcesApi.RemoteResource;
        },
        getResource: async (id: string) => ({ id, kind: "video", status: "ready", durationMs: 12_000, size: 10 }) as resourcesApi.RemoteResource,
    }));
    const commerceHost = document.createElement("div");
    document.body.append(commerceHost);
    const commerceRoot = createRoot(commerceHost);
    const commerceClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
        await act(async () =>
            commerceRoot.render(
                <StrictMode>
                    <QueryClientProvider client={commerceClient}>
                        <RouterProvider
                            router={createMemoryRouter([{ path: "*", element: <WorkbenchRunPage /> }], {
                                initialEntries: ["/toolbox/video?flowTool=flow-tool&ecommerceProjectId=owned-commerce&ecommerceProjectRevision=7&ecommerceRoundId=round-2&productContext=untrusted"],
                            })}
                        />
                    </QueryClientProvider>
                </StrictMode>,
            ),
        );
        for (let index = 0; index < 4; index++)
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
            });
        assert.equal(directoryProjects.at(-1), "owned-commerce");
        assert.equal(runScopes.at(-1), "owned-commerce");
        assert.ok(commerceHost.textContent?.includes("返回商品项目"));
        const uploadInput = commerceHost.querySelector('input[type="file"]');
        assert.ok(uploadInput);
        await act(async () => {
            Object.defineProperty(uploadInput, "files", { configurable: true, value: [new File(["video"], "reference.mp4", { type: "video/mp4" })] });
            uploadInput.dispatchEvent(new dom.Event("change", { bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        assert.equal(uploadedMetadata.length, 1);
        assert.equal(uploadedMetadata[0].durationMs, 12_000);
        assert.equal(uploadedMetadata[0].width, 1920);
        assert.equal(uploadedMetadata[0].height, 1080);
        assert.ok(revoked.includes("blob:workbench-video-fixture"));
        const brief = commerceHost.querySelector("textarea");
        assert.ok(brief);
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(brief, "用已确认商品资料制作视频");
            brief.dispatchEvent(new dom.Event("input", { bubbles: true }));
        });
        const createButton = Array.from(commerceHost.querySelectorAll("button")).find((button) => button.textContent === "建立制作任务");
        assert.ok(createButton);
        assert.equal(createButton.disabled, false);
        await act(async () => {
            createButton.click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        assert.equal(createdRuns.length, 1);
        assert.equal(createdRuns[0].ecommerceProjectId, "owned-commerce");
        assert.equal(createdRuns[0].ecommerceProjectRevision, 7);
        assert.equal(createdRuns[0].ecommerceRoundId, "round-2");
        assert.deepEqual(createdRuns[0].referenceResourceIds, ["uploaded-reference"]);
        assert.equal(Object.hasOwn(createdRuns[0], "productContext"), false);
    } finally {
        await act(async () => commerceRoot.unmount());
        commerceClient.clear();
        commerceHost.remove();
        URL.createObjectURL = originalCreateURL;
        URL.revokeObjectURL = originalRevokeURL;
    }
    console.log("workbench run commerce scope and video metadata: passed");
    const authApi = await import("../../src/services/api/auth");
    const guardFeatures = { ...useUserStore.getState().features, videoWorkbenchEnabled: false, ecommerceEnabled: true, ecommerceVideoEnabled: true };
    useUserStore.setState({ features: guardFeatures });
    mock.module("@/services/api/auth", () => ({ ...authApi, getFeatureAvailability: async () => ({ features: guardFeatures }) }));
    const { RequireVideoWorkbench } = await import("../../src/components/auth/require-feature");
    for (const scenario of [
        { path: "/toolbox/video?flowTool=flow-tool&ecommerceProjectId=owned-commerce", projectId: "", allowed: true },
        { path: "/toolbox/video?ecommerceProjectId=owned-commerce", projectId: "", allowed: false },
        { path: "/toolbox/video?run=run-commerce", projectId: "owned-commerce", allowed: true },
        { path: "/toolbox/video?run=run-commerce&ecommerceProjectId=owned-commerce", projectId: "", allowed: false },
    ]) {
        workflow.run.ecommerceProjectId = scenario.projectId;
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        try {
            await act(async () =>
                root.render(
                    <QueryClientProvider client={client}>
                        <MemoryRouter initialEntries={[scenario.path]}>
                            <RequireVideoWorkbench>
                                <span data-guard-content>allowed</span>
                            </RequireVideoWorkbench>
                        </MemoryRouter>
                    </QueryClientProvider>,
                ),
            );
            for (let index = 0; index < 4; index++)
                await act(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                });
            assert.equal(Boolean(host.querySelector("[data-guard-content]")), scenario.allowed, scenario.path);
        } finally {
            await act(async () => root.unmount());
            client.clear();
            host.remove();
        }
    }
    console.log("workbench route authoritative commerce feature guard: passed");
} finally {
    dom.happyDOM.abort();
}
