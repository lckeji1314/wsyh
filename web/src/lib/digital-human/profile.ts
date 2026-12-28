import type { CreativeRecord } from "@/services/api/creative-library";
import type { ProjectCharacterDetail } from "@/services/api/projects";
import { createClientUUID } from "@/lib/client-id";
import { personaRules } from "./prompt-rules";

export type DigitalHumanOutfit = { id: string; name: string; imageResourceId: string; clothing?: string };
export type VisualPreset = { model: string; ratio?: string; resolution?: string; seconds?: string };
export type PersonaData = {
    videoDefaults?: VisualPreset;
    imageDefaults?: VisualPreset;
    source: "original" | "authorized";
    consent: boolean;
    characterId?: string;
    characterVersionId?: string;
    imageResourceId?: string;
    motionResourceId?: string;
    outfits: DigitalHumanOutfit[];
    identity: string;
    appearance: string;
    performance: string;
    background: string;
    lockBackground: boolean;
    voiceModel?: string;
    voiceId?: string;
    presetVoice?: string;
    sampleResourceId?: string;
    voiceInstructions: string;
    speed: string;
    camera: string;
    language?: string;
};
export type DigitalHumanProfile = PersonaData & { id: string; version: number; name: string };

export function emptyPersona(): PersonaData {
    return { source: "original", consent: false, outfits: [], identity: "", appearance: "", performance: "", background: "", lockBackground: true, voiceInstructions: "", speed: "1", camera: "" };
}

export function personaFromRecord(record: CreativeRecord<PersonaData>): DigitalHumanProfile {
    const data = record.data;
    const normalized = emptyPersona();
    for (const key of [
        "identity",
        "appearance",
        "performance",
        "background",
        "voiceInstructions",
        "camera",
        "language",
        "characterId",
        "characterVersionId",
        "imageResourceId",
        "motionResourceId",
        "sampleResourceId",
        "voiceId",
        "voiceModel",
        "presetVoice",
    ] as const) {
        const value = data?.[key];
        if (typeof value === "string") normalized[key] = value;
    }
    for (const key of ["videoDefaults", "imageDefaults"] as const) {
        const preset = data?.[key];
        if (!preset || typeof preset.model !== "string" || !preset.model) continue;
        const visual: VisualPreset = { model: preset.model };
        for (const field of ["ratio", "resolution", "seconds"] as const) if (typeof preset[field] === "string") visual[field] = preset[field];
        normalized[key] = visual;
    }
    normalized.source = data?.source === "original" ? "original" : "authorized";
    normalized.consent = data?.consent === true;
    normalized.lockBackground = data?.lockBackground !== false;
    const speed = Number(data?.speed);
    if (Number.isFinite(speed) && speed >= 0.5 && speed <= 2) normalized.speed = String(speed);
    normalized.outfits = Array.isArray(data?.outfits)
        ? data.outfits.flatMap((o) => {
              if (!o || typeof o.id !== "string" || typeof o.name !== "string" || typeof o.imageResourceId !== "string" || !o.imageResourceId) return [];
              return [{ id: o.id, name: o.name, imageResourceId: o.imageResourceId, clothing: typeof o.clothing === "string" ? o.clothing : undefined }];
          })
        : [];
    return { ...normalized, id: record.id, version: record.version, name: record.name };
}

export function fromCharacter({ asset, character }: ProjectCharacterDetail): PersonaData {
    const { voice } = character;
    const representations = Array.isArray(character.representations) ? character.representations : [];
    const definition = character.definition ?? {};
    const describe = (...fields: string[]) =>
        fields
            .map((k) => definition[k])
            .filter((v) => typeof v === "string" && v.trim())
            .join("，");
    const covers = Array.isArray(definition.outfits) ? definition.outfits : [];
    const outfits: DigitalHumanOutfit[] = [];
    for (const item of covers) {
        if (!item || typeof item.resourceId !== "string" || !representations.some((r) => r.resourceId === item.resourceId)) continue;
        outfits.push({ id: createClientUUID(), name: String(item.name || "角色造型"), imageResourceId: item.resourceId, clothing: typeof item.clothing === "string" ? item.clothing : undefined });
    }
    if (!outfits.length) {
        for (const item of representations) {
            if (item.mediaType !== "image" || outfits.some((o) => o.imageResourceId === item.resourceId)) continue;
            const label: Record<string, string> = { primary: "主形象", front: "正面", side: "侧面", back: "背面", turnaround_sheet: "三视图", expression_sheet: "表情图" };
            outfits.push({ id: createClientUUID(), name: label[item.role] || "角色造型", imageResourceId: item.resourceId });
        }
    }
    return {
        ...emptyPersona(),
        characterId: asset.id,
        characterVersionId: character.versionId,
        imageResourceId: outfits[0]?.imageResourceId,
        outfits,
        identity: describe("role", "personality"),
        appearance: describe("appearance", "physique", "clothing", "props", "consistencyPrompt"),
        sampleResourceId: voice?.profile?.sampleResourceId,
        language: voice?.profile?.language || describe("voiceLanguage"),
        voiceInstructions: [describe("voiceAge", "voiceTimbre"), voice?.instructions].filter(Boolean).join("，"),
    };
}

export function digitalHumanPrompt(profile: DigitalHumanProfile, options: { useImage?: boolean; replaceScene?: boolean } = {}) {
    const image = !!profile.imageResourceId && options.useImage !== false;
    const outfit = profile.outfits.find((o) => o.imageResourceId === profile.imageResourceId);
    return [
        "角色「" + profile.name + "」" + (profile.identity ? "，" + profile.identity : ""),
        profile.appearance && "形象特征：" + profile.appearance,
        outfit && "本次造型：" + [outfit.name, outfit.clothing].filter(Boolean).join("，"),
        image && personaRules("identity"),
        image && !options.replaceScene && profile.lockBackground !== false && personaRules("background"),
        !options.replaceScene && profile.lockBackground === false && profile.background && "场景：" + profile.background,
        profile.performance && "动作与表演：" + profile.performance,
        profile.camera && "摄影：" + profile.camera,
    ]
        .filter(Boolean)
        .join("\n");
}

export function digitalHumanReferences(profile: DigitalHumanProfile) {
    return { imageResourceId: profile.imageResourceId, sampleResourceId: profile.sampleResourceId, motionResourceId: profile.motionResourceId };
}

export function personaIssue(profile: DigitalHumanProfile, requireImage = false) {
    if (!profile.name.trim()) return "请为数字人命名";
    if ((profile.source === "authorized" || profile.sampleResourceId || profile.voiceId || profile.motionResourceId) && !profile.consent) return "请先确认肖像或声音的使用授权";
    if (profile.voiceId && !/^(?:profile:)?[\w.-]{1,160}$/.test(profile.voiceId)) return "音色 ID 仅支持字母、数字、点、横线和下划线";
    if (profile.outfits.some((o) => !o.name.trim())) return "请为每个造型命名";
    if (requireImage && !profile.imageResourceId) return "请先选择已保存形象的数字人";
    if (profile.imageResourceId && !profile.outfits.some((o) => o.imageResourceId === profile.imageResourceId)) return "当前造型缺失，请重新选择";
    return "";
}

// 段落边界由作者保留。口播优先按标点切，避免拆开一个短句中的数字或单位。
export function splitSpokenText(input: string, maxChars = 50) {
    if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error("无效分段长度");
    const result: string[] = [];
    for (const line of input
        .split(/\r?\n/)
        .map((v) => v.trim())
        .filter(Boolean)) {
        let chunk = "";
        for (const sentence of line.match(/[^。！？!?；;，,]+[。！？!?；;，,]*|[。！？!?；;，,]+/gu) || [line]) {
            if (chunk && Array.from(chunk + sentence).length > maxChars) {
                result.push(chunk.trim());
                chunk = "";
            }
            const rest = Array.from(sentence);
            while (rest.length > maxChars) result.push(rest.splice(0, maxChars).join("").trim());
            chunk += rest.join("");
            if (Array.from(chunk).length >= 20 && /[。！？!?；;]$/u.test(chunk)) {
                result.push(chunk.trim());
                chunk = "";
            }
        }
        if (chunk.trim()) result.push(chunk.trim());
    }
    return result.filter(Boolean);
}
