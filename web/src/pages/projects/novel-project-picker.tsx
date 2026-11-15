import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Pagination, Radio } from "antd";

import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { AppModal } from "@/components/ui/product/app-modal";
import { RelativeTime } from "@/components/ui/product/relative-time";
import { splitTextIntoChapters } from "@/lib/canvas/canvas-document";
import { getNovelProject, getNovelProjects } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";

const PAGE_SIZE = 8;

export function NovelProjectPicker({ onClose, onRead }: { onClose: () => void; onRead: (name: string, text: string) => void }) {
    const userId = useUserStore((state) => state.user?.id);
    const [page, setPage] = useState(1);
    const [selectedId, setSelectedId] = useState("");
    const [reading, setReading] = useState(false);
    const [error, setError] = useState("");
    const requestRef = useRef<AbortController | null>(null);
    useEffect(() => {
        setPage(1);
        setSelectedId("");
        setError("");
        setReading(false);
        return () => {
            requestRef.current?.abort();
            requestRef.current = null;
        };
    }, [userId]);

    const query = useQuery({
        queryKey: ["novels", userId, "drama-source", page],
        queryFn: ({ signal }) => getNovelProjects({ page, pageSize: PAGE_SIZE }, signal),
        enabled: Boolean(userId),
        retry: false,
        gcTime: 0,
    });
    const projects = query.data?.projects || [];
    const selected = projects.find((project) => project.id === selectedId);
    const close = () => {
        requestRef.current?.abort();
        requestRef.current = null;
        onClose();
    };
    const read = async () => {
        if (!selected || !userId || requestRef.current || useUserStore.getState().user?.id !== userId) return;
        const controller = new AbortController();
        requestRef.current = controller;
        setReading(true);
        setError("");
        const current = () => requestRef.current === controller && !controller.signal.aborted && useUserStore.getState().user?.id === userId;
        try {
            const result = await getNovelProject(selected.id, controller.signal);
            if (!current()) return;
            const chapters = result.chapters.filter((chapter) => chapter.content.trim()).sort((left, right) => left.number - right.number);
            if (!chapters.length) throw new Error("这部小说还没有已保存的正文，请先在小说创作中保存正文，或选择其他作品。");
            const text = chapters
                .map((chapter) => {
                    const title = chapter.title.trim();
                    const recognized = title && splitTextIntoChapters(`${title}\n正文`)[0]?.title === title;
                    const heading = recognized ? title : `第 ${chapter.number} 章${title ? ` ${title}` : ""}`;
                    return `${heading}\n\n${chapter.content}`;
                })
                .join("\n\n");
            onRead(result.project.name, text);
        } catch (cause) {
            if (current()) setError(cause instanceof Error ? cause.message : "正文读取失败，请重试。");
        } finally {
            if (current()) {
                requestRef.current = null;
                setReading(false);
            }
        }
    };

    return (
        <AppModal
            open
            title="读取本站小说"
            width={560}
            centered
            onCancel={close}
            onOk={() => void read()}
            okText={reading ? "正在读取" : "读取正文"}
            cancelText="取消"
            confirmLoading={reading}
            okButtonProps={{ disabled: !selected || query.isError || !userId }}
            rootClassName="drama-root"
        >
            <div className="drama-novel-picker">
                <p className="drama-novel-picker-description">选择自己创作的小说，读取已保存正文后可预览并勾选章节。</p>
                {!userId ? (
                    <WorkspaceState compact title="请先登录" description="登录后可读取自己创作的小说。" />
                ) : query.isLoading ? (
                    <WorkspaceLoadingState rows={2} label="正在读取小说列表" />
                ) : query.isError ? (
                    <WorkspaceErrorState compact title="小说列表读取失败" description={query.error instanceof Error ? query.error.message : "请重试。"} onRetry={() => void query.refetch()} />
                ) : !projects.length ? (
                    <WorkspaceState
                        compact
                        icon="projects"
                        title={page === 1 ? "还没有小说项目" : "这一页没有小说项目"}
                        description={page === 1 ? "先在小说创作中创建作品并保存正文，再回到这里读取。" : "作品列表可能已更新，请返回第一页选择。"}
                        action={page > 1 ? <Button onClick={() => setPage(1)}>返回第一页</Button> : undefined}
                    />
                ) : (
                    <Radio.Group
                        className="drama-novel-picker-options thin-scrollbar"
                        aria-label="选择小说项目"
                        value={selectedId}
                        disabled={reading}
                        onChange={(event) => {
                            setSelectedId(event.target.value);
                            setError("");
                        }}
                    >
                        {projects.map((project) => (
                            <Radio key={project.id} value={project.id} className={`drama-novel-picker-option${project.id === selectedId ? " is-selected" : ""}`}>
                                <span className="drama-novel-picker-name">{project.name}</span>
                                <span className="drama-novel-picker-meta">
                                    {project.genre ? `${project.genre} · ` : ""}
                                    <RelativeTime value={project.updatedAt} />
                                    更新
                                </span>
                            </Radio>
                        ))}
                    </Radio.Group>
                )}
                {(query.data?.total || 0) > PAGE_SIZE || page > 1 ? (
                    <Pagination
                        size="small"
                        current={page}
                        pageSize={PAGE_SIZE}
                        total={query.data?.total || 0}
                        showSizeChanger={false}
                        responsive
                        disabled={reading || query.isLoading}
                        onChange={(next) => {
                            setPage(next);
                            setSelectedId("");
                            setError("");
                        }}
                    />
                ) : null}
                {error ? (
                    <p className="drama-novel-picker-error" role="alert">
                        {error}
                    </p>
                ) : null}
            </div>
        </AppModal>
    );
}
