import { App } from "antd";
import { useCallback } from "react";

import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { useInspirationStore } from "@/stores/use-inspiration-store";

export function useInspirationActions() {
    const { message } = App.useApp();
    const favorites = useInspirationStore((state) => state.favorites);
    const toggleFavorite = useInspirationStore((state) => state.toggleFavorite);

    const share = useCallback(
        async (item: CreationInspiration) => {
            if (item.status !== "approved") return;
            const url = `${window.location.origin}/inspirations/${encodeURIComponent(catalogIdOf(item))}`;
            try {
                await navigator.clipboard.writeText(url);
                message.success("分享链接已复制");
            } catch {
                message.error("复制失败，请重试");
            }
        },
        [message],
    );

    const toggle = useCallback(
        (item: CreationInspiration) => {
            const id = catalogIdOf(item);
            const willFavorite = !favorites.includes(id);
            toggleFavorite(id);
            if (willFavorite) message.success("点赞成功");
        },
        [favorites, message, toggleFavorite],
    );

    return { share, toggleFavorite: toggle };
}
