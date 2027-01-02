import { formatCredits } from "@/constant/credits";
import { resourceFileUrl } from "@/services/api/resources";
import { productionActionLabel, productionDestination, productionDomainLabel } from "@/lib/canvas/agent-production";
import type { AgentProductionBinding, AgentProductionBudget } from "@/services/api/agent-production";

type Props = {
    items: readonly AgentProductionBinding[];
    selectedOutputBindingId?: string;
    budget?: AgentProductionBudget;
    disabled?: boolean;
    onDraft?: (text: string) => void;
};

function amount(value: number) {
    return Number.isSafeInteger(value) && value >= 0 ? `${formatCredits(value)} 积分` : "未知";
}

function ProductionBudget({ budget }: Pick<Props, "budget">) {
    if (!budget) return <p className="text-[var(--agent-caption)]">作品用量与费用未知</p>;
    const settled = budget.costKnown ? amount(budget.settledMicrocredits) : budget.settledMicrocredits > 0 ? `已知 ${amount(budget.settledMicrocredits)}` : "未知";
    const knownTokens = budget.usageKnown && [budget.inputTokens, budget.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0);
    const fields = [
        ["作品上限", amount(budget.limitMicrocredits)],
        ["累计授权", amount(budget.authorizedMicrocredits)],
        ["已授权未开单", amount(budget.unissuedMicrocredits)],
        ["钱包预留", amount(budget.reservedMicrocredits)],
        ["待核对", amount(budget.uncertainMicrocredits)],
        ["已退回", amount(budget.refundedMicrocredits)],
    ];

    return (
        <details className="rounded-[var(--agent-radius-surface)] bg-[var(--agent-surface-soft)] px-3 py-2 tabular-nums">
            <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-[var(--agent-focus-ring)]">
                <strong>作品预算</strong>
                <span className="ml-2">已结算 {settled}</span>
                <span className="ml-2">剩余 {amount(budget.remainingMicrocredits)}</span>
            </summary>
            <dl className="my-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                {fields.map(([label, value]) => (
                    <div className="contents" key={label}>
                        <dt className="text-[var(--agent-caption)]">{label}</dt>
                        <dd className="m-0 text-right break-words">{value}</dd>
                    </div>
                ))}
            </dl>
            <p>
                {Number.isSafeInteger(budget.taskCount) && budget.taskCount >= 0 && `${budget.taskCount} 个任务 · `}
                {knownTokens ? `输入 ${budget.inputTokens} · 输出 ${budget.outputTokens} Token` : "Token 用量未知"}
            </p>
            <p className="text-[var(--agent-caption)]">退款不会自动恢复授权额度。</p>
        </details>
    );
}

// Drafts carry only the server binding and revision, never a provider message,
// a model-supplied title or an unchecked project identifier.
const suggestions = {
    check: ["查原回执", "只查询原任务、原订单和真实回执。受理情况不明时保留待核对状态，不要重新提交。"],
    compare: ["对照版本", "对照此版本与已采用版本，列出差异和核验证据。保留所有原成果。"],
    rework: ["局部返工", "只为这一步准备局部返工方案，列明影响范围、已确认素材和费用。保留原版本，等待我确认。"],
    adopt: ["准备采用", "先回读并核验这个成片版本，列出将更新的引用和影响范围。准备正式采用申请，等待我确认。"],
} as const;

function bindingStatus(item: AgentProductionBinding) {
    if (item.failure) return "需处理";
    if (item.waiting) return "待确认";
    if (item.pending) return "待回执";
    if (item.receiptRef) return "已收回执";
    if (item.taskId || item.nativeJobId) return "已交接";
    return item.approved ? "已批准" : "待核对";
}

type StepProps = Pick<Props, "onDraft" | "disabled"> & { item: AgentProductionBinding; selected: boolean; review: boolean };

function ProductionStep({ item, selected, review, disabled, onDraft }: StepProps) {
    const destination = productionDestination(item);
    const playable =
        item.domain === "render" && (item.action === "compose" || item.action === "adopt") && item.approved && !item.failure && !item.waiting && !item.pending && item.receiptRef && /^[a-zA-Z0-9_-]{1,128}$/.test(item.receiptRef)
            ? item.receiptRef
            : undefined;
    const actions: (keyof typeof suggestions)[] = ["check"];
    if (!review && !item.pending && !item.waiting) {
        if (item.receiptRef) actions.push("compare");
        if (item.receiptRef || item.failure) actions.push("rework");
        if (!selected && item.domain === "render" && item.action === "compose" && item.approved && item.receiptRef && !item.failure) actions.push("adopt");
    }
    const savedImage = item.domain === "remake" && item.action === "ocr_save" && item.approved && !item.failure && !item.pending && !item.waiting && item.receiptRef && /^[a-zA-Z0-9_-]{1,80}$/.test(item.receiptRef) ? item.receiptRef : undefined;
    const valid = item.domain !== "control" && typeof item.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(item.id) && Number.isSafeInteger(item.revision) && item.revision > 0;
    const fields = [
        ["计划步骤", item.stepId],
        ["集或批次", item.unitId],
        ["镜头", item.shotId],
        ["业务对象", item.objectId],
        ["制作任务", item.nativeJobId],
        ["生成任务", item.taskId],
        ["步骤编号", item.domain === "remake" ? item.id : undefined],
        ["产物编号", item.domain === "remake" && item.receiptRef !== item.nativeJobId ? item.receiptRef : undefined],
        ["分析方式", item.analysisMode === "professional" ? "5.1 专业拆镜" : item.analysisMode === "standard" ? "基础拆镜" : undefined],
    ];
    return (
        <li className="min-w-0 py-1">
            <details>
                <summary className="cursor-pointer rounded break-words focus-visible:outline-2 focus-visible:outline-[var(--agent-focus-ring)]">
                    <strong>{productionDomainLabel(item.domain)}</strong> · {productionActionLabel(item.action)}
                    <span className={item.failure ? "ml-2 text-status-error" : "ml-2 text-[var(--agent-caption)]"}>{bindingStatus(item)}</span>
                    {selected && <strong className="ml-2">作品已采用</strong>}
                </summary>
                {item.analysisStatus === "fallback" && <p className="mt-1">专业运行环境不可用，本次使用基础拆镜，未取得专业观测或双片测量结果。</p>}
                {item.analysisStatus === "review" && <p className="mt-1">部分镜头需人工复核，请查看时间轴中的提示。</p>}
                {item.failure && <p className="mt-1 break-words text-status-error">{item.failure}</p>}
                {item.domain !== "control" && (
                    <p className="mt-1 text-[var(--agent-caption)]">
                        {item.approved ? "已批准" : "暂无审批确认"} · 授权 {amount(item.authorizedMicrocredits)}
                    </p>
                )}
                <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                    {fields.map(
                        ([label, value]) =>
                            value && (
                                <div className="contents" key={label}>
                                    <dt className="text-[var(--agent-caption)]">{label}</dt>
                                    <dd className="m-0 select-text break-all">{value}</dd>
                                </div>
                            ),
                    )}
                </dl>
                <div className="mt-1 flex flex-wrap items-center gap-x-3">
                    {savedImage && (
                        <a href={resourceFileUrl(savedImage)} target="_blank" rel="noopener noreferrer" className="py-1 underline underline-offset-2 focus-visible:outline-2">
                            查看另存图片<span className="sr-only">（新标签页）</span>
                        </a>
                    )}
                    {playable && (
                        <a href={resourceFileUrl(playable)} target="_blank" rel="noopener noreferrer" className="py-1 underline underline-offset-2 focus-visible:outline-2">
                            查看成片<span className="sr-only">（新标签页）</span>
                        </a>
                    )}
                    {destination && (
                        <a href={destination} target="_blank" rel="noopener noreferrer" className="py-1 underline underline-offset-2 focus-visible:outline-2">
                            在工作台查看<span className="sr-only">（新标签页）</span>
                        </a>
                    )}
                    {onDraft &&
                        valid &&
                        actions.map((key) => (
                            <button
                                key={key}
                                type="button"
                                disabled={disabled}
                                className="cursor-pointer rounded py-1 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--agent-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50"
                                onClick={() => onDraft(`作品步骤记录 ${item.id}（第 ${item.revision} 版）。${suggestions[key][1]}`)}
                            >
                                {suggestions[key][0]}
                            </button>
                        ))}
                </div>
            </details>
        </li>
    );
}

export function AgentProductionReview({ items: bindings, selectedOutputBindingId, budget, disabled, onDraft }: Props) {
    // A budget allocation has a receipt of its own but is not a creative step.
    const items = bindings.filter((item) => item.domain !== "budget");
    const review = !budget || budget.requiresReview || budget.uncertainMicrocredits > 0;
    return (
        <section aria-label="作品制作记录" className="grid min-w-0 gap-2 text-xs leading-5 text-[var(--agent-ink)]">
            <ProductionBudget budget={budget} />
            {budget && review && <p role="status">费用待核对，请先查原回执。</p>}
            {items.length === 0 ? (
                <p className="text-[var(--agent-caption)]">暂无制作记录</p>
            ) : (
                <>
                    <p className="text-[var(--agent-caption)]">
                        已读取 {items.length} 项 · 待回执 {items.filter((item) => item.pending && !item.failure).length} 项 · 需处理 {items.filter((item) => item.failure).length} 项
                    </p>
                    <ul className="grid min-w-0 gap-1">
                        {items.map((item) => (
                            <ProductionStep
                                key={item.id}
                                item={item}
                                selected={item.domain === "render" && item.action === "compose" && !!selectedOutputBindingId && selectedOutputBindingId === item.id}
                                review={review}
                                disabled={disabled || budget?.paused || budget?.stopped}
                                onDraft={onDraft}
                            />
                        ))}
                    </ul>
                    <p className="text-[var(--agent-caption)]">交付卡显示实际核验结果。{onDraft && "操作仅填入草稿，发送前请核对。收费操作需重新审批。"}</p>
                </>
            )}
        </section>
    );
}
