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
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const antd = await import("antd");
const errors: string[] = [];
const app = { message: { error: (v: string) => errors.push(v), warning: (v: string) => errors.push(v), success() {} }, modal: {} };
mock.module("antd", () => ({ ...antd, App: { useApp: () => app } }));
const stores = await import("../../src/stores/use-config-store");
let config: AiConfig;
mock.module("@/stores/use-config-store", () => ({ ...stores, useEffectiveConfig: () => config }));
const api = await import("../../src/services/api/workbench");
const requests: Parameters<typeof api.createWorkbenchTask>[0][] = [];
const resourceResolutions = new Map<string, (url: string) => void>();
mock.module("@/services/api/workbench", () => ({
    ...api,
    listWorkbenchTools: async () => ({ tools: [] }),
    listWorkbenchTasks: async () => [],
    resolveWorkbenchResourceURL: (resourceId: string) => new Promise<string>((resolve) => resourceResolutions.set(resourceId, resolve)),
    createWorkbenchTask: async (input: Parameters<typeof api.createWorkbenchTask>[0]) => {
        requests.push(input);
        throw new Error("transport boundary reached");
    },
}));
const resources = await import("../../src/services/api/resources");
let finishUpload: undefined | ((resource: { id: string }) => void);
mock.module("@/services/api/resources", () => ({
    ...resources,
    uploadResourceFile: () =>
        new Promise<{ id: string }>((resolve) => {
            finishUpload = resolve;
        }),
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
    console.log("workbench video submission: passed");
} finally {
    dom.happyDOM.abort();
}
