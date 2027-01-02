import type { DigitalHumanProfile } from "./profile";

type Scene = {
    lines: string[];
    person: DigitalHumanProfile;
    rows?: { person: DigitalHumanProfile; productResourceId?: string }[];
    hasRecording: boolean;
    useMotion: boolean;
};

type Suggestion = { target: "roles" | "act" | "speak" | "silent" | "image" | "audio" | "drive"; reason: string };

export function dialogueLine(text: string) {
    const match = /^([^：:]+)[：:](.+)$/u.exec(text);
    if (match?.[1].trim() && match[2].trim()) return { name: match[1].trim(), text: match[2].trim() };
}

// 只判断用途。当前渠道是否接收这些素材由导演台按真实模型能力复核。
export function recommendProduction({ lines, person, rows, hasRecording, useMotion }: Scene): Suggestion | undefined {
    if (!lines.length) {
        if (hasRecording) return { target: "drive", reason: "已有配音，可按声音节奏安排镜头" };
        if (!person.imageResourceId && (person.name.trim() || person.appearance?.trim())) return { target: "image", reason: "还没有造型图，可以先制作定妆照" };
        if (person.sampleResourceId) return { target: "drive", reason: "档案有声音样本，可试听后选作配音" };
        return;
    }
    if (!rows && lines.length > 1) {
        const speakers = lines.map((line) => dialogueLine(line)?.name);
        if (speakers.every((name) => name && name.length <= 24 && !/^\d+$/.test(name)) && new Set(speakers).size > 1) return { target: "roles", reason: "检测到多组「姓名＋台词」，可按档案名编排" };
    }
    const script = lines.join("\n");
    if (!rows && /无对白|无台词|不说话|全程静默|保持沉默|默片|只做动作/u.test(script)) return { target: "silent", reason: "文稿指定无对白，可集中表现动作和神态" };
    if (!rows && !useMotion && /定妆照|形象照|角色三视图|人物三视图|造型设计|换装照/u.test(script)) return { target: "image", reason: "文稿描述人物造型，可先生成参考图" };
    if (!rows && /^(?:请|需要|制作|生成|试读|录制|这是)?(?:一段)?(?:旁白|配音|朗读|画外音)/u.test(script)) return { target: "audio", reason: "文稿以声音为主，可先分句试听" };
    const performing = useMotion || /镜头|特写|转身|走向|推近|拉远|运镜|俯拍|仰拍|转场|场景切换/u.test(script);
    const spoken = /口播|旁白|朗读|大家好|各位好|欢迎|今天(?:我们?)?(?:给|来|要)|为您介绍|给大家|一起看/u.test(script);
    if (performing && !spoken) return { target: "act", reason: useMotion ? "已选动作参考，可分镜安排表演" : "文稿包含镜头或动作调度，适合分镜表演" };
    if (rows?.some((row) => row.productResourceId)) return { target: "speak", reason: "已关联商品图，可逐镜讲解对应商品" };
    if (rows && new Set(rows.map((row) => row.person.id || row.person.name)).size > 1) return { target: "audio", reason: "已分配多个角色，可按各自声线先配音" };
    if (lines.some((line) => line.length > 50 && Array.from(line).length > 50)) return { target: "audio", reason: "单段文稿较长，先试听更容易安排镜头时长" };
    if (person.voiceLocked || person.voiceId || person.presetVoice) return { target: "audio", reason: "已绑定声线，先配音可沿用选定音色" };
    if (spoken || person.imageResourceId) return { target: "speak", reason: spoken ? "文稿适合直接口播，可每行拍一段" : "已有造型和文稿，可按台词分镜" };
}
