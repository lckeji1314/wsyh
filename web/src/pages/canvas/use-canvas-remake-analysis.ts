import { App } from "antd";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { canRemakeCanvasImage } from "@/lib/canvas/canvas-image-remake";
import { isCanvasNodeGenerating } from "@/lib/canvas/canvas-node-task-state";
import { videoRemakeSource } from "@/lib/canvas/canvas-video-remake";
import { canRemakeCanvasVideo } from "@/lib/canvas/canvas-video-regeneration";
import { nodeGenerationPrompt } from "@/lib/canvas/generation-contract";
import type { RemakeSource } from "@/lib/remake/types";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { refreshResource, resourceIdFromStorageKey } from "@/services/api/resources";
import { ensureRemoteResourceReferences, inlineMediaUploadIdentity } from "@/services/user-data-sync-media";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { ReferenceVideo } from "@/types/media";

type Nodes = RefObject<CanvasNodeData[]>;
type Links = RefObject<CanvasConnection[]>;

export type CanvasAnalysisRequest = {
    projectId: string;
    initial: RemakeSource & { resourceId: string };
    inlineIdentity?: string;
    target?: CanvasNodeData;
    verifySource: () => Promise<void>;
    read: () => { source: CanvasNodeData; target?: CanvasNodeData; nodes: CanvasNodeData[]; connections: CanvasConnection[] };
};

async function verifyResource(resourceId: string, kind: RemakeSource["kind"], session: UserSessionSnapshot) {
    assertCurrentUserSession(session);
    const resource = await refreshResource(resourceId);
    assertCurrentUserSession(session);
    if (!session.userId || resource.id !== resourceId || resource.userId !== session.userId || resource.status !== "ready" || resource.kind !== kind) throw new Error("参考素材尚未就绪或归属已变化，请重新选择");
}

// 包括批量快照和重试。只对复刻节点查验，普通全能参考、片段生成与数字人不经过这里。
export async function verifyVideoRemakeSubmission(draft: CanvasNodeData, inputs: ReferenceVideo[], nodesRef: Nodes, connectionsRef: Links) {
    const binding = draft.metadata?.videoRemakeSource;
    if (!binding?.resourceId) throw new Error("这份复刻草稿尚未核对原片，请先重新分析并采用");
    const session = captureUserSession();
    const check = () => {
        const live = new Map(nodesRef.current.map((node) => [node.id, node]));
        const target = live.get(draft.id);
        const source = target && videoRemakeSource(target, live, connectionsRef.current);
        const input = inputs[0];
        const key = source?.metadata?.storageKey;
        if (
            !target ||
            target.metadata?.locked ||
            !source ||
            source.id !== binding.nodeId ||
            target.metadata?.videoRemakeSource?.resourceId !== binding.resourceId ||
            nodeGenerationPrompt(target) !== nodeGenerationPrompt(draft) ||
            source.metadata?.currentMediaVersionId !== binding.versionId ||
            (key !== binding.mediaKey && resourceIdFromStorageKey(key) !== binding.resourceId) ||
            inputs.length !== 1 ||
            input.id !== source.id ||
            (input.storageKey ? input.storageKey !== key : !input.url || input.url !== source.metadata?.content)
        ) {
            throw new Error("复刻原片、连线或草稿已变化，请核对后重新分析");
        }
    };
    check();
    // 内嵌视频没有 storageKey，同一节点换片不能只比较空键。沿用上传时的内容标识。
    if (!inputs[0].storageKey && (!binding.inlineIdentity || (await inlineMediaUploadIdentity(inputs[0].url)) !== binding.inlineIdentity)) throw new Error("内嵌原片已变化，请重新分析");
    await verifyResource(binding.resourceId, "video", session);
    check();
}

export function useCanvasRemakeAnalysis(projectId: string, userId: string | undefined, nodesRef: Nodes, connectionsRef: Links, saveCanvasProject: () => Promise<boolean>) {
    const { message } = App.useApp();
    const [request, setRequest] = useState<CanvasAnalysisRequest>();
    const [preparing, setPreparing] = useState(false);
    const current = useRef<AbortController | null>(null);
    const close = useCallback(() => {
        current.current?.abort();
        current.current = null;
        setRequest(undefined);
        setPreparing(false);
    }, []);
    useEffect(() => {
        close();
        return () => current.current?.abort();
    }, [close, projectId, userId]);

    const analyzeReference = useCallback(
        async (source: CanvasNodeData, target?: CanvasNodeData) => {
            if (current.current || workspaceTeamId || !projectId || !userId) return;
            const controller = new AbortController();
            current.current = controller;
            setPreparing(true);
            try {
                const session = captureUserSession();
                if (session.userId !== userId) throw new Error("登录状态已变化，请重新打开画布");
                session.signal.addEventListener("abort", close, { once: true, signal: controller.signal });
                const kind = source.type === CanvasNodeType.Image ? "image" : "video";
                const { storageKey, content, naturalWidth, naturalHeight, originalFileName, durationMs, currentMediaVersionId } = source.metadata || {};
                const read = () => {
                    controller.signal.throwIfAborted();
                    assertCurrentUserSession(session);
                    const nodes = nodesRef.current;
                    const connections = connectionsRef.current;
                    const byId = new Map(nodes.map((node) => [node.id, node]));
                    const live = byId.get(source.id);
                    if (
                        !live ||
                        live.type !== source.type ||
                        !(canRemakeCanvasVideo(live) || canRemakeCanvasImage(live)) ||
                        live.metadata?.storageKey !== storageKey ||
                        (!storageKey && live.metadata?.content !== content) ||
                        live.metadata?.currentMediaVersionId !== currentMediaVersionId ||
                        live.metadata?.durationMs !== durationMs
                    ) {
                        throw new Error("参考素材已变化，请重新选择节点");
                    }
                    const draft = target && byId.get(target.id);
                    if (target && (!draft || draft.metadata?.locked || isCanvasNodeGenerating(draft) || videoRemakeSource(draft, byId, connections)?.id !== source.id || nodeGenerationPrompt(draft) !== nodeGenerationPrompt(target))) {
                        throw new Error("复刻草稿或上游连线已变化，请关闭后重新核对");
                    }
                    return { source: live, target: draft, nodes, connections };
                };
                read();
                const media = await ensureRemoteResourceReferences({ storageKey, content, naturalWidth, naturalHeight, originalFileName, durationMs });
                read();
                const resourceId = resourceIdFromStorageKey(media.storageKey);
                if (!resourceId) throw new Error("请先将参考素材上传至当前账号的素材库");
                const verifySource = async () => {
                    read();
                    await verifyResource(resourceId, kind, session);
                    read();
                };
                await verifySource();
                const saved = await saveCanvasProject();
                read();
                if (!saved) throw new Error("画布尚未同步，已保留当前编辑，请稍后重试");
                const inlineIdentity = kind === "video" && !storageKey && content ? await inlineMediaUploadIdentity(content) : undefined;
                read();
                setRequest({ projectId, target, inlineIdentity, initial: { kind, resourceId, name: source.title || originalFileName || "画布参考" }, read, verifySource });
                setPreparing(false);
            } catch (error) {
                if (current.current !== controller) return;
                close();
                if (!(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "参考素材准备失败");
            }
        },
        [close, connectionsRef, message, nodesRef, projectId, saveCanvasProject, userId],
    );
    return { analyzeReference, request, preparing, close };
}
