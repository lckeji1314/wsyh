import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button } from "antd";
import { CopyPlus, Eye, LogIn, Share2 } from "lucide-react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

import { AuthLoginLink } from "@/components/auth/auth-login-link";
import { ReadOnlyCanvasStage } from "@/components/canvas/read-only-canvas-stage";
import { FullScreenLoader } from "@/components/ui/aceternity/full-screen-loader";
import { WorkspaceState } from "@/components/layout/workspace-state";
import { canvasAppearanceBaseTheme, canvasAppearanceForTheme, normalizeCanvasAppearance } from "@/lib/canvas/canvas-appearance";
import { canvasThemes } from "@/lib/canvas-theme";
import { getPublicCanvasShare, copyPublicCanvasShare, type PublicCanvasShareProject } from "@/services/api/canvas-share";
import { copyInspirationCanvas, getInspirationCanvas } from "@/services/api/inspirations";
import { useCanvasThemeStore, useCanvasThemeScope } from "@/stores/canvas/use-canvas-theme-store";
import { useResourceAccessRevision } from "@/hooks/use-resource-access-revision";
import { useThemePack } from "@/themes/use-theme-pack";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";

export default function SharedCanvasPage() {
    useCanvasThemeScope();
    const accessRevision = useResourceAccessRevision();
    const previousAccessRevision = useRef(accessRevision);
    const { token = "", inspirationId } = useParams();
    const [searchParams] = useSearchParams();
    const inspirationRevision = Number(searchParams.get("revision"));
    const navigate = useNavigate();
    const { message } = App.useApp();
    const user = useUserStore((state) => state.user);
    const readCanvas = useCallback(() => {
        if (!inspirationId) return getPublicCanvasShare(token);
        if (!Number.isSafeInteger(inspirationRevision) || inspirationRevision < 1) return Promise.reject(new Error("画布版本无效，请重新打开灵感"));
        return getInspirationCanvas(inspirationId, inspirationRevision);
    }, [inspirationId, inspirationRevision, token, user?.id, user?.role]);
    const [copying, setCopying] = useState(false);
    const colorTheme = useCanvasThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const [project, setProject] = useState<PublicCanvasShareProject | null>(null);
    const [refreshedNodes, setRefreshedNodes] = useState<PublicCanvasShareProject["nodes"]>();
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const pack = useThemePack();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);

    const copySharedCanvas = async () => {
        if (!user || copying) return;
        setCopying(true);
        try {
            const copied = inspirationId ? await copyInspirationCanvas(inspirationId, inspirationRevision) : await copyPublicCanvasShare(token);
            message.success("已复制到我的画布");
            navigate(`/canvas/${encodeURIComponent(copied.id)}`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "复制失败，请稍后重试");
        } finally {
            setCopying(false);
        }
    };
    useEffect(() => {
        let active = true;
        const themeBeforeShare = useCanvasThemeStore.getState().theme;
        let appliedShareTheme: typeof themeBeforeShare | null = null;
        let themeChangedAfterApply = false;
        const unsubscribeTheme = useCanvasThemeStore.subscribe((state, previous) => {
            if (appliedShareTheme && state.theme !== previous.theme && state.theme !== appliedShareTheme) themeChangedAfterApply = true;
        });
        setLoading(true);
        setRefreshedNodes(undefined);
        setLoadError("");
        readCanvas()
            .then(({ project: nextProject }) => {
                if (!active) return;
                setProject(nextProject);
                const nextAppearance = nextProject.appearance ? normalizeCanvasAppearance(nextProject.appearance, themeBeforeShare) : canvasAppearanceForTheme(themeBeforeShare);
                appliedShareTheme = canvasAppearanceBaseTheme(nextAppearance, themeBeforeShare);
                useCanvasThemeStore.getState().setTheme(appliedShareTheme);
            })
            .catch((error) => {
                if (active) setLoadError(error instanceof Error ? error.message : "分享链接无效或已失效");
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
            unsubscribeTheme();
            if (appliedShareTheme && !themeChangedAfterApply && useCanvasThemeStore.getState().theme === appliedShareTheme) {
                useCanvasThemeStore.getState().setTheme(themeBeforeShare);
            }
        };
    }, [readCanvas]);

    useEffect(() => {
        if (previousAccessRevision.current === accessRevision) return;
        previousAccessRevision.current = accessRevision;
        let active = true;
        void readCanvas()
            .then(({ project }) => {
                if (!active) return;
                setRefreshedNodes(project.nodes);
                setLoadError("");
            })
            .catch((error) => {
                if (active) setLoadError(error instanceof Error ? error.message : "分享资源地址刷新失败");
            });
        return () => {
            active = false;
        };
    }, [accessRevision, readCanvas]);

    if (loading) return <FullScreenLoader label="正在打开共享画布" detail="读取节点、连线和视图状态" />;
    if (loadError || !project)
        return (
            <div className="grid h-screen place-items-center px-5" style={{ background: theme.canvas.background }}>
                <WorkspaceState
                    icon="error"
                    title="分享链接不可用"
                    description={loadError || "分享链接无效或已失效"}
                    action={
                        <Link to="/">
                            <Button>返回首页</Button>
                        </Link>
                    }
                />
            </div>
        );

    return (
        <main className="relative h-screen overflow-hidden">
            <header className="pointer-events-none absolute inset-x-0 top-0 z-[var(--z-panel-floating)] flex h-16 items-center justify-between px-5" style={{ color: theme.node.text }}>
                <div className="pointer-events-auto flex min-w-0 items-center gap-3">
                    <Share2 className="size-4" style={{ color: theme.node.muted }} />
                    <span className="max-w-[45vw] truncate text-base font-semibold">{project.title || "共享画布"}</span>
                    <span className="inline-flex items-center gap-1 text-xs" style={{ color: theme.node.muted }}>
                        <Eye className="size-3.5" />
                        只读分享
                    </span>
                </div>
                <div className="pointer-events-auto flex items-center gap-2">
                    {user ? (
                        <Button type="primary" icon={<CopyPlus className="size-4" />} loading={copying} onClick={() => void copySharedCanvas()}>
                            复制到我的画布
                        </Button>
                    ) : (
                        <AuthLoginLink>
                            <Button type="primary" icon={<LogIn className="size-4" />}>
                                登录后复制到我的画布
                            </Button>
                        </AuthLoginLink>
                    )}
                </div>
            </header>

            <ReadOnlyCanvasStage
                project={project}
                refreshedNodes={refreshedNodes}
                allowTempNodes
                readOnlyMessage="未授权：分享画布仅供查看，该操作不会执行。"
                className="relative h-screen overflow-hidden"
                footerHint={
                    <>
                        访客操作仅在当前页面临时生效
                        {pack?.copy?.sealGlyph ? (
                            <span className="shared-canvas-signature">
                                <i aria-hidden="true">{pack.copy.sealGlyph}</i>
                                {brandName}
                            </span>
                        ) : null}
                    </>
                }
            />
        </main>
    );
}
