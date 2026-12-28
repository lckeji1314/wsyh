import rules from "../../../../backend/internal/prompts/persona_rules.json";

export function personaRules(...keys: (keyof typeof rules)[]) {
    return keys.map((key) => rules[key]).join("\n");
}
