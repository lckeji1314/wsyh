import { themePackFor } from "./registry";
import type { ThemePack } from "./types";

// 只下载当前站点主题；经典皮肤和自定义色板不需要额外主题代码或字体。
const loaders = new Map<string, () => Promise<{ default: ThemePack }>>([
    ["longying-ink", () => import("./longying-ink")],
    ["yunhe-xianguan", () => import("./yunhe-xianguan")],
]);
const requests = new Map<string, Promise<ThemePack>>();

export function loadThemePack(skinId: string): Promise<ThemePack | undefined> {
    const loaded = themePackFor(skinId);
    if (loaded) return Promise.resolve(loaded);
    const loader = loaders.get(skinId);
    if (!loader) return Promise.resolve(undefined);
    const pending = requests.get(skinId);
    if (pending) return pending;
    const request = loader()
        .then((module) => module.default)
        .catch((error: unknown) => {
            requests.delete(skinId);
            throw error;
        });
    requests.set(skinId, request);
    return request;
}
