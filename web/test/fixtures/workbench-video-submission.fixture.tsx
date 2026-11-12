import assert from "node:assert/strict";
import { mock } from "bun:test";
import { Window } from "happy-dom";
import type { AiConfig } from "../../src/stores/use-config-store";
import type { ModelQuoteRequest } from "../../src/services/api/logical-models";
import type { GenerationTask } from "../../src/services/api/task-center";
import type { WorkbenchTool } from "../../src/services/api/workbench";
import type { PrecisionImagePlan, PrecisionJob } from "../../src/services/ecommerce-precision";
import type { EcommercePrecisionDraft, EcommerceVideoDraft } from "../../src/services/api/ecommerce";
import type { EcommerceVideoInput, EcommerceVideoQuote, EcommerceVideoRun } from "../../src/services/api/ecommerce-video";
import type { ReactNode } from "react";
import type { GalleryActions, GalleryBatch } from "../../src/pages/workbench/workbench-gallery";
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
const storedValues = new Map<string, string>();
let failPendingVideoRead = false;
const storage = {
    getItem: async (key: string) => {
        if (failPendingVideoRead && key.startsWith("ecommerce-video-submission:")) {
            failPendingVideoRead = false;
            throw new Error("模拟视频提交记录读取失败");
        }
        return storedValues.get(key) || null;
    },
    setItem: async (key: string, value: string) => {
        storedValues.set(key, value);
    },
    removeItem: async (key: string) => {
        storedValues.delete(key);
    },
};
mock.module("@/lib/localforage-storage", () => ({ localForageStorage: storage, localForageStorageForScope: () => storage, removeScopedStorageByPrefix: async () => {} }));
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const antd = await import("antd");
const errors: string[] = [];
const app = { message: { error: (v: string) => errors.push(v), warning: (v: string) => errors.push(v), info: (v: string) => errors.push(v), success() {} }, modal: {} };
mock.module("antd", () => ({ ...antd, App: { useApp: () => app } }));
const stores = await import("../../src/stores/use-config-store");
let config: AiConfig;
mock.module("@/stores/use-config-store", () => ({ ...stores, useEffectiveConfig: () => config }));
const api = await import("../../src/services/api/workbench");
const requests: Parameters<typeof api.createWorkbenchTask>[0][] = [];
let precisionTransport = false;
let catalog: WorkbenchTool[] = [];
const workbenchDirectorySurfaces: Array<string | undefined> = [];
const taskReceipt = (id: string, type = "image", prompt = ""): GenerationTask => ({ id, type, status: "queued", prompt, attempts: 0, createdAt: "2026-11-12T00:00:00Z", updatedAt: "2026-11-12T00:00:00Z" });
const resourceResolutions = new Map<string, (url: string) => void>();
const listRequests: Array<Parameters<typeof api.listWorkbenchTasks>[4]> = [];
let listPage: (options: Parameters<typeof api.listWorkbenchTasks>[4]) => GenerationTask[] = () => [];
mock.module("@/services/api/workbench", () => ({
    ...api,
    listWorkbenchTools: async (_kind: string, _signal?: AbortSignal, _admin?: boolean, surface?: "ecommerce") => {
        workbenchDirectorySurfaces.push(surface);
        return { tools: catalog };
    },
    listWorkbenchTasks: async (_kind: string, _limit: number, _active: boolean, _signal: AbortSignal, options: Parameters<typeof api.listWorkbenchTasks>[4]) => {
        listRequests.push(options);
        return listPage(options);
    },
    resolveWorkbenchResourceURL: (resourceId: string) => (precisionTransport ? Promise.resolve(`/resources/${resourceId}`) : new Promise<string>((resolve) => resourceResolutions.set(resourceId, resolve))),
    createWorkbenchTask: async (input: Parameters<typeof api.createWorkbenchTask>[0]) => {
        requests.push(input);
        if (precisionTransport) return taskReceipt(`precision-image-${requests.length}`, "image", input.prompt);
        throw new Error("transport boundary reached");
    },
}));
const resources = await import("../../src/services/api/resources");
let finishUpload: undefined | ((resource: { id: string }) => void);
mock.module("@/services/api/resources", () => ({
    ...resources,
    uploadResourceFile: (file: File) =>
        precisionTransport
            ? Promise.resolve({ id: file.name.replace(/\.png$/, "") })
            : new Promise<{ id: string }>((resolve) => {
                  finishUpload = resolve;
              }),
}));
const generationApi = await import("../../src/services/api/generation-task");
const planningPreparations: Parameters<typeof generationApi.prepareBackendGenerationTask>[0][] = [];
mock.module("@/services/api/generation-task", () => ({
    ...generationApi,
    prepareBackendGenerationTask: async (input: Parameters<typeof generationApi.prepareBackendGenerationTask>[0]) => {
        planningPreparations.push(input);
        return { projectId: input.projectId, type: input.mode, prompt: input.prompt, input: { metadata: input.metadata } };
    },
}));
const taskApi = await import("../../src/services/api/task-center");
const planningRequests: Parameters<typeof taskApi.createGenerationTask>[0][] = [];
const queriedReceipts: string[] = [];
let galleryProps: { batches: GalleryBatch[]; actions: GalleryActions; hasMore?: boolean; onLoadMore?: () => void; onExport?: () => void; progress?: ReactNode };
mock.module("../../src/pages/workbench/workbench-gallery", () => ({
    WorkbenchGallery: (props: typeof galleryProps) => {
        galleryProps = props;
        return props.progress || null;
    },
}));
const videoQuotes: EcommerceVideoInput[] = [];
const videoCreates: Array<EcommerceVideoInput & { projectId: string; idempotencyKey: string; quoteSignature: string }> = [];
const videoRuns = new Map<string, EcommerceVideoRun>();
let videoListedRuns: EcommerceVideoRun[] = [];
let loseVideoReceipt = false;
const videoQuote: EcommerceVideoQuote = {
    targetSeconds: 60,
    segmentCount: 6,
    segments: Array.from({ length: 6 }, (_, index) => ({ index: index + 1, generateSeconds: 10, keepSeconds: 10 })),
    videoMicrocredits: 600,
    textMicrocredits: 100,
    totalMicrocredits: 700,
    quoteSignature: "frozen-video-quote",
};
let currentVideoQuote = videoQuote;
mock.module("@/services/api/ecommerce-video", () => ({
    quoteEcommerceVideo: async (input: EcommerceVideoInput) => {
        videoQuotes.push(input);
        return { quote: currentVideoQuote };
    },
    listEcommerceVideoRuns: async () => ({ runs: videoListedRuns }),
    createEcommerceVideoRun: async (input: (typeof videoCreates)[number]) => {
        videoCreates.push(input);
        let run = videoRuns.get(input.idempotencyKey);
        if (!run) {
            if (input.quoteSignature !== currentVideoQuote.quoteSignature) throw new Error("报价已变化，请确认新报价");
            run = {
                id: `video-run-${videoRuns.size + 1}`,
                idempotencyKey: input.idempotencyKey,
                projectId: input.projectId,
                modelSelection: input.modelSelection,
                prompt: input.prompt,
                status: "queued",
                stage: "planning",
                currentSegment: 0,
                segmentCount: 6,
                targetSeconds: 60,
                segments: videoQuote.segments,
                canRetry: false,
                createdAt: "2026-11-13T00:00:00Z",
                updatedAt: "2026-11-13T00:00:00Z",
            };
            videoRuns.set(input.idempotencyKey, run);
        }
        if (loseVideoReceipt) {
            loseVideoReceipt = false;
            throw new Error("模拟已受理但回执丢失");
        }
        return { run };
    },
    retryEcommerceVideoRun: async () => {
        throw new Error("unexpected retry");
    },
    stopEcommerceVideoRun: async () => {
        throw new Error("unexpected stop");
    },
}));
let exported: readonly { resourceId?: string }[] = [];
mock.module("@/pages/ecommerce/export", () => ({
    startEcommerceDownload: (items: typeof exported) => {
        exported = items;
        return true;
    },
    exportEcommerceOutputs: async () => {
        throw new Error("unexpected fallback export");
    },
}));
let chooseModel: (value: string) => void;
mock.module("@/components/model-picker", () => ({
    ModelPicker: (props: { onChange: typeof chooseModel }) => {
        chooseModel = props.onChange;
        return null;
    },
}));
const plannedImages: PrecisionImagePlan[] = [
    { index: 1, intent: "首屏卖点", prompt: "保留商品正面标签，干净的晨光场景", composition: "商品置于画面右下，左上留白", copy: "每一天，都清新", references: [{ resourceId: "product-front", kind: "image", role: "reference" }] },
    { index: 2, intent: "材质细节", prompt: "放大商品材质细节，侧光呈现真实纹理", composition: "中心微距构图，边缘渐隐", copy: "细节，经得起放大", references: [{ resourceId: "product-detail", kind: "image", role: "reference" }] },
];
mock.module("@/services/api/task-center", () => ({
    ...taskApi,
    createGenerationTask: async (input: Parameters<typeof taskApi.createGenerationTask>[0]) => {
        planningRequests.push(input);
        return taskReceipt("precision-planning", "text", input.prompt);
    },
    waitForGenerationTask: async () => ({ ...taskReceipt("precision-planning", "text"), status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify({ images: plannedImages }) }) }),
    queryGenerationTask: async (id: string) => {
        queriedReceipts.push(id);
        return taskReceipt(id);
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
let promptValue = "";
let mentionReferences: Array<{ storageKey?: string }> = [];
mock.module("../../src/pages/workbench/workbench-composer", () => ({
    ...composer,
    ComposerFooter: (props: { onSubmit(): void }) => {
        submit = props.onSubmit;
        return null;
    },
}));
mock.module("@/components/canvas/canvas-resource-mention-textarea", () => ({
    CanvasResourceMentionTextarea: (props: { value: string; onChange(value: string): void; references: Array<{ storageKey?: string }> }) => {
        setPrompt = props.onChange;
        promptValue = props.value;
        mentionReferences = props.references;
        return null;
    },
}));
const { useCreationPreferencesStore } = await import("../../src/stores/use-creation-preferences-store");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { defaultModelCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { WorkbenchPage } = await import("../../src/pages/workbench/image-workbench-page");
useUserStore.setState({ features: { ...useUserStore.getState().features, creditsEnabled: true } });
try {
    for (const supportedAudio of [false, true]) {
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
                    scope: "system",
                    baseUrl: "/api",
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
        try {
            await act(async () =>
                root.render(
                    <MemoryRouter>
                        <WorkbenchPage kind="video" />
                    </MemoryRouter>,
                ),
            );
            assert.ok(setPrompt);
            assert.ok(submit);
            assert.equal(workbenchDirectorySurfaces.at(-1), undefined, "普通工作台不得使用电商目录身份");
            await act(async () => setPrompt!("测试提示词"));
            await act(async () => submit!());
            const request = requests.pop();
            assert.ok(request, errors.join(";"));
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
            host.remove();
        }
    }
    config = structuredClone(config!);
    const videoReferences = config.channels[0].modelCosts![0].capabilityConfig!.video!.references;
    videoReferences.maxImages = 1;
    videoReferences.maxVideos = 0;
    videoReferences.maxAudios = 0;
    errors.length = 0;
    const ecommerceAddress = "/ecommerce?project=product-draft&focus=chosen-image&tool=outside-tool&ref=outside-ref";
    let sendReference: undefined | ((resourceId: string) => void);
    let nextRequest = 0;
    function EmbeddedVideo() {
        const location = useLocation();
        const [active, setActive] = useState(true);
        const [reference, setReference] = useState<{ requestId: string; resourceId: string }>();
        sendReference = (resourceId) => {
            setReference({ requestId: String(++nextRequest), resourceId });
            setActive(true);
        };
        return (
            <>
                <output data-testid="location">{location.pathname + location.search}</output>
                <output data-testid="video-active">{String(active)}</output>
                <button type="button" data-testid="show-video" onClick={() => setActive(true)}>
                    商品视频
                </button>
                <WorkbenchPage kind="video" embedded={{ active, reference, onShowImages: () => setActive(false) }} />
            </>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const assertAddress = () => assert.equal(host.querySelector('[data-testid="location"]')?.textContent, ecommerceAddress);
    const click = async (selector: string) => {
        const button = host.querySelector<HTMLButtonElement>(selector);
        assert.ok(button, selector);
        await act(async () => button.click());
        assertAddress();
    };
    const showImages = async () => {
        const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.includes("商品图片"));
        assert.ok(button, "内嵌视频应提供返回商品图片的按钮");
        await act(async () => button.click());
        assert.equal(host.querySelector('[data-testid="video-active"]')?.textContent, "false");
        assertAddress();
    };
    const handoff = async (resourceId: string) => {
        assert.ok(sendReference);
        await act(async () => sendReference!(resourceId));
        assertAddress();
    };
    const finishResource = async (resourceId: string) => {
        const resolve = resourceResolutions.get(resourceId);
        assert.ok(resolve, `missing resource request: ${resourceId}`);
        resourceResolutions.delete(resourceId);
        await act(async () => resolve(`/${resourceId}.png`));
        assertAddress();
    };
    const assertFirstFrame = (resourceId: string) => {
        assert.equal(host.querySelectorAll(".wb-ref").length, 1);
        assert.equal(host.querySelector(".wb-ref-media img")?.getAttribute("src"), `/${resourceId}.png`);
        assert.equal(host.querySelector(".wb-ref-role")?.textContent, "首帧");
        assert.deepEqual(
            mentionReferences.map((reference) => reference.storageKey),
            [resources.resourceStorageKey(resourceId)],
        );
    };
    try {
        await act(async () =>
            root.render(
                <MemoryRouter initialEntries={[ecommerceAddress]}>
                    <EmbeddedVideo />
                </MemoryRouter>,
            ),
        );
        assertAddress();
        assert.equal(resourceResolutions.has("outside-ref"), false);
        await act(async () => setPrompt!("保留商品视频镜头描述"));
        await handoff("first-image");
        await finishResource("first-image");
        assertFirstFrame("first-image");

        await showImages();
        await click('[data-testid="show-video"]');
        assert.equal(host.querySelector('[data-testid="video-active"]')?.textContent, "true");
        assert.equal(promptValue, "保留商品视频镜头描述");
        assertFirstFrame("first-image");

        await handoff("slow-image");
        await handoff("latest-image");
        await finishResource("latest-image");
        await finishResource("slow-image");
        assertFirstFrame("latest-image");

        await handoff("hidden-image");
        await showImages();
        await finishResource("hidden-image");
        assert.equal(host.querySelector('[data-testid="video-active"]')?.textContent, "false");
        await click('[data-testid="show-video"]');
        assert.equal(promptValue, "保留商品视频镜头描述");
        assertFirstFrame("hidden-image");

        await handoff("reset-image");
        await click('[aria-label="重置创作面板"]');
        await finishResource("reset-image");
        assert.equal(host.querySelectorAll(".wb-ref").length, 0);
        assert.equal(promptValue, "");

        const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]');
        assert.ok(fileInput);
        Object.defineProperty(fileInput, "files", { configurable: true, value: [new File(["upload"], "upload.png", { type: "image/png" })] });
        await act(async () => {
            fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }));
        });
        assert.ok(finishUpload);
        assert.equal(host.querySelectorAll(".wb-ref").length, 1);
        assert.equal(host.querySelector(".wb-ref-role")?.textContent, "首帧");
        assert.ok(host.querySelector(".wb-ref-progress"));
        await handoff("replacement-image");
        await finishResource("replacement-image");
        assertFirstFrame("replacement-image");
        await act(async () => finishUpload!({ id: "late-upload" }));
        assertFirstFrame("replacement-image");
        assert.equal(host.querySelector(".wb-ref-progress"), null);
        assertAddress();
        assert.equal(resourceResolutions.has("outside-ref"), false);
        assert.equal(requests.length, 0, "内嵌交接和切换不应提交生成任务");
        assert.deepEqual(errors, []);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
    precisionTransport = true;
    const imageCapability = defaultModelCapabilityConfig("openai-image");
    imageCapability.image!.references.maxImages = 4;
    imageCapability.image!.maxOutputs = 4;
    const textCapability = defaultModelCapabilityConfig("openai");
    textCapability.text!.references.maxImages = 4;
    config = {
        ...stores.defaultConfig,
        model: "test::image",
        imageModel: "test::image",
        channels: [
            stores.createModelChannel({
                id: "test",
                scope: "system",
                baseUrl: "/api",
                apiKey: "fixture-only",
                models: ["image", "planner"],
                modelCosts: [
                    { model: "image", capability: "image", protocol: "openai-image", capabilityConfig: imageCapability, billingMode: "fixed_request", unitPriceMicrocredits: 0 },
                    { model: "planner", capability: "text", protocol: "openai", capabilityConfig: textCapability, billingMode: "fixed_request", unitPriceMicrocredits: 0 },
                ],
            }),
        ],
    };
    catalog = [{ id: "product-tool", kind: "image", categoryId: "product", name: "商品海报", subtitle: "", description: "", sortOrder: 0, enabled: true, recommended: true, supportedModes: ["image"], presets: [], skillRefs: [] }];
    useCreationPreferencesStore.setState({ hydrated: true, preferences: { image: { ratio: "1:1", count: "2" } } });
    const { getActiveUserScope } = await import("../../src/lib/user-scope");
    const { savePrecisionJob, readPrecisionJob } = await import("../../src/services/ecommerce-precision");
    const scope = getActiveUserScope();
    const precisionHost = document.createElement("div");
    document.body.append(precisionHost);
    let precisionRoot = createRoot(precisionHost);
    const precisionClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    let projectId: string | undefined;
    let initialDraft: EcommercePrecisionDraft | undefined;
    let currentDraft: EcommercePrecisionDraft | undefined;
    let submittedDraft: EcommercePrecisionDraft | undefined;
    let productVideoTarget = "";
    let productVideoEnabled = true;
    const renderPrecision = async () => {
        await act(async () =>
            precisionRoot.render(
                <QueryClientProvider client={precisionClient}>
                    <MemoryRouter>
                        <WorkbenchPage
                            kind="image"
                            embedded={{
                                active: true,
                                onShowImages() {},
                                ...(productVideoEnabled
                                    ? {
                                          onShowVideos: (resourceId?: string) => {
                                              productVideoTarget = resourceId || "";
                                          },
                                      }
                                    : {}),
                            }}
                            precision={{
                                scope,
                                projectId,
                                draft: initialDraft,
                                planningModel: "test::planner",
                                problem: "",
                                onDraftChange: (draft) => {
                                    currentDraft = draft;
                                },
                                ensureProject: async (draft) => {
                                    submittedDraft = draft;
                                    return "product-project";
                                },
                            }}
                        />
                    </MemoryRouter>
                </QueryClientProvider>,
            ),
        );
    };
    const continueSaved = async () => {
        const button = Array.from(precisionHost.querySelectorAll("button")).find((item) => item.textContent === "继续处理");
        assert.ok(button, "恢复记录应提供继续处理入口");
        await act(async () => button.click());
    };
    try {
        errors.length = 0;
        listRequests.length = 0;
        await renderPrecision();
        assert.equal(workbenchDirectorySurfaces.at(-1), "ecommerce", "商品图片工具使用电商目录身份");
        assert.ok(galleryProps.actions.makeVideo, "普通视频关闭时电商成果仍能做成商品视频");
        await act(async () => galleryProps.actions.makeVideo!({ kind: "image", key: "front", taskId: "front-task", url: "/resources/front", resourceId: "front" }));
        assert.equal(productVideoTarget, "front");
        productVideoEnabled = false;
        await act(async () => useUserStore.setState({ features: { ...useUserStore.getState().features, videoWorkbenchEnabled: true } }));
        await renderPrecision();
        assert.equal(galleryProps.actions.makeVideo, undefined, "电商视频关闭时不能回退到普通视频入口");
        productVideoEnabled = true;
        await act(async () => useUserStore.setState({ features: { ...useUserStore.getState().features, imageWorkbenchEnabled: false, videoWorkbenchEnabled: false } }));
        await renderPrecision();
        assert.equal(listRequests.length, 0, "未保存项目不得读取账号级作品");
        await act(async () => setPrompt!("为同一商品生成两张有不同卖点的海报"));
        const input = precisionHost.querySelector<HTMLInputElement>('input[type="file"]');
        assert.ok(input);
        Object.defineProperty(input, "files", { configurable: true, value: [new File(["front"], "product-front.png", { type: "image/png" }), new File(["detail"], "product-detail.png", { type: "image/png" })] });
        await act(async () => input.dispatchEvent(new dom.Event("change", { bubbles: true })));
        assert.equal(precisionHost.querySelectorAll(".wb-ref").length, 2);
        await act(async () => submit!());
        assert.equal(planningRequests.length, 1, errors.join(";") || precisionHost.textContent || "应只提交一个规划任务");
        assert.equal(submittedDraft?.prompt, "为同一商品生成两张有不同卖点的海报");
        assert.equal(submittedDraft?.references.length, 2, "提交时先保存当前工具素材与描述");
        assert.ok(listRequests.every((options) => options?.projectId === "product-project"));
        assert.equal(planningPreparations[0].mode, "text");
        assert.equal(planningPreparations[0].config.model, "test::planner");
        assert.deepEqual(
            planningPreparations[0].referenceImages?.map((ref) => ref.storageKey),
            [resources.resourceStorageKey("product-front"), resources.resourceStorageKey("product-detail")],
        );
        assert.equal(requests.length, 2, "两张图应拆为两个任务，而不是相同提示词多张生成");
        assert.deepEqual(
            requests.map((request) => request.parameters?.count),
            [1, 1],
        );
        assert.deepEqual(
            requests.map((request) => request.references?.map((ref) => ref.resourceId)),
            [["product-front"], ["product-detail"]],
        );
        for (const [index, request] of requests.entries()) {
            assert.ok(request.prompt.includes(plannedImages[index].prompt));
            assert.ok(request.prompt.includes(plannedImages[index].composition));
            assert.ok(request.prompt.includes(plannedImages[index].copy));
            assert.equal(request.ecommerceProjectId, "product-project");
            assert.equal(request.toolId, "product-tool");
            assert.equal(request.batch?.index, index);
            assert.equal(request.batch?.count, 2);
        }
        assert.notEqual(requests[0].prompt, requests[1].prompt);
        assert.equal(requests[0].batch?.id, requests[1].batch?.id);
        assert.equal(await readPrecisionJob(scope, "product-project"), null, "全部提交成功后应移除恢复记录");
        assert.deepEqual(errors, []);

        await act(async () => precisionRoot.unmount());
        const saved: PrecisionJob = {
            id: "resume-batch",
            projectId: "product-project",
            createdAt: "2026-11-12T00:00:00Z",
            input: { toolId: "product-tool", prompt: "恢复海报", count: 2, parameters: { size: "1024x1024" }, references: plannedImages.flatMap((image) => image.references), skillRefs: [] },
            modelSelection: "test::image",
            toolName: "商品海报",
            target: { route: "workbench", model: "image", channelId: "test" },
            generationOptions: { size: "1024x1024", quality: "auto", imageResolution: "auto", imageParameters: "{}", transparentBackground: "false", systemPrompt: "" },
            planningTaskId: "precision-planning",
            images: plannedImages,
            receipts: { 0: "already-created" },
            submittingIndex: 0,
        };
        projectId = "product-project";
        await savePrecisionJob(scope, projectId, saved);
        await savePrecisionJob(scope, "other-project", { ...saved, projectId: "other-project" });
        requests.length = 0;
        precisionRoot = createRoot(precisionHost);
        await renderPrecision();
        await continueSaved();
        assert.equal(planningRequests.length, 1, "恢复已完成规划不得再次分析");
        assert.ok(queriedReceipts.includes("already-created"), "恢复时应验证已知回执");
        assert.equal(requests.length, 1, "已有回执的第1张不得重复提交");
        assert.equal(requests[0].batch?.index, 1);
        assert.ok(requests[0].prompt.includes(plannedImages[1].prompt));
        assert.deepEqual(
            requests[0].references?.map((ref) => ref.resourceId),
            ["product-detail"],
        );
        assert.equal(await readPrecisionJob(scope, projectId), null);
        assert.equal((await readPrecisionJob(scope, "other-project"))?.id, saved.id, "完成当前项目不会清除其他项目进度");

        await act(async () => precisionRoot.unmount());
        await savePrecisionJob(scope, projectId, { ...saved, receipts: {}, submittingIndex: 1 });
        requests.length = 0;
        precisionRoot = createRoot(precisionHost);
        await renderPrecision();
        await continueSaved();
        assert.equal(requests.length, 0, "提交回执不确定时不能重复下单");
        assert.ok(precisionHost.textContent?.includes("提交回执未确认"));
        assert.equal((await readPrecisionJob(scope, projectId))?.submittingIndex, 1);
        assert.equal(planningRequests.length, 1);

        await act(async () => precisionRoot.unmount());
        await savePrecisionJob(scope, projectId, { ...saved, submittingIndex: 1 });
        const laterReceipt = { ...taskReceipt("recovered-receipt"), clientContext: { batchId: saved.id, batchIndex: 1, batchCount: 2 } };
        listPage = (options) => (options?.before ? [laterReceipt] : Array.from({ length: 100 }, (_, index) => taskReceipt(`newer-${index}`)));
        precisionRoot = createRoot(precisionHost);
        await renderPrecision();
        await continueSaved();
        assert.equal(requests.length, 0, "第二页发现已提交的回执时不得重复创建图片");
        assert.equal(await readPrecisionJob(scope, projectId), null);

        await act(async () => precisionRoot.unmount());
        await savePrecisionJob(scope, projectId, null);
        projectId = "draft-project";
        catalog[0].presets = [{ id: "draft-preset", name: "默认海报", promptTemplate: "默认模板", defaultParameters: { count: 1, size: "1024x1024" } }];
        initialDraft = {
            toolId: "product-tool",
            presetId: "draft-preset",
            prompt: "第一张主视觉，第二张材质细节",
            count: 3,
            parameters: { size: "1024x1536" },
            references: saved.input.references,
            skillRefs: [],
            modelSelection: "test::image",
            generationOptions: { ...saved.generationOptions, size: "1024x1536", imageParameters: '{"seed":17}' },
        };
        const globalBefore = stores.useConfigStore.getState().config;
        const preferencesBefore = useCreationPreferencesStore.getState().preferences;
        const historical = Array.from({ length: 101 }, (_, index) => ({
            ...taskReceipt(`history-${index}`),
            status: "succeeded" as const,
            previewUrl: `/api/resources/asset-${index}/file`,
            resultJson: JSON.stringify({ images: [{ url: `/api/resources/asset-${index}/file`, resourceId: `asset-${index}` }] }),
        }));
        listPage = (options) => (options?.projectId === "draft-project" ? (options.before ? historical.slice(100) : historical.slice(0, 100)) : []);
        listRequests.length = 0;
        precisionRoot = createRoot(precisionHost);
        await renderPrecision();
        assert.equal(currentDraft?.prompt, initialDraft.prompt);
        assert.equal(currentDraft?.count, 3, "恢复草稿不能被预设默认张数覆盖");
        assert.equal(currentDraft?.generationOptions.size, "1024x1536");
        assert.deepEqual(currentDraft?.skillRefs, [], "明确清空 Skills 必须保留");
        assert.equal(currentDraft?.generationOptions.imageParameters, '{"seed":17}');
        assert.equal(precisionHost.querySelectorAll(".wb-ref").length, 2);
        assert.equal(galleryProps.hasMore, true);
        await act(async () => chooseModel("missing::retired-model"));
        assert.equal(currentDraft?.modelSelection, "missing::retired-model", "不可用模型保留显式选择，不能悄悄替换");
        assert.deepEqual(stores.useConfigStore.getState().config, globalBefore, "工具模型选择不写全局配置");
        assert.deepEqual(useCreationPreferencesStore.getState().preferences, preferencesBefore);
        await act(async () => chooseModel("test::image"));
        await act(async () => galleryProps.onExport?.());
        assert.equal(exported.length, 101, "导出必须包含尚未载入画面的历史作品");
        assert.ok(listRequests.some((options) => options?.before === "history-99"));
        await act(async () => galleryProps.onLoadMore?.());
        assert.equal(galleryProps.hasMore, false);
        assert.equal(galleryProps.batches.flatMap((batch) => batch.tasks).length, 101);
        assert.ok(listRequests.every((options) => options?.projectId === "draft-project"));
        await act(async () => precisionRoot.unmount());
        initialDraft = {
            ...initialDraft,
            toolId: undefined,
            presetId: undefined,
            prompt: "保留我自己的描述",
            references: [
                { resourceId: "product-front", kind: "image", slotKey: "正面" },
                { resourceId: "product-front", kind: "image", slotKey: "细节" },
            ],
        };
        precisionRoot = createRoot(precisionHost);
        await renderPrecision();
        assert.equal(currentDraft?.toolId, "product-tool", "空工具草稿应接入推荐工具");
        assert.equal(currentDraft?.prompt, "保留我自己的描述");
        assert.equal(currentDraft?.count, 3);
        const removeFirst = precisionHost.querySelector<HTMLButtonElement>(".wb-ref-remove");
        assert.ok(removeFirst);
        await act(async () => removeFirst.click());
        assert.equal(currentDraft?.references.length, 1, "同一素材出现在不同槽位时移除一项不能同时移除其他项");
    } finally {
        await act(async () => precisionRoot.unmount());
        precisionClient.clear();
        precisionHost.remove();
    }
    const videoCapability = defaultModelCapabilityConfig("newapi-channel-2");
    videoCapability.video!.duration = { selection: "enum", values: [5, 10], default: 5 };
    videoCapability.video!.ratios = ["16:9"];
    videoCapability.video!.defaultRatio = "16:9";
    videoCapability.video!.references.maxImages = 2;
    config = {
        ...stores.defaultConfig,
        videoModel: "test::video",
        model: "test::video",
        channels: [
            stores.createModelChannel({
                id: "test",
                scope: "system",
                baseUrl: "/api",
                models: ["video"],
                modelCosts: [{ model: "video", capability: "video", protocol: "newapi-channel-2", capabilityConfig: videoCapability, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
            }),
        ],
    };
    catalog = [{ id: "video-tool", kind: "video", categoryId: "product", name: "商品视频", subtitle: "", description: "", sortOrder: 0, enabled: true, recommended: true, presets: [], skillRefs: [] }];
    useCreationPreferencesStore.setState({ hydrated: true, preferences: { video: { seconds: "5", ratio: "16:9", videoQuality: "720" } } });
    let restoredVideoDraft: EcommerceVideoDraft = {
        toolId: "video-tool",
        prompt: "先展示外观，再介绍使用场景",
        modelSelection: "test::video",
        targetSeconds: 60,
        count: 2,
        parameters: { ratio: "16:9", resolution: "720" },
        references: [{ resourceId: "product-front", kind: "image", role: "first_frame" }],
        skillRefs: [],
    };
    const videoHost = document.createElement("div");
    document.body.append(videoHost);
    let videoRoot = createRoot(videoHost);
    let videoRestoring = true;
    const videoClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    function ProductVideo({ saved = false }: { saved?: boolean }) {
        const [project, setProject] = useState(saved ? "video-project" : undefined);
        return (
            <WorkbenchPage
                kind="video"
                embedded={{ active: true, onShowImages() {} }}
                videoCreation={{
                    scope,
                    projectId: project,
                    draft: restoredVideoDraft,
                    onDraftChange: (draft) => {
                        restoredVideoDraft = draft;
                    },
                    onStateChange: ({ restoring }) => {
                        videoRestoring = restoring;
                    },
                    ensureProject: async () => {
                        setProject("video-project");
                        return "video-project";
                    },
                }}
            />
        );
    }
    const renderVideo = async (saved = false) => {
        await act(async () =>
            videoRoot.render(
                <QueryClientProvider client={videoClient}>
                    <MemoryRouter>
                        <ProductVideo saved={saved} />
                    </MemoryRouter>
                </QueryClientProvider>,
            ),
        );
        await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    };
    try {
        await renderVideo();
        assert.equal(workbenchDirectorySurfaces.at(-1), "ecommerce", "商品视频目录请求必须带电商 surface");
        assert.equal(restoredVideoDraft.targetSeconds, 60, "成片时长不能被单次模型上限归一");
        assert.equal(restoredVideoDraft.references[0]?.role, "first_frame", "恢复时保留首帧用途");
        assert.ok(videoHost.textContent?.includes("分 6 段续接并合成"));
        assert.equal(videoQuotes.at(-1)?.targetSeconds, 60);
        assert.equal(videoQuotes.at(-1)?.parameters.seconds, undefined);
        loseVideoReceipt = true;
        await act(async () => submit!());
        assert.equal(videoCreates.length, 1);
        assert.equal(videoRestoring, false, "首次保存项目不能将恢复状态卡住");
        const firstKey = videoCreates[0]!.idempotencyKey;
        assert.equal(videoRuns.size, 1);
        currentVideoQuote = { ...videoQuote, totalMicrocredits: 900, quoteSignature: "updated-video-quote" };
        await act(async () => videoRoot.unmount());
        videoRoot = createRoot(videoHost);
        await renderVideo(true);
        assert.equal(videoCreates.length, 1, "刷新不能自动开始付费提交");
        const resume = Array.from(videoHost.querySelectorAll("button")).find((button) => button.textContent === "继续提交");
        assert.ok(resume, "回执丢失后从持久队列恢复");
        await act(async () => resume.click());
        assert.equal(videoCreates[1]!.idempotencyKey, firstKey, "重试必须复用原幂等键");
        assert.equal(videoRuns.size, 1, "报价上涨不能自动创建剩余作品");
        const approvePrice = Array.from(videoHost.querySelectorAll("button")).find((button) => button.textContent === "按新报价继续");
        assert.ok(approvePrice, "最新报价需要用户再次确认");
        await act(async () => approvePrice.click());
        assert.equal(videoRuns.size, 2, "两条作品仅创建两个 run");
        assert.equal(videoCreates.length, 4);
        assert.ok(videoCreates.every((input) => input.targetSeconds === 60 && !JSON.stringify(input).includes("apiKey")));

        await act(async () => videoRoot.unmount());
        config = { ...config, channels: [...config.channels, { ...config.channels[0]!, id: "other" }] };
        const completed = videoRuns.values().next().value!;
        videoListedRuns = [
            {
                ...completed,
                status: "completed",
                stage: "completed",
                input: { ...videoCreates[0]!, modelSelection: { model: "video", channelId: "other" } },
                taskId: "finished-video",
                result: { ...taskReceipt("finished-video", "video"), status: "succeeded", previewUrl: "/resources/finished-video", previewKind: "video" },
            },
        ];
        failPendingVideoRead = true;
        videoRoot = createRoot(videoHost);
        await renderVideo(true);
        assert.equal(videoRestoring, true);
        assert.ok(videoHost.textContent?.includes("模拟视频提交记录读取失败"), "刷新作品不能吞掉提交记录恢复错误");
        const reload = Array.from(videoHost.querySelectorAll("button")).find((button) => button.textContent === "重试读取");
        assert.ok(reload);
        await act(async () => reload.click());
        assert.equal(videoRestoring, false, "重试读取应恢复本地提交记录并解除锁定");
        assert.ok(!videoHost.textContent?.includes("模拟视频提交记录读取失败"));
        const finishedBatch = galleryProps.batches.find((batch) => batch.tasks.some((task) => task.id === "finished-video"));
        assert.ok(finishedBatch);
        await act(async () => galleryProps.actions.reuse(finishedBatch));
        assert.equal(restoredVideoDraft.modelSelection, "other::video", "复用同名模型必须恢复原渠道身份");
        assert.equal(restoredVideoDraft.targetSeconds, 60);
        await act(async () => videoRoot.unmount());
        restoredVideoDraft = { ...restoredVideoDraft, toolId: "removed-tool", presetId: "removed-preset" };
        videoRoot = createRoot(videoHost);
        await renderVideo(true);
        assert.ok(videoHost.textContent?.includes("草稿所用工具当前不可用"), "视频草稿必须显示失效工具的恢复提示");
    } finally {
        await act(async () => videoRoot.unmount());
        videoClient.clear();
        videoHost.remove();
    }
    console.log("ecommerce video continuation and receipt recovery: passed");
    console.log("workbench video submission: passed");
    console.log("workbench precision submission and recovery: passed");
} finally {
    dom.happyDOM.abort();
}
