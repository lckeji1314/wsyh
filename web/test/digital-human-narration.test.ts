import { describe, expect, test } from "bun:test";
import { checkedNarrationCues, estimateNarrationCues, groupNarrationCues, importNarrationCaptions, narrationCutWords, narrationSrt, parseNarrationCues } from "@/lib/digital-human/narration-cues";
import { checkNarrationCuts, narrationUseMs, planNarration, type NarrationAnalysis, type NarrationCut } from "@/lib/digital-human/narration-plan";
import { confirmedPersonaImages, digitalHumanReferences, emptyPersona, personaFromRecord, personaIssue } from "@/lib/digital-human/profile";

const rate = 44100;
const tiers = [5, 10, 15, 30];

// 与分析接口一致，每 20 ms 一格。默认无停顿，测试中单独指定已知的静音和发言边界。
function track(seconds: number, delta = 0, sampleRate = rate): NarrationAnalysis {
    const totalSamples = seconds * sampleRate + delta;
    return { resourceId: "voice", fingerprint: "v1", sampleRate, totalSamples, peaks: Array(Math.ceil((totalSamples * 50) / sampleRate)).fill(0.4), pauses: [], silent: false };
}

function checkClock(audio: NarrationAnalysis, cuts: NarrationCut[], options: number[], audioLimit: number) {
    let cursor = 0;
    let kept = 0;
    for (const cut of cuts) {
        const samples = cut.endSample - cut.startSample;
        expect(cut.startSample).toBe(cursor);
        expect(samples).toBeGreaterThanOrEqual(cuts.length > 1 ? audio.sampleRate : 1);
        expect(samples).toBeLessThanOrEqual(audioLimit * audio.sampleRate);
        expect(cut.seconds).toBe(Math.min(...options.filter((s) => s * audio.sampleRate >= samples)));
        cursor = cut.endSample;
        kept += narrationUseMs(cut, audio.sampleRate);
        expect(kept).toBe(Math.ceil((cursor * 1000) / audio.sampleRate));
    }
    expect(cursor).toBe(audio.totalSamples);
}

describe("数字人配音采样时钟", () => {
    for (const seconds of [5, 15, 30, 60, 180, 300]) {
        test(`${seconds} 秒及前后一个样本不丢尾音、不重复取样`, () => {
            for (const delta of [-1, 0, 1]) {
                const audio = track(seconds, delta);
                if (audio.totalSamples > 300 * rate) {
                    expect(() => planNarration(audio, tiers)).toThrow();
                    continue;
                }
                for (const limit of [15, 30]) {
                    const cuts = planNarration(audio, tiers, limit);
                    checkClock(audio, cuts, tiers, limit);
                    expect(cuts).toHaveLength(Math.ceil(audio.totalSamples / (rate * limit)));
                    expect(cuts.slice(0, -1).every((c) => c.reviewRequired)).toBe(true);
                }
            }
        });
    }

    test("参考音频限制与视频最大档位分别生效，极短尾段向前借时长", () => {
        for (const hz of [8000, 16000, 22050, 44100, 48000, 96000]) {
            const audio = track(15, 1, hz);
            const limited = planNarration(audio, tiers, 15);
            expect(limited).toHaveLength(2);
            checkClock(audio, limited, tiers, 15);
            expect(planNarration(audio, [15], 30)).toHaveLength(2);
            expect(planNarration(audio, tiers, 30).map((cut) => cut.seconds)).toEqual([30]);
        }
    });

    test("已知停顿优先，重叠发言期间不以第一个说话人的句尾切断第二人", () => {
        const audio = track(18);
        audio.pauses = [{ startSample: 8 * rate, endSample: 9 * rate }];
        const [first] = planNarration(audio, tiers, 10);
        expect(first.endSample).toBeGreaterThan(8 * rate);
        expect(first.endSample).toBeLessThan(9 * rate);
        expect(first.reviewRequired).toBe(false);
        const [overlap] = planNarration(
            audio,
            tiers,
            10,
            [],
            [
                { text: "第一位。", startSample: 0, endSample: 8 * rate },
                { text: "第二位！", startSample: 7 * rate, endSample: 9 * rate },
            ],
        );
        expect(overlap.endSample).toBeGreaterThanOrEqual(9 * rate);
        expect(overlap.endSample).toBeLessThanOrEqual(Math.round(9.12 * rate));
        expect(overlap.reviewRequired).toBe(false);
    });

    test("非整秒锁点在换模型和重拆后保留，合并仍按真实档位校验", () => {
        const audio = track(29, 3);
        const locked = 8 * rate + 1;
        const before = planNarration(audio, tiers, 15, [locked]);
        const after = planNarration(audio, [11, 5, 7], 9.5, [locked]);
        for (const cuts of [before, after]) expect(cuts.some((c) => c.endSample === locked)).toBe(true);
        checkClock(audio, after, [5, 7, 11], 9.5);
        const merged = [0, locked, audio.totalSamples];
        expect(() => checkNarrationCuts(audio, tiers, 15, merged)).toThrow();
        checkClock(audio, checkNarrationCuts(audio, tiers, 30, merged), tiers, 30);
        expect(planNarration(audio, tiers, 30)).toHaveLength(1);
    });

    test("长静音保留且待复核，噪声低谷不冒充可信停顿", () => {
        const audio = track(21);
        audio.pauses = [{ startSample: 3 * rate, endSample: 7 * rate }];
        const [whole] = planNarration(audio, tiers);
        expect(whole.reviewRequired).toBe(true);
        expect(whole.endSample).toBe(audio.totalSamples);
        audio.pauses = [];
        audio.peaks = audio.peaks.map((_, i) => (i % 60 < 3 ? 0.002 : 0.25 + 0.1 * Math.cos(i)));
        const noisy = planNarration(audio, tiers, 10);
        expect(noisy.slice(0, -1).every((c) => c.reviewRequired)).toBe(true);
    });

    test("无声、无效时钟、错误峰值、空档位和不完整切点均拒绝", () => {
        const audio = track(15);
        for (const invalid of [{ silent: true }, { sampleRate: 0 }, { totalSamples: NaN }, { totalSamples: 1 }, { peaks: [NaN] }]) expect(() => planNarration({ ...audio, ...invalid }, tiers)).toThrow();
        expect(() => planNarration(audio, [])).toThrow();
        for (const bounds of [
            [1, audio.totalSamples],
            [0, audio.totalSamples - 1],
            [0, 1, audio.totalSamples],
            [0, rate, rate, audio.totalSamples],
        ]) {
            expect(() => checkNarrationCuts(audio, tiers, 15, bounds)).toThrow();
        }
    });
});

describe("数字人字幕时间来源", () => {
    test("字符时间戳按句显示与导出，自动切镜仍取字词采样点，锁定点不动", () => {
        const characters = Array.from("今天开播。Hello world!");
        const source = JSON.stringify({ characters, character_start_times_seconds: characters.map((_, i) => i / 5), character_end_times_seconds: characters.map((_, i) => (i + 1) / 5) });
        const captions = importNarrationCaptions(source, rate, 5 * rate);
        expect(captions.cues.map((cue) => cue.text)).toEqual(["今天开播。", "Hello world!"]);
        expect(narrationSrt(captions.cues, rate, 5 * rate)).toBe("1\n00:00:00,000 --> 00:00:01,000\n今天开播。\n\n2\n00:00:01,000 --> 00:00:03,400\nHello world!\n");
        expect(narrationCutWords(captions)).toEqual(parseNarrationCues(source, rate, 5 * rate));
        const locked = 2 * rate + 1;
        expect(planNarration(track(5), [3], 3, [locked], narrationCutWords(captions)).some((c) => c.endSample === locked)).toBe(true);
    });

    test("停顿或换人时分别保留时间，人工校正只覆盖改动的句界", () => {
        const source = JSON.stringify({
            sentences: [
                {
                    speaker_id: "甲",
                    words: [
                        { text: "开", begin_time: 100, end_time: 500 },
                        { text: "始", begin_time: 500, end_time: 800 },
                        { text: "请", begin_time: 1380, end_time: 1700 },
                        { text: "看", begin_time: 1700, end_time: 2100 },
                    ],
                },
                { speaker_id: "乙", words: [{ text: "好", begin_time: 2100, end_time: 2650 }] },
            ],
        });
        const captions = importNarrationCaptions(source, 1000, 3000);
        expect(captions.cues.map((c) => [c.text, c.speaker, c.startSample, c.endSample])).toEqual([
            ["开始", "甲", 100, 800],
            ["请看", "甲", 1380, 2100],
            ["好", "乙", 2100, 2650],
        ]);
        captions.cues[0] = { ...captions.cues[0], source: "manual", endSample: 940 };
        expect(narrationCutWords(captions).map((c) => c.endSample)).toEqual([940, 1700, 2100, 2650]);
        expect(captions.units?.[1].endSample).toBe(800);
    });

    test("竖屏缩短断句，保留数字单位，SRT 未主动断句时原样往返", () => {
        const characters = Array.from("今天给大家介绍这款500克重的全新产品");
        const json = JSON.stringify(characters.map((text, i) => ({ text, start_time: i / 5, end_time: (i + 1) / 5 })));
        const vertical = importNarrationCaptions(json, rate, rate * 5, "9:16");
        expect(vertical.cues.length).toBeGreaterThan(importNarrationCaptions(json, rate, rate * 5, "16:9").cues.length);
        expect(vertical.cues.map((c) => c.text).join("")).toBe(characters.join(""));
        expect(vertical.cues.some((c) => c.text.includes("500克"))).toBe(true);
        const srt = "1\n00:00:00,100 --> 00:00:00,300\n你\n\n2\n00:00:00,300 --> 00:00:00,700\n好\n";
        const original = importNarrationCaptions(srt, rate, rate);
        expect(narrationSrt(original.cues, rate, rate)).toBe(srt);
        const grouped = groupNarrationCues(original.cues, rate);
        expect(grouped.cues.map((cue) => cue.text)).toEqual(["你好"]);
        expect(grouped.units).toEqual(original.cues);
    });

    test("对齐秒、识别毫秒和 TTS 字符秒映射至同一采样点，保留标点与角色", () => {
        const read = (data: object) => parseNarrationCues(JSON.stringify(data), rate, rate * 5);
        const aligned = read({ items: [{ text: "好。", start_time: 0.125, end_time: 0.573, speaker: "甲" }] });
        const asr = read({ transcripts: [{ sentences: [{ speaker_id: "甲", words: [{ text: "好", punctuation: "。", begin_time: 125, end_time: 573 }] }] }] });
        const tts = read({ alignment: { characters: ["好", "。"], character_start_times_seconds: [0.125, 0.573], character_end_times_seconds: [0.573, 0.573] } });
        const expected = { startSample: 5513, endSample: 25269, text: "好。" };
        expect(aligned).toEqual([{ ...expected, speaker: "甲", source: "aligned" }]);
        expect(asr).toEqual([{ ...expected, speaker: "甲", source: "asr" }]);
        expect(tts).toEqual([{ ...expected, source: "tts" }]);
    });

    test("44.1 kHz 多次 SRT 往返不累计毫秒偏差，导入结果仍标为人工来源", () => {
        const original = "1\n00:00:00,125 --> 00:00:00,573\n你好。\n\n2\n00:00:01,011 --> 00:00:04,781\n再见！\n";
        let text = original;
        for (let i = 0; i < 5; i++) {
            const cues = parseNarrationCues(text, rate, 5 * rate);
            expect(cues.every((c) => c.source === "manual")).toBe(true);
            text = narrationSrt(cues, rate, 5 * rate);
            expect(text).toBe(original);
        }
    });

    test("估算不当作对齐，拒绝重叠、越界和不足一毫秒的时间码", () => {
        const cues = estimateNarrationCues("第一句。第二句！", 5 * rate, rate);
        expect(cues).toHaveLength(2);
        expect(cues.every((c) => c.source === "estimated")).toBe(true);
        expect(cues[1].endSample).toBe(5 * rate);
        const manual = { startSample: 0, endSample: 5 * rate, text: "校正句界", source: "manual" as const };
        expect(narrationCutWords({ cues: [manual], units: cues })).toEqual([manual]);
        expect(() => checkedNarrationCues([cues[0], { ...cues[1], startSample: cues[0].endSample - 1 }], 5 * rate)).toThrow();
        expect(() => parseNarrationCues('[{"text":"秒","start_time":125,"end_time":573}]', rate, 5 * rate)).toThrow();
        expect(() => narrationSrt([{ ...cues[0], startSample: 1, endSample: 2 }], rate, 5 * rate)).toThrow();
    });
});

describe("数字人档案复用", () => {
    test("仅对启用的当前造型按序引用多角度，旧消费者仍取单主图", () => {
        const person = personaFromRecord({
            id: "host",
            name: "讲解员",
            kind: "persona",
            version: 3,
            createdAt: "",
            updatedAt: "",
            data: {
                ...emptyPersona(),
                imageResourceId: "front",
                outfits: [
                    { id: "a", name: "正装", imageResourceId: "front", frontResourceId: "front", sideResourceId: "side", backResourceId: "back", useAngles: true },
                    { id: "b", name: "便装", imageResourceId: "other", sideResourceId: "other-side" },
                ],
            },
        });
        expect(confirmedPersonaImages(person)).toEqual(["front", "side", "back"]);
        expect(confirmedPersonaImages({ ...person, imageResourceId: "other" })).toEqual(["other"]);
        expect(digitalHumanReferences(person).imageResourceId).toBe("front");
    });

    test("造型和声音锁定不代替形象、样音、动作或音色授权", () => {
        const person = {
            ...emptyPersona(),
            id: "host",
            version: 3,
            name: "讲解员",
            imageResourceId: "main",
            outfits: [{ id: "a", name: "正装", imageResourceId: "main" }],
            identityLocked: true,
            voiceLocked: true,
            voiceModel: "voice",
            presetVoice: "default",
        };
        expect(personaIssue(person)).toBe("");
        for (const ref of [{ source: "authorized" as const }, { sampleResourceId: "sample" }, { motionResourceId: "motion" }, { voiceId: "profile:voice-1" }]) {
            expect(personaIssue({ ...person, ...ref })).toContain("授权");
            expect(personaIssue({ ...person, ...ref, consent: true })).toBe("");
        }
        expect(personaIssue({ ...person, voiceModel: undefined })).not.toBe("");
        expect(personaIssue({ ...person, imageResourceId: undefined })).not.toBe("");
    });
});
