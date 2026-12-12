import { useEffect, useState, type ReactNode } from "react";
import { Button } from "antd";
import { useNavigate, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { getFeatureAvailability } from "@/services/api/auth";
import { getWorkbenchRun } from "@/services/api/workbench-runs";
import { useUserStore } from "@/stores/use-user-store";

type FeatureKey =
    | "shortDramaEnabled"
    | "taskCenterEnabled"
    | "creditsEnabled"
    | "teamsEnabled"
    | "frontendModelsEnabled"
    | "pluginCenterEnabled"
    | "imageWorkbenchEnabled"
    | "videoWorkbenchEnabled"
    | "audioWorkbenchEnabled"
    | "modelWorkbenchEnabled"
    | "creationTools"
    | "ecommerceVideo";

const featureNames: Record<FeatureKey, string> = {
    shortDramaEnabled: "短剧创作",
    taskCenterEnabled: "任务中心",
    creditsEnabled: "积分中心",
    teamsEnabled: "团队空间",
    frontendModelsEnabled: "前台模型",
    pluginCenterEnabled: "插件中心",
    imageWorkbenchEnabled: "生图",
    videoWorkbenchEnabled: "视频",
    audioWorkbenchEnabled: "音频创作工具",
    modelWorkbenchEnabled: "3D 创作工具",
    creationTools: "创作工具",
    ecommerceVideo: "电商视频",
};

function featureEnabled(features: ReturnType<typeof useUserStore.getState>["features"], feature: FeatureKey) {
    if (feature === "ecommerceVideo") return features.ecommerceEnabled && features.ecommerceVideoEnabled;
    return feature === "creationTools" ? features.imageWorkbenchEnabled || features.videoWorkbenchEnabled || features.audioWorkbenchEnabled || features.modelWorkbenchEnabled : features[feature];
}

export function RequireVideoWorkbench({ children }: { children: ReactNode }) {
    const [params] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id || "");
    const runId = params.get("run") || "";
    const detail = useQuery({
        queryKey: ["workbench-run", userId, runId],
        queryFn: ({ signal }) => getWorkbenchRun(runId, signal),
        enabled: Boolean(userId && runId),
        retry: false,
    });
    if (runId && detail.isPending) {
        return (
            <WorkspacePage>
                <WorkspaceLoadingState label="正在读取视频流程" rows={3} />
            </WorkspacePage>
        );
    }
    if (runId && detail.isError) {
        return (
            <WorkspacePage>
                <WorkspaceErrorState title="无法读取视频流程" description={detail.error instanceof Error ? detail.error.message : "请确认流程仍可访问后重试。"} actionLabel="重新读取" onRetry={() => void detail.refetch()} />
            </WorkspacePage>
        );
    }
    const ecommerce = runId ? Boolean(detail.data?.run.ecommerceProjectId) : Boolean(params.get("flowTool") && params.get("ecommerceProjectId"));
    return <RequireFeature feature={ecommerce ? "ecommerceVideo" : "videoWorkbenchEnabled"}>{children}</RequireFeature>;
}

export function RequireFeature({ feature, children }: { feature: FeatureKey; children: ReactNode }) {
    const navigate = useNavigate();
    const user = useUserStore((state) => state.user);
    const features = useUserStore((state) => state.features);
    const [checking, setChecking] = useState(() => feature === "creationTools" || !featureEnabled(useUserStore.getState().features, feature));
    const [error, setError] = useState("");

    useEffect(() => {
        let cancelled = false;
        setError("");
        setChecking(feature === "creationTools" || !featureEnabled(useUserStore.getState().features, feature));
        getFeatureAvailability()
            .then((payload) => {
                useUserStore.getState().setFeatures(payload.features);
            })
            .catch((reason) => {
                if (!cancelled) setError(reason instanceof Error ? reason.message : "读取功能开放状态失败");
            })
            .finally(() => {
                if (!cancelled) setChecking(false);
            });
        return () => {
            cancelled = true;
        };
    }, [feature, user?.id]);

    if (checking)
        return (
            <WorkspacePage>
                <WorkspaceLoadingState label="正在确认功能状态" detail={featureNames[feature]} rows={3} />
            </WorkspacePage>
        );
    if (error)
        return (
            <WorkspacePage>
                <WorkspaceErrorState title="无法确认功能状态" description={error} actionLabel="返回创作台" onRetry={() => navigate("/", { replace: true })} />
            </WorkspacePage>
        );
    if (!featureEnabled(features, feature)) {
        // 管理员页面返回到管理后台首页，用户页面返回到创作台
        const isAdminFeature = feature === "frontendModelsEnabled";
        const backPath = isAdminFeature ? "/admin" : "/";
        const backLabel = isAdminFeature ? "返回管理后台" : "返回创作台";

        return (
            <WorkspacePage>
                <WorkspaceState
                    kind="forbidden"
                    icon="settings"
                    title={`${featureNames[feature]}暂未开放`}
                    description="当前功能已由平台管理员关闭。"
                    action={
                        <Button type="primary" onClick={() => navigate(backPath, { replace: true })}>
                            {backLabel}
                        </Button>
                    }
                />
            </WorkspacePage>
        );
    }
    return children;
}
