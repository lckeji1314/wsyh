import assert from "node:assert/strict";
import { mock } from "bun:test";
import { Window } from "happy-dom";
import type { AiConfig } from "../../src/stores/use-config-store";
import type { ModelQuoteRequest } from "../../src/services/api/logical-models";
import type { ProductShotSubmit, WorkbenchOutput } from "../../src/pages/workbench/workbench-batches";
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
let confirmShots = false;
const confirmations: string[] = [];
const app = {
    message: { error: (v: string) => errors.push(v), warning: (v: string) => errors.push(v), success() {} },
    modal: {
        confirm: async ({ title }: { title: string }) => {
            confirmations.push(title);
            return confirmShots;
        },
    },
};
mock.module("antd", () => ({ ...antd, App: { useApp: () => app } }));
const stores = await import("../../src/stores/use-config-store");
let config: AiConfig;
mock.module("@/stores/use-config-store", () => ({ ...stores, useEffectiveConfig: () => config }));
const api = await import("../../src/services/api/workbench");
const requests: Parameters<typeof api.createWorkbenchTask>[0][] = [];
const directoryProjects: Array<string | undefined> = [];
let directoryTools: api.WorkbenchTool[] = [];
let directoryFailure = "";
let listTasks: typeof api.listWorkbenchTasks = async () => [];
let submitReply: ((input: Parameters<typeof api.createWorkbenchTask>[0]) => Promise<Awaited<ReturnType<typeof api.createWorkbenchTask>>>) | undefined;
let resolveReference: (id: string) => Promise<string | undefined> = async (id) => `https://media.example/${id}.png`;
mock.module("@/services/api/workbench", () => ({
    ...api,
    listWorkbenchTools: async (_kind: string, _signal?: AbortSignal, _admin?: boolean, ecommerceProjectId?: string) => {
        directoryProjects.push(ecommerceProjectId);
        if (directoryFailure) throw new Error(directoryFailure);
        return { tools: directoryTools };
    },
    listWorkbenchTasks: (...args: Parameters<typeof api.listWorkbenchTasks>) => listTasks(...args),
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
let batches: Parameters<typeof OriginalGallery>[0]["batches"];
mock.module("../../src/pages/workbench/workbench-gallery", () => ({
    ...gallery,
    WorkbenchGallery: (props: Parameters<typeof OriginalGallery>[0]) => {
        galleryActions = props.actions;
        batches = props.batches;
        return <OriginalGallery {...props} />;
    },
}));
const quoteApi = await import("../../src/services/api/logical-models");
const quotes: ModelQuoteRequest[] = [];
let rejectQuote = false;
mock.module("@/services/api/logical-models", () => ({
    ...quoteApi,
    quoteModel: async (input: ModelQuoteRequest) => {
        quotes.push(input);
        if (rejectQuote) throw new Error("暂时不能报价");
        return { quote: { amountMicrocredits: 0 } };
    },
}));
const composer = await import("../../src/pages/workbench/workbench-composer");
type AssetPickerProps = Parameters<typeof import("../../src/pages/workbench/workbench-asset-picker").WorkbenchAssetPicker>[0];
let assetPicker: AssetPickerProps | undefined;
mock.module("../../src/pages/workbench/workbench-asset-picker", () => ({
    WorkbenchAssetPicker: (props: AssetPickerProps) => {
        assetPicker = props;
        return null;
    },
}));
mock.module("@/components/cached-resource-image", () => ({ CachedResourceImage: ({ alt }: { alt: string }) => <img alt={alt} /> }));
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
        { supportedAudio: false, ecommerceProjectId: "owned-commerce" },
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
            let works = false;
            let returnId = "";
            const shotSubmitRef: { current: ProductShotSubmit | null } = { current: null };
            const shots = [
                { shotId: "one", ordinal: 1, seconds: 3, ratio: "9:16", prompt: "首帧展示", resourceId: "my-frame", independentVoice: true },
                { shotId: "two", ordinal: 2, seconds: 9, ratio: "16:9", prompt: "文字场景" },
            ];
            let example = "";
            const soundtrack: WorkbenchOutput[] = [];
            const renderVideo = (firstFrameRequest?: Parameters<typeof WorkbenchPage>[0]["firstFrameRequest"]) =>
                root.render(
                    <QueryClientProvider client={client}>
                        <MemoryRouter>
                            <WorkbenchPage
                                kind="video"
                                ecommerceProjectId={ecommerceProjectId}
                                firstFrameRequest={firstFrameRequest}
                                productStudio={
                                    ecommerceProjectId
                                        ? {
                                              works,
                                              collapsed: false,
                                              sources: [],
                                              product: null,
                                              shotSubmitRef,
                                              onRemake: ({ resourceId }) => {
                                                  example = resourceId || "";
                                              },
                                              onSoundtrack: (output) => soundtrack.push(output),
                                              onReturnShot: (id) => {
                                                  returnId = id;
                                              },
                                              onViewChange: (next) => {
                                                  works = next;
                                              },
                                          }
                                        : undefined
                                }
                            />
                        </MemoryRouter>
                    </QueryClientProvider>,
                );
            await act(async () => renderVideo());
            if (!ecommerceProjectId) assert.equal(galleryActions.soundtrack, undefined, "通用视频工作台不显示商品配乐入口");
            assert.ok(setPrompt);
            assert.ok(submit);
            await act(async () => setPrompt!("测试提示词"));
            if (ecommerceProjectId && !custom) {
                const before = requests.length;
                const shot = { shotId: "silent", ordinal: 2, seconds: 10, prompt: "纯文字分镜", independentVoice: true };
                await act(async () => renderVideo({ id: "first", shot }));
                assert.equal(currentPrompt, "纯文字分镜");
                assert.equal(quotes.at(-1)?.intent.options.videoSeconds, 10);
                assert.equal(quotes.at(-1)?.intent.options.videoGenerateAudio, supportedAudio ? false : undefined);
                assert.ok(host.textContent?.includes(supportedAudio ? "视频原生音频已关闭" : "模型未提供音频开关，原声可能保留"));
                assert.ok(!host.textContent?.includes("同步生成环境音或配乐"), "独立配音时不提供原生音频开关");
                await act(async () => submit!());
                assert.equal(requests.at(-1)?.parameters.generateAudio, supportedAudio ? false : undefined);
                requests.pop();
                works = false;
                await act(async () => renderVideo({ id: "first", shot }));
                assert.equal(config.videoGenerateAudio, "true", "带入镜头不能改动全局视频音频设置");
                await act(async () => setPrompt!("修改分镜提示"));
                await act(async () => renderVideo({ id: "first", shot }));
                assert.equal(currentPrompt, "修改分镜提示");
                await act(async () => renderVideo({ id: "next", shot: { ...shot, ordinal: 1, shotId: "changed", seconds: 4 } }));
                assert.ok(host.textContent?.includes("计划 4 秒 · 生成 10 秒"));
                assert.equal(requests.length, before, "切换和载入镜头时不能提交生成任务");
                const action = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
                await act(async () => action("回到镜头").click());
                assert.equal(returnId, "changed");
                rejectQuote = true;
                await act(async () => action("恢复原创作").click());
                assert.equal(currentPrompt, "测试提示词");
                await act(async () => submit!());
                assert.equal(requests.length, before, "不能沿用上一镜的旧报价提交");
                rejectQuote = false;
                await act(async () => action("重新获取视频报价").click());
                assert.equal(quotes.at(-1)?.intent.options.videoSeconds, 5);
                assert.equal(quotes.at(-1)?.intent.options.videoGenerateAudio, supportedAudio ? true : undefined, "恢复原创作应恢复原音频报价");
                const materials = host.querySelector(".wb-product-materials")!;
                const materialButton = (label: string) => [...materials.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!;
                assert.ok(materialButton("本地上传"));
                await act(async () => materialButton("素材库").click());
                assert.ok(assetPicker);
                assert.ok(assetPicker.accept.includes("image") && assetPicker.maxCount >= 3);
                await act(async () => {
                    await assetPicker!.onPick(["start", "end", "end", "extra"].map((resourceId) => ({ resourceId, kind: "image", name: resourceId })));
                    assetPicker!.onClose();
                });
                assert.deepEqual(
                    [...host.querySelectorAll(".wb-ref img")].map((image) => image.getAttribute("alt")),
                    ["start", "end", "extra"],
                );
                await act(async () => materials.querySelector<HTMLButtonElement>('button[aria-label="end"]')!.click());
                await act(async () => materialButton("设为首帧").click());
                assert.deepEqual(
                    [...host.querySelectorAll(".wb-ref-role")].map((button) => button.textContent),
                    ["参考", "首帧", "参考"],
                );
                await act(async () => materialButton("设为尾帧").click());
                await act(async () => materials.querySelector<HTMLButtonElement>('button[aria-label="start"]')!.click());
                await act(async () => materialButton("设为首帧").click());
                assert.equal(requests.length, before, "导入素材、分配首尾帧不提交任务");
                await act(async () => materialButton("素材库").click());
                assert.deepEqual(assetPicker.excludeResourceIds, ["start", "end", "extra"]);
                await act(async () => assetPicker!.onClose());
            }
            await act(async () => submit!());
            assert.equal(works, Boolean(ecommerceProjectId), "仅商品视频提交后切换至作品");
            assert.equal(directoryProjects.at(-1), ecommerceProjectId);
            if (custom) {
                const task = taskRequests.pop();
                assert.ok(task, errors.join(";"));
                assert.equal(task.projectId, ecommerceProjectId);
                const input = task.input;
                assert.equal(input.metadata.ecommerceProjectId, ecommerceProjectId);
                assert.equal(input.metadata.source, "workbench");
                assert.equal(input.prompt, "测试提示词");
                const n = quotes.length;
                confirmShots = true;
                await act(async () => {
                    await assert.rejects(
                        shotSubmitRef.current!([{ ...shots[1], independentVoice: true }], () => assert.fail("失败请求不产生回执")),
                        /transport boundary/,
                    );
                });
                assert.equal(quotes.length, n, "自定义渠道不使用平台报价");
                const shotTask = taskRequests.pop()!;
                assert.equal(shotTask.projectId, ecommerceProjectId);
                assert.equal(shotTask.input.prompt, shots[1].prompt);
                assert.equal(shotTask.input.metadata.workbench.parameters.seconds, 10);
                assert.equal(shotTask.input.metadata.workbench.parameters.generateAudio, false);
                assert.equal(shotTask.input.config.videoGenerateAudio, "false", "自定义渠道实际请求应关闭视频原生音频");
                assert.equal(config.videoGenerateAudio, "true");
                assert.equal(shotTask.operation, "text_to_video");
                continue;
            }
            const request = requests.pop();
            assert.ok(request, errors.join(";"));
            assert.equal(request.ecommerceProjectId, ecommerceProjectId);
            if (ecommerceProjectId) {
                assert.deepEqual(
                    request.references.map(({ resourceId, role }) => [resourceId, role]),
                    [
                        ["start", "first_frame"],
                        ["end", "last_frame"],
                        ["extra", "reference"],
                    ],
                );
            }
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
            if (ecommerceProjectId) {
                assert.ok(shotSubmitRef.current);
                await act(async () => renderVideo());
                await act(async () => galleryActions.remake!({ kind: "video", resourceId: "selected-version" } as Parameters<NonNullable<typeof galleryActions.remake>>[0]));
                assert.equal(example, "selected-version");
                const output: WorkbenchOutput = { kind: "video", key: "task-1:1", taskId: "task-1", index: 1, resourceId: "selected-version", url: "", thumbUrl: "" };
                await act(async () => {
                    galleryActions.soundtrack!({ ...output, kind: "image" });
                    galleryActions.soundtrack!(output);
                });
                assert.deepEqual(soundtrack, [output], "仅回传所选商品视频及其输出序号");
                works = false;
                await act(async () => renderVideo());
                const ids: string[] = [];
                const record: Parameters<ProductShotSubmit>[1] = (shot, task) => {
                    assert.equal(task.projectId, ecommerceProjectId);
                    assert.equal(shot.ratio, "16:9");
                    assert.equal(shot.seconds, shot.ordinal === 1 ? 5 : 10);
                    assert.equal(task.clientContext?.batchId, requests.at(-1)?.batch?.id);
                    ids.push(shot.shotId);
                };
                const before = requests.length;
                const dialogs = confirmations.length;
                confirmShots = false;
                await act(async () => {
                    await shotSubmitRef.current!(shots, record);
                });
                assert.equal(confirmations.length, dialogs + 1);
                assert.equal(requests.length, before, "取消报价不可提交");
                assert.deepEqual(
                    quotes.slice(-2).map(({ intent }) => [intent.options.videoSeconds, intent.operation, intent.inputs.image]),
                    [
                        [5, "image_to_video", 1],
                        [10, "text_to_video", 0],
                    ],
                );
                assert.deepEqual(
                    quotes.slice(-2).map(({ intent }) => intent.options.videoGenerateAudio),
                    supportedAudio ? [false, true] : [undefined, undefined],
                    "独立配音只影响对应镜头的报价",
                );
                confirmShots = true;
                rejectQuote = true;
                await act(async () => {
                    await assert.rejects(shotSubmitRef.current!(shots, record), /暂时不能报价/);
                });
                assert.equal(requests.length, before, "任意一镜报价失败均不可提交");
                rejectQuote = false;
                submitReply = async (input) => ({ id: "task-" + input.batch!.id, projectId: ecommerceProjectId, type: "canvas_video", status: "queued", prompt: input.prompt, attempts: 0, createdAt: "", updatedAt: "" });
                await act(async () => {
                    await shotSubmitRef.current!(shots, record);
                });
                assert.deepEqual(ids, ["one", "two"]);
                const [a, b] = requests.slice(-2);
                assert.notEqual(a.batch?.id, b.batch?.id);
                assert.deepEqual(
                    [a, b].map((item) => [item.prompt, item.parameters.seconds, item.parameters.ratio]),
                    [
                        ["首帧展示", 5, "16:9"],
                        ["文字场景", 10, "16:9"],
                    ],
                );
                assert.deepEqual(a.references, [{ resourceId: "my-frame", kind: "image", role: "first_frame" }]);
                assert.deepEqual(b.references, [], "文生视频不得带入上一镜头或创作面板中的素材");
                assert.equal(a.parameters.generateAudio, supportedAudio ? false : undefined);
                assert.equal(b.parameters.generateAudio, supportedAudio ? true : undefined, "其他镜头保留原音频设置");
                assert.equal(config.videoGenerateAudio, "true");
                const accept = submitReply;
                submitReply = async (input) => {
                    if (input.prompt === shots[1].prompt) throw new Error("已达并发上限");
                    return accept(input);
                };
                await act(async () => {
                    await assert.rejects(shotSubmitRef.current!([...shots, { ...shots[0], shotId: "three", ordinal: 3 }], record), /已提交 1 个镜头.*\n已达并发上限/);
                });
                assert.deepEqual(ids, ["one", "two", "one"], "中途失败保留已收回执");
                assert.equal(requests.length, before + 4, "失败后停止剩余提交");
                submitReply = undefined;
                assert.equal(currentPrompt, "测试提示词", "分镜提交不影响自由创作");
            }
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
                        <MemoryRouter>
                            <WorkbenchPage kind="video" initialParams={new URLSearchParams("tool=template-tool")} />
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
    // 列表使用新对象模拟真实 HTTP 响应，只有靠近视口的无封面作品才预读视频。
    const observers = new Map<Element, (nearby: boolean) => void>();
    const hidden = (value: boolean) => {
        Object.defineProperty(document, "hidden", { configurable: true, value });
        document.dispatchEvent(new dom.Event("visibilitychange") as unknown as Event);
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    Object.defineProperty(globalThis, "IntersectionObserver", {
        configurable: true,
        value: class {
            constructor(private callback: IntersectionObserverCallback) {}
            observe(element: Element) {
                observers.set(element, (visible) => this.callback([{ isIntersecting: visible, target: element } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
            }
            disconnect() {}
        },
    });
    const sample = ["有封面", "无封面"].map((prompt, i) => ({
        id: "preview-" + i,
        type: "canvas_video",
        status: "succeeded" as const,
        attempts: 0,
        prompt,
        createdAt: new Date(100000 - i).toISOString(),
        updatedAt: "",
        previewUrl: "/api/resources/video-" + i + "/file",
        previewPosterUrl: i === 0 ? "/api/resources/poster/file" : undefined,
    }));
    let reads = 0;
    let pending: AbortSignal | undefined;
    let finishRead!: () => void;
    listTasks = async (_kind, _limit, _active, signal) => {
        reads++;
        if (reads === 3) {
            pending = signal;
            await new Promise<void>((resolve) => {
                finishRead = resolve;
            });
            return [];
        }
        return structuredClone(sample);
    };
    const listHost = document.createElement("div");
    document.body.append(listHost);
    const listRoot = createRoot(listHost);
    const listClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
        hidden(true);
        await act(async () =>
            listRoot.render(
                <QueryClientProvider client={listClient}>
                    <MemoryRouter>
                        <WorkbenchPage kind="video" />
                    </MemoryRouter>
                </QueryClientProvider>,
            ),
        );
        assert.equal(reads, 0);
        const resume = async () =>
            act(async () => {
                hidden(false);
                await settle();
            });
        await resume();
        assert.equal(reads, 1);
        assert.equal(listHost.querySelectorAll(".wb-tile video").length, 0);
        const cards = Array.from(listHost.querySelectorAll(".wb-batch"));
        assert.equal(cards.length, 2);
        await act(async () => cards.forEach((card) => observers.get(card)!(true)));
        assert.equal(listHost.querySelectorAll(".wb-tile video").length, 1);
        const poster = listHost.querySelector<HTMLElement>(".wb-tile img")!;
        await act(async () => poster.dispatchEvent(new dom.MouseEvent("mouseover", { bubbles: true })));
        assert.equal(listHost.querySelectorAll(".wb-tile video").length, 2);
        await act(async () => poster.dispatchEvent(new dom.MouseEvent("mouseout", { bubbles: true })));
        assert.equal(listHost.querySelectorAll(".wb-tile video").length, 1);
        await act(async () => cards.forEach((card) => observers.get(card)!(false)));
        assert.equal(listHost.querySelectorAll(".wb-tile video").length, 0);
        const unchanged = batches!;
        hidden(true);
        await resume();
        assert.equal(reads, 2);
        assert.equal(batches!, unchanged);
        hidden(true);
        await resume();
        hidden(true);
        assert.ok(pending?.aborted);
        sample[1].previewUrl = "/api/resources/revised/file";
        await resume();
        await act(async () => finishRead());
        assert.equal(reads, 4);
        assert.equal(batches!.length, 2);
        assert.equal(batches![0], unchanged[0]);
        assert.notEqual(batches![1], unchanged[1]);
        assert.ok(batches![1].outputs[0].url.includes("revised"));
    } finally {
        await act(async () => listRoot.unmount());
        listClient.clear();
        listHost.remove();
        Reflect.deleteProperty(globalThis, "IntersectionObserver");
        Reflect.deleteProperty(document, "hidden");
    }
    console.log("workbench video submission: passed");
} finally {
    dom.happyDOM.abort();
}
