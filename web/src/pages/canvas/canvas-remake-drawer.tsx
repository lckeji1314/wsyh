import { useRef, useState } from "react";
import { Alert, App, Button, Checkbox, Input, Spin } from "antd";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { AnalysisOutcome } from "@/components/remake/analysis-controls";
import { buildImageRemakeDraft } from "@/lib/canvas/canvas-image-remake";
import { writeCanvasNodePrompt } from "@/lib/canvas/canvas-node-prompt";
import { canvasNodeMentionToken, getContextResourceNodes } from "@/lib/canvas/canvas-resource-references";
import { applyVideoRemakeAnalysis, buildVideoRemakeDraft } from "@/lib/canvas/canvas-video-remake";
import { nodeGenerationPrompt } from "@/lib/canvas/generation-contract";
import { createClientId } from "@/lib/client-id";
import { buildRemakeImport } from "@/lib/remake/canvas-transfer";
import type { RemakeDraft } from "@/lib/remake/types";
import { useEffectiveConfig } from "@/stores/use-config-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import { SourceAnalysisPanel } from "../remake/analysis-panel";
import { canvasRemakeResult } from "./canvas-remake-result";
import type { CanvasAnalysisRequest } from "./use-canvas-remake-analysis";

type Props = {
    request?: CanvasAnalysisRequest;
    onClose: () => void;
    onApply: (nodes: CanvasNodeData[], connections: CanvasConnection[], focusId: string, showComposer: boolean) => void;
};
type Choice = "text" | "script" | "draft" | "replace";

export function CanvasRemakeDrawer({ request, onClose, onApply }: Props) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const [locked, setLocked] = useState(false);
    const [preview, setPreview] = useState<{ draft: RemakeDraft; result: ReturnType<typeof canvasRemakeResult> }>();
    const [prompt, setPrompt] = useState("");
    const [reviewed, setReviewed] = useState(false);
    const [overwrite, setOverwrite] = useState(false);
    const [saving, setSaving] = useState(false);
    const applying = useRef(false);
    const video = request?.initial.kind === "video";
    const needsReview = preview?.result.review || preview?.result.fallback;
    const existing = request?.target && nodeGenerationPrompt(request.target);
    const disabled = saving || locked || (needsReview && !reviewed);

    function showResult(draft: RemakeDraft) {
        if (!request) return;
        try {
            request.read();
            const result = canvasRemakeResult(request.initial, draft);
            setPreview({ draft, result });
            setPrompt(result.prompt);
            setReviewed(false);
            setOverwrite(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "无法核对分析来源");
        }
    }

    async function adopt(choice: Choice) {
        if (!request || !preview || applying.current || disabled) return;
        const { initial, projectId } = request;
        const { shots, framesOnly } = preview.result;
        if (choice === "replace" && (!request.target || (existing && !overwrite))) return;
        if ((choice === "draft" || choice === "replace") && framesOnly) return;
        if (choice !== "script" && !prompt.trim()) return;
        applying.current = true;
        setSaving(true);
        try {
            await request.verifySource();
            const { source, target, nodes, connections } = request.read();
            if (choice === "text" || choice === "script") {
                const name = initial.name + (choice === "text" ? " · 分析" : " · 分镜");
                const items = choice === "text" ? [{ title: name, prompt: prompt.trim() }] : shots.map((shot) => ({ title: shot.title, shot, prompt: shot.prompt }));
                const changes = buildRemakeImport({ requestId: createClientId(), canvasId: projectId, createdAt: Date.now(), name, items }, new Map(), nodes, source);
                onApply([...nodes, ...changes.nodes], [...connections, ...changes.connections], changes.focusId, false);
            } else if (!video) {
                const image = buildImageRemakeDraft(source.id, nodes, connections, config);
                const next = writeCanvasNodePrompt(image.target, `参考原图 ${canvasNodeMentionToken(source.id)}\n${prompt.trim()}`);
                onApply([...nodes, next], image.connections, next.id, true);
            } else {
                const analysis = { resourceId: initial.resourceId, inlineIdentity: request.inlineIdentity, prompt };
                if (choice === "replace" && target) {
                    const next = applyVideoRemakeAnalysis(target, source, getContextResourceNodes(target.id, nodes, connections), analysis);
                    onApply(
                        nodes.map((node) => (node.id === target.id ? next : node)),
                        connections,
                        target.id,
                        true,
                    );
                } else {
                    const draft = buildVideoRemakeDraft(source.id, nodes, connections, config, analysis);
                    onApply(draft.nodes, draft.connections, draft.target.id, true);
                }
            }
            onClose();
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "未能采用分析结果");
            applying.current = false;
            setSaving(false);
        }
    }

    return (
        <AppDrawer open size="min(960px, 100vw)" title={!request ? "准备参考素材" : video ? "视频复刻 · 分析原片" : "图片深度分析"} onClose={onClose}>
            <div className="rm-workspace" data-canvas-no-zoom data-canvas-wheel-scroll onWheel={(event) => event.stopPropagation()}>
                {!request ? (
                    <Spin />
                ) : (
                    <div className="min-w-0 [container-type:inline-size]">
                        <div hidden={!!preview}>
                            <SourceAnalysisPanel initial={request.initial} canvasId={request.projectId} active={!preview} verifySource={request.verifySource} onLock={setLocked} onResult={showResult} />
                        </div>
                        {preview && (
                            <div className="flex min-w-0 flex-col gap-4">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <strong className="min-w-0 break-all">{request.initial.name}</strong>
                                    <Button type="text" disabled={saving} onClick={() => setPreview(undefined)}>
                                        返回分析设置
                                    </Button>
                                </div>
                                <p className="text-sm whitespace-pre-wrap">{preview.draft.plan.summary}</p>
                                {preview.draft.evidence && <AnalysisOutcome media={preview.draft.evidence} />}
                                {preview.draft.plan.uncertainty && <Alert showIcon type="info" title={preview.draft.plan.uncertainty} />}
                                {!!preview.result.shots.length && (
                                    <details>
                                        <summary className="cursor-pointer">分镜脚本 · {preview.result.shots.length} 镜</summary>
                                        <ol className="mt-2 flex flex-col gap-2 text-sm">
                                            {preview.result.shots.map((shot) => (
                                                <li key={shot.id}>
                                                    {shot.prompt}
                                                    {(shot.analysisEvidence || shot.uncertainty) && <p className="text-xs text-muted-foreground">{[shot.analysisEvidence, shot.uncertainty].filter(Boolean).join(" · ")}</p>}
                                                </li>
                                            ))}
                                        </ol>
                                    </details>
                                )}
                                <label className="flex flex-col gap-2">
                                    文本与草稿内容
                                    <Input.TextArea aria-label="文本与草稿内容" autoSize={{ minRows: 5, maxRows: 14 }} value={prompt} disabled={saving} onChange={(e) => setPrompt(e.target.value)} />
                                </label>
                                {preview.result.framesOnly && <Alert type="info" title="仅提取了镜头时间与关键帧，未调用模型。可创建分镜脚本或文本。" />}
                                {needsReview && (
                                    <Checkbox disabled={saving} checked={reviewed} onChange={(event) => setReviewed(event.target.checked)}>
                                        {preview.result.fallback ? "已核对基础拆镜结果，了解本次未提供专业测量" : "已对照原片核实待复核的镜头和候选动作"}
                                    </Checkbox>
                                )}
                                {existing && !preview.result.framesOnly && (
                                    <Checkbox disabled={saving} checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)}>
                                        允许替换当前草稿的提示词，保留素材连线与生成设置
                                    </Checkbox>
                                )}
                                <div className="flex flex-wrap gap-2">
                                    <Button disabled={disabled || !prompt.trim()} onClick={() => void adopt("text")}>
                                        创建文本
                                    </Button>
                                    {video && (
                                        <Button type={preview.result.framesOnly ? "primary" : "default"} disabled={disabled} onClick={() => void adopt("script")}>
                                            创建分镜脚本
                                        </Button>
                                    )}
                                    {!preview.result.framesOnly && (
                                        <Button type={request.target ? "default" : "primary"} disabled={disabled || !prompt.trim()} onClick={() => void adopt("draft")}>
                                            新建复刻草稿
                                        </Button>
                                    )}
                                    {request.target && !preview.result.framesOnly && (
                                        <Button type="primary" disabled={disabled || !prompt.trim() || (!!existing && !overwrite)} onClick={() => void adopt("replace")}>
                                            应用到当前草稿
                                        </Button>
                                    )}
                                </div>
                                <p className="text-xs text-muted-foreground">采用后可在画布中继续编辑或撤销。图片与视频生成需另行确认。</p>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </AppDrawer>
    );
}
