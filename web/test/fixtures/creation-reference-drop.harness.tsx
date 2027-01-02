import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ComponentProps } from "react";
import type { CreationMessage } from "../../src/pages/create/creation-types";

const dom = new Window({ url: "http://localhost/create" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    sessionStorage: dom.sessionStorage,
    HTMLElement: dom.HTMLElement,
    Image: dom.Image,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConfigProvider } = await import("antd");
const { CreationComposer } = await import("../../src/pages/create/creation-workspace");
const { CreationMessageView, CreationMessageReferences } = await import("../../src/pages/create/creation-workspace-messages");
const { defaultConfig } = await import("../../src/stores/use-config-store");
const { defaultModelCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { CREATION_IMAGE_DRAG_TYPE, creationAttachmentFromResult } = await import("../../src/pages/create/creation-reference-drop");
const { buildCreationMentionReferences } = await import("../../src/pages/create/creation-references");
const { canvasResourceMentionToken } = await import("../../src/lib/canvas/canvas-resource-references");
afterAll(() => dom.happyDOM.abort());

test("用作参考图选择的是同一批结果中点击的图片", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const item: CreationMessage = { id: "done", role: "assistant", mode: "image", status: "done", content: "", createdAt: "2026-11-28T00:00:00Z", resultUrls: ["/first.png", "/second.png"] };
    const noop = () => {};
    const selectedImages: string[] = [];
    try {
        await act(async () =>
            root.render(
                <CreationMessageView
                    item={item}
                    shotNumber={0}
                    onRetryFailure={noop}
                    onRefreshResult={noop}
                    onRecoverMedia={noop}
                    onCreateVariant={noop}
                    onEditUserMessage={noop}
                    onContinueCanvas={noop}
                    openingCanvas={false}
                    onUseImageReference={async (image) => {
                        const attachment = await creationAttachmentFromResult(image, [item], []);
                        selectedImages.push(attachment.previewUrl);
                    }}
                />,
            ),
        );
        const actions = [...host.querySelectorAll("button")].filter((button) => button.textContent?.startsWith("用作参考图"));
        expect(actions.map((button) => button.textContent)).toEqual(["用作参考图 1", "用作参考图 2"]);
        await act(async () => actions[1].click());
        expect(selectedImages).toEqual(["/second.png"]);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});

test("文件与生成图片拖到编辑区均追加；标签替换只消费一次；忙碌时不接收", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const drops: unknown[] = [],
        replacements: unknown[] = [];
    const noop = () => {};
    const capability = defaultModelCapabilityConfig();
    const props: ComponentProps<typeof CreationComposer> = {
        variant: "thread",
        mode: "image",
        prompt: "",
        setPrompt: noop,
        busy: false,
        generationActive: false,
        referenceReplacementBusy: false,
        referenceDropBusy: false,
        onReferenceDrop: (drop) => drops.push(drop),
        attachments: [],
        maxReferences: 3,
        references: [],
        onRemoveAttachment: noop,
        onClearAttachments: noop,
        onClearComposer: noop,
        onReorderAttachments: noop,
        onReplaceAttachment: noop,
        onReplaceReferenceFiles: (...args) => replacements.push(args),
        onOpenLibrary: noop,
        onModeChange: noop,
        model: "",
        modelRequirements: {},
        videoProfile: capability.video!,
        imageProfile: capability.image!,
        config: defaultConfig,
        onModelChange: noop,
        onGenerationConfigChange: noop,
        onReferenceRoleChange: noop,
        ratio: "1:1",
        setRatio: noop,
        seconds: "5",
        setSeconds: noop,
        quality: "auto",
        setQuality: noop,
        imageResolution: "auto",
        setImageResolution: noop,
        setImageParameters: noop,
        setTransparentBackground: noop,
        videoQuality: "720",
        setVideoQuality: noop,
        count: "1",
        setCount: noop,
        textStreaming: true,
        setTextStreaming: noop,
        textThinkingLevels: [],
        textThinkingLevel: "",
        textThinkingRequest: "auto",
        setTextThinkingLevel: noop,
        promptOptimizerProvider: null,
        composerFocusRef: { current: null },
        onPromptFocus: noop,
        onSubmit: noop,
    };
    const fire = async (target: Element, type: string, transfer: unknown) => {
        const event = new dom.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: transfer });
        await act(async () => target.dispatchEvent(event as unknown as Event));
        return event.defaultPrevented;
    };
    const file = new File(["png"], "reference.png", { type: "image/png" });
    const transfer = { types: ["Files"], files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }], getData: () => "", dropEffect: "none" };
    try {
        await act(async () => root.render(<CreationComposer {...props} />));
        const editor = host.querySelector("textarea, [contenteditable]")!;
        expect(await fire(editor, "dragover", transfer)).toBe(true);
        expect(host.textContent).toContain("松开添加参考图");
        expect(await fire(editor, "drop", transfer)).toBe(true);
        expect(drops).toEqual([{ kind: "files", files: [file] }]);
        await fire(editor, "drop", { types: [CREATION_IMAGE_DRAG_TYPE], files: [], items: [], getData: () => JSON.stringify({ messageId: "done", resultKey: "resource:image" }) });
        expect(drops[1]).toEqual({ kind: "result", image: { messageId: "done", resultKey: "resource:image" } });
        const attachment = { id: "image", name: "old.png", type: "image/png", dataUrl: "/old.png", previewUrl: "/old.png" };
        const references = buildCreationMentionReferences([], [attachment]);
        await act(async () => root.render(<CreationComposer {...props} attachments={[attachment]} references={references} prompt={canvasResourceMentionToken(references[0])} />));
        const chip = host.querySelector("[data-mention-reference-id]")!;
        expect(chip).not.toBeNull();
        expect(chip.querySelector(".canvas-resource-inline-label")?.textContent).toBe("old.png");
        expect(host.querySelector(".creation-reference-card-preview")?.getAttribute("title")).toBe("old.png");
        await fire(chip, "drop", transfer);
        expect(replacements).toHaveLength(1);
        expect(drops).toHaveLength(2);
        await act(async () => root.render(<CreationComposer {...props} attachments={[attachment]} references={references} prompt="@" />));
        const mentionEditor = host.querySelector<HTMLElement>('[role="textbox"]')!;
        await act(async () => {
            mentionEditor.focus();
            const range = document.createRange();
            range.selectNodeContents(mentionEditor);
            range.collapse(false);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            mentionEditor.dispatchEvent(new dom.InputEvent("input", { bubbles: true }));
        });
        const menu = document.querySelector<HTMLElement>("[data-canvas-resource-mention-menu]");
        expect(menu).not.toBeNull();
        expect(menu?.querySelector("h4")?.textContent).toContain("当前参考内容");
        expect(menu?.querySelector(".canvas-resource-mention-item strong")?.textContent).toBe("old.png");
        const tail = { ...attachment, id: "tail", name: "tail.png" };
        const frameDrops: unknown[] = [];
        let swap: string[] = [];
        await act(async () =>
            root.render(
                <CreationComposer
                    {...props}
                    mode="video"
                    prompt="测试"
                    attachments={[attachment, tail]}
                    onOpenFrameLibrary={noop}
                    onReferenceDrop={(drop, id) => frameDrops.push([drop, id])}
                    onReorderAttachments={(items) => {
                        swap = items.map((item) => item.id);
                    }}
                    referenceCompatibilityError="参考图尺寸不符合要求"
                />,
            ),
        );
        const frames = host.querySelectorAll<HTMLButtonElement>(".creation-frame-label");
        expect(Array.from(frames, (button) => button.textContent)).toEqual(["首帧", "尾帧"]);
        expect(await fire(frames[1], "drop", transfer)).toBe(true);
        expect(frameDrops).toEqual([[{ kind: "files", files: [file] }, "tail"]]);
        await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="交换首尾帧"]')!.click());
        expect(swap).toEqual(["tail", "image"]);
        expect(host.querySelector<HTMLButtonElement>(".creation-submit")?.disabled).toBe(true);
        expect(host.querySelector(".creation-reference-issue")?.textContent).toBe("参考图尺寸不符合要求");
        await act(async () => root.render(<CreationComposer {...props} referenceDropBusy />));
        await fire(host.querySelector(".creation-chat-composer")!, "drop", transfer);
        expect(drops).toHaveLength(2);

        await act(async () =>
            root.render(
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <CreationComposer {...props} mode="text" textThinkingLevels={["off", "high"]} />
                </ConfigProvider>,
            ),
        );
        const settingsTrigger = host.querySelector<HTMLButtonElement>(".creation-text-settings-trigger")!;
        await act(async () => settingsTrigger.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as Event));
        const slider = document.querySelector<HTMLInputElement>('.creation-text-settings input[type="range"]');
        expect(slider).not.toBeNull();
        await act(async () => slider!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
        // happy-dom does not emit CSS animation completion events.
        const deadline = Date.now() + 1500;
        while (document.querySelector(".creation-text-settings canvas") && Date.now() < deadline) {
            await act(async () => {
                await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
                const leaving = document.querySelector<HTMLElement>('.creation-control-popover[class*="-leave-active"]');
                leaving?.dispatchEvent(new dom.Event("animationend", { bubbles: true }) as unknown as Event);
                leaving?.dispatchEvent(new dom.Event("transitionend", { bubbles: true }) as unknown as Event);
            });
        }
        expect(settingsTrigger.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(settingsTrigger);
        expect(document.querySelector(".creation-text-settings canvas") === null).toBe(true);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});

test("已发送消息的引用标签优先显示附件名，历史消息缺少展示名时回退编号", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const named = buildCreationMentionReferences([], [{ id: "liman", name: "李蔓.jpg", type: "image/png", dataUrl: "/liman.jpg", previewUrl: "/liman.jpg" }])[0];
    const legacy = {
        id: "upload:legacy",
        nodeId: "upload:legacy",
        kind: "image" as const,
        label: "图片2",
        title: "当前参考内容",
        active: true,
        attachmentId: "legacy",
        mentionToken: "@[attachment:legacy]",
    };
    try {
        await act(async () => root.render(<CreationMessageReferences references={[named, legacy]} />));
        const pills = Array.from(host.querySelectorAll<HTMLElement>(".creation-user-message-reference"));
        expect(pills).toHaveLength(2);
        expect(pills[0].textContent).toBe("李蔓.jpg");
        expect(pills[0].getAttribute("title")).toBe("李蔓.jpg");
        expect(pills[1].textContent).toBe("图片2");
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
