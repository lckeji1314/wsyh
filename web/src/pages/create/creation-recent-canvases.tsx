import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { App, Button } from "antd";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, BookOpen, Plus } from "lucide-react";
import { Link, useNavigate } from "react-router";

import { ProjectPreview } from "@/components/canvas/canvas-project-card";
import { RelativeTime } from "@/components/ui/product/relative-time";
import { getActiveUserScope } from "@/lib/user-scope";
import { trackSiteTrafficAction } from "@/services/site-traffic";
import { loadCanvasProjectPage } from "@/lib/workspace-route-modules";
import { workspacePath } from "@/lib/workspace-routes";
import { ensureCanvasOnboardingProject } from "@/lib/canvas/canvas-onboarding";
import { listRemoteCanvasProjectsPage, type CanvasLibrarySummary } from "@/services/api/user-data";
import { canvasDraftNavigationState, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useUserStore } from "@/stores/use-user-store";

const RECENT_COUNT = 3;

export function CreationRecentCanvases({ onRequireLogin, composer }: { onRequireLogin: () => void; composer: ReactNode }) {
    const { message, modal } = App.useApp();
    const navigate = useNavigate();
    const userId = useUserStore((state) => state.user?.id);
    const sessionHydrated = useUserStore((state) => state.hydrated);
    const canvasHydrated = useCanvasStore((state) => state.hydrated);
    const localProjects = useCanvasStore((state) => state.projects);
    const scope = getActiveUserScope();
    const [creating, setCreating] = useState(false);
    const creatingRef = useRef(false);
    const recentQuery = useQuery({
        queryKey: ["canvas-library", scope, "home-recent", "exclude-tutorial"],
        queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: RECENT_COUNT, sort: "updated", excludePurpose: "tutorial", signal }),
        enabled: Boolean(userId) && sessionHydrated,
    });
    const recentProjects = useMemo<CanvasLibrarySummary[]>(
        () =>
            userId
                ? recentQuery.data?.projects || []
                : [...localProjects]
                      .filter((project) => project.purpose !== "tutorial")
                      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
                      .slice(0, RECENT_COUNT)
                      .map((project) => ({ ...project, nodeCount: project.nodes.length, previewNodes: project.nodes.slice(0, 4) })),
        [localProjects, recentQuery.data, userId],
    );
    const loading = !sessionHydrated || !canvasHydrated || Boolean(userId && recentQuery.isPending);
    const failed = Boolean(userId && recentQuery.isError);
    const showTutorial = !loading && !failed && recentProjects.length < RECENT_COUNT;
    const rightCount = loading ? RECENT_COUNT : failed ? 1 : recentProjects.length + Number(showTutorial);
    const preload = () => {
        void loadCanvasProjectPage().catch(() => undefined);
    };
    const createCanvas = () => {
        if (!userId) return onRequireLogin();
        if (!canvasHydrated || creatingRef.current) return;
        trackSiteTrafficAction("new_canvas");
        const id = useCanvasStore.getState().createDraftProject("未命名画布");
        navigate(workspacePath(`/canvas/${id}`), { state: canvasDraftNavigationState(id) });
    };
    const openTutorial = () => {
        if (!userId) return onRequireLogin();
        modal.confirm({
            title: "打开新手练习画布？",
            content: "在独立画布中学习添加节点、连接与生成。已开始的教学会继续上次进度。",
            okText: "进入引导",
            cancelText: "稍后再说",
            onOk: async () => {
                if (creatingRef.current) return;
                creatingRef.current = true;
                setCreating(true);
                try {
                    const project = await ensureCanvasOnboardingProject();
                    navigate(workspacePath(`/canvas/${project.id}?onboarding=1`));
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "练习画布打开失败");
                    throw error;
                } finally {
                    creatingRef.current = false;
                    setCreating(false);
                }
            },
        });
    };
    return (
        <section className="creation-canvas-home" aria-label="画布创作">
            <div className="creation-canvas-launch-grid" style={{ "--canvas-recent-count": rightCount } as CSSProperties} data-count={rightCount} aria-busy={loading}>
                <button type="button" className="creation-canvas-new" onClick={createCanvas} onPointerEnter={preload} onFocus={preload} disabled={!sessionHydrated || !canvasHydrated || creating}>
                    <span>
                        <Plus aria-hidden="true" />
                    </span>
                    <strong>新建画布</strong>
                </button>
                {loading ? (
                    Array.from({ length: RECENT_COUNT }, (_, index) => <div key={index} className="creation-canvas-loading" aria-label="正在加载最近画布" />)
                ) : failed ? (
                    <div className="creation-canvas-load-error">
                        <Button onClick={() => void recentQuery.refetch()}>重试</Button>
                    </div>
                ) : (
                    <>
                        {recentProjects.map((project) => (
                            <Link key={project.id} to={workspacePath(`/canvas/${project.id}`)} className="creation-canvas-recent" title={project.title} onPointerEnter={preload} onFocus={preload}>
                                <div className="creation-canvas-recent-preview">
                                    <ProjectPreview project={{ id: project.id, nodes: project.previewNodes }} preferLatestImage />
                                </div>
                                <div className="creation-canvas-recent-caption">
                                    <strong>{project.title || "未命名画布"}</strong>
                                    <small>
                                        <RelativeTime value={project.updatedAt} />
                                    </small>
                                </div>
                            </Link>
                        ))}
                        {showTutorial ? (
                            <button type="button" className="creation-canvas-tutorial" onClick={openTutorial} disabled={creating}>
                                <span className="creation-tutorial-diagram" aria-hidden="true">
                                    <i>想法</i>
                                    <b />
                                    <i>图像</i>
                                    <b />
                                    <i>故事</i>
                                </span>
                                <span className="creation-canvas-recent-caption">
                                    <strong>{creating ? "正在打开…" : "新手引导画布"}</strong>
                                    <small>从一个节点开始</small>
                                </span>
                            </button>
                        ) : null}
                    </>
                )}
            </div>
            <div className="creation-canvas-home-links">
                {!loading && !failed && !showTutorial ? (
                    <button type="button" onClick={openTutorial}>
                        <BookOpen aria-hidden="true" />
                        新手引导
                    </button>
                ) : null}
                <Link to={workspacePath("/canvas")}>
                    全部画布
                    <ArrowUpRight aria-hidden="true" />
                </Link>
            </div>
            {composer}
        </section>
    );
}
