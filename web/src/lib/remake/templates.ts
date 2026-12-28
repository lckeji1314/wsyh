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

// 只从描述中摘录预定义术语。引语、屏幕文字、来源信息及不确定项不会成为模板指令。
function descriptions(parts: (string | undefined)[]) {
    return parts
        .filter(Boolean)
        .join("\n")
        .replace(/“[^”\n]*”|「[^」\n]*」|‘[^’\n]*’|"[^"\n]*"|\{\{[^{}\n]*\}\}/gu, "")
        .split(/[。！？；，,;\n]/u)
        .filter((part) => !/(?:避免|切勿|不要|不做|不含|不使用|禁止|不可|无需|不得|没有|并非|未观察|无法|不确定|未确认|疑似|可能是|待核实|水印|账号|文件名|画内文字|台词|旁白|字幕|广告语|品牌|链接|https?:|resource:|asset:|data:|blob:)/iu.test(part))
        .join("，");
}

function cues(text: string, pattern: RegExp) {
    return [...new Set(text.match(pattern) ?? [])].join("、");
}

// 区分色调、光源、曝光与后期。局部成像特征保留作用范围，换人时不把肤色或服装颜色当成滤镜。
const styleLayers = [
    ["风格", /手绘|插画|纪实|写实|电影感|胶片感|胶片(?!颗粒)|极简|复古|水彩|水墨|素描|动漫|卡通|像素风|赛博朋克|低多边形|定格动画|黏土|剪纸|扁平化|半色调网点|丝网印刷|版画|拼贴|油画笔触/g],
    ["取景", /大特写|局部特写|特写|微距|中近景|近景|中景|大全景|全景|远景|俯拍|仰拍|平视|过肩|低机位|高机位|侧拍|顶视|浅景深|深景深|长焦|广角|低角度|高角度|背景虚化/g],
    ["构图", /不对称构图|对称构图|中心构图|居中|三分法|对角线构图|框中框|前景遮挡|(?:一点|两点|三点)透视|(?:主体|画面)(?:偏左|偏右|靠左|靠右)|(?:左侧|右侧|顶部|底部|上方|下方|大面积)?留白|负空间|左文右图|左图右文|上图下文|上文下图|横排|竖排|分栏/g],
    ["光线", /(?:左前方|右前方|左后方|右后方|左上方|右上方|左侧|右侧|正面|背面|顶部)?(?:侧逆光|逆光|柔光|硬光|侧光|自然光|轮廓光|暖光|冷光|漫射光|体积光|主光|补光)|左侧光|右侧光|顶光|接触阴影|投影方向/g],
    ["色调", /冷色调|暖色调|中性色调|冷暖对比|低饱和|高饱和|高反差|低反差|光影对比|黑白|高调光|低调光|互补色|单色调/g],
    ["曝光", /(?:面部|皮肤|背景|全局|局部|主体)?(?:高曝光|低曝光|正常曝光|曝光偏高|曝光偏低|压高光|高光压缩|高光接近溢出|高光柔和|保留高光细节|暗部压低|暗部提亮|保留暗部细节|宽动态范围)/g],
    ["成像", /(?:面部|皮肤|边缘|背景|局部|全局|高光|暗部)?(?:微对比降低|微对比提高|降低微对比|提高微对比|低微对比|高微对比|柔化|锐化|柔焦光晕|柔焦)|五官清晰|胶片颗粒|数码噪点|扫描纹理|扫描线|慢门拖影|运动模糊|光晕|色差|漏光/g],
    ["材质表现", /漫反射|镜面反射|边缘透光|半透明|反射高光|细微纹理|织物纹理|拉丝纹理|哑光质感|磨砂质感|纸张纤维|玻璃折射/g],
] as const;
const camera = /固定机位|固定镜头|静止镜头|(?:缓慢|快速|平稳|向左|向右|向前|向后|水平|垂直)?(?:推镜|拉镜|推近|推进|拉远|跟拍|跟随|横移|平移|摇镜|环绕|升降|俯冲|变焦|移焦|转焦|上摇|下摇|俯仰|摇摄)|手持拍摄|手持镜头/g;
const pacing = /硬切|跳切|叠化|匹配剪辑|淡入|淡出|闪白|快切|一镜到底|慢动作|延时|定格|停顿|慢速|快速|缓慢|匀速|先快后慢|先慢后快/g;
const movement =
    /(?:左手|右手|双手|由左向右|由右向左|从左侧|从右侧|向左|向右|顺时针|逆时针)?(?:抬头|回头|转身|转动|抬手|伸手|迈步|跳跃|行走|奔跑|旋转|打开|闭合|拿起|放下|翻转|入画|出画|拆解|展示细节|按压|松开|抓握|托举|递出|接住|倾倒|回弹|落地|减速|停稳)/g;
const writing = /提问|反问|设问|悬念|冲突|反转|对比|痛点|铺垫|递进|排比|呼应|举例|总结|短句|长句|对话|第一人称|第三人称|口语化|分点|场景引入/g;

function visualCues(text: string) {
    return styleLayers.flatMap(([label, pattern]) => {
        const value = cues(text, pattern);
        return value ? [label + " · " + value] : [];
    });
}

export function templateSnapshot(draft: RemakeDraft): RemakeTemplate {
    const { plan } = draft;
    const isText = plan.kind === "text";
    const isVideo = plan.kind === "video";
    const globalText = descriptions([plan.style, plan.summary, plan.prompt, isText ? plan.hook : undefined, isText ? plan.copy : undefined]);
    const primary = isText ? "主题" : draft.replacements?.productResourceId || /商品|产品|包装|货品/.test(globalText) ? "商品" : draft.persona || /角色|人物|主角/.test(globalText) ? "角色" : "主体";
    const variable = "{{" + primary + "}}";
    // 多镜画面的光向、影调可能各不相同。只将明确的整体风格提到全片层。
    const layers = isText ? [] : visualCues(plan.shots.length > 1 ? descriptions([plan.style]) : globalText);
    const style = isText ? cues(globalText, writing) : layers.join("。");
    const prompt = isText ? "围绕" + variable + "撰写新文案" : "以" + variable + "为主体";
    const continuity = isVideo ? "保持" + variable + "的轮廓、比例和材质一致。连续动作沿用前镜的朝向、接触位置与收势，明确换场时按新场景处理。" : undefined;
    const shots = plan.shots.map((shot, index): RemakeShot => {
        const text = descriptions([shot.motion, shot.action, shot.light, shot.rhythm, shot.prompt, shot.firstPrompt, shot.lastPrompt, isText ? shot.copy : shot.scene]);
        const title = (isVideo ? "镜头 " : isText ? "段落 " : "画面 ") + (index + 1);
        const durationMs = isVideo ? Math.max(0, Math.round(shot.durationMs ?? shot.endMs - shot.startMs)) : 0;
        const structure = isText ? [cues(text, writing)] : visualCues(text).filter((entry) => !layers.includes(entry));
        if (isVideo) {
            const action = cues(text, movement);
            const motion = cues(text, camera);
            const rhythm = cues(text, pacing);
            if (action) structure.push("动作 · " + action);
            if (motion) structure.push("运镜 · " + motion);
            if (rhythm) structure.push("节奏 · " + rhythm);
        }
        return { id: "part-" + (index + 1), title, startMs: 0, endMs: 0, ...(durationMs ? { durationMs } : {}), prompt: [variable, ...structure].filter(Boolean).join("。") };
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
    if (
        /(?:https?:\/\/|file:\/\/|resource:|asset:|data:|blob:|(?:[a-z]:\\|\/(?:users|home)\/)|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|sk-[\w-]{12}|api[-_ ]?key|authorization:|[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|(?:￥|¥|\$)\s*\d|\d+(?:\.\d+)?\s*(?:元|折|积分)|库存\s*\d|到手价|限时抢购|1[3-9]\d{9})/i.test(
            text,
        )
    )
        return "请移除具体价格、库存、联系方式、链接、素材编号或密钥";
    return "";
}
