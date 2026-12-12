import { expect, mock, spyOn, test } from "bun:test";
import { App } from "antd";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { InspirationCover } from "../src/pages/inspirations/inspiration-cover";
import { useInspirationActions } from "../src/pages/inspirations/use-inspiration-actions";
import { useCopyText } from "../src/hooks/use-copy-text";

test("card covers load on approach, while a detail cover and browsers without observers load immediately", async () => {
    const dom = new Window({ url: "https://fixture.example" });
    const cover = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E";
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    let notify: (entries: { isIntersecting: boolean }[]) => void = () => {};
    let disconnected = 0;
    let observed: Element | undefined;
    class Observer {
        constructor(callback: typeof notify) {
            notify = callback;
        }
        observe(element: Element) {
            observed = element;
        }
        disconnect() {
            disconnected++;
        }
    }

    const globals = { window: dom, document: dom.document, IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true };
    const originals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
    const root = createRoot(host as unknown as HTMLElement);
    try {
        await act(async () => root.render(<InspirationCover defer image={cover} />));
        const image = host.querySelector("img")!;
        expect(observed).toBe(image as unknown as Element);
        expect(image.hasAttribute("src")).toBe(false);
        await act(async () => notify([{ isIntersecting: false }]));
        expect(image.hasAttribute("src")).toBe(false);
        await act(async () => notify([{ isIntersecting: true }]));
        expect(image.getAttribute("src")).toBe(cover);
        expect(disconnected).toBeGreaterThan(0);

        await act(async () => root.render(<InspirationCover key="detail" image={cover + "#detail"} />));
        expect(host.querySelector("img")?.getAttribute("src")).toBe(cover + "#detail");
        Reflect.deleteProperty(globalThis, "IntersectionObserver");
        await act(async () => root.render(<InspirationCover key="fallback" defer image={cover + "#fallback"} />));
        expect(host.querySelector("img")?.getAttribute("src")).toBe(cover + "#fallback");
    } finally {
        try {
            await act(async () => root.unmount());
        } finally {
            for (const name of Object.keys(globals)) {
                const original = originals.get(name);
                if (original) Object.defineProperty(globalThis, name, original);
                else Reflect.deleteProperty(globalThis, name);
            }
            await dom.happyDOM.abort();
        }
    }
});

test("the inspiration share action copies only the direct work URL", async () => {
    const dom = new Window({ url: "https://fixture.example/create?conversation=previous" });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const writeText = mock(async (_text: string) => {});
    const success = mock(() => {});
    const error = mock(() => {});
    const app = spyOn(App, "useApp").mockReturnValue({ message: { success, error } } as unknown as ReturnType<typeof App.useApp>);
    const globals = { window: dom, document: dom.document, navigator: { clipboard: { writeText } }, IS_REACT_ACT_ENVIRONMENT: true };
    const originals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
    const root = createRoot(host as unknown as HTMLElement);
    function ShareAction() {
        const { share } = useInspirationActions();
        return (
            <button type="button" onClick={() => void share({ id: "user:shared", ownerId: "author", title: "六耳-彼岸", mode: "image", image: "", prompt: "", status: "approved" })}>
                分享作品
            </button>
        );
    }
    try {
        await act(async () => root.render(<ShareAction />));
        await act(async () => host.querySelector("button")!.click());
        expect(writeText.mock.calls).toEqual([["https://fixture.example/inspirations/user%3Ashared"]]);
        expect(success).toHaveBeenCalledWith("分享链接已复制");
        expect(error).not.toHaveBeenCalled();
    } finally {
        try {
            await act(async () => root.unmount());
        } finally {
            app.mockRestore();
            for (const name of Object.keys(globals)) {
                const original = originals.get(name);
                if (original) Object.defineProperty(globalThis, name, original);
                else Reflect.deleteProperty(globalThis, name);
            }
            await dom.happyDOM.abort();
        }
    }
});

test("copy feedback follows the actual clipboard result including browser fallbacks", async () => {
    const dom = new Window({ url: "https://fixture.example" });
    Object.defineProperty(dom, "isSecureContext", { configurable: true, value: true });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const success = mock(() => {});
    const error = mock(() => {});
    const app = spyOn(App, "useApp").mockReturnValue({ message: { success, error } } as unknown as ReturnType<typeof App.useApp>);
    const writeText = mock(async (_text: string) => {});
    const execCommand = mock(() => true);
    Object.defineProperty(dom.document, "execCommand", { configurable: true, value: execCommand });
    const browser = { clipboard: { writeText } } as { clipboard?: { writeText: typeof writeText } };
    const globals = { window: dom, document: dom.document, navigator: browser, IS_REACT_ACT_ENVIRONMENT: true };
    const originals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
    const root = createRoot(host as unknown as HTMLElement);
    const results: boolean[] = [];
    function CopyAction() {
        const copyText = useCopyText();
        return (
            <button
                onClick={async () => {
                    results.push(await copyText("prompt", "已复制提示词"));
                }}
            >
                复制
            </button>
        );
    }
    try {
        await act(async () => root.render(<CopyAction />));
        await act(async () => host.querySelector("button")!.click());
        expect(writeText.mock.calls).toEqual([["prompt"]]);
        expect(execCommand).not.toHaveBeenCalled();
        writeText.mockImplementation(async () => {
            throw new Error("denied");
        });
        await act(async () => host.querySelector("button")!.click());
        expect(execCommand).toHaveBeenCalledWith("copy");
        delete browser.clipboard;
        execCommand.mockReturnValue(false);
        await act(async () => host.querySelector("button")!.click());
        expect(results).toEqual([true, true, false]);
        expect(success).toHaveBeenCalledTimes(2);
        expect(error).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => root.unmount());
        app.mockRestore();
        for (const name of Object.keys(globals)) {
            const original = originals.get(name);
            if (original) Object.defineProperty(globalThis, name, original);
            else Reflect.deleteProperty(globalThis, name);
        }
        await dom.happyDOM.abort();
    }
});
