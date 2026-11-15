import { useQuery } from "@tanstack/react-query";
import { Button, Checkbox } from "antd";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { getNovelPlanning, type NovelChapter, type NovelProject, type NovelWritingContext } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";
import { NovelReferencePicker } from "./novel-reference-picker";
import { NovelWritingContextFields } from "./novel-writing-assistant";

export const emptyAgentWritingContext: NovelWritingContext = { currentChapter: true, previousChapterIds: [], summaryChapterIds: [], characterIds: [], worldFields: [], snippets: [] };

export function NovelAgentContextDrawer({
    project,
    chapters,
    chapter,
    nodeId,
    value,
    onChange,
    onClose,
}: {
    project: NovelProject;
    chapters: NovelChapter[];
    chapter?: NovelChapter;
    nodeId?: string;
    value: NovelWritingContext;
    onChange: (value: NovelWritingContext) => void;
    onClose: () => void;
}) {
    const userId = useUserStore((state) => state.user?.id);
    const planning = useQuery({ queryKey: ["novel-planning", userId, project.id], queryFn: ({ signal }) => getNovelPlanning(project.id, signal), enabled: Boolean(userId), retry: false });
    const node = planning.data?.nodes.find((item) => item.id === nodeId);
    return (
        <AppDrawer
            open
            title="本次参考资料"
            onClose={onClose}
            size="large"
            footer={
                <Button type="primary" onClick={onClose}>
                    完成选择
                </Button>
            }
        >
            <div className="novel-assistant-form">
                <Callout>选择会随下一条消息保存。正在审批的任务沿用发送时的引用；费用预览会列出实际使用的资料。</Callout>
                {nodeId ? (
                    !planning.data ? (
                        planning.isError ? (
                            <WorkspaceErrorState title="无法读取规划引用" description={planning.error.message} onRetry={() => void planning.refetch()} />
                        ) : (
                            <WorkspaceLoadingState label="正在读取规划引用" />
                        )
                    ) : node ? (
                        <>
                            <h3>{node.draft.title}</h3>
                            <p>生成规划候选时，会使用当前规划已引用的内容。本次可以选择使用待核对的草稿，并调整拆书参考资料。</p>
                            {node.issues.map((issue) => (
                                <Checkbox
                                    key={issue.nodeId}
                                    checked={Boolean(value.useDraftRefs?.some((ref) => ref.id === issue.nodeId && ref.revision === issue.revision))}
                                    onChange={(event) =>
                                        onChange({
                                            ...value,
                                            useDraftRefs: event.target.checked
                                                ? [...(value.useDraftRefs ?? []).filter((ref) => ref.id !== issue.nodeId), { id: issue.nodeId, revision: issue.revision }]
                                                : (value.useDraftRefs ?? []).filter((ref) => ref.id !== issue.nodeId),
                                        })
                                    }
                                >
                                    本次使用“{issue.title}”草稿 v{issue.revision}
                                </Checkbox>
                            ))}
                            <NovelReferencePicker projectId={project.id} targetKind={node.kind} value={value.referenceRefs ?? node.draft.referenceRefs ?? []} onChange={(referenceRefs) => onChange({ ...value, referenceRefs })} />
                        </>
                    ) : (
                        <Callout tone="warning">请先保存并打开一项规划，再选择本次参考资料。</Callout>
                    )
                ) : chapter ? (
                    <>
                        <p>正文候选稿与选区改写使用以下参考资料。章节审校使用其中的大纲与设定和前文记录；故事记录提取只读取目标章节正文。</p>
                        <NovelWritingContextFields
                            project={project}
                            chapter={chapter}
                            chapters={chapters}
                            content={chapter.content}
                            context={value}
                            onChange={onChange}
                            planning={planning.data}
                            planningError={planning.isError ? planning.error.message : undefined}
                            onReloadPlanning={() => void planning.refetch()}
                        />
                    </>
                ) : (
                    <Callout tone="warning">请打开正文、故事账本中的章节或已保存规划，再选择本次参考资料。</Callout>
                )}
            </div>
        </AppDrawer>
    );
}
