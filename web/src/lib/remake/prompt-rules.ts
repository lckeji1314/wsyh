import rules from "../../../../backend/internal/prompts/remake_rules.json";

type RuleKey = keyof typeof rules;

// 与后端 prompts.RemakeRules 同源，调用方只选择适用项，素材描述和模型参数不进规则库。
export function remakeRules(...keys: (RuleKey | false | undefined | "")[]) {
    const selected = keys.filter((key): key is RuleKey => !!key);
    return [...new Set(selected)].map((key) => rules[key]).join("\n");
}
