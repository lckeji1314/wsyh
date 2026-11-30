export type OnboardingRect = { left: number; top: number; width: number; height: number };
export type OnboardingPlacement = "top" | "bottom" | "left" | "right" | "center";
const right = (rect: OnboardingRect) => rect.left + rect.width;
const bottom = (rect: OnboardingRect) => rect.top + rect.height;

export function joinOnboardingRects(rects: OnboardingRect[]): OnboardingRect | null {
    if (!rects.length) return null;
    const left = Math.min(...rects.map((rect) => rect.left));
    const top = Math.min(...rects.map((rect) => rect.top));
    return { left, top, width: Math.max(...rects.map(right)) - left, height: Math.max(...rects.map(bottom)) - top };
}

/** Union overlapping holes before applying even-odd fill, so overlaps never become blocked islands. */
export function mergeOnboardingHoles(rects: OnboardingRect[], width: number, height: number): OnboardingRect[] {
    const result: OnboardingRect[] = [];
    for (const source of rects) {
        const left = Math.max(0, source.left),
            top = Math.max(0, source.top);
        let rect = { left, top, width: Math.min(width, right(source)) - left, height: Math.min(height, bottom(source)) - top };
        if (rect.width <= 0 || rect.height <= 0) continue;
        for (let index = 0; index < result.length;) {
            const other = result[index];
            if (rect.left <= right(other) && right(rect) >= other.left && rect.top <= bottom(other) && bottom(rect) >= other.top) {
                rect = joinOnboardingRects([rect, other])!;
                result.splice(index, 1);
                index = 0;
            } else index += 1;
        }
        result.push(rect);
    }
    return result;
}

export function onboardingMaskPath(width: number, height: number, holes: OnboardingRect[]) {
    return `M0 0H${width}V${height}H0Z ${holes.map((rect) => `M${rect.left} ${rect.top}H${right(rect)}V${bottom(rect)}H${rect.left}Z`).join(" ")}`;
}

export function positionOnboardingCard(target: OnboardingRect | null, holes: OnboardingRect[], viewport: { width: number; height: number }, card: { width: number; height: number }) {
    const margin = 12,
        gap = 16;
    const clamp = (value: number, max: number) => Math.max(margin, Math.min(value, Math.max(margin, max - margin)));
    if (!target) return { left: clamp((viewport.width - card.width) / 2, viewport.width - card.width), top: clamp((viewport.height - card.height) / 2, viewport.height - card.height), placement: "center" as OnboardingPlacement, arrow: 0 };
    const centerX = target.left + target.width / 2,
        centerY = target.top + target.height / 2;
    const candidates: Array<{ left: number; top: number; placement: OnboardingPlacement }> = [
        { left: right(target) + gap, top: centerY - card.height / 2, placement: "right" },
        { left: target.left - card.width - gap, top: centerY - card.height / 2, placement: "left" },
        { left: centerX - card.width / 2, top: target.top - card.height - gap, placement: "top" },
        { left: centerX - card.width / 2, top: bottom(target) + gap, placement: "bottom" },
    ];
    const placed = candidates
        .map((candidate) => {
            const left = clamp(candidate.left, viewport.width - card.width),
                top = clamp(candidate.top, viewport.height - card.height);
            const overlap = holes.reduce((sum, rect) => sum + Math.max(0, Math.min(left + card.width, right(rect)) - Math.max(left, rect.left)) * Math.max(0, Math.min(top + card.height, bottom(rect)) - Math.max(top, rect.top)), 0);
            return { left, top, placement: candidate.placement, score: overlap * 100 + Math.abs(left - candidate.left) + Math.abs(top - candidate.top) };
        })
        .sort((a, b) => a.score - b.score)[0];
    const vertical = placed.placement === "left" || placed.placement === "right";
    const arrow = Math.max(20, Math.min((vertical ? card.height : card.width) - 20, vertical ? centerY - placed.top : centerX - placed.left));
    return { left: placed.left, top: placed.top, placement: placed.placement, arrow };
}
