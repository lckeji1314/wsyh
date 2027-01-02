import { App, Button } from "antd";
import { useCallback, useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AppModal } from "@/components/ui/product/app-modal";
import { buildTextImageDraft, reversePromptSource, textSourceImages } from "@/lib/canvas/canvas-creation-drafts";
import { getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData, type CanvasConnection } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";

type Options = {
    projectId: string;
    scope: string;
    nodesRef: RefObject<CanvasNodeData[]>;
    connectionsRef: RefObject<CanvasConnection[]>;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    focusCanvasNode: (id: string, options: { showComposer: boolean }) => void;
};

export function useCanvasTextImageDraft({ projectId, scope, nodesRef, connectionsRef, setNodes, setConnections, focusCanvasNode }: Options) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const [picker, setPicker] = useState<{ text: CanvasNodeData; images: CanvasNodeData[] }>();
    useEffect(() => setPicker(undefined), [projectId, scope]);

    const create = useCallback(
        (node: CanvasNodeData, includeSource = false, selected?: CanvasNodeData) => {
            if (scope !== getActiveUserScope()) return;
            if (workspaceTeamId) {
                message.info("团队空间当前仅支持文本生成，图片和视频模型暂不可用");
                return;
            }
            const byId = new Map(nodesRef.current.map((item) => [item.id, item]));
            const source = byId.get(node.id);
            if (!source || source.type !== CanvasNodeType.Text || source.metadata?.workflowKind === "character") return;
            const text = (source.metadata?.content || source.metadata?.prompt || "").trim();
            if (!text) {
                message.warning("文本节点为空，无法生图");
                return;
            }
            let image: CanvasNodeData | undefined;
            if (includeSource) {
                const images = textSourceImages(source, connectionsRef.current, byId);
                if (selected) {
                    image = images.find((item) => item.id === selected.id && item.metadata?.storageKey === selected.metadata?.storageKey && (item.metadata?.storageKey || item.metadata?.content === selected.metadata?.content));
                } else {
                    image = images.length === 1 ? images[0] : undefined;
                    if (!image && images.length) {
                        setPicker({ text: source, images });
                        return;
                    }
                }
                if (!image) {
                    message.warning("原图引用已变化，请重新选择");
                    return;
                }
            }
            const { target, links } = buildTextImageDraft(source, image, nodesRef.current, config);
            // 保留已有正文和富文本。只有旧节点仅存提示词时才补齐正文。
            setNodes((current) => {
                const sources = source.metadata?.content?.trim() ? current : current.map((item) => (item.id === source.id ? { ...item, metadata: { ...item.metadata, content: text, status: "success" as const } } : item));
                return [...sources, target];
            });
            setConnections((current) => [...current, ...links]);
            focusCanvasNode(target.id, { showComposer: true });
        },
        [scope, config, message, nodesRef, connectionsRef, setNodes, setConnections, focusCanvasNode],
    );

    const onReverseResult = useCallback(
        (id: string, inputs: ReferenceImage[]) => {
            if (workspaceTeamId || getActiveUserScope() !== scope) return;
            const text = nodesRef.current.find((item) => item.id === id);
            if (!text?.metadata?.imageReverseSourceId || text.metadata.status !== "success" || text.metadata.taskStatus !== "succeeded" || !text.metadata.content?.trim()) return;
            // 先消费标记，避免任务重复回读、之后改写文本或取消选图时再次建稿。
            try {
                const images = textSourceImages(text, connectionsRef.current, new Map(nodesRef.current.map((item) => [item.id, item])));
                const original = reversePromptSource(text, images, inputs);
                setNodes((current) => current.map((item) => (item.id === id ? { ...item, metadata: { ...item.metadata, imageReverseSourceId: undefined } } : item)));
                if (original) create(text, true, original);
                else if (images.length) setPicker({ text, images });
                else message.warning("反推文本已保留，原图不可用，请重新连接后选择带原图生图");
            } catch (error) {
                message.warning(error instanceof Error ? error.message : "反推文本已保留，请手动选择带原图生图");
            }
        },
        [scope, message, nodesRef, connectionsRef, create, setNodes],
    );

    const sourcePicker = picker && (
        <AppModal open title="选择生图使用的原图" footer={null} onCancel={() => setPicker(undefined)}>
            <div className="flex flex-col gap-2" data-canvas-no-zoom data-canvas-wheel-scroll>
                <p className="text-sm text-muted-foreground">选择一张参考图关联当前文本，只创建可编辑草稿。</p>
                {picker.images.map((image) => (
                    <Button
                        key={image.id}
                        className="h-auto! justify-start!"
                        onClick={() => {
                            setPicker(undefined);
                            create(picker.text, true, image);
                        }}
                    >
                        <CachedResourceImage className="size-12 object-contain" variant="thumbnail" storageKey={image.metadata?.storageKey} src={image.metadata?.content} alt="" />
                        <span className="truncate">{image.title || "参考图片"}</span>
                    </Button>
                ))}
            </div>
        </AppModal>
    );
    return { generateImageFromTextNode: create, onReverseResult, sourcePicker };
}
