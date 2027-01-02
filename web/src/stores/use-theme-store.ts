import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ThemeName = "light" | "dark";

type ThemeStore = {
    theme: ThemeName;
    setTheme: (theme: ThemeName) => void;
};

const DEFAULT_THEME: ThemeName = "dark";
const VALID_THEMES: ThemeName[] = ["light", "dark"];

export const useThemeStore = create<ThemeStore>()(
    persist(
        (set) => ({
            theme: DEFAULT_THEME,
            // 写入前校验：非法 theme 直接忽略，防止远端同步等路径绕过 merge 写入坏值
            setTheme: (next) => set((state) => (VALID_THEMES.includes(next) ? { theme: next } : state)),
        }),
        {
            name: "yingce:theme_store",
            // 与 index.html 首屏脚本一致，保留有效的明暗偏好，损坏或缺失时使用深色。
            merge: (persisted, current) => {
                const stored = (persisted || {}) as Partial<ThemeStore>;
                const theme = VALID_THEMES.includes(stored.theme as ThemeName) ? (stored.theme as ThemeName) : DEFAULT_THEME;
                return { ...current, theme };
            },
        },
    ),
);
