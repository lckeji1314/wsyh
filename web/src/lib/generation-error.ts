import { i18n, translate } from "@/i18n";

export const CONTENT_MODERATION_ERROR_CODE = "sensitive_words_detected";
export const CONTENT_MODERATION_MESSAGE = translate("create.progress.error.moderation");

const UPSTREAM_URL_PATTERN = /https?:\/\/[^\s<>"'，。；）]+/gi;
const UPSTREAM_NETWORK_OPERATION_PATTERN = /\b(?:dial|read|write|proxyconnect)\s+tcp\s+\S+/gi;
const UPSTREAM_IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g;
const USER_VISIBLE_TASK_ID_PATTERN = /\btask[_-][a-z0-9][a-z0-9_-]{2,}\b/gi;

const REASON_KEYS: Record<string, string> = {
    model_price_not_configured: "create.progress.error.noPrice",
    model_route_unavailable: "create.progress.error.noRoute",
    provider_request_failed: "create.progress.error.provider",
    model_catalog_mismatch: "create.progress.error.catalog",
    invalid_model_selection: "create.progress.error.invalidModel",
    agent_history_capacity_exceeded: "errors.reason.agent_history_capacity_exceeded",
    storage_capacity_exceeded: "errors.reason.storage_capacity_exceeded",
    storage_read_only: "create.progress.error.readOnly",
    drama_budget_exhausted: "create.progress.error.dramaBudget",
    rate_limited: "errors.reason.rate_limited",
    timeout: "create.progress.error.timeout",
    bad_gateway: "create.progress.error.unavailable",
    unavailable: "create.progress.error.unavailable",
    upstream_dns_failed: "create.progress.error.unavailable",
    unauthorized: "create.progress.error.signIn",
    forbidden: "errors.reason.forbidden",
    failed_precondition: "create.progress.error.precondition",
    conflict: "create.progress.error.conflict",
    internal: "create.progress.error.internal",
};

// 消息可能从已落库的描述再次进入格式化，避免把已翻译的提示当作上游英文技术错误。
function knownErrorMessage(value: string, target = i18n.language) {
    if (!value) return "";
    for (const group of ["create.progress.error", "errors.reason", "create.conversation", "create.status", "create.page", "create.flow", "create.handoff", "create.entryErrors"]) {
        const source = i18n.getResource("zh-CN", "translation", group) as Record<string, string> | undefined;
        const localized = i18n.getResource(i18n.language, "translation", group) as Record<string, string> | undefined;
        if (!source || !localized) continue;
        const key = Object.keys(source).find((name) => source[name] === value || localized[name] === value);
        if (key) return (target === "zh-CN" ? source : localized)[key];
    }
    return "";
}

// 用户可见文案（画布失败原因、积分流水备注）不能出现上游地址；
// 与后端 redactUpstreamAddress 保持同一套占位符。
export function redactUpstreamAddress(value: string) {
    if (!value.trim()) return value;
    const hiddenHost = translate("create.progress.error.hiddenHost");
    return value
        .replace(UPSTREAM_URL_PATTERN, translate("create.progress.error.hiddenLink"))
        .replace(UPSTREAM_NETWORK_OPERATION_PATTERN, (match) => {
            const fields = match.split(/\s+/);
            return fields.length >= 2 ? `${fields[0]} ${fields[1]} ${hiddenHost}:` : hiddenHost;
        })
        .replace(UPSTREAM_IPV4_PATTERN, hiddenHost);
}

export type GenerationFailureMetadata = {
    errorDetails: string;
    generationErrorCode?: string;
    failedPromptFingerprint?: string;
};

export function generationFailureMetadata(error: unknown, prompt: string): GenerationFailureMetadata {
    const raw = rawGenerationError(error);
    if (!isContentModerationError(raw)) return { errorDetails: generationErrorMessage(error) };
    return {
        errorDetails: generationErrorMessage(error),
        generationErrorCode: CONTENT_MODERATION_ERROR_CODE,
        failedPromptFingerprint: generationPromptFingerprint(prompt),
    };
}

export type GenerationErrorRecovery = "cleanup_assets" | "cleanup_canvases" | "manage_storage" | "topup_credits" | null;

// API 暂时用同一个 quota_exceeded 表示多类限额。保留具体额度与处理动作，不能一律引导充值。
const quotaLimits: { pattern: RegExp; key: string; action: GenerationErrorRecovery }[] = [
    { pattern: /^账号素材数量已达到 (\d+) 个上限/, key: "create.progress.assetLimit", action: "cleanup_assets" },
    { pattern: /^账号画布数量已达到 (\d+) 个上限/, key: "create.progress.canvasLimit", action: "cleanup_canvases" },
    { pattern: /^账号素材数量不能超过 (\d+) 个/, key: "create.progress.assetMax", action: "cleanup_assets" },
    { pattern: /^账号画布数量不能超过 (\d+) 个/, key: "create.progress.canvasMax", action: "cleanup_canvases" },
    { pattern: /^账号画布和素材数据已达到 (\d+)MB 上限/, key: "create.progress.dataLimit", action: "cleanup_assets" },
    { pattern: /^账号任务历史已达到 (\d+) 条上限/, key: "create.progress.historyLimit", action: null },
    { pattern: /^账号任务历史数据已达到 (\d+)GB 上限/, key: "create.progress.historySize", action: null },
    { pattern: /^账号上游请求日志已达到 (\d+) 条上限/, key: "create.progress.logLimit", action: null },
];

export function generationQuotaIssue(value: string, target = i18n.language) {
    const limit = value.match(/\d+/)?.[0];
    if (limit) {
        for (const { pattern, key, action } of quotaLimits) {
            const message = translate(key, { limit });
            if (pattern.test(value) || value === message) return { message: translate(key, { limit, lng: target }), action };
        }
    }
    if (/^积分不足，请先使用兑换码充值/.test(value) || value === translate("create.progress.error.redeem")) {
        return { message: translate("create.progress.error.redeem", { lng: target }), action: "topup_credits" as const };
    }
    if (/^(?:积分不足|积分或额度不足|余额不足)(?:[，。！!]|$)/.test(value) || value === translate("create.progress.error.credits")) {
        return { message: translate("create.progress.error.credits", { lng: target }), action: "topup_credits" as const };
    }
    return undefined;
}

export function generationErrorRecovery(error: unknown, renderedMessage?: string): GenerationErrorRecovery {
    const reason = structuredErrorReason(error);
    if (reason === "storage_capacity_exceeded" || reason === "storage_read_only") return "manage_storage";
    for (const text of [rawGenerationError(error), renderedMessage]) {
        if (!text) continue;
        if (isProviderBalanceError(text)) return null;
        const quota = generationQuotaIssue(text);
        if (quota) return quota.action;
        if (text === translate(REASON_KEYS.storage_capacity_exceeded) || text === translate(REASON_KEYS.storage_read_only) || text === translate("errors.reason.storage_read_only") || /存储空间|文件容量|只读状态/.test(text)) return "manage_storage";
        if (/素材数量|画布和素材数据/.test(text)) return "cleanup_assets";
        if (/画布数量/.test(text)) return "cleanup_canvases";
        if (/积分.*不足|余额不足/.test(text)) return "topup_credits";
    }
    return null;
}

function quotaExceededMessage(raw: string) {
    if (!raw) return translate("create.progress.error.credits");
    const info = generationQuotaIssue(raw);
    if (info) return info.message;
    if (raw === "已超出可用额度" || isTechnicalProviderMessage(raw) || containsInfrastructureDetails(raw) || isNetworkFailure(raw)) return translate("errors.reason.quota_exceeded");
    const detail = raw.replace(/[。！!]+$/, "");
    if (/素材数量/.test(detail) && !/删除|清理/.test(detail)) return translate("create.progress.cleanAssets", { detail });
    if (/画布数量/.test(detail) && !/删除|清理/.test(detail)) return translate("create.progress.cleanCanvases", { detail });
    return raw;
}

function isProviderBalanceError(value: string) {
    return /(?:模型服务|渠道供应商|渠道)余额不足/.test(value) || value === translate("create.entryErrors.providerBalance");
}

// 历史仅保存现有 error 字段。固定提示按源语言保存，读取时再按当前语言渲染，并保留限额对应的恢复操作。
export function generationHistoryErrorMessage(error: unknown) {
    const message = generationErrorMessage(error);
    if (i18n.language === "zh-CN") return message;
    return generationQuotaIssue(message, "zh-CN")?.message || knownErrorMessage(message, "zh-CN") || message;
}

export function generationErrorMessage(error: unknown) {
    const original = rawGenerationError(error);
    const upstreamIndex = original.indexOf("；上游：");
    // 保留原错误中的 524，避免本地化提示遮蔽「重新生成可能再次扣费」的确认流程。
    const summary = upstreamIndex < 0 ? original : original.slice(0, upstreamIndex);
    if (i18n.language !== "zh-CN" && /(?:上游网关超时（524）|HTTP\s*524\b)/i.test(summary)) return `524 · ${translate("create.page.regenerateUncertainContent")}`;
    if (upstreamIndex >= 0) {
        const prefix = original.slice(0, upstreamIndex).trim();
        if (isContentModerationError(prefix)) return translate("create.progress.error.moderation");
        const hint = actionableUpstreamReason(original.slice(upstreamIndex + "；上游：".length));
        if (hint) return sanitizeUserVisibleError(prefix && i18n.language === "zh-CN" ? `${prefix}；${hint}` : hint);
    }
    const raw = sanitizeUserVisibleError(original);
    if (isContentModerationError(raw)) return translate("create.progress.error.moderation");

    const reason = structuredErrorReason(error);
    if (isProviderBalanceError(raw)) return translate("create.entryErrors.providerBalance");
    if (reason === "model_capability_not_supported") return translate("create.progress.error.capability");
    if (reason === "invalid_argument" && isModelCapabilityFailure(raw)) return translate("create.progress.error.capability");
    if (reason === "invalid_argument" && isModelParameterFailure(raw)) return translate("create.progress.error.parameters");
    if (reason === "quota_exceeded") return quotaExceededMessage(raw);
    if (reason && Object.hasOwn(REASON_KEYS, reason)) return translate(REASON_KEYS[reason]);
    const recognized = generationQuotaIssue(raw)?.message || knownErrorMessage(raw);
    if (recognized) return recognized;
    if (i18n.language !== "zh-CN") {
        if (raw === "模型服务拒绝了请求，请检查模型和参数") return translate("create.progress.error.precondition");
        if (raw === "模型服务请求失败") return translate("create.progress.error.provider");
        if (raw === "模型服务响应超时，请稍后重试") return translate("create.progress.error.timeout");
        if (raw === "模型请求已取消") return translate("errors.canceled");
    }

    const providerMessage = extractStructuredProviderMessage(raw) || extractWrappedProviderMessage(raw);
    const displayMessage = providerMessage || raw;
    if (isContentModerationError(displayMessage)) return translate("create.progress.error.moderation");
    const resourceStorageMessage = resourceStorageFailureMessage(raw) || resourceStorageFailureMessage(displayMessage);
    if (resourceStorageMessage) return resourceStorageMessage;
    if (isNetworkFailure(displayMessage)) return translate("create.progress.error.network");
    if (!providerMessage && !keepsProviderDetail(displayMessage)) {
        if (hasHttpStatus(raw, 429)) return translate("create.progress.error.busy");
        if (hasHttpStatus(raw, 401, 403)) return translate("create.progress.error.auth");
        if (hasHttpStatus(raw, 404)) return translate("create.progress.error.endpoint");
        if (hasHttpStatus(raw, 500, 502, 503, 504)) return translate("create.progress.error.unavailable");
        if (containsInfrastructureDetails(raw)) return translate("create.progress.error.network");
    }
    if (isModelCapabilityFailure(displayMessage)) return translate("create.progress.error.capability");
    if (isModelParameterFailure(displayMessage)) return translate("create.progress.error.parameters");
    if (keepsProviderDetail(displayMessage)) return displayMessage;
    if (isTechnicalProviderMessage(displayMessage)) return translate("create.progress.error.provider");
    return displayMessage || translate("create.progress.error.failed");
}

function sanitizeUserVisibleError(value: string) {
    const redacted = redactUpstreamAddress(value);
    const marker = "；上游：";
    const index = redacted.indexOf(marker);
    const prefix = index >= 0 ? redacted.slice(0, index) : redacted;
    const detail = index >= 0 ? redacted.slice(index + marker.length) : "";
    const actionable = actionableUpstreamReason(detail);
    const result = actionable ? `${prefix}${prefix ? "；" : ""}${actionable}` : prefix;
    return result.replace(USER_VISIBLE_TASK_ID_PATTERN, translate("create.progress.error.hiddenId"));
}

function actionableUpstreamReason(value: string) {
    const lower = value.toLowerCase();
    const image = lower.includes("image") || lower.includes("图片") || lower.includes("file") || lower.includes("参考图");
    const tooLarge = lower.includes("too large") || lower.includes("exceed") || lower.includes("超过") || lower.includes("25mb") || lower.includes("25 mb");
    if (image && tooLarge) return translate("create.progress.error.tooLarge");
    if (lower.includes("model_not_found") || lower.includes("model not found") || lower.includes("无可用渠道")) return translate("create.progress.error.missingModel");
    if (image && (lower.includes("unsupported size") || lower.includes("图片尺寸不支持") || lower.includes("unsupported format") || lower.includes("图片格式不支持"))) return translate("create.progress.error.imageFormat");
    return "";
}

export function generationErrorCode(error: unknown) {
    if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
        const code = (error as { code: string }).code;
        if (/^(?:model|provider|origin)_[a-z0-9_]{2,80}$/.test(code)) return code;
    }
    return undefined;
}

export function isContentModerationError(value: unknown) {
    const text = value instanceof Error ? value.message : String(value || "");
    return text.toLowerCase().includes(CONTENT_MODERATION_ERROR_CODE) || text.includes("内容审核未通过") || text === translate("create.progress.error.moderation");
}

export function unchangedModeratedPrompt(metadata: { errorDetails?: string; generationErrorCode?: string; failedPromptFingerprint?: string } | undefined, prompt: string) {
    const moderationFailure = metadata?.generationErrorCode === CONTENT_MODERATION_ERROR_CODE || isContentModerationError(metadata?.errorDetails);
    if (!moderationFailure) return false;
    if (!metadata?.failedPromptFingerprint) return true;
    return metadata.failedPromptFingerprint === generationPromptFingerprint(prompt);
}

// 指纹只用于识别“原样重试”，不是安全或鉴权用途。
export function generationPromptFingerprint(value: string) {
    const normalized = value.trim().replace(/\s+/g, " ");
    let hash = 2166136261;
    for (let index = 0; index < normalized.length; index += 1) {
        hash ^= normalized.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return `${normalized.length}:${(hash >>> 0).toString(36)}`;
}

function rawGenerationError(error: unknown) {
    if (error instanceof Error) return error.message.trim();
    if (typeof error === "string") return error.trim();
    return providerPayloadMessage(error);
}

function structuredErrorReason(error: unknown): string | undefined {
    if (!error || typeof error !== "object") return undefined;
    const record = error as Record<string, unknown>;
    if (typeof record.reason === "string" && record.reason.trim()) return record.reason.trim().toLowerCase();
    if (record.cause && record.cause !== error) return structuredErrorReason(record.cause);
    return undefined;
}

function isModelCapabilityFailure(value: string) {
    return /所选模型不支持当前请求|模型不支持当前请求|不支持操作\s+|能力类型不匹配/i.test(value);
}

function isModelParameterFailure(value: string) {
    return /不支持参数|超出支持范围|数量需在|至少需要\s+\d+\s+个|暂时无法满足这组输入和参数/i.test(value);
}

function isTechnicalProviderMessage(value: string) {
    const text = value.trim();
    if (!text) return false;
    if (/(?:provider request failed|invalid_request_error|internal_server_error|bad_request|unauthorized|forbidden|not_found|upstream_error|request failed with status code|http\s*\d{3})/i.test(text)) return true;
    // 纯英文的 SDK/网关错误通常不是面向终端用户的说明；中文供应商原因仍允许展示。
    return !/[\u3400-\u9fff]/.test(text) && /^[\w .,:;_/'"()\-]+$/.test(text) && text.length > 18;
}

function keepsProviderDetail(value: string) {
    const marker = "；上游：";
    const index = value.indexOf(marker);
    if (index < 0) return false;
    const detail = value.slice(index + marker.length).trim();
    if (!detail || isNetworkFailure(detail) || containsInfrastructureDetails(detail)) return false;
    return !/\bHTTP\s*5\d{2}\b/i.test(detail);
}

function extractStructuredProviderMessage(raw: string) {
    for (let index = raw.indexOf("{"); index >= 0; index = raw.indexOf("{", index + 1)) {
        try {
            const message = providerPayloadMessage(JSON.parse(raw.slice(index).trim()));
            if (message) return message;
        } catch {
            // 上游常把 JSON 拼在 HTTP 状态后；不是完整 JSON 时继续尝试下一个对象起点。
        }
    }
    return "";
}

function extractWrappedProviderMessage(raw: string) {
    const interfaceFailure = raw.match(/^接口请求失败[:：]\s*(.*)$/s);
    const requestFailure = raw.match(/^Request failed with status code \d{3}\s*[:：-]?\s*(.+)$/is);
    const wrapped = interfaceFailure?.[1] ?? requestFailure?.[1];
    if (!wrapped) return "";
    const message = wrapped.replace(/^\d{3}(?:\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|Not Found|Unauthorized|Forbidden|Too Many Requests))?\s*[:：-]?\s*/i, "").trim();
    return message && !containsInfrastructureDetails(message) ? message : "";
}

function providerPayloadMessage(payload: unknown): string {
    if (typeof payload === "string") return payload.trim();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
    const record = payload as Record<string, unknown>;
    if (record.error && typeof record.error === "object") {
        const nested = providerPayloadMessage(record.error);
        if (nested) return nested;
    }
    for (const key of ["message", "msg", "detail"] as const) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return typeof record.error === "string" ? record.error.trim() : "";
}

function isNetworkFailure(value: string) {
    return /\b(?:dial tcp|connection refused|connection reset|no such host|i\/o timeout|context deadline exceeded|network error|failed to fetch|fetch failed|socket hang up|econnrefused|econnreset|etimedout)\b/i.test(value);
}

function hasHttpStatus(value: string, ...statuses: number[]) {
    return statuses.some((status) => new RegExp(`\\b${status}\\b`).test(value));
}

function containsInfrastructureDetails(value: string) {
    return /(?:接口请求失败|Request failed with status code|https?:\/\/|\b(?:GET|POST|PUT|PATCH|DELETE)\s+["']?|Bad Gateway|Service Unavailable|Gateway Timeout|upstream_error)/i.test(value);
}

function resourceStorageFailureMessage(value: string) {
    if (!value) return "";
    if (/\bUserDisable\b/i.test(value)) return translate("create.progress.error.storageDisabled");
    if (/(?:参考(?:图片|媒体)上传失败|OSS 上传失败|对象存储|腾讯云 COS|七牛云|火山引擎 TOS)/i.test(value)) {
        return translate("create.progress.error.storageUpload");
    }
    return "";
}
