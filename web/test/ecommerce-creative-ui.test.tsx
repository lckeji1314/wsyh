import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { emptyEcommerceDraft, type EcommercePlan } from "@/services/api/ecommerce";
import type { AiConfig } from "@/stores/use-config-store";

const dom = new Window({ url: "https://commerce.example.com/ecommerce" });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    location: dom.location,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    DOMParser: dom.DOMParser,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CommerceDirectionCards } = await import("@/pages/ecommerce/direction-cards");
const { ProductionList } = await import("@/pages/ecommerce/production-list");
const { CommerceMarketPicker } = await import("@/pages/ecommerce/market-picker");
const { languages } = await import("@/pages/ecommerce/catalog");
const { CommerceResultImage } = await import("@/pages/ecommerce/result-image");
const { EcommerceResultGallery, prepareCommerceEdit } = await import("@/pages/ecommerce/result-gallery");
const { batchEditIssue, batchEditState, submitBatchEdits } = await import("@/pages/ecommerce/batch-edit");
const { regionEditHint } = await import("@/pages/ecommerce/region-edit");
const { EcommerceAgentFeed } = await import("@/pages/ecommerce/agent-feed");
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | undefined;
async function render(element: React.ReactNode) {
    if (!root) {
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
    }
    await act(async () => root!.render(element));
}
afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    host?.remove();
});
afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, value] of globals) {
        if (value) Object.defineProperty(globalThis, key, value);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test("组合清单默认分列主图、其余套图和详情，勾选改变清单，保留原商品", async () => {
    let draft = { ...emptyEcommerceDraft("single"), productName: "桌面香薰机" };
    const draw = () =>
        render(
            <ProductionList
                draft={draft}
                onChange={(next) => {
                    draft = next;
                }}
                ratios={["1:1", "3:4"]}
                disabled={false}
            />,
        );
    await draw();
    await act(async () => host.querySelector<HTMLButtonElement>(".ecs-production-open")!.click());
    expect(draft.count).toBe(17);
    expect(draft.productionGroups?.map((group) => group.count)).toEqual([1, 7, 9]);
    await draw();
    expect(host.querySelector('[aria-label="商品详情页比例"]')).toBeTruthy();
    await act(async () => host.querySelectorAll<HTMLInputElement>('.ecs-production-group input[type="checkbox"]')[2].click());
    expect(draft.count).toBe(8);
    expect(draft.productName).toBe("桌面香薰机");
    draft = { ...draft, imageType: "sku" };
    await draw();
    expect(host.textContent).toBe("");
});

test("style selection is reviewable and only confirmation starts generation", async () => {
    const directions = ["赛博朋克", "潮流穿搭", "潮酷电音", "日系唱片"].map((name, index) => ({ id: String(index), name, summary: "独立的字体、场景与美术规则", tags: ["9:16"] }));
    const choose = mock(() => {});
    await render(<CommerceDirectionCards directions={directions} followup={false} disabled={false} degraded={false} planningCost={2} imageCost={8} imageCount={8} onChoose={choose} onRefresh={() => {}} />);
    const confirm = () => host.querySelector<HTMLButtonElement>(".commerce-direction-confirm")!;
    expect(confirm().disabled).toBe(true);
    expect(confirm().textContent).toContain("先选择一个方向");
    await act(async () => host.querySelectorAll<HTMLButtonElement>(".flylep-direction-card")[1].click());
    expect(choose).not.toHaveBeenCalled();
    expect(confirm().disabled).toBe(false);
    expect(confirm().textContent).toContain("先看方案");
    expect(confirm().textContent).toContain("仅策划约 2 积分");
    const generate = host.querySelector<HTMLButtonElement>(".commerce-direction-generate")!;
    expect(generate.textContent).toContain("策划与出图约 10 积分");
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toContain("潮流穿搭");
    await act(async () => confirm().click());
    expect(choose).toHaveBeenCalledWith(directions[1], "review");
    await act(async () => generate.click());
    expect(choose).toHaveBeenCalledWith(directions[1], "generate");
    await render(<CommerceDirectionCards directions={directions.map((item) => ({ ...item, id: `new-${item.id}` }))} followup disabled={false} degraded={false} onChoose={choose} onRefresh={() => {}} />);
    expect(confirm().disabled).toBe(true);
    expect(host.querySelector(".commerce-direction-generate")).toBeNull();
});

test("image loading reveals on load, stops on failure, and resets for a new result", async () => {
    await render(<CommerceResultImage key="a" src="/a.png" ratio={9 / 16} alt="作品" />);
    expect(host.textContent).toContain("正在载入作品");
    await act(async () => host.querySelector("img")!.dispatchEvent(new Event("load")));
    expect(host.querySelector(".is-loaded")).not.toBeNull();
    expect(host.querySelector('[role="status"]')).toBeNull();
    await render(<CommerceResultImage key="b" src="/b.png" ratio={9 / 16} alt="作品" />);
    expect(host.querySelector(".is-loading")).not.toBeNull();
    await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(host.textContent).toContain("图片加载失败");
    expect(host.querySelector(".commerce-progress-orbit")).toBeNull();
});

test("resized and rotated result frames keep the entire artwork visible", async () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(new URL("../src/pages/ecommerce/result-image.css", import.meta.url), "utf8");
    document.head.append(style);
    try {
        for (const rotation of [0, 90, 180, 270]) {
            await render(<CommerceResultImage src="/wide.png" ratio={9 / 16} frameRatio={1 / 2} rotation={rotation} alt="作品" />);
            const img = host.querySelector("img")!;
            Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1536 }, naturalHeight: { configurable: true, value: 1024 } });
            await act(async () => img.dispatchEvent(new Event("load")));
            expect(getComputedStyle(img).objectFit).toBe("contain");
            expect(parseFloat((host.querySelector(".commerce-result-image-shell") as HTMLElement).style.aspectRatio)).toBe(0.5);
            expect(img.style.transform).toContain(`rotate(${rotation}deg)`);
        }
    } finally {
        style.remove();
    }
});

function editItem(index: number) {
    const image: EcommercePlan["images"][number] = {
        id: `item-${index}`,
        taskId: `original-${index}`,
        imageType: "main",
        platform: "taobao",
        language: "zh-CN",
        goal: "真实设计",
        theme: "日常",
        composition: "留白",
        mainVisual: "耳机",
        verifiedClaims: "",
        copy: "",
        lighting: "日光",
        fidelity: "原色",
        prompt: "保留耳机轮廓",
        negativePrompt: "",
        imageModel: "image",
        ratio: "1:1",
        resolution: "2k",
    };
    return { image, index, assetId: `asset-${index}`, resourceId: `source-${index}` };
}

test("批量修改严格核对勾选项，保留逐图选择的真实商品素材", () => {
    const items = [editItem(2), editItem(1)];
    const selected = new Set(["original-1", "original-2"]);
    expect(batchEditIssue(items, selected)).toBe("");
    expect(batchEditIssue(items, new Set())).toContain("勾选");
    expect(batchEditIssue(items.slice(1), selected)).toContain("变化");
    expect(batchEditIssue([items[0], items[0]], selected)).toContain("变化");
    expect(batchEditIssue([items[0], { ...items[1], resourceId: "" }], selected)).toContain("原图");
    const draft = { ...emptyEcommerceDraft("single"), imageType: "main" };
    draft.references = [
        { role: "primary", resourceId: "front" },
        { role: "detail", resourceId: "logo" },
    ];
    const image = { ...items[0].image, productReferenceIds: ["front"] };
    const prepared = prepareCommerceEdit(draft, image, items[0].resourceId, "换成浅灰背景", ["商品颜色"]);
    expect(prepared.issue).toBe("");
    expect(prepared.referenceCount).toBe(2);
    expect(prepared.next.prompt).toContain("请保持商品颜色不变");
    expect(image.prompt).toBe("保留耳机轮廓");
    expect(prepareCommerceEdit(draft, { ...image, productReferenceIds: ["missing"] }, "source", "调亮", []).issue).toContain("素材");
});

test("批改按所选顺序逐张等待回执，仅失败项可再次提交，保存失败走原任务", async () => {
    const rows = [2, 4, 1].map((index) => ({ index, next: editItem(index).image, resourceId: `source-${index}`, cost: index }));
    const attempts: string[] = [];
    const submissions: Record<number, { taskId?: string; error?: string }> = {};
    const run = (pending: typeof rows) =>
        submitBatchEdits(
            pending,
            "调亮",
            new AbortController().signal,
            async (_, source, request, cost, options) => {
                attempts.push(`${source}/${request}/${cost}/${options?.batch?.index}`);
                await Promise.resolve();
                if (source === "source-4" && attempts.length < 4) throw new Error("报价变化");
                return `new-${source}`;
            },
            (index, value) => {
                submissions[index] = value;
                if (value.taskId) attempts.push(`saved-${index}`);
            },
        );
    await run(rows);
    expect(attempts).toEqual(["source-2/调亮/2/0", "saved-2", "source-4/调亮/4/1", "source-1/调亮/1/2", "saved-1"]);
    const retry = rows.filter((row) => batchEditState(submissions[row.index], {}).canSubmit);
    expect(retry.map((row) => row.index)).toEqual([4]);
    await run(retry);
    expect(attempts.slice(5)).toEqual(["source-4/调亮/4/0", "saved-4"]);
    const failed = { id: "new-source-4", type: "canvas_image", status: "failed", prompt: "", attempts: 1, createdAt: "", updatedAt: "" } as const;
    expect(batchEditState(submissions[4], { [failed.id]: failed }).retry).toBe(true);
    const state = batchEditState(submissions[4], { [failed.id]: { ...failed, canRecoverMedia: true } });
    expect(state.resave).toBe(true);
    expect(state.canSubmit).toBe(false);
});

test("局部修改保留相对坐标，不允许无标注图的涂抹或空选区", () => {
    const size = { width: 1200, height: 600 };
    const boxes = [{ index: 1, x: 120, y: 150, width: 240, height: 300 }];
    const hint = regionEditHint(boxes, size, false, false);
    expect(hint).toContain("左 10%，上 25%，宽 20%，高 50%");
    expect(hint).not.toContain("第二张图");
    expect(regionEditHint([], size, true, true)).toContain("蓝色涂抹");
    expect(() => regionEditHint(boxes, size, true, false)).toThrow("更换");
    expect(() => regionEditHint([], size, false, true)).toThrow("框选");
});

test("all nine slots animate before submission and while task receipts recover", async () => {
    const draft = { ...emptyEcommerceDraft(), imageType: "detail", count: 9, ratio: "9:16" };
    const plan: EcommercePlan = {
        productSummary: "耳机",
        confirmedFacts: [],
        uncertainFacts: [],
        visualStrategy: "街头",
        qualityChecks: [],
        images: Array.from({ length: 9 }, (_, index) => ({
            id: `image-${index}`,
            imageType: "detail",
            platform: "taobao",
            language: "zh-CN",
            goal: "真实设计",
            theme: "日常",
            composition: "大字",
            mainVisual: "耳机",
            verifiedClaims: "",
            copy: "自己的节奏",
            lighting: "日光",
            fidelity: "原色",
            prompt: "保持真实商品",
            negativePrompt: "黑条",
            imageModel: "image",
            ratio: "9:16",
            resolution: "2k",
            ...(index === 0 ? { taskId: "recovering" } : {}),
        })),
    };
    await render(
        <EcommerceResultGallery
            config={{} as AiConfig}
            draft={draft}
            plan={plan}
            tasks={{}}
            selected={new Set()}
            imageModels={[]}
            generationPending
            onSelect={() => {}}
            onFocus={() => {}}
            onDownload={() => {}}
            onCanvas={() => {}}
            onRemove={async () => {}}
            onRegenerate={async () => {}}
            onRetry={() => {}}
        />,
    );
    expect(host.querySelectorAll(".is-generating")).toHaveLength(9);
    expect(host.querySelectorAll(".commerce-generating")).toHaveLength(9);
    expect(host.textContent).not.toContain("等待确认生成");
    expect(host.textContent).toContain("排队中");
    await render(
        <EcommerceAgentFeed
            direction={null}
            config={{} as AiConfig}
            draft={draft}
            plan={plan}
            tasks={{ recovering: { id: "recovering", type: "canvas_image", status: "failed", prompt: "", attempts: 1, createdAt: "", updatedAt: "", error: "服务暂不可用", canRecoverMedia: true } }}
            imageModels={[]}
            imageCost={1}
            onRegenerate={async () => {}}
            onRetry={() => {}}
            onFocus={() => {}}
        />,
    );
    expect(host.textContent).not.toContain("AI 生成中");
    expect(host.textContent).toContain("第 1 张未完成");
    expect(host.textContent).toContain("重新保存（不扣费）");
});

test("market picker language list stays visible above legacy studio/agent-theme overrides", async () => {
    const style = document.createElement("style");
    // Mirror the real import order in web/src/pages/ecommerce/index.tsx: market-picker.css loads before studio.css and agent-theme.css.
    style.textContent = [
        readFileSync(new URL("../src/pages/ecommerce/market-picker.css", import.meta.url), "utf8"),
        readFileSync(new URL("../src/pages/ecommerce/studio.css", import.meta.url), "utf8"),
        readFileSync(new URL("../src/pages/ecommerce/agent-theme.css", import.meta.url), "utf8"),
    ].join("\n");
    document.head.append(style);
    const onLanguage = mock(() => {});
    const onClose = mock(() => {});
    const scrollIntoView = mock(() => {});
    const origScrollIntoView = dom.HTMLElement.prototype.scrollIntoView;
    dom.HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
        await render(<CommerceMarketPicker platform="douyin" language="zh-TW" region="" onPlatform={() => {}} onLanguage={onLanguage} onRegion={() => {}} onClose={onClose} />);
        const dialog = document.querySelector<HTMLElement>('[aria-label="电商平台与语言"]')!;
        const body = dialog.querySelector<HTMLElement>(".commerce-market-body")!;
        const trigger = dialog.querySelector<HTMLButtonElement>(".commerce-language-trigger")!;
        const platformButton = dialog.querySelector<HTMLButtonElement>(".commerce-market-grid > button")!;

        const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
        expect(dialogs).toHaveLength(1);
        expect(dialogs[0].getAttribute("aria-labelledby")).toBe("commerce-market-title");
        expect(document.getElementById("commerce-market-title")?.textContent).toBe("投放平台与语言");
        expect(getComputedStyle(body).gridAutoRows).toBe("max-content");
        expect(getComputedStyle(trigger).minHeight).toBe("36px");
        expect(getComputedStyle(platformButton).height).toBe("auto");

        await act(async () => trigger.click());
        const options = dialog.querySelector<HTMLElement>("#commerce-language-options")!;
        expect(options).not.toBeNull();
        const optionButtons = Array.from(options.querySelectorAll<HTMLButtonElement>('[role="option"]'));
        expect(optionButtons).toHaveLength(languages.length);
        expect(getComputedStyle(options).overflowY).toBe("visible");
        expect(getComputedStyle(options).maxHeight).toBe("none");
        expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
        expect(document.activeElement).toBe(optionButtons.find((btn) => btn.getAttribute("aria-selected") === "true"));

        await act(async () => {
            (document.activeElement as HTMLElement).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        });
        expect(document.activeElement?.textContent).toContain("英文");

        await act(async () => {
            (document.activeElement as HTMLElement).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "End", bubbles: true }));
        });
        expect(document.activeElement).toBe(optionButtons[optionButtons.length - 1]);

        await act(async () => {
            (document.activeElement as HTMLElement).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
        });
        expect(document.activeElement).toBe(optionButtons[0]);

        await act(async () => {
            options.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(dialog.querySelector("#commerce-language-options")).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(trigger);

        await act(async () => {
            trigger.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        });
        expect(dialog.querySelector("#commerce-language-options")).not.toBeNull();
        const english = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((btn) => btn.textContent?.includes("英文"))!;
        await act(async () => english.click());
        expect(onLanguage).toHaveBeenCalledWith("en");
        expect(dialog.querySelector("#commerce-language-options")).toBeNull();
        expect(document.activeElement).toBe(trigger);
    } finally {
        dom.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
        style.remove();
    }
});

test("material modal portal inherits --cm-* tokens and history modal keeps reduced-motion close transition", () => {
    const agentTheme = readFileSync(new URL("../src/pages/ecommerce/agent-theme.css", import.meta.url), "utf8");
    const workspaceCss = readFileSync(new URL("../src/pages/ecommerce/workspace.css", import.meta.url), "utf8");
    const historyTsx = readFileSync(new URL("../src/pages/ecommerce/project-history.tsx", import.meta.url), "utf8");

    expect(agentTheme).toContain(".ecs-material-modal");
    expect(agentTheme).toContain(".commerce-material-picker");
    expect(historyTsx).not.toContain('transitionName="ecommerce-history-motion"');
    expect(historyTsx).not.toContain('maskTransitionName="ecommerce-history-mask"');
    expect(workspaceCss).toContain("transition: opacity 1ms linear;");

    const styleDom = new Window({ url: "https://commerce.example.com/ecommerce" });
    const style = styleDom.document.createElement("style");
    // Collapse multiline :is(...) formatting so happy-dom parses the same rule Chrome parses natively.
    style.textContent = agentTheme
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\s+/g, " ")
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")");
    styleDom.document.head.append(style);
    const modal = styleDom.document.createElement("div");
    modal.className = "ecs-material-modal";
    styleDom.document.body.append(modal);
    try {
        expect(styleDom.getComputedStyle(modal).getPropertyValue("--cm-accent").trim()).toBe("#18181b");
        expect(styleDom.getComputedStyle(modal).getPropertyValue("--cm-accent-ink").trim()).toBe("#ffffff");
        styleDom.document.documentElement.classList.add("dark");
        const darkModal = styleDom.document.createElement("div");
        darkModal.className = "ecs-material-modal";
        styleDom.document.body.append(darkModal);
        expect(styleDom.getComputedStyle(darkModal).getPropertyValue("--cm-accent").trim()).toBe("#f4f4f5");
        expect(styleDom.getComputedStyle(darkModal).getPropertyValue("--cm-accent-ink").trim()).toBe("#111317");
        styleDom.document.documentElement.style.setProperty("--button-primary-bg", "#f0f0f0");
        styleDom.document.documentElement.style.setProperty("--button-primary-fg", "#171717");
        expect(styleDom.getComputedStyle(darkModal).getPropertyValue("--cm-accent").trim()).toBe("#f0f0f0");
        expect(styleDom.getComputedStyle(darkModal).getPropertyValue("--cm-accent-ink").trim()).toBe("#171717");
    } finally {
        styleDom.happyDOM.abort();
    }
});
