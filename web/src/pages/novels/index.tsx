import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Card, Tag } from "antd";
import { ArrowUpFromLine, BookOpenText, Pencil, Plus, Trash2 } from "lucide-react";
import { Link, useNavigate } from "react-router";

import { EmptyState } from "@/components/ui/product/empty-state";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { deleteNovelProject, getNovelProjects, type NovelProject, type NovelStatus } from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceNoResultsState } from "@/components/layout/workspace-state";
import { NovelProjectPackageImport } from "./novel-project-package";
import "./novel-pages.css";

const STATUS_LABELS: Record<NovelStatus, string> = {
    draft: "草稿",
    planning: "规划中",
    writing: "创作中",
    completed: "已完成",
    paused: "已暂停",
};

const STATUS_COLORS: Record<NovelStatus, string> = {
    draft: "default",
    planning: "processing",
    writing: "processing",
    completed: "success",
    paused: "warning",
};

export default function NovelsPage() {
    const navigate = useNavigate();
    const { modal, message } = App.useApp();
    const queryClient = useQueryClient();
    const deleteDialog = useRef<ReturnType<typeof modal.confirm> | null>(null);
    const [statusFilter, setStatusFilter] = useState<NovelStatus | "all">("all");
    const [packageImportOpen, setPackageImportOpen] = useState(false);

    const userId = useUserStore((state) => state.user?.id);
    useEffect(() => {
        setPackageImportOpen(false);
        return () => {
            deleteDialog.current?.destroy();
            deleteDialog.current = null;
        };
    }, [userId]);
    const { data, isLoading, error, refetch } = useQuery({
        queryKey: ["novels", userId, statusFilter],
        queryFn: ({ signal }) => getNovelProjects(statusFilter === "all" ? {} : { status: statusFilter }, signal),
    });

    const projects = data?.projects || [];
    const remove = useMutation({
        mutationFn: async ({ projectId, ownerId }: { projectId: string; ownerId: string }) => {
            if (useUserStore.getState().user?.id !== ownerId) throw new Error("账号已切换，请刷新列表后重试。");
            return deleteNovelProject(projectId);
        },
        onSuccess: async (_, { projectId, ownerId }) => {
            queryClient.removeQueries({ predicate: (query) => typeof query.queryKey[0] === "string" && query.queryKey[0].startsWith("novel-") && query.queryKey[1] === ownerId && query.queryKey[2] === projectId });
            if (useUserStore.getState().user?.id === ownerId) message.success("小说项目已删除");
            await queryClient.invalidateQueries({ queryKey: ["novels", ownerId] });
        },
        onError: (cause, { ownerId }) => {
            if (useUserStore.getState().user?.id === ownerId) message.error(cause instanceof Error ? cause.message : "删除失败，请重试");
        },
    });
    const confirmDelete = (project: NovelProject) => {
        if (!userId || remove.isPending || deleteDialog.current) return;
        const dialog = modal.confirm({
            title: `删除《${project.name}》？`,
            content: "作品及其章节、候选、版本历史、规划、参考资料、故事记录和审校记录会一并删除，无法恢复。任务与账单记录保留。",
            okText: "删除项目",
            okButtonProps: { danger: true },
            cancelText: "取消",
            focusable: { autoFocusButton: "cancel" },
            centered: true,
            onOk: () => remove.mutateAsync({ projectId: project.id, ownerId: userId }),
            afterClose: () => {
                if (deleteDialog.current === dialog) deleteDialog.current = null;
            },
        });
        deleteDialog.current = dialog;
    };

    return (
        <WorkspacePage className="novel-page novel-projects-page">
            <PageHeader
                title="小说创作"
                actions={
                    <div className="flex flex-wrap gap-2">
                        <Button className="novel-transfer-trigger" icon={<ArrowUpFromLine className="size-4" />} disabled={!userId} onClick={() => setPackageImportOpen(true)}>
                            导入项目包
                        </Button>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={() => navigate("/novels/new")}>
                            创建小说
                        </Button>
                    </div>
                }
            />
            <NovelProjectPackageImport open={packageImportOpen} onClose={() => setPackageImportOpen(false)} />
            <div className="space-y-4">
                <div className="novel-projects-toolbar">
                    <SegmentedControl
                        ariaLabel="小说状态筛选"
                        className="max-w-full overflow-x-auto"
                        value={statusFilter}
                        onChange={setStatusFilter}
                        options={[
                            { label: "全部", value: "all" },
                            { label: "草稿", value: "draft" },
                            { label: "创作中", value: "writing" },
                            { label: "已完成", value: "completed" },
                            { label: "已暂停", value: "paused" },
                        ]}
                    />
                    {data && !error ? <div className="text-sm text-[var(--text-secondary)]">共 {data.total} 个项目</div> : null}
                </div>

                {isLoading ? (
                    <WorkspaceLoadingState />
                ) : error ? (
                    <WorkspaceErrorState title="无法加载小说项目" description={error instanceof ApiError && error.status === 404 ? "小说服务尚未接入，暂时无法加载项目。请联系管理员确认服务状态。" : error.message} onRetry={() => void refetch()} />
                ) : projects.length === 0 && statusFilter !== "all" ? (
                    <WorkspaceNoResultsState title="没有符合筛选条件的小说" onClear={() => setStatusFilter("all")} />
                ) : projects.length === 0 ? (
                    <EmptyState
                        icon={BookOpenText}
                        title="还没有小说项目"
                        action={
                            <Button type="primary" icon={<Plus className="size-4" />} onClick={() => navigate("/novels/new")}>
                                创建第一个小说
                            </Button>
                        }
                    />
                ) : (
                    <div className="novel-project-grid">
                        {projects.map((project) => (
                            <Card key={project.id} className="novel-project-card">
                                <div className="novel-project-card-content">
                                    <div className="flex items-start justify-between gap-3">
                                        <h2 className="novel-project-title">
                                            <Link to={`/novels/${encodeURIComponent(project.id)}`} className="novel-project-link">
                                                {project.name}
                                            </Link>
                                        </h2>
                                        <Tag className="shrink-0" color={STATUS_COLORS[project.status]}>
                                            {STATUS_LABELS[project.status]}
                                        </Tag>
                                    </div>
                                    {project.genre && <div className="novel-project-genre">{project.genre}</div>}
                                    {project.synopsis && <p className="novel-project-synopsis line-clamp-2">{project.synopsis}</p>}
                                    <div className="novel-project-meta">
                                        <span>
                                            <strong>{project.settings.chapterCount}</strong> 章
                                        </span>
                                        <span>
                                            每章 <strong>{project.settings.wordsPerChapter.toLocaleString()}</strong> 字
                                        </span>
                                    </div>
                                    <div className="novel-project-actions">
                                        <Button
                                            className="novel-project-delete"
                                            danger
                                            type="text"
                                            icon={<Trash2 aria-hidden="true" className="size-4" />}
                                            aria-label={`删除《${project.name}》`}
                                            loading={remove.isPending && remove.variables?.projectId === project.id}
                                            disabled={!userId || remove.isPending}
                                            onClick={() => confirmDelete(project)}
                                        >
                                            删除
                                        </Button>
                                        {project.status === "draft" ? (
                                            <Button icon={<Pencil aria-hidden="true" className="size-4" />} aria-label={`编辑《${project.name}》草稿`} onClick={() => navigate(`/novels/new?draft=${encodeURIComponent(project.id)}`)}>
                                                编辑草稿
                                            </Button>
                                        ) : null}
                                        <Button icon={<BookOpenText aria-hidden="true" className="size-4" />} onClick={() => navigate(`/novels/${encodeURIComponent(project.id)}`)}>
                                            进入工作台
                                        </Button>
                                    </div>
                                </div>
                            </Card>
                        ))}
                    </div>
                )}
            </div>
        </WorkspacePage>
    );
}
