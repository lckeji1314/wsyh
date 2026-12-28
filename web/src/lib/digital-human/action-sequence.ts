// 只拆有动作依据的语义单元。保留引号、括号内的完整内容，避免把台词、道具清单或修饰语当成动作。
const actions = [
    /起身|站[起稳定]|坐[下到回]|落座|蹲下|弯腰|俯身|迈[步出]|踏[入出]|进[入屋门]|出[门场]|离开|靠近|后退|前进|[走跑][向到过近开入出进上下远回动]|停[下住步顿]/,
    /转[身头向过动]|侧身|回[身头望]|抬头|低头|点头|摇头|[抬垂闭睁眨]眼|[看望][向着]|注视|对视|微笑|露出|皱眉|叹气|呼吸|说[道出]|[说喊答][：:]?$/u,
    /[伸抬举挥招拍]手|挥动|指[向着]|[抬举拿拾捡端]起|伸出|收回|放[下回]|[握抓]住|接过|递[给出]|松开|[推开关敲]门|[推拉打翻]开|[合关]上|关闭|翻到/,
    /起[跑跳舞]|[跳跃]起|落地|旋转|跳舞|鞠躬|敬礼|喝[水了茶]|喝一口|品尝|咬下/,
];
const dialogue = /[“「『‘"]|(?:说|喊|答|对白|台词|旁白)[道出]?[：:]/;
const shared = /^(?:全程|全片|始终|一直保持|不要|禁止|避免|不许|不需要)/;
const together = /^(?:同时|并且|并|一边|一面|边|伴随|保持|镜头|机位|摄影|画面|背景|光线|服装|道具)/;
const pairs = new Map(["“”", "‘’", "「」", "『』", "（）", "()", "《》", "【】", "[]", '""'].map((p) => [p[0], p[1]] as const));

function actionSteps(text: string) {
    const steps: string[] = [];
    const context: string[] = [];
    const close: string[] = [];
    let start = 0;
    let separator = "";
    let visible = "";
    function flush(end: number) {
        const part = text.slice(start, end).trim();
        if (!part) return;
        const cue = visible.trim();
        if (shared.test(cue)) context.push(part);
        else if (!together.test(cue) && !/^(?:不|没|别|未)/.test(cue) && actions.some((re) => re.test(cue))) steps.push(part);
        else if (steps.length) steps[steps.length - 1] += separator + part;
        else if (dialogue.test(part)) steps.push(part);
        else context.push(part);
        visible = "";
        separator = "";
    }
    // 时序连接词留在原句里。「再」出现在否定词后时不能切开。
    for (const m of text.matchAll(/紧接着|接下来|然后|接着|随后|之后|继而|最后|再|--?>|=>|./gs)) {
        const token = m[0];
        if (close.length && token === close[close.length - 1]) {
            close.pop();
            continue;
        }
        const closing = pairs.get(token);
        if (closing) close.push(closing);
        if (close.length) continue;
        const at = m.index!;
        const boundary = /^(?:[，。！？、；,;!?.\n→➜➝⟶]|--?>|=>)$/.test(token);
        const transition = /^(?:紧接着|接下来|然后|接着|随后|之后|继而|最后|再)$/.test(token) && !/[不别勿莫未]/.test(text[at - 1] ?? "");
        if (!boundary && !transition) {
            visible += token;
            continue;
        }
        if ((token === "," || token === ".") && /\d/.test(text[at - 1]) && /\d/.test(text[at + 1])) {
            visible += token;
            continue;
        }
        flush(at);
        start = boundary ? at + token.length : at;
        if (boundary) separator += token;
        else visible += token;
    }
    if (close.length) return;
    flush(text.length);
    if (steps.length < 2) return;
    return { steps, context: context.join("，") };
}

// 将较多的一侧顺序分组，按累计取用时长就近落在完整动作或片段的边界。每组至少一项。
function groups(items: number[], sizes: number[]) {
    const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
    const factor = sum(items) / sum(sizes);
    let cursor = 0,
        used = 0,
        target = 0;
    return sizes.map((size, i) => {
        const start = cursor;
        const limit = items.length - (sizes.length - i - 1);
        target += size * factor;
        do {
            used += items[cursor++];
        } while (cursor < limit && used + items[cursor] / 2 <= target);
        return { start, end: cursor };
    });
}

export function actionSequence(text: string, lengths: number[]) {
    if (lengths.length < 2 || !text) return;
    const sequence = actionSteps(text);
    if (!sequence) return;
    const { steps, context } = sequence;
    const weights = steps.map(() => 1);
    function stage(start: number, end: number, part = 0, count = 1) {
        const prior = steps[start - 1];
        const carry = prior && prior.length <= 32 && !dialogue.test(prior);
        // 同一动作横跨多个片段时，带引语的完整句子只交给首段，后面不再发送台词原文。
        const spoken = count > 1 && dialogue.test(steps[start]);
        return [
            context,
            !part && carry && "从「" + prior + "」完成后的站位和姿态开始，不重做。",
            spoken && part > 0 ? "保持刚才的视线与姿态，延续反应和动作，不复述台词。" : "本段只拍「" + steps.slice(start, end).join("，") + "」。",
            count > 1 && !spoken && (part === 0 ? "只做起势，留出后续过程。" : part === count - 1 ? "承接进行中的动作并完成收势。" : "从动作中途接续，顺势推进，不重新起势。"),
            end < steps.length && part === count - 1 && "结束在本段动作的落点，保留视线、重心与持物状态。",
        ]
            .filter(Boolean)
            .join("\n");
    }
    if (steps.length >= lengths.length) return groups(weights, lengths).map(({ start, end }) => stage(start, end));
    return groups(lengths, weights).flatMap(({ start, end }, i) => Array.from({ length: end - start }, (_, j) => stage(i, i + 1, j, end - start)));
}
