import type { RemakeDraft, RemakePlan, RemakeShot, RemakeTemplate } from "./types";

// 和工作台的占位符一致，每处只替换一次。字段值自身可能含有 $& 等替换符。
const slot = /\{\{([\p{L}_-][\p{L}\p{N}_-]{0,63})\}\}/gu;
const planWords = ["prompt", "summary", "style", "continuity", "hook", "copy"] as const;
const shotWords = ["title", "prompt", "motion", "action", "subject", "scene", "props", "light", "sound", "rhythm", "copy", "firstPrompt", "lastPrompt"] as const;

export function fillTemplatePlan(plan: RemakePlan, values: Record<string, string>): RemakePlan {
    const fill = (text: string) => text.replace(slot, (token, key: string) => (Object.hasOwn(values, key) && values[key].trim() ? values[key].trim() : token));
    const result = {
        ...plan,
        shots: plan.shots.map((shot) => {
            const row = { ...shot };
            for (const key of shotWords) if (typeof shot[key] === "string") row[key] = fill(shot[key]);
            return row;
        }),
    };
    for (const key of planWords) if (typeof plan[key] === "string") result[key] = fill(plan[key]);
    return result;
}

export function templateSlots(plan: RemakePlan) {
    const slots = new Set<string>();
    function collect(text?: string) {
        if (typeof text !== "string") return;
        for (const match of text.matchAll(slot)) slots.add(match[1]);
    }
    for (const key of planWords) collect(plan[key]);
    for (const shot of plan.shots) for (const key of shotWords) collect(shot[key]);
    return [...slots];
}

// 复用参考作品的拍摄方法。只摘录摄影、动作与结构术语，不继承原句、标题、人物、商品和资源。
function cues(text: string, pattern: RegExp) {
    const terms = text
        .split(/[。！？；，,\n]/)
        .filter((part) => !/(?:避免|切勿|不要|不做|不含|禁止|不可|无需|不得|未观察|无法确认)/.test(part))
        .flatMap((part) => part.match(pattern) ?? []);
    return [...new Set(terms)].join("、");
}
const framing = /大特写|特写|微距|近景|中近景|中景|大全景|全景|远景|俯拍|仰拍|平视|过肩|低机位|高机位|侧拍|顶视|对称构图|中心构图|居中|三分法|留白|浅景深|深景深|长焦|广角|低角度|高角度/g;
const lighting = /侧逆光|逆光|柔光|硬光|侧光|自然光|轮廓光|暖光|冷光|漫反射|冷色调|暖色调|低饱和|高饱和|高反差|低反差|黑白|高调光|低调光/g;
const camera = /固定机位|固定镜头|静止镜头|推镜|拉镜|推进|拉远|跟拍|跟随|横移|平移|摇镜|环绕|升降|俯冲|变焦|移焦|手持|俯仰|摇摄/g;
const pacing = /硬切|跳切|叠化|匹配剪辑|淡入|淡出|闪白|快切|一镜到底|慢动作|延时|定格|停顿|慢速|快速|缓慢|匀速/g;
const movement = /抬头|回头|转身|转动|抬手|伸手|迈步|跳跃|行走|奔跑|旋转|打开|闭合|拿起|放下|翻转|入画|出画|拆解|展示细节/g;
const styles = /手绘|插画|纪实|写实|电影感|胶片|极简|复古|水彩|水墨|素描|动漫|卡通|像素风|赛博朋克|低多边形|定格动画|黏土|剪纸|扁平化|光影对比/g;
const writing = /提问|反问|设问|悬念|冲突|反转|对比|痛点|铺垫|递进|排比|呼应|举例|总结|短句|长句|对话|第一人称|第三人称|口语化|分点|场景引入/g;

export function templateSnapshot(draft: RemakeDraft): RemakeTemplate {
    const { plan } = draft;
    const isText = plan.kind === "text";
    const isVideo = plan.kind === "video";
    const globalText = [plan.style, plan.summary, plan.prompt, plan.hook, plan.copy].join("\n");
    const primary = isText ? "主题" : draft.replacements?.productResourceId || /商品|产品|包装|货品/.test(globalText) ? "商品" : draft.persona || /角色|人物|主角/.test(globalText) ? "角色" : "主体";
    const variable = "{{" + primary + "}}";
    const style = isText ? cues(globalText, writing) : [cues(globalText, styles), cues(globalText, framing), cues(globalText, lighting)].filter(Boolean).join("，");
    const prompt = isText ? "围绕" + variable + "撰写新文案" : "以" + variable + "为主体";
    const continuity = isVideo ? "保持" + variable + "外观、运动方向与场景衔接一致" : undefined;
    const shots = plan.shots.map((shot, index): RemakeShot => {
        const text = [shot.motion, shot.action, shot.light, shot.rhythm, shot.prompt, shot.copy].join("\n");
        const title = (isVideo ? "镜头 " : isText ? "段落 " : "画面 ") + (index + 1);
        const durationMs = isVideo ? Math.max(0, Math.round(shot.durationMs ?? shot.endMs - shot.startMs)) : 0;
        const structure = isText ? [cues(text, writing)] : [cues(text, framing), cues(text, lighting), cues(text, styles), cues(text, movement), isVideo && cues(text, camera), isVideo && cues(text, pacing)];
        const row: RemakeShot = { id: "part-" + (index + 1), title, startMs: 0, endMs: 0, ...(durationMs ? { durationMs } : {}), prompt: [variable, ...structure].filter(Boolean).join("，") };
        return row;
    });
    return { kind: plan.kind, origin: "remake", slots: [primary], plan: { kind: plan.kind, summary: isVideo ? "分镜与节奏" : isText ? "文案结构" : "画面与构图", prompt, style, continuity, shots } };
}

export function isTemplate(value: RemakeTemplate | null | undefined): value is RemakeTemplate {
    if (!value || !["image", "video", "text"].includes(value.kind) || value.kind !== value.plan?.kind || !Array.isArray(value.slots) || !value.slots.every((v) => typeof v === "string")) return false;
    const plan = value.plan;
    const isString = (v: unknown) => typeof v === "string" || v === undefined;
    return (
        typeof plan.prompt === "string" &&
        typeof plan.summary === "string" &&
        planWords.every((key) => isString(plan[key])) &&
        Array.isArray(plan.shots) &&
        plan.shots.every(
            (shot) =>
                shot &&
                typeof shot.id === "string" &&
                typeof shot.title === "string" &&
                typeof shot.prompt === "string" &&
                shotWords.every((key) => isString(shot[key])) &&
                Number.isFinite(shot.startMs) &&
                Number.isFinite(shot.endMs) &&
                shot.startMs >= 0 &&
                shot.endMs >= shot.startMs &&
                (shot.durationMs === undefined || (Number.isFinite(shot.durationMs) && shot.durationMs >= 0)),
        )
    );
}

// 仅持久化通用模板字段，避免编辑时把临时加载到工作区的素材或配置写回。
export function reusableTemplate(template: RemakeTemplate): RemakeTemplate {
    const { kind, plan } = template;
    const shots = plan.shots.map((shot, index): RemakeShot => {
        const { title, prompt } = shot;
        const durationMs = kind === "video" ? (shot.durationMs ?? (shot.endMs - shot.startMs || undefined)) : undefined;
        const result: RemakeShot = { id: "part-" + (index + 1), title, startMs: 0, endMs: 0, durationMs, prompt: prompt.trim() };
        for (const field of ["motion", "action", "light", "rhythm"] as const) if (shot[field]) result[field] = shot[field];
        return result;
    });
    const body: RemakePlan = { kind, summary: plan.summary, prompt: plan.prompt.trim(), shots };
    if (plan.style) body.style = plan.style;
    if (plan.continuity) body.continuity = plan.continuity;
    return { kind, plan: body, slots: templateSlots(body), origin: template.origin === "commerce" ? "commerce" : "remake" };
}

export function templateIssue(name: string, template: RemakeTemplate) {
    if (!name.trim() || Array.from(name.trim()).length > 120) return "模板名称需填写 1 至 120 个字符";
    const { plan } = template;
    if (!plan.prompt.trim() || plan.shots.some((shot) => !shot.prompt.trim())) return "请填写总提示词和每一条分项提示词";
    const text = [name, ...planWords.map((key) => plan[key]), ...plan.shots.flatMap((shot) => shotWords.map((key) => shot[key]))].join("\n");
    if (/{{|}}/.test(text.replace(slot, ""))) return "变量请使用 {{字段名}}，只包含文字、数字、连字符或下划线，不能以数字开头";
    if (!template.slots.length) return "请至少保留一个可替换变量，例如 {{主体}}";
    if (/(?:https?:\/\/|resource:|asset:|data:|blob:|sk-[\w-]{12}|api[-_ ]?key|authorization:|[a-f0-9]{32}|(?:￥|¥|\$)\s*\d|\d+(?:\.\d+)?\s*(?:元|折|积分)|库存\s*\d|到手价|限时抢购|1[3-9]\d{9})/i.test(text))
        return "请移除具体价格、库存、联系方式、链接、素材编号或密钥";
    return "";
}
