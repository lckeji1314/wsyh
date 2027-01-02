import type { CreativeRecord } from "@/services/api/creative-library";
import type { ProjectCharacterDetail } from "@/services/api/projects";
import { createClientUUID } from "@/lib/client-id";
import { personaRules } from "./prompt-rules";

export type DigitalHumanOutfit = {
    id: string;
    name: string;
    imageResourceId: string;
    clothing?: string;
    hairstyle?: string;
    posture?: string;
    frontResourceId?: string;
    sideResourceId?: string;
    backResourceId?: string;
    useAngles?: boolean;
};
export type VisualPreset = { model: string; ratio?: string; resolution?: string; seconds?: string };
export type PersonaData = {
    videoDefaults?: VisualPreset;
    imageDefaults?: VisualPreset;
    source: "original" | "authorized";
    consent: boolean;
    identityLocked?: boolean;
    voiceLocked?: boolean;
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
    normalized.identityLocked = data?.identityLocked === true;
    normalized.voiceLocked = data?.voiceLocked === true;
    normalized.lockBackground = data?.lockBackground !== false;
    const speed = Number(data?.speed);
    if (Number.isFinite(speed) && speed >= 0.5 && speed <= 2) normalized.speed = String(speed);
    normalized.outfits = Array.isArray(data?.outfits)
        ? data.outfits.flatMap((o) => {
              if (!o || typeof o.id !== "string" || typeof o.name !== "string" || typeof o.imageResourceId !== "string" || !o.imageResourceId) return [];
              const outfit: DigitalHumanOutfit = { id: o.id, name: o.name, imageResourceId: o.imageResourceId, useAngles: o.useAngles === true };
              for (const field of ["clothing", "hairstyle", "posture", "frontResourceId", "sideResourceId", "backResourceId"] as const) {
                  if (typeof o[field] === "string" && o[field].trim()) outfit[field] = o[field];
              }
              return [outfit];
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
        // 保留原来的独立造型，主形象的附加角度仍由本人勾选后才用于制作。
        const main = outfits[0];
        if (main) {
            for (const role of ["front", "side", "back"] as const) {
                const ref = representations.find((r) => r.mediaType === "image" && r.role === role && r.resourceId !== main.imageResourceId);
                if (ref) main[`${role}ResourceId`] = ref.resourceId;
            }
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

// 跨工作台的单图插入保留原合同。仅数字人生成在显式启用后附加同一造型的角度。
export function confirmedPersonaImages(person: DigitalHumanProfile): string[] {
    if (!person.imageResourceId) return [];
    const current = person.outfits.find((o) => o.imageResourceId === person.imageResourceId);
    if (!current?.useAngles) return [person.imageResourceId];
    const images = [person.imageResourceId, current.frontResourceId, current.sideResourceId, current.backResourceId];
    return [...new Set(images.filter((id): id is string => typeof id === "string" && !!id.trim()))];
}

export function digitalHumanPrompt(profile: DigitalHumanProfile, options: { useImage?: boolean; replaceScene?: boolean } = {}) {
    const image = !!profile.imageResourceId && options.useImage !== false;
    const outfit = profile.outfits.find((o) => o.imageResourceId === profile.imageResourceId);
    return [
        "角色「" + profile.name + "」" + (profile.identity ? "，" + profile.identity : ""),
        profile.appearance && "形象特征：" + profile.appearance,
        outfit && "本次造型：" + [outfit.name, outfit.clothing].filter(Boolean).join("，"),
        outfit?.hairstyle && "发型与发色：" + outfit.hairstyle,
        outfit?.posture && "起始姿态：" + outfit.posture,
        outfit && profile.identityLocked && "各镜头保持已确认的人物特征、服装、配饰与发型，动作衔接自然。",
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
    if (profile.identityLocked && !profile.imageResourceId) return "锁定的形象缺少主图，请解锁并重新选择造型";
    if (profile.voiceLocked && (!profile.voiceModel || !(profile.voiceId || profile.presetVoice))) return "锁定的声线不完整，请解锁并重新选择配音模型和音色";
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
