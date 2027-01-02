import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { CommerceQualityLookup } from "@/pages/ecommerce/use-commerce-quality";
import type { EcommercePlanImage } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";
import type { ImageAsset } from "@/stores/use-asset-store";

const dom = new Window({ url: "https://commerce.example.com/ecommerce" });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom, document: dom.document, navigator: dom.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { setActiveUserScope } = await import("@/lib/user-scope");
const api = await import("@/services/api/user-data");
const { useCommerceQuality } = await import("@/pages/ecommerce/use-commerce-quality");

type Options = Parameters<typeof useCommerceQuality>[0];
const image = (taskId: string, ratio = "9:16") => ({ id: "slot", taskId, ratio }) as EcommercePlanImage;
const task = (id: string, assetId = "shared") => ({ id, status: "succeeded", outputs: [{ outputIndex: 0, mediaType: "image", materializedAssetId: assetId }] }) as GenerationTask;
const file = (id: string, width = 900, height = 1600) => ({ asset: { id, kind: "image", data: { width, height, bytes: 420000, mimeType: "image/png" } } as ImageAsset });
const primary = image("current");
const defaults: Options = { scope: "buyer", projectId: "A", images: [primary], tasks: { current: task("current") } };
let lookup: CommerceQualityLookup;
let root: ReturnType<typeof createRoot>;
let read: ReturnType<typeof spyOn<typeof api, "getRemoteAsset">>;

function Probe(props: Options) {
    lookup = useCommerceQuality(props);
    return null;
}

async function render(options: Partial<Options> = {}) {
    await act(async () => root.render(<Probe {...defaults} {...options} />));
}

async function waitFor(check: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!check() && Date.now() < deadline) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));
    expect(check()).toBe(true);
}

beforeEach(() => {
    setActiveUserScope(defaults.scope);
    read = spyOn(api, "getRemoteAsset").mockImplementation(async (id) => file(id));
    root = createRoot(document.createElement("div"));
});

afterEach(async () => {
    await act(async () => root.unmount());
    read.mockRestore();
    setActiveUserScope(null);
});

afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, value] of globals) {
        if (value) Object.defineProperty(globalThis, key, value);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test("checks each slot, archived round and unselected version against its own target, sharing only file metadata", async () => {
    const original = { ...primary, versions: [{ id: "v2", taskId: "candidate", ratio: "auto" }] } as EcommercePlanImage;
    const archived = { ...image("old", "1:1"), roundId: "previous" };
    const candidate = image("candidate", "auto");
    const tasks = { ...defaults.tasks, old: task("old"), candidate: { ...task("candidate", "other"), inputJson: JSON.stringify({ config: { size: "800x800" } }) } };
    await render({ images: [archived, original], tasks });
    await waitFor(() => lookup(original)?.status === "checked" && lookup(candidate)?.status === "checked");
    expect(lookup(original)?.issues).toEqual([]);
    expect(lookup(archived)?.issues).toEqual(["比例与设定 1:1 不符"]);
    expect(lookup(candidate)?.issues).toEqual(["比例与设定 800x800 不符"]);
    const changed = { ...primary, ratio: "4:5", skuId: "red", productReferenceIds: ["new-photo"] };
    await render({ images: [changed] });
    expect(lookup(changed)?.issues).toEqual(["比例与设定 4:5 不符"]);
    expect(lookup(changed, "9:16")?.issues).toEqual([]);
    expect(lookup(candidate)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
});

test("reusing one task does not share layout selection or file checks across rounds", async () => {
    const historical = { ...primary, roundId: "old" };
    const current = { ...primary, reused: true };
    read.mockImplementation(async (id) => (id === "first" ? file(id, 900, 900) : file(id)));
    await render({ images: [historical, current], deliverableFor: (image) => (image.roundId === "old" ? { id: "version-1", assetId: "first" } : { id: "version-2", assetId: "second" }) });
    await waitFor(() => lookup(current)?.status === "checked" && lookup(historical)?.status === "checked");
    expect(lookup(current)?.issues).toEqual([]);
    expect(lookup(historical)?.issues).toEqual(["比例与设定 9:16 不符"]);
    expect(read).toHaveBeenCalledTimes(2);
});

test("a failed fetch of an adopted deliverable can retry without using the original or submitting another generation", async () => {
    read.mockRejectedValueOnce(new Error("temporarily unavailable"));
    const deliverableFor = () => ({ id: "revision-1", assetId: "composite" });
    await render({ enabled: false, deliverableFor });
    expect(read).not.toHaveBeenCalled();
    await render({ deliverableFor });
    await waitFor(() => lookup(primary)?.status === "unavailable");
    expect(lookup(primary)?.issues).toEqual(["文件技术检查暂不可用"]);
    await act(async () => lookup(primary)?.retry?.());
    await waitFor(() => lookup(primary)?.status === "checked");
    expect(read.mock.calls.map(([id]) => id)).toEqual(["composite", "composite"]);
    read.mockResolvedValueOnce(file("composite", 900, 900));
    await render({ deliverableFor: () => ({ id: "revision-2", assetId: "composite" }) });
    await waitFor(() => lookup(primary)?.status === "checked");
    expect(lookup(primary)?.issues).toEqual(["比例与设定 9:16 不符"]);
});

test("a late response cannot overwrite another project or suppress checking on return, even with an identical asset ID", async () => {
    let release!: () => void;
    read.mockImplementationOnce((id) => new Promise((resolve) => (release = () => resolve(file(id, 900, 900)))));
    await render();
    await waitFor(() => read.mock.calls.length === 1);
    await render({ projectId: "B" });
    await waitFor(() => lookup(primary)?.status === "checked");
    await act(async () => release());
    expect(lookup(primary)?.issues).toEqual([]);
    await render();
    await waitFor(() => lookup(primary)?.status === "checked");
    expect(read).toHaveBeenCalledTimes(3);
    setActiveUserScope("another");
    await render({ scope: "another" });
    await waitFor(() => lookup(primary)?.status === "checked");
    expect(read).toHaveBeenCalledTimes(4);
});

test("history reads are bounded and asset ID mismatches remain retryable", async () => {
    let active = 0;
    let peak = 0;
    const ids = Array.from({ length: 10 }, (_, i) => String(i));
    read.mockImplementation(async (id) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return file(id === "0" ? "unexpected" : id);
    });
    const images = ids.map((id) => image(id));
    await render({ images, tasks: Object.fromEntries(ids.map((id) => [id, task(id, id)])) });
    await waitFor(() => images.every((item) => lookup(item)?.status === (item.taskId === "0" ? "unavailable" : "checked")));
    expect(peak).toBeLessThanOrEqual(3);
    expect(read).toHaveBeenCalledTimes(ids.length);
});
