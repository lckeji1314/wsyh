import { Coins } from "lucide-react";
import { formatCredits } from "@/constant/credits";
import { agentReportedTokenUsage } from "@/lib/canvas/agent-context-usage";
import type { AgentBudgetKind, AgentBudgetTotals, AgentRun } from "@/services/api/agent";

const costSources: Record<AgentBudgetKind, string> = {
    text: "主助手文本",
    subagent: "子助手",
    vision: "视觉分析",
    image: "图片生成",
    video: "视频生成",
    audio: "语音与音频",
    mcp: "MCP 工具",
    ecommerce: "商品检查",
    other: "其他任务",
};

function credits(value: number) {
    return Number.isSafeInteger(value) && value >= 0 ? `${formatCredits(value)} 积分` : "未知";
}

function settled(usage: AgentBudgetTotals) {
    if (usage.costKnown && !usage.unknownCostTasks) return credits(usage.settledMicrocredits);
    return usage.settledMicrocredits > 0 ? `已知 ${credits(usage.settledMicrocredits)}` : "未知";
}

function reportedTokens(usage: AgentBudgetTotals) {
    const tokens = agentReportedTokenUsage(usage);
    if (!tokens.known) return "Token 未知";
    return `${tokens.partial ? "已知 " : ""}${tokens.total} Token`;
}

export function AgentBudget({ run }: { run: AgentRun }) {
    const summary = run.budgetSummary;
    if (!summary) {
        if (!run.step && !run.spentCredits) return null;
        const known = typeof run.spentCredits === "number" && Number.isFinite(run.spentCredits) && run.spentCredits > 0;
        return <p className="text-xs text-[var(--agent-caption)]">本轮结算 {known ? `${run.spentCredits!.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分` : "未知"} · 用量明细未知</p>;
    }
    const tokens = agentReportedTokenUsage(summary);
    const entries = [
        ["授权上限", credits(summary.limitMicrocredits)],
        ["可再提交", credits(summary.remainingMicrocredits)],
        ["已授权报价", credits(summary.authorizedMicrocredits)],
        ["已结算", settled(summary)],
        ["已预留", credits(summary.reservedMicrocredits)],
        ["待核对", credits(summary.uncertainMicrocredits)],
        ["已退回", credits(summary.refundedMicrocredits)],
        ["未提交项预估", summary.estimateKnown ? credits(summary.estimatedMicrocredits) : "未知"],
    ];
    const items = Array.isArray(summary.items) ? summary.items : [];
    return (
        <details aria-label="本轮预算" className="min-w-0 rounded-[var(--agent-radius-surface)] bg-[var(--agent-surface-soft)] px-3 py-2 text-xs leading-5 text-[var(--agent-ink)] tabular-nums">
            <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-[var(--agent-focus-ring)]">
                <span className="inline-flex flex-wrap items-center gap-x-2 align-middle">
                    <Coins className="size-3.5" aria-hidden="true" />
                    <strong>本轮预算</strong>
                    <span>已结算 {settled(summary)}</span>
                    <span>剩余 {credits(summary.remainingMicrocredits)}</span>
                    {summary.requiresReview && <strong className="text-[var(--status-warning)]">费用待核对</strong>}
                </span>
            </summary>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
                {entries.map(([label, amount]) => (
                    <div className="contents" key={label}>
                        <dt className="text-[var(--agent-caption)]">{label}</dt>
                        <dd className="m-0 text-right break-words">{amount}</dd>
                    </div>
                ))}
            </dl>
            <div className="mt-2">
                <strong>{reportedTokens(summary)}</strong>
                <p>{tokens.detail}</p>
                {tokens.known && (summary.cachedTokens > 0 || summary.cacheWriteTokens > 0) && <p className="text-[var(--agent-caption)]">缓存已含在输入中。</p>}
                {summary.unknownUsageTasks > 0 && <p>另有 {summary.unknownUsageTasks} 项用量未知。</p>}
                {summary.unknownCostTasks > 0 && <p>有 {summary.unknownCostTasks} 项费用未知。</p>}
                <p>
                    视觉核验 {summary.visualCalls} 次 · 媒体 {summary.mediaTasks} 项 · 外部工具 {summary.externalCalls} 次
                </p>
            </div>
            {items.length > 0 && (
                <ul aria-label="分类消耗" className="mt-2 grid gap-1">
                    {items.map((item, i) => (
                        <li key={`${item.kind}-${i}`} className="flex flex-wrap justify-between gap-x-2">
                            <strong>
                                {Object.hasOwn(costSources, item.kind) ? costSources[item.kind] : "其他任务"} · {item.taskCount} 项
                            </strong>
                            <span>
                                {settled(item)} · {reportedTokens(item)}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
            <div className="mt-2 text-[var(--agent-caption)]">
                {summary.requiresReview && <p>有订单待核对，请先查询原任务，避免重复提交。</p>}
                {summary.pendingInterjections > 0 && <p>还有 {summary.pendingInterjections} 条追加要求待送达。送达后将重新估算。</p>}
                {summary.externalCalls > 0 && <p>工具服务商可能单独收费，平台积分上限不约束第三方扣款。</p>}
                <p>剩余额度按本轮授权计算。退款不会自动增加可提交额度。</p>
            </div>
        </details>
    );
}
