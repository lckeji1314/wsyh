import type { Position } from "@/types/canvas";

export type CanvasNodeRect = {
    position: Position;
    width: number;
    height: number;
};

type Rect = { left: number; top: number; right: number; bottom: number };

const PASTE_PLACEMENT_GAP = 24;
const PASTE_PLACEMENT_MAX_CANDIDATES = 8192;

function rectsOverlap(a: Rect, b: Rect, gap: number) {
    return a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap;
}

/**
 * 粘贴落点：整组包围盒左上角对齐 anchor（鼠标处/右键处），组内相对位置不变。
 * anchor 处与已有节点重叠时就近找空位：先试右边，再试下边，再试右下，
 * 之后按圈层向右/向下继续扫描（右两格、下两格、右下组合……），
 * 直到与所有已有节点完全不重叠且留 24px 间距。
 * 候选坐标由已有节点的右/下边缘 + 间距（及左/上边缘 - 组尺寸 - 间距）推导，
 * 保证贴边最小错开，而不是按整组尺寸整格跳。
 * 返回相对剪贴板原始坐标的偏移。
 */
export function resolveCanvasPasteOffset(pastedNodes: CanvasNodeRect[], existingNodes: CanvasNodeRect[], anchor: Position): Position {
    const bounds = pastedNodes.reduce(
        (current, node) => ({
            left: Math.min(current.left, node.position.x),
            top: Math.min(current.top, node.position.y),
            right: Math.max(current.right, node.position.x + node.width),
            bottom: Math.max(current.bottom, node.position.y + node.height),
        }),
        { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
    const groupWidth = bounds.right - bounds.left;
    const groupHeight = bounds.bottom - bounds.top;
    const existingRects: Rect[] = existingNodes.map((node) => ({
        left: node.position.x,
        top: node.position.y,
        right: node.position.x + node.width,
        bottom: node.position.y + node.height,
    }));

    // candidate 为整组包围盒左上角的目标位置；requireGap 时与已有节点至少留间距。
    const isFree = (candidate: Position, requireGap: boolean) => {
        const dx = candidate.x - bounds.left;
        const dy = candidate.y - bounds.top;
        const gap = requireGap ? PASTE_PLACEMENT_GAP : 0;
        return pastedNodes.every((node) => {
            const rect: Rect = {
                left: node.position.x + dx,
                top: node.position.y + dy,
                right: node.position.x + dx + node.width,
                bottom: node.position.y + dy + node.height,
            };
            return existingRects.every((existing) => !rectsOverlap(rect, existing, gap));
        });
    };

    // 鼠标处本身不重叠就直接放（仅边缘相接/间距不足不挪，尊重鼠标位置）。
    if (isFree(anchor, false)) {
        return { x: anchor.x - bounds.left, y: anchor.y - bounds.top };
    }

    const candidateXs = new Set<number>([anchor.x]);
    const candidateYs = new Set<number>([anchor.y]);
    for (const existing of existingRects) {
        candidateXs.add(existing.right + PASTE_PLACEMENT_GAP);
        candidateXs.add(existing.left - groupWidth - PASTE_PLACEMENT_GAP);
        candidateYs.add(existing.bottom + PASTE_PLACEMENT_GAP);
        candidateYs.add(existing.top - groupHeight - PASTE_PLACEMENT_GAP);
    }
    // 只往右/下找空位；排序后下标即列/行号。
    const xs = [...candidateXs].filter((x) => x >= anchor.x).sort((a, b) => a - b);
    const ys = [...candidateYs].filter((y) => y >= anchor.y).sort((a, b) => a - b);

    // 第 r 圈依次检查 (r,0)、(0,r)、(r,1)、(1,r)…，最后只检查一次 (r,r)。
    // 等价于先按最大下标、再按下标和、最后按行号排序，无需构造所有坐标组合。
    const rings = Math.max(xs.length, ys.length);
    const shorter = Math.min(xs.length, ys.length);
    let remaining = PASTE_PLACEMENT_MAX_CANDIDATES;
    for (let ring = 1; ring < rings && remaining > 0; ring += 1) {
        for (let step = 0; step <= ring && step < shorter && remaining > 0; step += 1) {
            if (ring < xs.length) {
                remaining -= 1;
                const candidate = { x: xs[ring], y: ys[step] };
                if (isFree(candidate, true)) return { x: candidate.x - bounds.left, y: candidate.y - bounds.top };
            }
            if (step !== ring && ring < ys.length && remaining > 0) {
                remaining -= 1;
                const candidate = { x: xs[step], y: ys[ring] };
                if (isFree(candidate, true)) return { x: candidate.x - bounds.left, y: candidate.y - bounds.top };
            }
        }
    }

    // 兜底：放到所有已有节点最右侧之外，同高，必然不重叠。
    const fallbackX = Math.max(anchor.x, ...existingRects.map((existing) => existing.right + PASTE_PLACEMENT_GAP));
    return { x: fallbackX - bounds.left, y: anchor.y - bounds.top };
}
