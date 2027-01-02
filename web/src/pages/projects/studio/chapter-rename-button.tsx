import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input } from "antd";
import { Pencil } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { updateDramaChapter, type DramaChapterRef } from "@/services/api/drama";

export function ChapterRenameButton({ projectId, chapter }: { projectId: string; chapter: DramaChapterRef }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [editing, setEditing] = useState<DramaChapterRef | null>(null);
    const [title, setTitle] = useState(chapter.title);
    const trimmed = title.trim();
    const rename = useMutation({
        mutationFn: (snapshot: DramaChapterRef) => updateDramaChapter(projectId, snapshot.id, { title: trimmed, expectedUpdatedAt: snapshot.updatedAt }),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: dramaKeys.chapters(projectId) }),
                queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) }),
                queryClient.invalidateQueries({ queryKey: ["drama", projectId, "chapter", chapter.id] }),
            ]);
            setEditing(null);
            message.success("章节名称已保存");
        },
        onError: (error) => {
            message.error(error instanceof Error ? error.message : "修改章节名称失败");
        },
    });
    const canSave = Boolean(trimmed && editing?.updatedAt) && trimmed !== editing?.title && !rename.isPending;
    const save = () => {
        if (canSave && editing) rename.mutate(editing);
    };

    return (
        <>
            <Button
                size="small"
                type="text"
                className="shrink-0"
                icon={<Pencil className="size-3.5" />}
                aria-label={`修改章节名称：${chapter.title}`}
                onClick={() => {
                    setTitle(chapter.title);
                    setEditing(chapter);
                }}
            >
                改名
            </Button>
            <AppModal
                open={editing?.id === chapter.id}
                title="修改章节名称"
                onCancel={() => {
                    if (!rename.isPending) setEditing(null);
                }}
                onOk={save}
                okText="保存名称"
                cancelText="取消"
                confirmLoading={rename.isPending}
                okButtonProps={{ disabled: !canSave }}
                cancelButtonProps={{ disabled: rename.isPending }}
                closable={!rename.isPending}
                centered
                width={440}
            >
                <Input aria-label="章节名称" autoFocus value={title} maxLength={200} showCount disabled={rename.isPending} onChange={(event) => setTitle(event.target.value)} onFocus={(event) => event.currentTarget.select()} onPressEnter={save} />
            </AppModal>
        </>
    );
}
