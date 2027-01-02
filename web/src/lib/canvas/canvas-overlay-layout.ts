import type { CanvasNodeData, Position, ViewportTransform } from "@/types/canvas";

export type CanvasOverlayBounds = { left: number; top: number; right: number; bottom: number };
type Size = { width: number; height: number };
const NODE_PANEL_LAYOUT_EVENT = "canvas:node-panel-layout";
const nodePanelLayouts = new WeakMap<HTMLElement, Map<HTMLElement, CanvasOverlayBounds>>();

export function updateCanvasNodePanelBounds(container: HTMLElement, panel: HTMLElement, bounds: CanvasOverlayBounds | null) {
    let layouts = nodePanelLayouts.get(container);
    const previous = layouts?.get(panel);
    if (bounds && previous && bounds.left === previous.left && bounds.top === previous.top && bounds.right === previous.right && bounds.bottom === previous.bottom) return;
    if (!bounds && !previous) return;
    if (!layouts) {
        layouts = new Map();
        nodePanelLayouts.set(container, layouts);
    }
    if (bounds) layouts.set(panel, bounds);
    else layouts.delete(panel);
    container.dispatchEvent(new Event(NODE_PANEL_LAYOUT_EVENT));
}

export function canvasNodePanelBounds(container: HTMLElement) {
    return [...(nodePanelLayouts.get(container)?.values() || [])];
}

export function subscribeCanvasNodePanelBounds(container: HTMLElement, listener: () => void) {
    container.addEventListener(NODE_PANEL_LAYOUT_EVENT, listener);
    return () => container.removeEventListener(NODE_PANEL_LAYOUT_EVENT, listener);
}

export function canvasOverlayBounds(size: Size, insets: Partial<CanvasOverlayBounds> = {}): CanvasOverlayBounds {
    const right = Math.max(12, Math.min(size.width - 12, insets.right ?? size.width));
    const bottom = Math.max(12, Math.min(size.height - 12, insets.bottom ?? size.height));
    return { left: Math.min(Math.max(12, insets.left ?? 12), right), top: Math.min(Math.max(12, insets.top ?? 12), bottom), right, bottom };
}

/** Measure screen-space chrome only when its size changes, never on canvas pan frames. */
export function observeCanvasOverlayBounds(container: HTMLElement, onChange: (bounds: CanvasOverlayBounds) => void) {
    const root = container.closest("main") || container;
    const leftSelector = ".canvas-workspace-rail, .canvas-workspace-shell > aside, .canvas-project-sidebar";
    const topSelector = ".canvas-topbar .canvas-project-title-slot, .canvas-topbar > .canvas-topbar-view-switch, .canvas-topbar .canvas-topbar-island, .canvas-topbar";
    const bottomSelector = ".canvas-floating-dock, .canvas-workspace-zoom-controls";
    const queryVisibleChrome = (selector: string, rect: DOMRect) =>
        [...root.querySelectorAll<HTMLElement>(selector)]
            .map((element) => ({ element, box: element.getBoundingClientRect() }))
            .filter(({ element, box }) => {
                if (box.width <= 0 || box.height <= 0) return false;
                // 排除仅作透明定位容器的全屏/全宽 pointer-events:none 外壳
                if (element.classList.contains("canvas-topbar") && element.querySelector(".canvas-topbar-island, .canvas-project-title-slot")) return false;
                return box.right > rect.left && box.left < rect.right && box.bottom > rect.top && box.top < rect.bottom;
            })
            .map(({ box }) => box);
    let previous: CanvasOverlayBounds | undefined;
    let frame: number | null = null;
    const measure = () => {
        frame = null;
        const rect = container.getBoundingClientRect();
        const leftRects = queryVisibleChrome(leftSelector, rect);
        const topRects = queryVisibleChrome(topSelector, rect);
        const bottomRects = queryVisibleChrome(bottomSelector, rect);
        const next = canvasOverlayBounds(rect, {
            left: Math.max(12, ...leftRects.map((item) => item.right - rect.left + 12)),
            top: Math.max(12, ...topRects.map((item) => item.bottom - rect.top + 12)),
            bottom: Math.min(rect.height - 12, ...bottomRects.map((item) => item.top - rect.top - 12)),
        });
        if (previous && next.left === previous.left && next.top === previous.top && next.right === previous.right && next.bottom === previous.bottom) return;
        previous = next;
        onChange(next);
    };
    const schedule = () => {
        if (frame === null) frame = window.requestAnimationFrame(measure);
    };
    const resizeObserver = new ResizeObserver(schedule);
    for (const element of new Set([container, root, ...root.querySelectorAll<HTMLElement>(".canvas-workspace-rail, .canvas-workspace-shell, .canvas-project-sidebar, .canvas-topbar, .canvas-floating-dock, .canvas-workspace-zoom-controls")]))
        resizeObserver.observe(element);
    const stateObserver = new MutationObserver((records) => {
        // 画布内节点与连线的挂载、悬停不改变外部工具栏边界。视口本身的尺寸仍由 ResizeObserver 监听。
        if (frame !== null || (root !== container && records.every(({ target }) => target !== container && container.contains(target)))) return;
        schedule();
    });
    stateObserver.observe(root, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    measure();
    return () => {
        resizeObserver.disconnect();
        stateObserver.disconnect();
        window.removeEventListener("resize", schedule);
        if (frame !== null) window.cancelAnimationFrame(frame);
    };
}

/**
 * 画布底部一行：左边是视图控制条，右边是主工具条。
 * - 右侧停靠着面板（Agent）时，主工具条放在控制条右侧剩余空间的正中，到控制条和到面板的留白相等。
 * - 右侧没有停靠面板时（Agent 收起成悬浮头像或浮窗），主工具条与顶栏一样在让开左侧轨道 / 工作区面板后的画布正中；
 *   只有居中会压到控制条时才右移，且只移到刚好让开，宽度变化时位置连续、不跳。
 * 同排放不下时视图控制条抬到上一行，主工具条改在控制条左缘以右居中，空间不够时尽量靠右。
 * 只看控制条左右缘、行范围和主工具条宽度，右移或抬高都不会改变下一次的输入，不会来回跳。
 * 返回的 shift 是相对整行居中的右移量。
 */
export function canvasBottomRowLayout(controls: { left: number; right: number }, row: { left: number; right: number }, toolbarWidth: number, gap: number, { evenGaps = false }: { evenGaps?: boolean } = {}) {
    // 在 [start, row.right] 居中与在整行居中，差的正好是左侧让出宽度的一半；最多右移到贴住行右缘。
    const maxShift = Math.max(0, Math.floor((row.right - row.left - toolbarWidth) / 2));
    const shiftFrom = (start: number) => Math.min(maxShift, Math.max(0, Math.round((start - row.left) / 2)));
    const besideControls = controls.right + gap;
    if (besideControls + toolbarWidth > row.right) return { shift: shiftFrom(controls.left), stacked: true };
    if (evenGaps) return { shift: shiftFrom(besideControls), stacked: false };
    // 控制条左缘以右的画布正中（与顶栏对齐）；居中时左缘落在 row.left + (行宽 - 工具条宽) / 2 + shift。
    const clearControls = Math.ceil(besideControls - (row.left + row.right - toolbarWidth) / 2);
    return { shift: Math.min(maxShift, Math.max(shiftFrom(controls.left), clearControls, 0)), stacked: false };
}

export function canvasToolbarLayoutLevel(availableWidth: number, measuredWidths: readonly number[], current: number) {
    for (let level = 0; level < current; level++) {
        if (measuredWidths[level] > 0 && measuredWidths[level] <= availableWidth) return level;
    }
    return measuredWidths[current] > availableWidth ? Math.min(2, current + 1) : current;
}

export type CanvasNodeToolbarPlacement = {
    /** 工具条水平中心在容器坐标中的 x。 */
    left: number;
    /** 工具条底边在容器坐标中的 y。 */
    top: number;
    placement: "above" | "below";
};

/**
 * 浮动节点工具条保持屏幕尺寸，因此按实时节点矩形定位而不是放进缩放世界层。
 * 优先贴在节点上方，上侧安全区不足时翻到下方；四角处都整体收进画布安全范围。
 */
export function placeCanvasNodeToolbar(node: { left: number; top: number; right: number; bottom: number }, size: Size, bounds: CanvasOverlayBounds, panels: readonly CanvasOverlayBounds[], gap = 10): CanvasNodeToolbarPlacement {
    const width = Math.max(0, size.width);
    const height = Math.max(0, size.height);
    const minLeft = bounds.left + width / 2;
    const maxLeft = Math.max(minLeft, bounds.right - width / 2);
    const minTop = bounds.top + height;
    const maxTop = Math.max(minTop, bounds.bottom);
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    const above = node.top - gap;
    const below = node.bottom + gap + height;
    const fitsAbove = above - height >= bounds.top;
    const fitsBelow = below <= bounds.bottom;
    let placement: "above" | "below";
    let top: number;
    if (fitsAbove) {
        placement = "above";
        top = above;
    } else if (fitsBelow) {
        placement = "below";
        top = below;
    } else {
        // 上下都放不下完整高度时选更宽裕的一侧，再向安全范围内收。
        const aboveRoom = node.top - bounds.top;
        const belowRoom = bounds.bottom - node.bottom;
        placement = aboveRoom >= belowRoom ? "above" : "below";
        top = placement === "above" ? Math.max(minTop, node.top - gap) : Math.min(maxTop, node.bottom + gap + height);
    }
    top = clamp(top, minTop, maxTop);
    const availableWidth = Math.max(0, bounds.right - bounds.left);
    let left = width > availableWidth ? (bounds.left + bounds.right) / 2 : clamp((node.left + node.right) / 2, minLeft, maxLeft);
    const avoided = avoidCanvasNodePanels({ left, top }, { width, height }, bounds, panels);
    left = width > availableWidth ? left : clamp(avoided.left, minLeft, maxLeft);
    top = clamp(avoided.top, minTop, maxTop);
    return { left, top, placement };
}

/** Toolbar anchors are their horizontal center and bottom edge. */
export function avoidCanvasNodePanels(anchor: { left: number; top: number }, size: Size, bounds: CanvasOverlayBounds, panels: readonly CanvasOverlayBounds[]) {
    let { left, top } = anchor;
    const halfWidth = size.width / 2;
    for (const panel of panels) {
        if (left + halfWidth <= panel.left || left - halfWidth >= panel.right || top <= panel.top || top - size.height >= panel.bottom) continue;
        if (panel.left - bounds.left >= size.width + 8) left = panel.left - halfWidth - 8;
        else if (bounds.right - panel.right >= size.width + 8) left = panel.right + halfWidth + 8;
        else if (panel.top - bounds.top >= size.height + 8) top = panel.top - 8;
        else if (bounds.bottom - panel.bottom >= size.height + 8) top = panel.bottom + size.height + 8;
    }
    return { left, top };
}

/**
 * 节点二级面板固定锚定在节点正下方居中展开，随节点/画布同步移动；
 * 不做视口钳制、不翻转到节点上方，节点靠边时允许面板超出屏幕，
 * 避免面板被推回视口内遮盖节点。bounds 保留入参兼容调用方，不再参与定位。
 */
export function placeCanvasNodePanel(node: CanvasNodeData, viewport: ViewportTransform, _bounds: CanvasOverlayBounds, size: Size, dragOffset?: Position | null) {
    const center = viewport.x + (node.position.x + (dragOffset?.x || 0) + node.width / 2) * viewport.k;
    const nodeBottom = viewport.y + (node.position.y + (dragOffset?.y || 0) + node.height) * viewport.k;
    return {
        left: center - size.width / 2,
        top: nodeBottom + 10,
        placement: "below" as const,
    };
}
