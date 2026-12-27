import { ArrowLeft, ArrowRight, Check, LocateFixed, Pause, RotateCcw, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, type CSSProperties, type RefObject } from "react";
import { canvasThemes } from "@/lib/canvas-theme";
import { CANVAS_ONBOARDING_STEPS, canvasOnboardingStepDone, initialCanvasOnboardingProgress, loadCanvasOnboardingProgress, saveCanvasOnboardingProgress, type CanvasOnboardingProgress, type CanvasOnboardingStepId } from "@/lib/canvas/canvas-onboarding";
import { joinOnboardingRects, mergeOnboardingHoles, onboardingMaskPath, positionOnboardingCard, type OnboardingRect } from "@/lib/canvas/canvas-onboarding-layout";
import { subscribeCanvasViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import { getActiveUserScope } from "@/lib/user-scope";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";
import "./canvas-onboarding.css";

export type CanvasOnboardingProps = {
    projectId: string;
    open: boolean;
    onClose: () => void;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    viewport: ViewportTransform;
    assistantOpen: boolean;
    containerRef: RefObject<HTMLDivElement | null>;
    onPrepareStep: (step: CanvasOnboardingStepId) => void;
    onFocusNode?: (nodeId: string) => void;
    onOpenAgent?: () => void;
};

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
const POPUPS = ".ant-modal, .ant-popover, .ant-dropdown, .ant-select-dropdown, .ant-picker-dropdown, [data-canvas-resource-mention-menu]";
const isVisible = (element: HTMLElement) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden" && getComputedStyle(element).display !== "none" && !element.closest('[hidden], [aria-hidden="true"], [inert]');
const queryVisible = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].filter(isVisible);

function stepTargets(step: CanvasOnboardingStepId, canvas: HTMLElement, nodes: CanvasNodeData[]) {
    const text = nodes.find((node) => node.type === CanvasNodeType.Text);
    const image = nodes.find((node) => node.type === CanvasNodeType.Image);
    const nodeElement = (id?: string) => (id ? queryVisible(canvas, '[data-node-id="' + CSS.escape(id) + '"]') : []);
    let targets: HTMLElement[] = [];
    if (step === "welcome") targets = queryVisible(canvas, "[data-canvas-viewport]");
    else if (step === "pan" || step === "zoom") {
        if (step === "pan") targets.push(...queryVisible(canvas, "[data-canvas-viewport], .canvas-main-toolbar"));
        targets.push(...queryVisible(canvas, ".canvas-zoom-controls"));
        // 抓手和缩放弹层通过 portal 渲染，只放行本画布按钮实际打开的弹层。
        const popupId = canvas.querySelector('.canvas-zoom-controls button[aria-expanded="true"]')?.getAttribute("aria-controls");
        const popup = popupId && canvas.ownerDocument.getElementById(popupId);
        if (popup && isVisible(popup)) targets.push(popup);
    } else if (step === "text" || step === "image") {
        // 工具栏菜单在画布内，右键菜单和它的添加子菜单挂在文档顶层。
        const menus = [...queryVisible(canvas, "[data-canvas-create-menu]"), ...queryVisible(canvas.ownerDocument, "[data-canvas-context-menu]")];
        if (step === "image" && !menus.length) targets.push(...queryVisible(canvas, "[data-canvas-viewport]"));
        targets.push(...queryVisible(canvas, '.canvas-main-toolbar [data-canvas-command="tool-add"]'), ...menus);
    } else if (step === "write" || step === "move") targets = nodeElement(text?.id);
    else if (step === "connect") targets = [...nodeElement(text?.id), ...nodeElement(image?.id)];
    else if (step === "agent") targets = queryVisible(document, ".canvas-agent-launcher, .canvas-agent-panel");
    else if (image) {
        const composer = queryVisible(canvas, '[data-composer-node-id="' + CSS.escape(image.id) + '"]')[0];
        if (composer) targets = queryVisible(composer, step === "prompt" ? '[data-onboarding-part="prompt"]' : step === "model" ? '[data-onboarding-part="settings"]' : ".canvas-node-generate");
    }
    if (step === "write" || step === "prompt" || step === "model" || step === "cost") {
        targets.push(...queryVisible(document, POPUPS));
    }
    return [...new Set(targets)];
}

function targetRects(elements: HTMLElement[], padding: number, canvas: HTMLElement) {
    const bounds = canvas.getBoundingClientRect();
    return elements.flatMap((element) => {
        const box = element.getBoundingClientRect();
        const withinWorld = Boolean(element.closest("[data-canvas-world-layer]"));
        const left = Math.max(withinWorld ? bounds.left : 0, box.left - padding);
        const top = Math.max(withinWorld ? bounds.top : 0, box.top - padding);
        const edge = Math.min(withinWorld ? bounds.right : window.innerWidth, box.right + padding);
        const base = Math.min(withinWorld ? bounds.bottom : window.innerHeight, box.bottom + padding);
        return edge > left && base > top ? [{ left, top, width: edge - left, height: base - top }] : [];
    });
}

/** The mask lives outside the transformed canvas; holes preserve real pointer targets. */
export function CanvasOnboarding(props: CanvasOnboardingProps) {
    const { projectId, open, onClose, nodes, connections, viewport, assistantOpen, containerRef, onPrepareStep, onFocusNode, onOpenAgent } = props;
    const theme = canvasThemes[useActiveTheme()];
    const userId = useUserStore((state) => (state.user?.status === "active" ? state.user.id : ""));
    const scope = getActiveUserScope();
    const identity = scope + ":" + projectId;
    const [loaded, setLoaded] = useState<{ identity: string; progress: CanvasOnboardingProgress } | null>(null);
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    const [saving, setSaving] = useState(false);
    const generation = useRef(0);
    const writing = useRef(false);
    const panel = useRef<HTMLElement>(null);
    const live = useRef(props);
    live.current = props;
    const baseline = useRef({ viewport, positions: new Map(nodes.map((node) => [node.id, node.position])), models: JSON.stringify(nodes.map((node) => node.metadata?.model)) });
    const titleId = useId();
    const progress = loaded?.identity === identity ? loaded.progress : null;
    const index = progress ? CANVAS_ONBOARDING_STEPS.findIndex((step) => step.id === progress.stepId) : 0;
    const step = CANVAS_ONBOARDING_STEPS[index];
    const liveStep = useRef(step.id);
    liveStep.current = step.id;
    const finished = progress?.status === "completed";
    const [layout, setLayout] = useState<{ holes: OnboardingRect[]; target: OnboardingRect | null; width: number; height: number; cardWidth: number; cardHeight: number }>({ holes: [], target: null, width: 0, height: 0, cardWidth: 340, cardHeight: 270 });

    useEffect(() => {
        const current = ++generation.current;
        writing.current = false;
        setSaving(false);
        setLoaded(null);
        setError("");
        if (!open || !userId) return;
        void loadCanvasOnboardingProgress(scope, projectId)
            .then((value) => {
                if (generation.current === current) setLoaded({ identity, progress: value });
            })
            .catch(() => {
                if (generation.current === current) setError("教学进度读取失败，请重试。");
            });
        return () => {
            generation.current += 1;
        };
    }, [identity, open, projectId, retry, scope, userId]);

    useEffect(() => {
        if (!open || !progress || finished) return;
        const current = live.current;
        baseline.current = { viewport: current.viewport, positions: new Map(current.nodes.map((node) => [node.id, node.position])), models: JSON.stringify(current.nodes.map((node) => node.metadata?.model)) };
        onPrepareStep(step.id);
    }, [open, progress?.canvasId, finished, step.id, onPrepareStep]);

    useEffect(() => {
        if (!open || !userId) return;
        const canvas = containerRef.current?.closest<HTMLElement>("[data-canvas-editor]") || containerRef.current;
        if (!canvas) return;
        let frame = 0,
            lastRead = 0,
            stopped = false;
        let previous = "";
        const measure = () => {
            const targets = progress && !finished ? stepTargets(step.id, canvas, live.current.nodes) : [];
            const raw = targetRects(targets, step.id === "connect" ? 30 : step.id === "move" ? 48 : 8, canvas);
            const grouped = step.id === "connect" && raw.length ? [joinOnboardingRects(raw)!] : raw;
            const width = window.visualViewport?.width || window.innerWidth;
            const height = window.visualViewport?.height || window.innerHeight;
            const holes = mergeOnboardingHoles(grouped, width, height);
            const box = panel.current?.getBoundingClientRect();
            const next = { holes, target: holes.length ? holes[holes.length - 1] : null, width, height, cardWidth: box?.width || Math.min(340, width - 24), cardHeight: box?.height || 270 };
            const key = JSON.stringify(next);
            if (key !== previous) {
                previous = key;
                setLayout(next);
            }
        };
        const tick = (time: number) => {
            if (stopped || document.hidden) return;
            if (time - lastRead >= 32) {
                lastRead = time;
                measure();
            }
            frame = requestAnimationFrame(tick);
        };
        const visibility = () => {
            cancelAnimationFrame(frame);
            if (!document.hidden) {
                measure();
                frame = requestAnimationFrame(tick);
            }
        };
        const resize = new ResizeObserver(measure);
        resize.observe(canvas);
        if (panel.current) resize.observe(panel.current);
        const unsubscribe = containerRef.current ? subscribeCanvasViewportPreview(containerRef.current, measure) : () => {};
        document.addEventListener("visibilitychange", visibility);
        measure();
        frame = requestAnimationFrame(tick);
        return () => {
            stopped = true;
            cancelAnimationFrame(frame);
            resize.disconnect();
            unsubscribe();
            document.removeEventListener("visibilitychange", visibility);
        };
    }, [open, userId, progress?.canvasId, finished, step.id, containerRef]);

    useEffect(() => {
        if (!open || !userId) return;
        const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const activeTargets = () => {
            const canvas = containerRef.current?.closest<HTMLElement>("[data-canvas-editor]") || containerRef.current;
            return canvas ? stepTargets(liveStep.current, canvas, live.current.nodes) : [];
        };
        const permitted = (element: HTMLElement) => Boolean(panel.current?.contains(element) || activeTargets().some((target) => target.contains(element)));
        const focusables = () =>
            [...new Set([...(panel.current ? [panel.current] : []), ...activeTargets()].flatMap((root) => [...(root.matches(FOCUSABLE) ? [root] : []), ...root.querySelectorAll<HTMLElement>(FOCUSABLE)]))].filter(
                (element) => isVisible(element) && element.tabIndex >= 0,
            );
        const keydown = (event: KeyboardEvent) => {
            if (event.key === "Tab") {
                // A real editor dialog owns its own focus loop until it is closed.
                if (queryVisible(document, ".ant-modal").length) return;
                const items = focusables();
                if (!items.length) return;
                const active = items.indexOf(document.activeElement as HTMLElement);
                const next = (active + (event.shiftKey ? -1 : 1) + items.length) % items.length;
                event.preventDefault();
                items[next].focus({ preventScroll: true });
            } else if (event.key === "Escape" && !event.defaultPrevented) {
                const popup = queryVisible(document, ".ant-modal-wrap, .ant-popover, .ant-dropdown, .ant-select-dropdown, [data-canvas-context-menu], [data-canvas-create-menu], .canvas-zoom-menu");
                if (!popup.length) {
                    event.stopPropagation();
                    live.current.onClose();
                }
            }
        };
        const focusin = (event: FocusEvent) => {
            if (event.target instanceof HTMLElement && !permitted(event.target)) panel.current?.focus({ preventScroll: true });
        };
        document.addEventListener("keydown", keydown);
        document.addEventListener("focusin", focusin);
        return () => {
            document.removeEventListener("keydown", keydown);
            document.removeEventListener("focusin", focusin);
            if (previousFocus?.isConnected && document.activeElement?.closest("[data-canvas-onboarding-ui]")) previousFocus.focus({ preventScroll: true });
        };
    }, [open, userId, containerRef]);

    const save = async (next: CanvasOnboardingProgress, close = false) => {
        if (writing.current || !userId) return;
        writing.current = true;
        const current = generation.current;
        setSaving(true);
        setError("");
        try {
            await saveCanvasOnboardingProgress(scope, next);
            if (generation.current !== current) return;
            setLoaded({ identity, progress: next });
            if (close) onClose();
        } catch {
            if (generation.current === current) setError("进度保存失败，请重试。练习内容仍在画布中。");
        } finally {
            if (generation.current === current) {
                writing.current = false;
                setSaving(false);
            }
        }
    };
    if (!open || !userId) return null;
    const done =
        progress &&
        canvasOnboardingStepDone(step.id, nodes, connections, {
            panned: Math.abs(viewport.x - baseline.current.viewport.x) > 8 || Math.abs(viewport.y - baseline.current.viewport.y) > 8,
            zoomed: Math.abs(viewport.k - baseline.current.viewport.k) > 0.02,
            nodeMoved: nodes.some((node) => {
                const before = baseline.current.positions.get(node.id);
                return before && (Math.abs(before.x - node.position.x) > 8 || Math.abs(before.y - node.position.y) > 8);
            }),
            modelChanged: JSON.stringify(nodes.map((node) => node.metadata?.model)) !== baseline.current.models,
            assistantOpen,
        });
    const position = positionOnboardingCard(layout.target, layout.holes, layout, { width: layout.cardWidth, height: layout.cardHeight });
    const missing = Boolean(progress && !finished && !layout.holes.length);
    const focusNode = nodes.find((node) => node.type === (["write", "move", "connect"].includes(step.id) ? CanvasNodeType.Text : CanvasNodeType.Image));
    return createPortal(
        <div
            className="canvas-onboarding-layer"
            data-canvas-onboarding-ui
            data-canvas-no-zoom
            style={
                { "--onboarding-surface": theme.spatial.elevated, "--onboarding-ink": theme.node.text, "--onboarding-muted": theme.node.muted, "--onboarding-border": theme.toolbar.border, "--onboarding-selected": theme.toolbar.activeBg } as CSSProperties
            }
        >
            <svg className="canvas-onboarding-mask" width="100%" height="100%" aria-hidden="true">
                <path
                    d={onboardingMaskPath(layout.width, layout.height, layout.holes)}
                    fillRule="evenodd"
                    onPointerDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                    }}
                    onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                    }}
                    onWheel={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                    }}
                />
                {layout.holes.map((rect, key) => (
                    <rect key={key} x={rect.left} y={rect.top} width={rect.width} height={rect.height} rx="6" className="canvas-onboarding-ring" />
                ))}
            </svg>
            <section
                ref={panel}
                className="canvas-onboarding"
                role="region"
                tabIndex={-1}
                aria-label="画布新手引导"
                aria-labelledby={titleId}
                data-placement={position.placement}
                style={{ left: position.left, top: position.top, "--onboarding-arrow": position.arrow + "px", visibility: layout.width ? "visible" : "hidden" } as CSSProperties}
                onPointerDown={(event) => event.stopPropagation()}
                onWheel={(event) => event.stopPropagation()}
                onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                }}
            >
                <div className="canvas-onboarding-topline">
                    <span>{finished ? "引导已完成" : "新手引导"}</span>
                    <span className="canvas-onboarding-count">{finished ? "12 / 12" : index + 1 + " / " + CANVAS_ONBOARDING_STEPS.length}</span>
                    <button type="button" className="canvas-onboarding-close" aria-label="暂停引导，稍后继续" title="稍后继续" onClick={onClose}>
                        <X aria-hidden="true" />
                    </button>
                </div>
                {!progress ? (
                    <>
                        <h2 id={titleId}>正在准备引导</h2>
                        <p role={error ? "alert" : "status"}>{error || "正在读取教学进度…"}</p>
                        {error && (
                            <button type="button" onClick={() => setRetry((value) => value + 1)}>
                                重试
                            </button>
                        )}
                    </>
                ) : finished ? (
                    <>
                        <h2 id={titleId}>已经熟悉基本操作了</h2>
                        <p>这张练习画布会继续保留。重新看引导不会清空已有节点。</p>
                        <button type="button" className="canvas-onboarding-action" disabled={saving} onClick={() => void save(initialCanvasOnboardingProgress(projectId))}>
                            <RotateCcw aria-hidden="true" />
                            再看一遍
                        </button>
                    </>
                ) : (
                    <>
                        <h2 id={titleId}>{step.title}</h2>
                        <p>{step.description}</p>
                        {missing ? (
                            <p className="canvas-onboarding-missing" role="status">
                                目标暂未显示。可返回前一步创建节点，或点定位后继续。
                            </p>
                        ) : (
                            <div className="canvas-onboarding-feedback" role="status">
                                {done && !["welcome", "cost"].includes(step.id) ? (
                                    <>
                                        <Check aria-hidden="true" />
                                        这一步的操作已完成
                                    </>
                                ) : (
                                    "亮起区域可以直接操作"
                                )}
                            </div>
                        )}
                        {missing && focusNode && onFocusNode && (
                            <button type="button" className="canvas-onboarding-action" onClick={() => onFocusNode(focusNode.id)}>
                                <LocateFixed aria-hidden="true" />
                                定位节点
                            </button>
                        )}
                        {step.id === "agent" && onOpenAgent && !assistantOpen && (
                            <button type="button" className="canvas-onboarding-action" onClick={onOpenAgent}>
                                打开 Agent
                            </button>
                        )}
                        <footer className="canvas-onboarding-footer">
                            <button type="button" disabled={index === 0 || saving} onClick={() => void save({ ...progress, stepId: CANVAS_ONBOARDING_STEPS[index - 1].id })}>
                                <ArrowLeft aria-hidden="true" />
                                上一步
                            </button>
                            <button
                                type="button"
                                className="is-next"
                                disabled={saving}
                                onClick={() => void save(index === CANVAS_ONBOARDING_STEPS.length - 1 ? { ...progress, status: "completed" } : { ...progress, stepId: CANVAS_ONBOARDING_STEPS[index + 1].id }, index === CANVAS_ONBOARDING_STEPS.length - 1)}
                            >
                                {saving ? "正在保存…" : index === CANVAS_ONBOARDING_STEPS.length - 1 ? "完成引导" : done ? "下一步" : "跳过此步"}
                                <ArrowRight aria-hidden="true" />
                            </button>
                        </footer>
                        <button type="button" className="canvas-onboarding-pause" onClick={onClose}>
                            <Pause aria-hidden="true" />
                            暂停，稍后继续
                        </button>
                    </>
                )}
                {progress && error && (
                    <p className="canvas-onboarding-error" role="alert">
                        {error}
                    </p>
                )}
            </section>
        </div>,
        document.body,
    );
}
