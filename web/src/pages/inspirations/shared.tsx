import { useQuery } from "@tanstack/react-query";
import { Button } from "antd";
import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";

import { WorkspaceState } from "@/components/layout/workspace-state";
import { FullScreenLoader } from "@/components/ui/aceternity/full-screen-loader";
import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { getUserInspirationPreview } from "@/services/api/inspirations";
import { ApiError } from "@/services/api/request";
import { useInspirationStore } from "@/stores/use-inspiration-store";
import { useUserStore } from "@/stores/use-user-store";
import { InspirationDetailModal } from "./inspiration-detail-modal";
import { useInspirationActions } from "./use-inspiration-actions";
import "./inspirations.css";

export default function SharedInspirationPage() {
    const { t } = useTranslation();
    const { inspirationId = "" } = useParams();
    const userId = useUserStore((state) => state.user?.id);
    const sessionReady = useUserStore((state) => state.hydrated);
    const navigate = useNavigate();
    const favorites = useInspirationStore((state) => state.favorites);
    const localReady = useInspirationStore((state) => state.hydrated && !state.hydrationError);
    const { share, toggleFavorite } = useInspirationActions();
    const query = useQuery<CreationInspiration>({
        queryKey: ["shared-inspiration", userId ?? "guest", inspirationId],
        enabled: sessionReady,
        queryFn: ({ signal }) => getUserInspirationPreview(inspirationId, signal),
        retry: false,
        gcTime: 0,
    });

    if (!sessionReady || query.isPending) return <FullScreenLoader label={t("create.hall.shared.opening")} />;
    if (query.isError) {
        const unavailable = query.error instanceof ApiError && (query.error.status === 404 || query.error.code === 404);
        return (
            <main className="grid min-h-dvh place-items-center bg-background px-6">
                <WorkspaceState
                    kind="error"
                    icon="error"
                    title={unavailable ? t("create.hall.shared.unavailable") : t("create.hall.shared.loadFailed")}
                    description={unavailable ? t("create.hall.shared.unavailableHint") : query.error.message}
                    action={unavailable ? undefined : <Button onClick={() => void query.refetch()}>{t("account.layout.state.reload")}</Button>}
                    secondaryAction={<Button onClick={() => navigate("/")}>{t("create.hall.shared.backHome")}</Button>}
                />
            </main>
        );
    }

    const item = query.data;
    const hasCanvas = item.mode === "canvas" || Boolean(item.canvasId);
    return (
        <InspirationDetailModal
            item={item}
            favorite={favorites.includes(catalogIdOf(item))}
            canFavorite={localReady}
            busy={false}
            detailLoading={false}
            detailError=""
            onRetryDetail={() => void query.refetch()}
            onClose={() => navigate("/")}
            onUse={hasCanvas ? (entry) => navigate(`/inspirations/${encodeURIComponent(inspirationId)}/canvas?revision=${entry.revision}`) : undefined}
            onToggleFavorite={toggleFavorite}
            onShare={(entry) => void share(entry)}
        />
    );
}
