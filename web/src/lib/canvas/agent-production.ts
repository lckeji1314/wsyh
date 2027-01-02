import type { AgentProduction, AgentProductionBinding, AgentProductionInput, AgentProductionKind } from "@/services/api/agent-production";

export const productionKinds: Record<AgentProductionKind, string> = {
    general: "综合制作",
    ad: "商品广告",
    drama: "系列短剧",
    previs: "三维预演",
    remake: "参考创作",
    canvas: "画布工作流",
};

const domains: Record<string, string> = { ecommerce: "电商", persona: "数字人", drama: "短剧", previs: "世界引擎", canvas: "画布", remake: "复刻", assets: "资产", quality: "质量检查", rework: "局部返工", render: "成片", control: "制作设置" };
const actions: Record<string, string> = {
    compose: "混剪成片",
    scene: "读取场景",
    models: "三维素材",
    status: "查询状态",
    create: "创建",
    patch: "局部修改",
    script: "口播脚本",
    script_save: "保存脚本",
    video_quality: "视频检查",
    video_evidence: "提取成片证据",
    technical: "检查文件与音轨",
    scan: "检查指定片段",
    issues: "审片问题",
    review: "登记审片决定",
    impact: "分析影响范围",
    estimate: "估算补拍费用",
    list: "候选列表",
    read: "读取资料",
    revoke: "撤销授权",
    product: "商品资料",
    video_status: "视频进度",
    planning: "策划",
    queue_control: "调整队列",
    queue_status: "查询队列",
    images: "商品图",
    batch_control: "调整批次",
    batch_status: "批次进度",
    adopt: "采用结果",
    episode: "剧集",
    facts: "剧情事实",
    release_media: "放行素材",
    approve_sample: "样片确认",
    approve_episode: "剧集确认",
    voice_list: "配音清单",
    voice_batch: "批量配音",
    voice_adopt: "采用配音",
    voice_cancel: "取消配音",
    render_read: "成片进度",
    render_start: "合成成片",
    render_adopt: "采用成片",
    summary: "概览",
    jobs: "制作进度",
    start: "开始制作",
    pause: "暂停",
    resume: "恢复",
    stop: "停止",
    budget: "调整预算",
    series: "连续片段",
    retake: "局部重拍",
    requote: "重新报价",
    speech: "口播配音",
    timeline: "时间线",
    extract: "视频拆镜",
    canvas_draft: "画布复刻草稿",
    ocr: "离线文字识别",
    ocr_save: "改字另存",
    ocr_result: "核对另存图片",
    sku_frame: "商品单帧核对",
    adapt: "替换创作",
    inventory: "范围清单",
    frame: "画布分组",
};

export function productionDomainLabel(domain: string) {
    return Object.hasOwn(domains, domain) ? domains[domain] : "专业制作";
}
export function productionActionLabel(action: string) {
    return Object.hasOwn(actions, action) ? actions[action] : "制作步骤";
}

function safeID(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 128 && value !== "." && value !== ".." && !/[\s/\\?#%\u0000-\u001f\u007f]/u.test(value);
}

// Destinations are built from known server bindings, never from a supplied link or a tool message.
export function productionDestination(item: AgentProductionBinding): string | undefined {
    const { projectId, objectId, action, domain, receiptRef } = item;
    if (domain === "ecommerce" && safeID(projectId)) {
        const params = new URLSearchParams({ project: projectId, fromAgent: "1" });
        if (["script", "script_save", "video_quality", "video_evidence", "video_status"].includes(action)) params.set("mode", "video");
        return "/ecommerce?" + params;
    }
    if (domain === "remake" && action === "canvas_draft" && item.approved && !item.pending && !item.failure && safeID(receiptRef) && safeID(projectId)) return "/canvas/" + encodeURIComponent(projectId);
    if (domain === "remake" && action === "adapt" && !item.pending && !item.failure && safeID(receiptRef)) return "/remake?recordId=" + encodeURIComponent(receiptRef);
    if (domain === "persona") return "/digital-human";
    if (domain === "drama" && safeID(projectId)) {
        const path = "/projects/" + encodeURIComponent(projectId);
        if (!safeID(objectId)) return path;
        if (["render_read", "render_start", "render_adopt"].includes(action)) return path + "/e/" + encodeURIComponent(objectId) + "?tab=final";
        if (["episode", "facts", "release_media", "approve_sample", "approve_episode", "voice_list", "voice_batch", "voice_adopt", "voice_cancel"].includes(action)) return path + "/e/" + encodeURIComponent(objectId);
        return path;
    }
    if ((domain === "canvas" || domain === "previs") && safeID(projectId)) return "/canvas/" + encodeURIComponent(projectId);
    return undefined;
}

export function parseProductionCredits(text: string): number | undefined {
    const value = text.trim();
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/u.test(value)) return;
    const number = Number(value);
    const [whole, fraction = ""] = value.split(".");
    const micros = Number(whole + fraction.padEnd(6, "0"));
    if (!Number.isSafeInteger(micros) || micros <= 0 || number > 1_000_000 || Math.round(number * 1_000_000) !== micros) return;
    return number;
}

export function validProductionInput(raw: unknown): raw is AgentProductionInput {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const item = raw as AgentProductionInput;
    return (
        typeof item.kind === "string" &&
        Object.hasOwn(productionKinds, item.kind) &&
        typeof item.goal === "string" &&
        !!item.goal.trim() &&
        [...item.goal].length <= 2000 &&
        typeof item.maxCredits === "number" &&
        parseProductionCredits(String(item.maxCredits)) === item.maxCredits &&
        (item.projectId === undefined || safeID(item.projectId)) &&
        ((item.id === undefined && item.revision === undefined) || (safeID(item.id) && Number.isSafeInteger(item.revision) && item.revision! > 0))
    );
}

export function productionInput(value: AgentProductionInput): AgentProductionInput {
    const { kind, goal, maxCredits, projectId, id, revision } = value;
    return { kind, goal, maxCredits, ...(projectId ? { projectId } : {}), ...(id ? { id, revision } : {}) };
}

// Run and production revisions are separate. A late run snapshot cannot undo a newer stop or budget.
export function newestProduction(current?: AgentProduction, next?: AgentProduction) {
    if (!next || !validProductionInput(next) || !next.id) return current;
    if (current && (current.id !== next.id || current.revision > next.revision)) return current;
    return next;
}
