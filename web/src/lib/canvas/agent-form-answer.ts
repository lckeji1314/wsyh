export type CloudAgentFormAnswer = {
    type: "form_answer";
    questionId?: string;
    answers: Record<string, string | string[]>;
    displayAnswers?: Record<string, string | string[]>;
    fieldTitles?: Record<string, string>;
    skippedFields?: string[];
    useRecommendedDefaults?: boolean;
    additionalNotes?: string;
    /** 已写入画布的决策确认单节点 ID，Agent 后续以它为准。 */
    decisionNodeId?: string;
};

function formAnswerRecord(value: unknown): Record<string, string | string[]> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const entries: Record<string, string | string[]> = {};
    for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string" && item.trim()) entries[key] = item;
        if (Array.isArray(item)) {
            const values = item.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()));
            if (values.length) entries[key] = values;
        }
    }
    return Object.keys(entries).length ? entries : undefined;
}

export function parseCloudAgentFormAnswer(value: string): CloudAgentFormAnswer | undefined {
    try {
        const parsed: unknown = JSON.parse(value);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { type?: unknown }).type !== "form_answer") return undefined;
        const record = parsed as Record<string, unknown>;
        if (!record.answers || typeof record.answers !== "object" || Array.isArray(record.answers)) return undefined;
        const answers = formAnswerRecord(record.answers) || {};
        return {
            type: "form_answer",
            questionId: typeof record.questionId === "string" ? record.questionId : undefined,
            answers,
            displayAnswers: formAnswerRecord(record.displayAnswers),
            fieldTitles:
                record.fieldTitles && typeof record.fieldTitles === "object" && !Array.isArray(record.fieldTitles)
                    ? Object.fromEntries(Object.entries(record.fieldTitles).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
                    : undefined,
            skippedFields: Array.isArray(record.skippedFields) ? record.skippedFields.filter((item): item is string => typeof item === "string") : [],
            useRecommendedDefaults: record.useRecommendedDefaults === true,
            additionalNotes: typeof record.additionalNotes === "string" ? record.additionalNotes : undefined,
        };
    } catch {
        return undefined;
    }
}
