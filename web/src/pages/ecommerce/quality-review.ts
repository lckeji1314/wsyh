import type { QualityCheck, QualityEvidenceItem, QualityInput, QualityVerdict, QualityView } from "@/services/api/ecommerce-quality";

export const qualityCheckLabels: Record<string, string> = {
    shape: "商品外形",
    color: "商品颜色",
    packaging: "包装",
    logo: "Logo",
    brand: "品牌文字",
    parts: "结构与零部件",
    proportion: "商品比例",
    specification: "规格与型号",
    quantity: "商品数量",
    styleContamination: "参考商品污染",
    sku: "SKU 归属",
    occlusion: "关键部位遮挡",
    copy: "文案完整性",
};

export const qualityVerdictLabels: Record<QualityVerdict, string> = {
    pass: "通过",
    risk: "存在风险",
    mismatch: "明确不一致",
    unknown: "无法判断",
};

export const qualityDecisionLabels = { pending: "待人工确认", approved: "人工已接受", rejected: "人工已拒绝" };

function validEvidence(evidence: QualityEvidenceItem, inputs: QualityInput[]) {
    if (!evidence || !Number.isInteger(evidence.input) || !inputs[evidence.input - 1]?.resourceId?.trim() || typeof evidence.description !== "string" || !evidence.description.trim()) return false;
    if (evidence.box === undefined) return true;
    if (!Array.isArray(evidence.box) || evidence.box.length !== 4 || !evidence.box.every(Number.isFinite)) return false;
    const [x, y, width, height] = evidence.box;
    return x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1;
}

// The backend owns the verdict. An incomplete or stale response must never turn into a green badge.
export function qualityCheckRows(view: QualityView): QualityCheck[] {
    const inputs = view.inputs ?? [];
    const checks = view.report?.checks ?? [];
    const validInputs = inputs[0]?.role === "result" && inputs.slice(1).every((item) => item?.resourceId?.trim() && item.resourceId !== inputs[0].resourceId);
    const required = new Map([
        ["sku", ["sku", "color", "specification"]],
        ["package", ["packaging"]],
        ["logo", ["logo"]],
        ["style", ["styleContamination"]],
        ["competitor", ["styleContamination"]],
        ["sample", ["styleContamination"]],
    ]);
    return Object.keys(qualityCheckLabels).map((code) => {
        const matching = checks.filter((check) => check?.code === code);
        const check = matching.length === 1 ? matching[0] : undefined;
        const evidence = Array.isArray(check?.evidence) ? check.evidence.filter((item) => validEvidence(item, inputs)) : [];
        const seen = new Set(evidence.map((item) => item.input));
        const sufficient =
            validInputs &&
            evidence.length <= 64 &&
            evidence.length === check?.evidence?.length &&
            seen.has(1) &&
            inputs.some((item, index) => seen.has(index + 1) && (["primary", "detail", "sku", "package"].includes(item.role) || (item.role === "logo" && ["logo", "brand"].includes(code)))) &&
            inputs.every((item, index) => !required.get(item.role)?.includes(code) || seen.has(index + 1));
        if (typeof check?.description === "string" && check.description.trim() && (check.verdict === "unknown" || (sufficient && ["pass", "risk", "mismatch"].includes(check.verdict)))) return { ...check, evidence };
        return { code, verdict: "unknown", description: "缺少可核对的成图或商品证据，请人工确认。", evidence };
    });
}

export function qualityVerdict(view: QualityView): QualityVerdict | undefined {
    if (view.status !== "succeeded") return;
    if (!view.report?.summary?.trim() || view.report.checks.length !== Object.keys(qualityCheckLabels).length || new Set(view.report.checks.map((check) => check?.code)).size !== view.report.checks.length) return "unknown";
    const rows = qualityCheckRows(view);
    if (rows.some((item) => item.verdict === "mismatch")) return "mismatch";
    if (rows.some((item) => item.verdict === "risk")) return "risk";
    if (view.report?.verdict === "pass" && view.report.checks.length === rows.length && rows.every((item) => item.verdict === "pass")) return "pass";
    return "unknown";
}

export function qualityStatusText(view: QualityView) {
    const verdict = qualityVerdict(view);
    if (verdict) return qualityVerdictLabels[verdict];
    return { idle: "未检查", quoted: "待确认报价", queued: "检查排队中", running: "正在检查", succeeded: "无法判断", failed: "检查失败", cancelled: "检查已取消", unavailable: "无法判断" }[view.status];
}

export const qualityPending = (view?: QualityView) => view?.status === "queued" || view?.status === "running";

export const qualityAmount = (microcredits: number) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 }).format(microcredits / 1_000_000);

export function qualityError(cause: unknown) {
    return cause instanceof Error && cause.message ? cause.message : "未能取得检查结果，请重新读取";
}
