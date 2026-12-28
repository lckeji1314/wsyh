import { digitalHumanPrompt, personaIssue, type DigitalHumanProfile } from "@/lib/digital-human/profile";
import { targetDuration } from "./shot-edit";
import type { RemakeDraft, RemakePlan, RemakeShot } from "./types";

export const adaptFields = {
    subject: "主体",
    product: "商品",
    scene: "场景",
    style: "风格",
    composition: "构图",
    copy: "文案",
} as const;
export type AdaptField = keyof typeof adaptFields;
export const imageFields = ["subject", "product", "scene", "style"] as const;
type ReferenceField = (typeof imageFields)[number];
export type AdaptOptions = {
    changes: Partial<Record<AdaptField, { from?: string; to?: string }>>;
    references: Partial<Record<ReferenceField, { resourceId: string; name: string }>>;
    persona?: DigitalHumanProfile;
    format: "original" | "four" | "nine" | "character";
    enhance: "none" | "cinematic" | "realism";
    seconds?: number;
    continuity: boolean;
    fixed: string;
    variable: string;
    forbidden: string;
};

export function initialAdaptOptions(draft: RemakeDraft): AdaptOptions {
    const references: AdaptOptions["references"] = {};
    for (const key of imageFields) {
        const resourceId = draft.replacements?.[`${key}ResourceId`];
        if (resourceId) references[key] = { resourceId, name: adaptFields[key] + "参考图" };
    }
    return { changes: {}, references, persona: draft.persona, format: "original", enhance: "none", continuity: false, fixed: "", variable: "", forbidden: "" };
}

export const shotLength = (shot: RemakeShot) => Math.max(0, Math.round(targetDuration(shot)));
export const planLength = (plan: RemakePlan) => plan.shots.reduce((sum, shot) => sum + shotLength(shot), 0);

// 只调整目标时长。按原镜头比例划分累计边界，消化舍入余量，保留原片取证时间。
function fitDuration(shots: RemakeShot[], total: number) {
    const lengths = shots.map(shotLength);
    const sum = lengths.reduce((a, b) => a + b, 0);
    let sourceEnd = 0;
    let targetEnd = 0;
    return shots.map((shot, i) => {
        sourceEnd += lengths[i] || (sum ? 0 : 1);
        const boundary = Math.round((total * sourceEnd) / (sum || shots.length));
        const next = Math.min(total - (shots.length - i - 1), Math.max(targetEnd + 1, boundary));
        const durationMs = next - targetEnd;
        targetEnd = next;
        return { ...shot, durationMs };
    });
}

const fields = Object.keys(adaptFields) as AdaptField[];
const shotFields = ["title", "prompt", "motion", "action", "subject", "scene", "props", "light", "sound", "copy", "rhythm", "firstPrompt", "lastPrompt"] as const;
const planFields = ["summary", "prompt", "copy", "continuity", "style", "hook"] as const;

function usable(text?: string) {
    const value = text?.trim();
    return !value || /^(无|none|未知|未提供|未识别)$/i.test(value) ? "" : value;
}

function fieldTarget(options: AdaptOptions, key: AdaptField) {
    return options.changes[key]?.to?.trim() || (key === "subject" && options.persona?.name) || (key !== "composition" && key !== "copy" && options.references[key] && `${adaptFields[key]}参考图中的${adaptFields[key]}`) || "";
}

export function changedField(draft: RemakeDraft, options: AdaptOptions, key: AdaptField) {
    const edit = options.changes[key];
    return !!(edit?.from?.trim() || edit?.to?.trim()) || fieldImageChanged(draft, options, key);
}

export function hasAdaptation(draft: RemakeDraft, options: AdaptOptions) {
    return fields.some((key) => changedField(draft, options, key)) || options.enhance !== "none" || options.format !== "original" || options.seconds !== undefined || options.continuity;
}

// 整体替换只借用结构化字段能定位的旧称谓。不给普通动作、方位或同场道具猜身份。
function sourceAliases(draft: RemakeDraft, o: AdaptOptions) {
    const aliases = new Map<string, string>();
    const oldCopy = new Set<string>();
    const whole = (key: "subject" | "product") => changedField(draft, o, key) && !o.changes[key]?.from?.trim() && fieldTarget(o, key);
    const subject = whole("subject");
    const product = whole("product");
    if (!subject && !product) return { aliases, oldCopy };
    const fixed = o.continuity ? o.fixed.trim() : "";
    const remember = (name: string, replacement: string) => {
        if (name.length < 2 || name.length > 48 || fixed.includes(name) || /^(?:主体|人物|主角|模特|商品|产品|道具|物体|角色|包装|画面|手部|双手|左手|右手)$/u.test(name)) return;
        if (!aliases.has(name)) aliases.set(name, replacement);
    };
    if (subject && draft.persona) remember(draft.persona.name, "主体");
    const firstName = (text: string) =>
        text
            .split(/[。；，、,;\n（(]|位于|站在|坐在|身穿|身着|正在|手持|手握|手中|拿起|看向|走向|走进|走出|抬手|转身|打开|伸手|放下|(?:从|向)(?:画面)?[左右前后]/u, 1)[0]
            .replace(/^(?:主体|人物|角色|商品|产品)[：:]\s*/u, "")
            .trim();
    const merchandise = /商品|产品|包装|瓶身|品牌|商标|[^招]牌/u;
    for (const shot of draft.original.shots) {
        const head = firstName(usable(shot.subject));
        const props = usable(shot.props);
        const item = firstName(props);
        if (product && (merchandise.test(head) || (head && head === item && head === props))) remember(head, "目标商品");
        else if (subject && !/(?:^在|前景|中景|背景|左侧|右侧|居中|镜头)/u.test(head)) remember(head, "主体");
        if (product) {
            if (merchandise.test(item)) remember(item, "目标商品");
            for (const value of [props, shot.subject, shot.prompt]) {
                for (const match of value?.matchAll(/(?:品牌|商标|标识|品名|型号)(?:为|是|[：:]|(?=[“「"]))\s*[“「"]?([^“”「」"，、；。,\n\s]{2,32})/gu) ?? []) remember(match[1], "目标商品标识");
            }
        }
    }
    // 参考商品的原宣传句不得借更名套给新商品。仅剔除与旧标识或售价直接相关的原句。
    if (product && !o.changes.copy?.from?.trim() && !/(?:文案|台词|字幕|原文)/u.test(fixed)) {
        const labels = [...aliases].filter(([, role]) => role.startsWith("目标商品")).map(([name]) => name);
        for (const copy of [draft.original.copy, ...draft.original.shots.map((shot) => shot.copy)]) {
            for (const line of copy?.split(/\r?\n/u) ?? []) {
                const text = usable(line);
                if (!text || text.length > 512 || fixed.includes(text)) continue;
                if (labels.some((name) => text.includes(name)) || /[¥￥$]\s*\d|\d+(?:\.\d+)?\s*(?:元|折)/u.test(text)) oldCopy.add(text);
            }
        }
    }
    return { aliases, oldCopy };
}

function matchTerms(pairs: Map<string, string>, explicit?: Map<string, string>) {
    if (!pairs.size) return (text: string) => text;
    const terms = Array.from(pairs.keys())
        .sort((a, b) => b.length - a.length)
        .map((term) => term.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"));
    const pattern = new RegExp(terms.join("|"), "g");
    return (text: string) =>
        text.replace(pattern, (match, index: number) => {
            if (explicit && !explicit.has(match)) {
                // 外文称谓不可截取更长单词中的一部分。
                if (/^\w/.test(match) && index && /\w/.test(text[index - 1])) return match;
                if (/\w$/.test(match) && /\w/.test(text[index + match.length] || "")) return match;
            }
            return pairs.get(match)!;
        });
}

// 一次匹配，避免 A→B 又被 B→C 改写。改过的场景、动作或文案只接受用户明确指定的精确替换。
function substitution(draft: RemakeDraft, options: AdaptOptions) {
    const { plan } = draft;
    const pairs = new Map<string, string>();
    const originals = [...planFields.map((k) => plan[k]), ...plan.shots.flatMap((shot) => shotFields.map((k) => shot[k]))];
    for (const key of fields) {
        if (!changedField(draft, options, key)) continue;
        const target = fieldTarget(options, key);
        const from = options.changes[key]?.from?.trim();
        if (!from && !target) continue;
        if (!target) throw new Error("请填入新的" + adaptFields[key] + "内容");
        if (from && !originals.some((text) => text?.includes(from))) throw new Error("方案中未找到「" + from + "」，请核对原文");
        if (from && pairs.has(from) && pairs.get(from) !== target) throw new Error("同一个词不能替换成两种内容，请核对「" + from + "」");
        if (from) pairs.set(from, target);
        pairs.set("{{" + adaptFields[key] + "}}", target);
    }
    const { aliases, oldCopy } = sourceAliases(draft, options);
    // 用户选定的短词可处于更长的自动称谓中，仍应优先按用户要求替换。
    for (const word of pairs.keys()) {
        for (const alias of aliases.keys()) if (alias.includes(word)) aliases.delete(alias);
        for (const line of oldCopy) if (line.includes(word)) oldCopy.delete(line);
    }
    const explicit = matchTerms(pairs);
    const inherited = aliases.size ? matchTerms(new Map([...aliases, ...pairs]), pairs) : explicit;
    const fixed = options.continuity ? options.fixed.trim() : "";
    const keepCopy = /文案|台词|字幕|原文/u.test(fixed);
    const scrub = new Map(aliases);
    for (const old of oldCopy) scrub.set(old, "只保留文字版位");
    const cleanPrompt = oldCopy.size ? matchTerms(new Map([...scrub, ...pairs]), pairs) : inherited;
    return (value: string, source: unknown, key: string) => {
        if (value !== source || (value && fixed.includes(value))) return explicit(value);
        if (key === "scene" || (key === "action" && /动作/u.test(fixed)) || (keepCopy && (key === "copy" || key === "sound"))) return explicit(value);
        if (aliases.has(value.trim()) && (key === "action" || key === "motion" || key === "rhythm" || key === "light")) return explicit(value);
        if (key === "copy" && oldCopy.size)
            return inherited(
                value
                    .split(/\r?\n/)
                    .filter((line) => !oldCopy.has(line.trim()))
                    .join("\n"),
            );
        if (key === "sound" && oldCopy.size)
            return inherited(
                value
                    .split("；")
                    .filter((line) => !oldCopy.has(line.replace(/^(?:台词|旁白) · /u, "").trim()))
                    .join("；"),
            );
        return /^(?:prompt|firstPrompt|lastPrompt|summary|hook)$/u.test(key) ? cleanPrompt(value) : inherited(value);
    };
}

function editFields<T extends object>(row: T, original: T | undefined, keys: readonly (keyof T)[], replace: ReturnType<typeof substitution>): T {
    const next = { ...row };
    for (const key of keys) {
        const value = row[key];
        if (typeof value === "string") next[key] = replace(value, original?.[key], String(key)) as T[keyof T];
    }
    return next;
}

function directive(text: string, label: string, body: string) {
    const tag = "【" + label + "】";
    const lines = text.split("\n").filter((line) => !line.startsWith(tag));
    if (body) lines.push(tag + body.replace(/\s*\n\s*/g, " "));
    return lines.join("\n").trim();
}

function continuityText(o: AdaptOptions, video: boolean) {
    return [
        "固定元素为" + (o.fixed.trim() || "主体轮廓、服装、道具比例与空间方位"),
        "允许变化的部分为" + (o.variable.trim() || "已指定的动作、视角和景别"),
        "禁止" + (o.forbidden.trim() || "无故换装、道具变形、位置跳变或左右翻转"),
        video && "连续动作从前镜收势接起，保持视线、出入画方向、持物手和道具开合状态。明确换场时按新场景处理",
    ]
        .filter(Boolean)
        .join("。");
}

function visualText(o: AdaptOptions, video: boolean) {
    if (o.enhance === "cinematic") return ["沿用指定构图、留白与透视，按主光方向统一投影和轮廓光。用亮暗层次分离前后景，保留高光和暗部的材质细节", video && "焦点随主体移动，起落幅服从动作节拍，保留指定对白和环境声"].filter(Boolean).join("。");
    if (o.enhance === "realism")
        return ["分清物体本色、受光与曝光。高光宽度随表面粗糙度变化，接触处有投影和遮挡。保留局部纹理，柔化不抹掉关键轮廓", video && "按重心转移表现起势与收势，接触后再受力。硬物保持形状，柔性材质随受力变形、卸力回弹"].filter(Boolean).join("。");
    return "";
}

function fieldImageChanged(draft: RemakeDraft, o: AdaptOptions, key: AdaptField) {
    return (key === "subject" && o.persona !== draft.persona) || (key !== "composition" && key !== "copy" && o.references[key]?.resourceId !== draft.replacements?.[`${key}ResourceId`]);
}

function enhancePrompt(prompt: string, draft: RemakeDraft, o: AdaptOptions, copy?: string) {
    const video = draft.plan.kind === "video" && o.format === "original";
    for (const key of fields) {
        if (key === "copy" || !changedField(draft, o, key)) continue;
        if (o.changes[key]?.from?.trim() && !fieldImageChanged(draft, o, key)) continue;
        const target = fieldTarget(o, key);
        const constraint = {
            subject: "。沿用原来占幅和动作，外形以新主体为准，不混入旧身份",
            product: "。只使用本次商品的外观、包装与已核实信息，不沿用案例品牌、价格和功效",
            style: "。只迁移配色、受光与成像质感，保留主体身份和固有材质",
            scene: "。按新空间的透视、光向和遮挡关系放置主体",
            composition: "",
        }[key];
        prompt = directive(prompt, "改编" + adaptFields[key], target ? "以此设定为准，" + target + constraint : "");
    }
    if (copy) prompt = directive(prompt, "改编文案", copy);
    if (o.enhance !== "none") prompt = directive(prompt, "创意增强", visualText(o, video));
    if (o.continuity) prompt = directive(prompt, "连续性", continuityText(o, video));
    return prompt;
}

const viewpoints = ["全景交代空间", "中景突出主体", "近景呈现表面细节", "回到完整构图", "从另一侧观察主体", "局部特写表现材质", "低机位展现轮廓", "俯看空间关系", "全景收束"];
function sheetPlan(plan: RemakePlan, o: AdaptOptions): RemakePlan {
    const identity = fieldTarget(o, "subject") || usable(plan.shots[0]?.subject);
    if (o.format === "character") {
        if (!identity) throw new Error("请先指定角色描述、主体参考图或数字人");
        const prompt = [
            "角色三视图，单张横排三栏。从左到右依次为正面、标准侧面、背面，各栏完整展示同一角色的全身轮廓。",
            "角色设定为" + identity,
            o.changes.product?.to && "固定道具为" + o.changes.product.to,
            o.enhance !== "none" && "【创意增强】" + visualText(o, false),
            o.continuity && "【连续性】" + continuityText(o, false),
            plan.style && "画面风格为" + plan.style,
            "头顶与脚底对齐，站姿自然，统一比例、服装、发型、道具、光源与底色。不要添加文字、边栏或额外角色。",
        ]
            .filter(Boolean)
            .join("\n");
        return { kind: "image", summary: "角色三视图 · " + identity, style: plan.style, shots: [], prompt };
    }
    const count = o.format === "four" ? 4 : 9;
    const side = count === 4 ? 2 : 3;
    const frames = Array.from({ length: count }, (_, i) => {
        const shot = plan.shots[Math.round((i * (plan.shots.length - 1)) / (count - 1))];
        const view = plan.shots.length >= count ? "" : viewpoints[i] + "，";
        const content = shot && ([shot.subject, shot.scene, shot.action, shot.motion, shot.light].map(usable).filter(Boolean).join("，") || shot.prompt.split("\n")[0] || shot.title);
        return `第${i + 1}格 · ${view}${content || "沿用全局设定"}`;
    });
    return {
        kind: "image",
        summary: `${count} 格分镜图`,
        style: plan.style,
        continuity: plan.continuity,
        shots: [],
        prompt: [`绘制一张 ${side}×${side} 的${count}格分镜图。从左到右、从上到下阅读，各格等大、边界清楚，内容不跨格，不绘制序号。`, "所有格子保持主体外观、服装、道具和场景方位一致，以画面呈现动作，不增加剧情。", plan.prompt, ...frames]
            .filter(Boolean)
            .join("\n"),
    };
}

export function adaptDraft(draft: RemakeDraft, o: AdaptOptions): RemakeDraft {
    if (o.persona) {
        if (!Array.isArray(o.persona.outfits)) throw new Error("数字人档案缺少造型列表，请重新选择");
        const issue = personaIssue(o.persona);
        if (issue) throw new Error(issue);
        if (o.references.subject) throw new Error("数字人与主体图只能保留一个，以免形象冲突");
    }
    if (o.format === "character" && (o.references.scene || o.changes.scene?.to?.trim() || o.changes.copy?.to?.trim() || o.changes.composition?.to?.trim())) throw new Error("三视图使用统一底色和三栏构图，请先移除额外场景、构图与文案要求");
    const replace = substitution(draft, o);
    let plan = editFields(draft.plan, draft.original, planFields, replace);
    const copy = o.changes.copy?.from?.trim() ? undefined : o.changes.copy?.to?.trim();
    const lines = copy?.split(/\r?\n/).map((line) => line.trim());
    const byShot = plan.kind === "video" && plan.shots.length > 1 && o.format === "original";
    if (copy && byShot && (lines?.length !== plan.shots.length || lines.some((line) => !line))) throw new Error(`请按镜头顺序填写 ${plan.shots.length} 行文案，无台词的镜头写“无”；也可填写原词，仅替换对应文字`);
    if (copy) {
        const previous = usable(plan.copy);
        const sentences = new Map<string, string>();
        if (previous) sentences.set(previous, copy);
        for (const [index, shot] of plan.shots.entries()) {
            const prior = usable(shot.copy);
            if (prior.length < 2 || prior.length > 512 || prior === previous) continue;
            const line = byShot ? lines![index] : copy;
            sentences.set(prior, sentences.has(prior) && sentences.get(prior) !== line ? "按本镜文案" : line);
        }
        plan.prompt = matchTerms(sentences)(plan.prompt);
        plan.copy = copy;
    }
    plan.prompt = enhancePrompt(plan.prompt, draft, o, copy);
    if (o.changes.style?.to?.trim() && !o.changes.style?.from?.trim()) plan.style = o.changes.style.to.trim();
    if (o.continuity) plan.continuity = continuityText(o, plan.kind === "video" && o.format === "original");
    const before = initialAdaptOptions(draft);
    const originalShots = new Map(draft.original.shots.map((shot) => [shot.id, shot]));
    plan.shots = plan.shots.map((shot, i) => {
        const next = editFields(shot, originalShots.get(shot.id), shotFields, replace);
        const line = byShot ? lines?.[i] : copy;
        const previous = usable(next.copy);
        if (line) {
            if (previous) {
                next.prompt = next.prompt.replaceAll(previous, () => line);
                if (next.firstPrompt) next.firstPrompt = next.firstPrompt.replaceAll(previous, () => line);
                if (next.lastPrompt) next.lastPrompt = next.lastPrompt.replaceAll(previous, () => line);
                if (next.sound) next.sound = next.sound.replaceAll(previous, () => line);
            }
            next.copy = line;
        }
        for (const key of ["subject", "scene"] as const) {
            if (!changedField(draft, o, key) || o.changes[key]?.from?.trim()) continue;
            const target = fieldTarget(o, key);
            if (target) next[key] = target;
            else if (next[key] === fieldTarget(before, key)) {
                // 移除参考图或档案时一并移除自动填写的引用文案，保留手工编辑。
                next[key] = originalShots.get(shot.id)?.[key];
            }
        }
        next.prompt = enhancePrompt(next.prompt, draft, o, line);
        if (next.firstPrompt) next.firstPrompt = enhancePrompt(next.firstPrompt, draft, o);
        if (next.lastPrompt) next.lastPrompt = enhancePrompt(next.lastPrompt, draft, o);
        return next;
    });
    if (o.format !== "original") plan = sheetPlan(plan, o);
    if (plan.kind === "video" && o.seconds !== undefined) {
        const total = Math.round(o.seconds * 1000);
        if (!Number.isSafeInteger(total) || total < Math.max(1, plan.shots.length)) throw new Error("目标时长不足，请增加秒数");
        plan.shots = fitDuration(plan.shots, total);
        plan.prompt = directive(plan.prompt, "目标时长", total / 1000 + " 秒，保持原有镜头顺序与节奏比例");
    }
    const replacements: RemakeDraft["replacements"] = {};
    for (const key of imageFields) {
        const id = o.references[key]?.resourceId;
        if (id) replacements[`${key}ResourceId`] = id;
    }
    let persona = o.persona;
    if (persona && o.format === "character") persona = { ...persona, lockBackground: false, background: "", performance: "", camera: "" };
    else if (persona && fieldTarget(o, "scene")) persona = { ...persona, lockBackground: false, background: "" };
    return { ...draft, plan, persona, replacements: Object.keys(replacements).length ? replacements : undefined };
}

export function previewPrompt(draft: RemakeDraft, seedance: boolean, shotId?: string) {
    const { plan, persona, replacements: refs } = draft;
    const references = new Map<string, string[]>();
    function add(id: string | undefined, role: string) {
        if (id) references.set(id, [...(references.get(id) || []), role]);
    }
    add(persona?.imageResourceId, "数字人身份和造型");
    for (const key of imageFields) add(refs?.[`${key}ResourceId`], adaptFields[key]);
    const indexed = seedance && plan.kind === "video";
    const materials = Array.from(references.values()).map((labels, i) => (indexed ? "@图片" : "图片") + (i + 1) + " 仅参考" + labels.join("、"));
    const selected = plan.shots.find((s) => s.id === shotId);
    let end = 0;
    const timeline =
        indexed && !selected
            ? plan.shots.map((shot, i) => {
                  const start = end;
                  const len = shotLength(shot);
                  end += len;
                  const timing = len ? `${start / 1000}–${end / 1000} 秒` : "时长待定";
                  const context = [shot.subject, shot.scene, shot.props, shot.action, shot.motion, shot.light].map(usable).filter(Boolean).join("，");
                  return [`镜头 ${i + 1} · ${timing}`, shot.prompt, context, shot.copy && "台词或字幕 · " + shot.copy, shot.sound && "声音 · " + shot.sound, shot.rhythm && "节奏与转场 · " + shot.rhythm].filter(Boolean).join("\n");
              })
            : [];
    return [...materials, persona && Array.isArray(persona.outfits) && digitalHumanPrompt(persona), selected?.prompt ?? plan.prompt, ...timeline].filter(Boolean).join("\n");
}
