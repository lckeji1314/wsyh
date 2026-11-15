import { useEffect, useRef, useState } from "react";
import { Button, Input, InputNumber } from "antd";
import { ShieldCheck } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { formatCredits } from "@/constant/credits";
import { novelAgentApprovalBlockedReason, novelAgentApprovalTarget, preparedNovelApproval, novelAgentToolLabels, novelAuditCheckLabels } from "@/lib/novel-agent-approval";
import { previewAgentNovelApproval, type AgentApproval, type AgentNovelSettings, type AgentRun } from "@/services/api/agent";
import type { NovelModelChoice, NovelWritingPreview } from "@/services/api/novel";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig } from "@/stores/use-config-store";
import { useGlobalAgentStore } from "@/stores/use-global-agent-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ApprovalState } from "./canvas-cloud-agent-events";

export function CanvasAgentNovelApproval({
    approval,
    run,
    submitting,
    blockedReason,
    onPrepared,
    onApprove,
    onReject,
    onReasonChange,
}: {
    approval: ApprovalState;
    run?: AgentRun | null;
    submitting: boolean;
    blockedReason?: string;
    onPrepared: (approval: AgentApproval) => void;
    onApprove: (settings: AgentNovelSettings) => void;
    onReject: () => void;
    onReasonChange: (value: string) => void;
}) {
    const config = useEffectiveConfig();
    const userId = useUserStore((state) => state.user?.id);
    const context = useGlobalAgentStore((state) => state.novel);
    const target = novelAgentApprovalTarget(approval.detail);
    const prepared = preparedNovelApproval(approval.detail);
    const label = target ? novelAgentToolLabels[target.toolName] : "小说任务";
    const isAudit = target?.toolName === "audit_novel_chapter";
    const isStory = target?.toolName === "extract_novel_story_state";
    const isRevision = target?.toolName === "revise_novel_chapter_candidate";
    const selection = isRevision ? (prepared?.selection ?? run?.novelContext?.selection) : undefined;
    const confirmLabel = isAudit ? "确认开始审校" : isStory ? "确认提取故事记录" : isRevision ? "确认生成改写候选" : "确认生成候选";
    const options = selectableModelsByCapability(config, "text");
    const matchingModel = options.find((value) =>
        prepared?.model.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === prepared.model.logicalModelId : prepared?.model.channelId === resolveModelChannel(config, value).id && prepared.model.modelKey === modelOptionName(value),
    );
    const [selected, setSelected] = useState<string>();
    const model = selected === undefined ? matchingModel || (options.includes(config.textModel) ? config.textModel : options[0]) || "" : options.includes(selected) ? selected : "";
    const [budget, setBudget] = useState(prepared?.budgetMicrocredits ?? 0);
    const [preview, setPreview] = useState<NovelWritingPreview | null>(null);
    const [previewHash, setPreviewHash] = useState<string>();
    const [previewing, setPreviewing] = useState(false);
    const [expired, setExpired] = useState(false);
    const [error, setError] = useState<string>();
    const [showReason, setShowReason] = useState(Boolean(approval.reason));
    const request = useRef<AbortController | null>(null);
    const epoch = useRef(0);
    const configRef = useRef(config);
    const accountRef = useRef(userId);
    const targetReason = novelAgentApprovalBlockedReason(context, run, target, prepared);
    const reason = blockedReason || (!run?.id ? "本次审批尚未绑定有效轮次。" : targetReason) || (!Number.isSafeInteger(budget) || budget < 0 ? "请输入有效的非负积分预算。" : undefined);
    const ready = Boolean(prepared && previewHash === prepared.hash && !expired && model && !reason && !previewing && !submitting);
    const invalidate = () => {
        epoch.current++;
        request.current?.abort();
        request.current = null;
        setPreviewHash(undefined);
        setPreview(null);
        setPreviewing(false);
        setError(undefined);
    };
    useEffect(() => {
        if (configRef.current !== config || accountRef.current !== userId) {
            configRef.current = config;
            accountRef.current = userId;
            invalidate();
        }
        return () => {
            epoch.current++;
            request.current?.abort();
        };
    }, [config, userId]);
    useEffect(() => {
        const expires = Date.parse(prepared?.quote.expiresAt ?? "");
        setExpired(!Number.isFinite(expires) || expires <= Date.now());
        if (!Number.isFinite(expires) || expires <= Date.now()) return;
        const timer = window.setTimeout(() => setExpired(true), Math.min(expires - Date.now(), 2_147_483_647));
        return () => window.clearTimeout(timer);
    }, [prepared?.hash, prepared?.quote.expiresAt]);
    const loadPreview = async () => {
        if (!model || reason || submitting || previewing || !run || !target) return;
        invalidate();
        const controller = new AbortController();
        request.current = controller;
        const currentEpoch = epoch.current;
        const logicalModelId = logicalModelIDForConfig({ ...config, model });
        const choice: NovelModelChoice = { ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, model).id, modelKey: modelOptionName(model) }), label: modelSelectionLabel(config, model) };
        setPreviewing(true);
        try {
            const result = await previewAgentNovelApproval(run.id, approval.approvalId, { model: choice, budgetMicrocredits: budget }, { ...config, model, textModel: model }, controller.signal);
            if (controller.signal.aborted || epoch.current !== currentEpoch || useUserStore.getState().user?.id !== userId || useGlobalAgentStore.getState().novel?.projectId !== run.novelProjectId) return;
            const next = preparedNovelApproval(result.approval);
            if (result.approval.approvalId !== approval.approvalId || !next || next.projectId !== run.novelProjectId || JSON.stringify(novelAgentApprovalTarget(result.approval)) !== JSON.stringify(target))
                throw new Error("预览目标不匹配，请重新提出要求。");
            onPrepared(result.approval);
            setPreview(result.preview);
            setPreviewHash(next.hash);
        } catch (cause) {
            if (!controller.signal.aborted && epoch.current === currentEpoch) setError(cause instanceof Error ? cause.message : "预览失败，请重试。");
        } finally {
            if (epoch.current === currentEpoch && !controller.signal.aborted) setPreviewing(false);
        }
    };
    return (
        <section className="canvas-agent-approval-card space-y-4" aria-label={`确认${label}`}>
            <div className="flex min-w-0 items-center gap-2">
                <ShieldCheck className="size-4 shrink-0 text-primary" aria-hidden />
                <h3 className="m-0 text-body font-semibold">确认{label}</h3>
            </div>
            <div className="space-y-2 text-body break-words">
                <p>
                    {context?.title || "当前作品"}
                    {prepared ? ` · ${prepared.nodeTitle || prepared.chapterTitle || "未命名内容"}` : target?.nodeId ? ` · ${context?.planState?.title || "当前规划"}` : " · 当前章节"}
                </p>
                <p className="text-muted-foreground">
                    {target
                        ? `基于已保存${target.nodeId ? "规划" : "正文"} v${target.revision}。${isAudit ? "生成审校报告，逐项核对后再决定是否修改。" : isStory ? "从目标章节提取故事记录，核对后供后续写作引用。" : isRevision ? "生成一份选区候选，由你对照并采用。" : target.nodeId ? "生成一份规划候选，由你对照并采用。" : "生成一份整章候选，由你对照并采用。"}`
                        : "正在核对审批目标。"}
                </p>
                {target?.instruction ? <p className="whitespace-pre-wrap">{target.instruction}</p> : null}
                {target?.nodeId ? <p>规划范围：{target.scope?.length ? target.scope.map((key) => context?.planState?.fields.find((field) => field.key === key)?.label ?? "当前规划字段").join("、") : "当前节点全部字段"}</p> : null}
                {target?.checks?.length ? <p>审校范围：{target.checks.map((check) => novelAuditCheckLabels[check]).join("、")}</p> : null}
                {selection ? (
                    <details>
                        <summary className="cursor-pointer">查看改写原文（{Array.from(selection.text).length.toLocaleString()} 字）</summary>
                        <Input.TextArea className="mt-2" readOnly aria-label="改写选区原文" value={selection.text} autoSize={{ minRows: 2, maxRows: 8 }} />
                    </details>
                ) : null}
            </div>
            <fieldset disabled={submitting} className="m-0 min-w-0 space-y-3 border-0 p-0">
                <div className="space-y-2">
                    <div className="text-body font-medium">文本模型</div>
                    <ModelPicker
                        config={config}
                        capability="text"
                        value={model}
                        fullWidth
                        showOptionPrices
                        placeholder="选择文本模型"
                        onChange={(value) => {
                            if (submitting) return;
                            invalidate();
                            setSelected(value);
                            setBudget(0);
                        }}
                    />
                </div>
                <label className="flex flex-wrap items-center justify-between gap-2 text-body">
                    <span>本次积分预算（0 表示不另设）</span>
                    <InputNumber
                        aria-label="小说任务积分预算"
                        min={0}
                        precision={6}
                        value={budget / 1000000}
                        disabled={submitting}
                        onChange={(value) => {
                            invalidate();
                            setBudget(Math.round((value ?? 0) * 1000000));
                        }}
                    />
                </label>
            </fieldset>
            {prepared && previewHash === prepared.hash ? (
                <div className="space-y-2 text-body" aria-label="小说任务费用预览">
                    <p>{prepared.budgetSupported ? `本次预授权 ${formatCredits(prepared.quote.amountMicrocredits, 6)} 积分，实际结算以任务账单为准。` : "费用由供应商结算，平台不提供金额预估或预算限制。"}</p>
                    <p className="text-muted-foreground">
                        输入 {prepared.inputCharacters.toLocaleString()} 字 · 输出上限 {prepared.maxOutputTokens.toLocaleString()} Token
                    </p>
                    {prepared.coverage?.length ? (
                        <div aria-label="审校覆盖范围">
                            <h4 className="m-0 text-body font-medium">审校依据</h4>
                            <ul className="mt-2 space-y-2 pl-4">
                                {prepared.coverage.map((item) => (
                                    <li key={item.check}>
                                        {novelAuditCheckLabels[item.check as keyof typeof novelAuditCheckLabels] || item.check} · {item.status === "checked" ? "可核对" : item.status === "limited" ? "依据有限" : "缺少依据"}
                                        {item.reason ? `：${item.reason}` : ""}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : null}
                    <details>
                        <summary className="cursor-pointer">查看实际引用（{prepared.references.length}）</summary>
                        <ul className="mt-2 space-y-2 pl-4">
                            {prepared.references.map((item, index) => (
                                <li key={`${item.kind}:${item.id}:${index}`}>
                                    {item.title}
                                    {item.revision ? ` · v${item.revision}` : ""} · {item.characters.toLocaleString()} 字
                                </li>
                            ))}
                        </ul>
                    </details>
                    {preview ? (
                        <details>
                            <summary className="cursor-pointer">查看提交的提示词</summary>
                            <Input.TextArea className="mt-2" readOnly aria-label="小说任务提示词预览" value={preview.prompt} autoSize={{ minRows: 4, maxRows: 10 }} />
                        </details>
                    ) : null}
                    {expired || previewHash !== prepared.hash ? (
                        <p role="status" className="text-muted-foreground">
                            {expired ? "报价已过期，请重新预览。" : "请预览当前模型和预算后确认。"}
                        </p>
                    ) : null}
                </div>
            ) : prepared ? (
                <p role="status" className="text-body text-muted-foreground">
                    请预览当前模型和预算后确认。
                </p>
            ) : approval.detail.preparedNovel ? (
                <p role="status" className="text-body text-muted-foreground">
                    历史预览已不可用，请重新预览。
                </p>
            ) : null}
            {reason ? (
                <p role="status" className="text-body text-muted-foreground">
                    {reason}
                </p>
            ) : null}
            {error ? (
                <p role="alert" className="text-body text-destructive">
                    {error}
                </p>
            ) : null}
            <Button type="text" aria-expanded={showReason} disabled={submitting} onClick={() => setShowReason((value) => !value)}>
                {showReason ? "收起拒绝理由" : "填写拒绝理由"}
            </Button>
            {showReason ? <Input.TextArea aria-label="拒绝小说任务的理由" value={approval.reason} onChange={(event) => onReasonChange(event.target.value)} disabled={submitting} maxLength={2000} autoSize={{ minRows: 2, maxRows: 4 }} /> : null}
            <div className="flex flex-wrap justify-end gap-2">
                <Button disabled={submitting || Boolean(blockedReason)} onClick={onReject}>
                    暂不执行
                </Button>
                <Button disabled={Boolean(reason) || !model || submitting} loading={previewing} onClick={() => void loadPreview()}>
                    预览费用
                </Button>
                <Button
                    type="primary"
                    disabled={!ready}
                    loading={submitting}
                    onClick={() => {
                        const latest = useGlobalAgentStore.getState().novel;
                        const problem = novelAgentApprovalBlockedReason(latest, run, target, prepared);
                        if (problem) {
                            setError(problem);
                            return;
                        }
                        if (ready && prepared && Date.parse(prepared.quote.expiresAt) > Date.now()) onApprove({ preparedHash: prepared.hash });
                    }}
                >
                    {confirmLabel}
                </Button>
            </div>
        </section>
    );
}
