import { useMemo } from "react";

import { DEFAULT_CANVAS_APPEARANCE, normalizeCanvasAppearance, type CanvasAppearance } from "@/lib/canvas/agent-appearance";
import { useAppearanceStore } from "./use-appearance-store";

/** 统一使用后台站点配置的助手形象角色（状态动画包或 Live2D），不再提供个人悬浮球或个人形象覆盖。 */
export function useEffectiveCanvasAppearance(): CanvasAppearance {
    const site = useAppearanceStore((state) => state.appearance.canvas) ?? DEFAULT_CANVAS_APPEARANCE;
    return useMemo(() => normalizeCanvasAppearance(site), [site]);
}
