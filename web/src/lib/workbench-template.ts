import type { WorkbenchReferenceSlot, WorkbenchTemplateField, WorkbenchTemplateValue, WorkbenchTemplateValues } from "@/services/api/workbench";

export type WorkbenchTemplateReference = { kind: "image" | "video" | "audio"; slotKey?: string; resourceId?: string };

const FIELD_KEY = /^[\p{L}_-][\p{L}\p{N}_-]{0,63}$/u;
const FIELD_TYPES = new Set(["text", "textarea", "select", "multiselect", "number", "boolean", "media"]);
const TOKEN = /{{([^{}]+)}}/g;

function isEmpty(value: unknown) {
    return value === undefined || value === null || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && value.length === 0);
}

export function workbenchTemplateFieldIssue(field: WorkbenchTemplateField, value: unknown): string {
    if (isEmpty(value)) return field.required ? (field.type === "media" ? `请选择“${field.label}”素材` : `请填写“${field.label}”`) : "";
    if (field.type === "media") return "";
    if (field.type === "boolean") return typeof value === "boolean" ? "" : `“${field.label}”需要选择是或否`;
    if (field.type === "number") {
        if (typeof value !== "number" || !Number.isFinite(value)) return `“${field.label}”需要有效数字`;
        if (field.min !== undefined && value < field.min) return `“${field.label}”不能小于 ${field.min}`;
        if (field.max !== undefined && value > field.max) return `“${field.label}”不能大于 ${field.max}`;
        return "";
    }
    if (field.type === "multiselect") {
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !field.options?.some((option) => option.value === item)) || new Set(value).size !== value.length) return `“${field.label}”包含无效选项`;
        return "";
    }
    if (typeof value !== "string") return `“${field.label}”需要文本`;
    if (field.type === "select" && !field.options?.some((option) => option.value === value)) return `请重新选择“${field.label}”`;
    if ([...value.trim()].length > (field.maxLength ?? 12000)) return `“${field.label}”最多 ${field.maxLength ?? 12000} 个字符`;
    return "";
}

export function validateWorkbenchTemplateDefinition(template: string, fields: WorkbenchTemplateField[], slots?: WorkbenchReferenceSlot[]): string[] {
    if (!fields.length) return [];
    const issues: string[] = [];
    if (fields.length > 30) issues.push("每个预设最多配置 30 个字段");
    if ([...template].length > 12000) issues.push("模板正文最多 12000 个字符");
    const keys = new Set<string>();
    for (const field of fields) {
        if (!FIELD_KEY.test(field.key)) issues.push(`字段“${field.label || field.key}”的标识需以文字、下划线或短横线开头，且不超过 64 个字符`);
        if (keys.has(field.key)) issues.push(`字段标识“${field.key}”重复`);
        keys.add(field.key);
        if (!field.label.trim() || [...field.label].length > 120) issues.push(`字段“${field.key}”需要 1—120 字的名称`);
        if (!FIELD_TYPES.has(field.type)) issues.push(`字段“${field.key}”类型无效`);
        for (const value of [field.help, field.prefix, field.suffix, field.trueText, field.falseText]) if (value && [...value].length > 500) issues.push(`字段“${field.label}”的说明或格式文本不能超过 500 字`);
        if (field.min !== undefined && (field.type !== "number" || !Number.isFinite(field.min))) issues.push(`字段“${field.label}”的最小值无效`);
        if (field.max !== undefined && (field.type !== "number" || !Number.isFinite(field.max))) issues.push(`字段“${field.label}”的最大值无效`);
        if (field.min !== undefined && field.max !== undefined && field.min > field.max) issues.push(`字段“${field.label}”的最小值不能大于最大值`);
        if (field.maxLength !== undefined && ((field.type !== "text" && field.type !== "textarea") || !Number.isInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > 12000))
            issues.push(`字段“${field.label}”的字数限制仅适用于文本，应为 1—12000`);
        if (field.type !== "select" && field.type !== "multiselect" && field.options?.length) issues.push(`字段“${field.label}”不是选择字段，不能配置选项`);
        if (field.type === "select" || field.type === "multiselect") {
            if (!field.options?.length || field.options.length > 50) issues.push(`字段“${field.label}”需要 1—50 个选项`);
            const values = new Set<string>();
            for (const option of field.options || []) {
                if (!option.label.trim() || [...option.label.trim()].length > 120 || !option.value.trim() || [...option.value.trim()].length > 500 || values.has(option.value))
                    issues.push(`字段“${field.label}”的选项名称和值不能为空或超长，选项值不能重复`);
                values.add(option.value);
            }
        }
        if (field.type === "media") {
            if (!field.slotKey || (slots && !slots.some((slot) => slot.key === field.slotKey))) issues.push(`字段“${field.label}”需要绑定有效素材槽位`);
            if (field.defaultValue !== undefined) issues.push(`素材字段“${field.label}”不支持默认值`);
        } else if (field.slotKey) issues.push(`只有素材字段可以绑定输入槽位：${field.label}`);
        if (field.type !== "media" && field.defaultValue !== undefined) {
            const issue = workbenchTemplateFieldIssue({ ...field, required: false }, field.defaultValue);
            if (issue) issues.push(issue);
        }
    }
    const used = new Set<string>();
    for (const match of template.matchAll(TOKEN)) {
        const key = match[1];
        used.add(key);
        if (!keys.has(key)) issues.push(`占位符“${key}”没有对应字段`);
    }
    if (template.replace(TOKEN, "").includes("{{") || template.replace(TOKEN, "").includes("}}")) issues.push("占位符格式不完整，请使用 {{字段标识}}");
    for (const field of fields) if (!used.has(field.key)) issues.push(`字段“${field.label}”尚未插入模板`);
    return [...new Set(issues)];
}

export function mergeWorkbenchTemplateValues(previousFields: WorkbenchTemplateField[], previousValues: WorkbenchTemplateValues, nextFields: WorkbenchTemplateField[]): WorkbenchTemplateValues {
    const result: WorkbenchTemplateValues = {};
    for (const field of nextFields) {
        if (field.type === "media") continue;
        const previous = previousFields.find((item) => item.key === field.key && item.type === field.type);
        const value = previous && Object.hasOwn(previousValues, field.key) ? previousValues[field.key] : field.defaultValue;
        if (value !== undefined && !workbenchTemplateFieldIssue({ ...field, required: false }, value)) {
            Object.defineProperty(result, field.key, { value: Array.isArray(value) ? [...value] : value, enumerable: true, configurable: true, writable: true });
        } else if (field.defaultValue !== undefined && !workbenchTemplateFieldIssue({ ...field, required: false }, field.defaultValue)) {
            Object.defineProperty(result, field.key, { value: Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue, enumerable: true, configurable: true, writable: true });
        }
    }
    return result;
}

export function compileWorkbenchTemplate({ template, fields, values, references = [] }: { template: string; fields: WorkbenchTemplateField[]; values: WorkbenchTemplateValues; references?: WorkbenchTemplateReference[] }) {
    if (!fields.length) return { prompt: template, issues: [] as string[], fieldIssues: {} as Record<string, string> };
    const issues = validateWorkbenchTemplateDefinition(template, fields);
    const fieldIssues: Record<string, string> = Object.create(null);
    const replacements: Record<string, string> = Object.create(null);
    const counts = { image: 0, video: 0, audio: 0 };
    const media = references.map((reference) => ({ ...reference, token: `@${reference.kind === "image" ? "图片" : reference.kind === "video" ? "视频" : "音频"}${++counts[reference.kind]}` }));
    for (const key of Object.keys(values)) if (!fields.some((field) => field.key === key && field.type !== "media")) issues.push(`模板不包含可填写字段“${key}”`);
    for (const field of fields) {
        const value: WorkbenchTemplateValue | undefined =
            field.type === "media" ? media.filter((reference) => reference.slotKey === field.slotKey).map((reference) => reference.token) : Object.hasOwn(values, field.key) ? values[field.key] : field.defaultValue;
        const issue = workbenchTemplateFieldIssue(field, value);
        if (issue) {
            fieldIssues[field.key] = issue;
            issues.push(issue);
        }
        let rendered = "";
        if (!isEmpty(value) && !issue) {
            if (typeof value === "boolean") rendered = value ? field.trueText || "是" : field.falseText || "否";
            else if (Array.isArray(value)) rendered = value.join("、");
            else rendered = String(value).trim();
        }
        replacements[field.key] = rendered ? `${field.prefix || ""}${rendered}${field.suffix || ""}` : "";
    }
    // Only replace tokens from the saved template; user text containing braces is never interpreted again.
    const prompt = template.replace(TOKEN, (_, key: string) => replacements[key] ?? "").trim();
    return { prompt, issues: [...new Set(issues)], fieldIssues };
}
