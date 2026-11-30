import { useAppearanceStore } from "@/stores/use-appearance-store";

import { themePackFor } from "./registry";

/** 读取当前站点主题对应的主题包。 */
export function useThemePack() {
    const skinId = useAppearanceStore((state) => state.appearance.activeSkin.id);
    return themePackFor(skinId);
}
