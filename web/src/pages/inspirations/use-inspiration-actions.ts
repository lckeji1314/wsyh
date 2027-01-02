import { App } from "antd";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";

import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { useInspirationStore } from "@/stores/use-inspiration-store";

export function useInspirationActions() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const favorites = useInspirationStore((state) => state.favorites);
    const toggleFavorite = useInspirationStore((state) => state.toggleFavorite);

    const share = useCallback(
        async (item: CreationInspiration) => {
            if (item.status !== "approved") return;
            const url = `${window.location.origin}/inspirations/${encodeURIComponent(catalogIdOf(item))}`;
            try {
                await navigator.clipboard.writeText(url);
                message.success(t("create.hall.shared.linkCopied"));
            } catch {
                message.error(t("create.hall.shared.copyFailed"));
            }
        },
        [message, t],
    );

    const toggle = useCallback(
        (item: CreationInspiration) => {
            const id = catalogIdOf(item);
            const willFavorite = !favorites.includes(id);
            toggleFavorite(id);
            if (willFavorite) message.success(t("create.hall.liked"));
        },
        [favorites, message, toggleFavorite, t],
    );

    return { share, toggleFavorite: toggle };
}
