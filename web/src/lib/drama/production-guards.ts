import type { DramaBudgetMode, DramaDraft, DramaEpisodeDetail, DramaEstimate } from "@/services/api/drama";

const unit = 1_000_000;

export function initialDramaBudget(draft?: Pick<DramaDraft, "form" | "budgetMicrocredits">) {
    const explicit = draft?.form.budgetMode;
    // 没有模式的旧草稿只恢复明确的上限，空预算不能替用户选择不限。
    const custom = draft && explicit !== "auto" && explicit !== "unlimited" && draft.budgetMicrocredits > 0 ? draft.budgetMicrocredits / unit : null;
    return { custom, unlimited: explicit === "unlimited" };
}

export function dramaBudget(estimate: Pick<DramaEstimate, "quoteStatus" | "quoteRevision" | "maxMicrocredits"> | undefined, custom: number | null, unlimited: boolean) {
    const budgetMode: DramaBudgetMode = unlimited ? "unlimited" : custom !== null ? "manual" : "auto";
    const automatic = estimate?.quoteStatus === "priced" && estimate.maxMicrocredits > 0 ? Math.ceil(estimate.maxMicrocredits / unit) : null;
    const credits = unlimited ? null : (custom ?? automatic);
    const amount = credits === null ? 0 : Math.round(credits * unit);
    const validLimit = Number.isSafeInteger(amount) && amount > 0;
    let issue = "";
    if (!estimate?.quoteRevision?.trim() || !["free", "priced", "partial", "unavailable"].includes(estimate.quoteStatus) || (estimate.quoteStatus === "free" && estimate.maxMicrocredits !== 0)) issue = "没有取得有效报价，请重新估算后再开工。";
    else if (budgetMode === "manual" && !validLimit) issue = "请填写有效的正数上限，或明确选择不限预算。";
    else if (budgetMode === "auto" && !validLimit && estimate.quoteStatus !== "free") issue = "报价不完整，请手动设置预算上限，或明确选择不限预算。";
    return { budgetMode, credits, budgetMicrocredits: validLimit ? amount : 0, issue };
}

export function dramaReviewInput(detail: Pick<DramaEpisodeDetail, "episode" | "reviewSnapshot">, sample: boolean) {
    const { episode, reviewSnapshot } = detail;
    const { revision, finalResourceId } = episode;
    if (!sample && (episode.rewriteReviewRequired || episode.historyMediaHeld)) return { revision };
    if (!reviewSnapshot || (sample && (!finalResourceId || episode.finalStale))) return null;
    return { revision, reviewSnapshot, ...(sample && { finalResourceId }) };
}
