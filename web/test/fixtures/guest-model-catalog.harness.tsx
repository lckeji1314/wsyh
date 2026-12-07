import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ComponentProps } from "react";

const dom = new Window({ url: "http://localhost/" });
Object.defineProperty(dom.Element.prototype, "animate", { configurable: true, value: undefined });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    ResizeObserver: dom.ResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });

const { act, createRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { App, ConfigProvider } = await import("antd");
const { ModelPicker } = await import("../../src/components/model-picker");
const { CreationComposer } = await import("../../src/pages/create/creation-workspace");
const { defaultModelCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { modelQuoteRequest } = await import("../../src/lib/model-pricing");
const { createModelChannel, defaultConfig, normalizeConfigSnapshot } = await import("../../src/stores/use-config-store");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { apiClient } = await import("../../src/services/api/request");
const noop = () => {};
afterAll(() => dom.happyDOM.abort());

const profile = defaultModelCapabilityConfig("openai-video", "sora-2");
const channel = createModelChannel({
    id: "guest-catalog",
    scope: "system",
    models: ["sora-2"],
    modelCosts: [
        {
            model: "sora-2",
            modelKey: "sora-2",
            channelId: "guest-catalog",
            displayName: "游客可见视频模型",
            capability: "video",
            protocol: "openai-video",
            capabilityConfig: profile,
            billingMode: "fixed_request",
            unitPriceMicrocredits: 1000000,
            logicalPriceTiers: [{ selector: {}, billingMode: "fixed_request", unitPriceMicrocredits: 1000000, inputTokenPriceMicrocredits: 0, outputTokenPriceMicrocredits: 0, cachedTokenPriceMicrocredits: 0 }],
        },
    ],
});
const model = "guest-catalog::sora-2";
const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model, videoModel: model } }).config;

for (const component of ["picker", "composer"] as const) {
    test(`${component} 游客不报价，登录后恢复报价`, async () => {
        const originalAdapter = apiClient.defaults.adapter;
        const requests: string[] = [];
        apiClient.defaults.adapter = async (request) => {
            requests.push(request.url!);
            return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { quote: { amountMicrocredits: 2000000, estimated: false } } } };
        };
        useUserStore.setState({ user: null, hydrated: true });
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const props: ComponentProps<typeof CreationComposer> = {
            variant: "empty",
            mode: "video",
            prompt: "测试",
            setPrompt: noop,
            busy: false,
            generationActive: false,
            referenceReplacementBusy: false,
            attachments: [],
            maxReferences: 0,
            references: [],
            onRemoveAttachment: noop,
            onClearAttachments: noop,
            onClearComposer: noop,
            onReorderAttachments: noop,
            onReplaceAttachment: noop,
            onReplaceReferenceFiles: noop,
            onOpenLibrary: noop,
            onModeChange: noop,
            model,
            modelRequirements: { capability: "video" },
            videoProfile: profile.video!,
            imageProfile: defaultModelCapabilityConfig("openai-image").image!,
            config,
            onModelChange: noop,
            ratio: config.videoRatio,
            setRatio: noop,
            seconds: config.videoSeconds,
            setSeconds: noop,
            quality: config.quality,
            setQuality: noop,
            imageResolution: config.imageResolution,
            setImageResolution: noop,
            setImageParameters: noop,
            setTransparentBackground: noop,
            videoQuality: config.videoQuality,
            setVideoQuality: noop,
            count: "1",
            setCount: noop,
            textStreaming: false,
            setTextStreaming: noop,
            textThinkingLevels: [],
            textThinkingLevel: "",
            textThinkingRequest: "auto",
            setTextThinkingLevel: noop,
            promptOptimizerProvider: null,
            composerFocusRef: createRef<HTMLTextAreaElement>(),
            onPromptFocus: noop,
            onSubmit: noop,
        };
        try {
            expect(modelQuoteRequest(config, model, "video")).toBeDefined();
            await act(async () =>
                root.render(
                    <MemoryRouter>
                        <ConfigProvider theme={{ token: { motion: false } }}>
                            <App>{component === "picker" ? <ModelPicker config={config} value={model} capability="video" onChange={noop} /> : <CreationComposer {...props} />}</App>
                        </ConfigProvider>
                    </MemoryRouter>,
                ),
            );
            expect(host.querySelector('button[aria-haspopup="listbox"]')?.textContent).toContain("sora-2");
            expect(host.querySelector('button[aria-haspopup="listbox"]')?.getAttribute("title")).toContain("游客可见视频模型");
            expect(requests).toEqual([]);
            if (component === "composer") expect(host.querySelector('button[aria-label^="预估"]')).not.toBeNull();
            await act(async () => useUserStore.setState({ user: { id: "member", username: "member", displayName: "会员", role: "user", status: "active" } }));
            expect(requests.length).toBeGreaterThan(0);
            expect(requests.every((url) => url === "/model-catalog/quote")).toBe(true);
            const count = requests.length;
            await act(async () => useUserStore.setState({ user: null }));
            expect(requests).toHaveLength(count);
            expect(host.querySelector('button[aria-haspopup="listbox"]')?.textContent).toContain("sora-2");
            expect(host.querySelector('button[aria-haspopup="listbox"]')?.getAttribute("title")).toContain("游客可见视频模型");
            if (component === "composer") expect(host.querySelector('button[aria-label^="预估"]')).not.toBeNull();
        } finally {
            await act(async () => root.unmount());
            apiClient.defaults.adapter = originalAdapter;
            host.remove();
        }
    });
}

const secondChannel = createModelChannel({
    ...channel,
    id: "guest-catalog-second",
    modelCosts: channel.modelCosts!.map((cost) => ({ ...cost, channelId: "guest-catalog-second", displayName: "另一个视频分类", channelLabel: "第二视频线路" })),
});
const secondModel = "guest-catalog-second::sora-2";

test("视频模型普通与样片选项独立切换，并保留本地真实模型名", async () => {
    const draftProfile = structuredClone(profile);
    draftProfile.video!.draft = { resolution: "300p", finalResolutions: ["720p", "1080p"] };
    const draftChannel = createModelChannel({ ...channel, modelCosts: channel.modelCosts!.map((cost) => ({ ...cost, capabilityConfig: draftProfile })) });
    const draftConfig = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [draftChannel], model, videoModel: model } }).config;
    useUserStore.setState({ user: null, hydrated: true });
    const selections: boolean[] = [];
    const models: string[] = [];
    function Picker() {
        const [draft, setDraft] = useState(false);
        return (
            <ModelPicker
                config={draftConfig}
                value={model}
                capability="video"
                showSelectedPrice={false}
                videoDraftMode={draft}
                onChange={(value) => models.push(value)}
                onVideoDraftModeChange={(enabled) => {
                    selections.push(enabled);
                    setDraft(enabled);
                }}
            />
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <Picker />
                </ConfigProvider>,
            ),
        );
        const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
        await act(async () => trigger.click());
        let options = [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="选择模型"] [role="option"]')];
        expect(options).toHaveLength(2);
        expect(options[0].getAttribute("aria-selected")).toBe("true");
        expect(options[1].textContent).toContain("样片模式");
        await act(async () => options[1].click());
        expect(selections).toEqual([true]);
        expect(models).toEqual([model]);
        expect(trigger.textContent).toContain("sora-2（样片模式）");
        await act(async () => trigger.click());
        options = [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="选择模型"] [role="option"]')];
        expect(options[0].getAttribute("aria-selected")).toBe("false");
        expect(options[1].getAttribute("aria-selected")).toBe("true");
        await act(async () => options[0].click());
        expect(selections).toEqual([true, false]);
        expect(trigger.textContent).toContain("sora-2");
        expect(trigger.textContent).not.toContain("样片模式");
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});

for (const scenario of [
    { name: "桌面每次打开都定位当前选中分类", width: 1280, multiple: true, value: secondModel, group: "另一个视频分类", option: "第二视频线路" },
    { name: "桌面没有选中模型时显示分类目录", width: 1280, multiple: true, value: "", group: "", option: "" },
    { name: "手机多分类打开当前选中分类并保留切换入口", width: 375, multiple: true, value: secondModel, group: "另一个视频分类", option: "第二视频线路" },
    { name: "手机单分类直接显示当前模型", width: 375, multiple: false, value: model, group: "游客可见视频模型", option: "sora-2" },
    { name: "手机单分类没有选中模型时显示分类入口", width: 375, multiple: false, value: "", group: "", option: "" },
]) {
    test(scenario.name, async () => {
        const previousWidth = dom.innerWidth;
        const navigationConfig = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: scenario.multiple ? [channel, secondChannel] : [channel] } }).config;
        dom.happyDOM.setViewport({ width: scenario.width });
        useUserStore.setState({ user: null, hydrated: true });
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        try {
            await act(async () =>
                root.render(
                    <ConfigProvider theme={{ token: { motion: false } }}>
                        <ModelPicker config={navigationConfig} value={scenario.value} capability="video" onChange={noop} showSelectedPrice={false} />
                    </ConfigProvider>,
                ),
            );
            const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
            await act(async () => trigger.click());
            let menu = document.querySelector<HTMLElement>('[role="listbox"][aria-label="选择模型"]')!;
            expect(trigger.getAttribute("aria-expanded")).toBe("true");
            expect(menu).not.toBeNull();
            if (scenario.group) {
                expect(menu.querySelector('button[aria-pressed="true"]')?.textContent).toContain(scenario.group);
                expect(menu.querySelectorAll('[role="option"]')).toHaveLength(1);
                expect(menu.querySelector('[role="option"]')?.textContent).toContain(scenario.option);
                expect(menu.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe(String(Boolean(scenario.value)));
                if (scenario.multiple) {
                    await act(async () => menu.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!.click());
                    expect(menu.querySelector('button[aria-pressed="true"]')?.textContent).toContain("游客可见视频模型");
                    await act(async () => trigger.click());
                    expect(trigger.getAttribute("aria-expanded")).toBe("false");
                    await act(async () => trigger.click());
                    menu = document.querySelector<HTMLElement>('[role="listbox"][aria-label="选择模型"]')!;
                    expect(menu.querySelector('button[aria-pressed="true"]')?.textContent).toContain(scenario.group);
                    expect(menu.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(scenario.option);
                }
            } else {
                expect(menu.querySelectorAll("button[aria-pressed]")).toHaveLength(scenario.multiple ? 2 : 1);
                expect(Boolean(menu.querySelector('[role="option"]'))).toBe(false);
                if (scenario.value) {
                    const category = menu.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!;
                    expect(category.textContent).toContain("另一个视频分类");
                    await act(async () => category.click());
                    expect(menu.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("第二视频线路");
                    await act(async () => menu.querySelector<HTMLButtonElement>('button[aria-label="返回模型列表"]')!.click());
                    expect(menu.querySelector('[role="option"]')).toBeNull();
                    expect(menu.querySelectorAll("button[aria-pressed]")).toHaveLength(2);
                    await act(async () => menu.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!.click());
                    await act(async () => trigger.click());
                    await act(async () => trigger.click());
                    expect(menu.querySelector('[role="option"]')).toBeNull();
                }
            }
        } finally {
            await act(async () => root.unmount());
            host.remove();
            dom.happyDOM.setViewport({ width: previousWidth });
        }
    });
}
