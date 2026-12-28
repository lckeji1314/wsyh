import { actionSequence } from "@/lib/digital-human/action-sequence";
import { personaRules } from "@/lib/digital-human/prompt-rules";
import { modelCapabilityConfigFor, videoDurationAllowed, videoResolutionRequest, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { modelCompatibilityError, modelPromptLengthError } from "@/lib/model-selection";
import type { VideoSeriesMode, VideoSeriesPart, VideoSeriesPlan, VideoSeriesReference, VideoSeriesSeed } from "@/services/api/video-series";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, selectableModelsByCapability } from "@/stores/use-config-store";

export const MAX_VIDEO_SERIES_SECONDS = 120;
const MAX_PARTS = 60;
const MAX_TIER = 120;
type Block = VideoSeriesSeed["blocks"][number];
type Input = { link: boolean; references: VideoSeriesReference[]; tiers: number[]; issue: string };
type Clip = { previous?: Clip; input: Input; seconds: number; generated: number; count: number; squares: number };
type Options = { choices: (Clip | undefined)[]; minimum: number; weight: number; issue: string };

function modelFor(seed: VideoSeriesSeed) {
    const { config, model } = seed;
    const channel = resolveModelChannel(config, model);
    if (!model || channel.scope !== "system" || !channel.id || !selectableModelsByCapability(config, "video").includes(model)) throw new Error("请选择当前可用的系统视频模型");
    const profile = modelCapabilityConfigFor(config, model).video;
    if (!profile || profile.processing || profile.durationSupported === false) throw new Error("长视频需要支持指定生成时长的视频模型");
    const ratio = seed.ratio?.trim() || profile.defaultRatio;
    if (!ratio || (profile.ratios.length && !profile.ratios.includes("*") && !profile.ratios.includes(ratio))) throw new Error("模型不支持当前画幅，请重新选择");
    const raw = seed.resolution?.trim();
    const resolution = raw && raw !== "auto" ? videoResolutionRequest(profile, raw) : profile.defaultResolution || undefined;
    if (raw && raw !== "auto" && !resolution) throw new Error("模型不支持当前分辨率，请重新选择");
    const logicalModelId = logicalModelIDForConfig({ ...config, model });
    const binding = logicalModelId ? { logicalModelId } : { channelId: channel.id };
    return { profile, identity: { ...binding, model: modelOptionName(model), ratio, resolution } };
}

function checkedReferences(block: Block, audio: Set<string>): VideoSeriesReference[] {
    const ids = new Set<string>();
    let first = false,
        last = false;
    return (block.references ?? []).map(({ kind, role, resourceId }) => {
        if (!["image", "audio", "video"].includes(kind)) throw new Error("请选择图片、音频或视频参考");
        if (!resourceId || resourceId.length > 36 || /[\s/\\?#:]/.test(resourceId) || ids.has(resourceId)) throw new Error("参考素材编号无效或重复，请重新选择");
        ids.add(resourceId);
        if (kind === "audio") {
            if (audio.has(resourceId)) throw new Error("请为每段提供不同的配音，避免在多个片段重复使用同一音轨");
            audio.add(resourceId);
        }
        if (kind === "image" && role === "first_frame") {
            if (first) throw new Error("同一镜头只能指定一张首帧");
            first = true;
        } else if (kind === "image" && role === "last_frame") {
            if (last) throw new Error("同一镜头只能指定一张尾帧");
            last = true;
        } else if (role && role !== "reference" && role !== "reference_" + kind) throw new Error("参考素材类型与用途不符");
        return { kind, role, resourceId };
    });
}

// 仅根据公开能力预检。协议的实际首帧语义、资源归属与价格仍由服务端逐段校验。
function inputsFor(seed: VideoSeriesSeed, profile: VideoCapabilityConfig, ratio: string, resolution?: string) {
    const cache = new Map<string, Pick<Input, "tiers" | "issue">>();
    const durations = Array.from({ length: MAX_TIER }, (_, i) => i + 1).filter((n) => videoDurationAllowed(profile, n));
    if (!durations.length) throw new Error("当前模型没有适合长视频的 1 至 120 秒生成档位");
    return (references: VideoSeriesReference[], link: boolean, generateAudio?: boolean): Input => {
        generateAudio ??= seed.generateAudio;
        const fail = (issue: string): Input => ({ references, link, tiers: [], issue });
        const start = references.some((r) => r.role === "first_frame");
        const end = references.some((r) => r.role === "last_frame");
        if (generateAudio !== undefined && !profile.generateAudio.supported && generateAudio !== profile.generateAudio.default) return fail("当前模型不支持本段原声设置，请重新选择模型");
        if (link && start) return fail("已有独立首帧，不能同时使用上段尾帧，请改为智能衔接或移除该首帧");
        if (end && !start && !link) return fail("使用尾帧时还需要首帧或接续前段");
        const imageCount = references.filter((r) => r.kind === "image").length + Number(link);
        const audioCount = references.filter((r) => r.kind === "audio").length;
        const videoCount = references.filter((r) => r.kind === "video").length;
        const ordinary = imageCount - Number(link || start) - Number(end);
        const supportsRef = profile.operations.includes("reference_to_video");
        const supportsImage = profile.operations.includes("image_to_video");
        const extra = ordinary + audioCount + videoCount > 0;
        let operation: string;
        if (link || start) {
            if (link && extra && !supportsRef) return fail("接续尾帧后无法同时携带本段参考素材，请改为独立生成或更换模型");
            operation = (extra || !supportsImage) && supportsRef ? "reference_to_video" : "image_to_video";
        } else if (ordinary === 1 && !videoCount && !audioCount && !supportsRef && supportsImage) {
            operation = "image_to_video";
        } else if (ordinary || videoCount) operation = "reference_to_video";
        else if (audioCount) operation = profile.operations.includes("audio_to_video") ? "audio_to_video" : "reference_to_video";
        else operation = "text_to_video";
        if (!profile.operations.includes(operation)) return fail(link ? "所选模型不支持此素材组合的尾帧接续" : "所选模型不支持此素材组合，请调整素材或更换模型");
        if (imageCount < profile.references.minImages) return fail("当前模型至少需要 " + profile.references.minImages + " 张图片");
        const key = JSON.stringify([operation, imageCount, audioCount, videoCount, generateAudio]);
        let choice = cache.get(key);
        if (!choice) {
            const input = { textCount: 1, characterCount: 0, imageCount, audioCount, videoCount, referenceImageCount: operation === "reference_to_video" ? ordinary : 0 };
            let issue = "";
            const tiers = durations.filter((seconds) => {
                issue = modelCompatibilityError(seed.config, seed.model, {
                    capability: "video",
                    videoOperation: operation,
                    input,
                    videoSeconds: String(seconds),
                    options: { size: ratio, vquality: resolution, videoGenerateAudio: generateAudio },
                });
                return !issue;
            });
            choice = { tiers, issue: tiers.length ? "" : issue || "模型没有兼容的时长档位" };
            cache.set(key, choice);
        }
        return { references, link, ...choice };
    };
}

// 同一生成总长的方案先取片段最少者。总时长、片段数相等时，秒数平方和越小则各段越均衡。
function append(table: (Clip | undefined)[], input: Input, previous?: Clip) {
    const count = (previous?.count ?? 0) + 1;
    if (count > MAX_PARTS) return;
    for (const seconds of input.tiers) {
        const generated = (previous?.generated ?? 0) + seconds;
        if (generated >= table.length) break;
        const squares = (previous?.squares ?? 0) + seconds * seconds;
        const best = table[generated];
        if (!best || count < best.count || (count === best.count && squares < best.squares)) table[generated] = { previous, input, seconds, generated, count, squares };
    }
}

function blockOptions(block: Block, index: number, mode: VideoSeriesMode, base: boolean, total: number, inputs: ReturnType<typeof inputsFor>, seenAudio: Set<string>, spoken: boolean): Options {
    const refs = checkedReferences(block, seenAudio);
    const audioCount = refs.filter((r) => r.kind === "audio").length;
    if (audioCount > 1) throw new Error("请将不同配音分别放入对应片段，不能用同一时长代替多段音轨");
    const hasAudio = audioCount === 1;
    if (block.seconds !== undefined && (!Number.isFinite(block.seconds) || block.seconds <= 0)) throw new Error("请填写有效的原分镜时长");
    if (hasAudio && !block.seconds) throw new Error("未确认配音时长，请先读取实际音轨长度");
    const minimum = hasAudio ? Math.ceil(block.seconds!) : 1;
    const weight = block.seconds ?? (spoken ? Math.max(1, Array.from(block.text.trim()).length) : 1);
    const forcedBase = index === 0 && base && mode !== "independent";
    const cut = block.cut || refs.some((r) => r.role === "first_frame") || (!spoken && /(?:^|\n画面[：:]\s*)(?:换场|转场|切至|切到|硬切|新场景|场景切换)/.test(block.text.trim()));
    const startLinked = forcedBase || (index > 0 && (mode === "continuous" || (mode === "smart" && !cut)));
    const input = (references: VideoSeriesReference[], link: boolean, required = false) => {
        const result = inputs(references, link, block.generateAudio);
        if (link && !required && mode === "smart" && !result.tiers.some((seconds) => seconds >= minimum)) return inputs(references, false, block.generateAudio);
        return result;
    };
    const single = input(refs, startLinked, forcedBase);
    const choices: (Clip | undefined)[] = new Array(total + MAX_TIER);
    if (hasAudio) {
        append(choices, { ...single, tiers: single.tiers.filter((n) => n >= minimum) });
        if (!choices.some(Boolean)) throw new Error(single.issue || "单段档位无法完整容纳本段配音，请先拆分配音或更换模型");
        return { choices, minimum, weight, issue: "" };
    }
    append(choices, single);
    const noEnd = refs.filter((r) => r.role !== "last_frame");
    const first = noEnd.length === refs.length ? single : input(noEnd, startLinked, forcedBase);
    if (!first.tiers.length && !single.tiers.length) throw new Error(single.issue || first.issue);
    // 首帧只约束本镜的第一段，指定尾帧只约束最后一段。其余身份图、商品图和动作参考按原用途保留。
    const follow = (withEnd: boolean) => {
        const all = withEnd ? refs : noEnd;
        if (mode === "independent") return inputs(all, false, block.generateAudio);
        const linked = inputs(
            all.filter((r) => r.role !== "first_frame"),
            true,
            block.generateAudio,
        );
        return !linked.tiers.length && mode === "smart" ? inputs(all, false, block.generateAudio) : linked;
    };
    const middle = follow(false);
    const end = noEnd.length === refs.length ? middle : follow(true);
    const prefixes: (Clip | undefined)[] = new Array(total + 1);
    append(prefixes, first);
    for (let n = 1; n < total; n++) {
        const previous = prefixes[n];
        if (!previous) continue;
        append(choices, end, previous);
        append(prefixes, middle, previous);
    }
    return { choices, minimum, weight, issue: end.issue || middle.issue || first.issue };
}

type Allocation = { previous?: Allocation; clip: Clip; used: number; waste: number; count: number; deviation: number };

// 对每个可用长度找最短覆盖档位，超出片段上限时可改取最少片段的覆盖方案。
function covers(options: Options, total: number, fewest: boolean) {
    const result: (Clip | undefined)[] = new Array(total + 1);
    let best: Clip | undefined;
    for (let n = options.choices.length - 1; n >= options.minimum; n--) {
        const candidate = options.choices[n];
        if (candidate && (!best || !fewest || candidate.count <= best.count)) best = candidate;
        if (n <= total && best && best.count <= n) result[n] = best;
    }
    return result;
}

function distribute(options: Options[], total: number, priority: "rhythm" | "exact" | "fewest" = "rhythm"): Allocation | undefined {
    const fewest = priority === "fewest";
    let remaining = options.reduce((n, b) => n + b.minimum, 0);
    if (total < remaining) throw new Error("目标时长至少需要 " + remaining + " 秒，每个镜头至少保留 1 秒，并完整保留配音");
    const weight = options.reduce((n, b) => n + b.weight, 0);
    // 完全符合原稿权重又没有裁切时直接返回，不搜索整张跨镜头组合表。
    if (priority === "rhythm") {
        let last: Allocation | undefined;
        for (const block of options) {
            const used = (total * block.weight) / weight;
            const clip = block.choices[used];
            if (!clip || used < block.minimum) {
                last = undefined;
                break;
            }
            last = { previous: last, clip, used, count: (last?.count ?? 0) + clip.count, waste: 0, deviation: 0 };
        }
        if (last) return last;
    }
    let table: (Allocation | undefined)[] = new Array(total + 1);
    for (const [i, block] of options.entries()) {
        const candidates = covers(block, total, fewest);
        const next: (Allocation | undefined)[] = new Array(total + 1);
        remaining -= block.minimum;
        const ideal = (total * block.weight) / weight;
        for (let position = 0; position <= total - remaining - block.minimum; position++) {
            const previous = table[position];
            if (!previous && (i !== 0 || position !== 0)) continue;
            const limit = total - remaining - position;
            for (let used = i === options.length - 1 ? limit : block.minimum; used <= limit; used++) {
                const clip = candidates[used];
                if (!clip) continue;
                const count = (previous?.count ?? 0) + clip.count;
                const waste = (previous?.waste ?? 0) + clip.generated - used;
                const deviation = (previous?.deviation ?? 0) + (used - ideal) ** 2;
                const best = next[position + used];
                // 优先避免额外生成和裁切，其次保持原脚本节奏。超过片段上限时先找可执行方案。
                if (best) {
                    const byCount = count - best.count;
                    const byRhythm = deviation - best.deviation;
                    const order = (fewest ? byCount : 0) || waste - best.waste || (priority === "rhythm" ? byRhythm : byCount) || byCount || byRhythm;
                    if (order >= 0) continue;
                }
                next[position + used] = { previous, clip, used, count, waste, deviation };
            }
        }
        table = next;
    }
    return table[total];
}

// 仅在原有分配超出生成上限时尝试另一组合。对相同的计费总秒数保留片段最少的路径。
// 配音镜固定一段，其余每段至少取一秒，所以段数越少，允许的取用范围越大。
function withinGenerationLimit(options: Options[], total: number): Allocation | undefined {
    type Candidate = { count: number; clips: Clip[] };
    let table: Candidate[] = [{ count: 0, clips: [] }];
    for (const block of options) {
        const next: Candidate[] = [];
        for (const clip of block.choices) {
            if (!clip) continue;
            for (let n = 0; n < table.length && n + clip.generated <= MAX_VIDEO_SERIES_SECONDS; n++) {
                const prev = table[n];
                if (!prev) continue;
                const count = prev.count + clip.count;
                const sum = n + clip.generated;
                if (count > MAX_PARTS || (next[sum] && next[sum].count <= count)) continue;
                next[sum] = { count, clips: [...prev.clips, clip] };
            }
        }
        if (!next.length) return;
        table = next;
    }
    const requiredAudio = options.reduce((sum, block) => sum + block.minimum - 1, 0);
    const result = table.find((entry, n) => entry && n >= total && entry.count + requiredAudio <= total);
    if (!result) return;
    return distribute(
        options.map((block, i) => ({ ...block, choices: block.choices.map((clip) => (clip === result.clips[i] ? clip : undefined)) })),
        total,
    );
}

function requestedClips(allocation: Allocation) {
    const clips: Clip[] = [];
    for (let clip: Clip | undefined = allocation.clip; clip; clip = clip.previous) clips.push(clip);
    clips.reverse();
    // 每段先保留一秒，再按档位剩余空间分配毫秒。累计边界取整，末段无舍入损失。
    const available = allocation.clip.generated - clips.length;
    let elapsed = 0,
        previous = 0;
    return clips.map((clip) => {
        elapsed += clip.seconds - 1;
        const end = available ? Math.round(((allocation.used - clips.length) * 1000 * elapsed) / available) : 0;
        const useMs = 1000 + end - previous;
        previous = end;
        return { input: clip.input, seconds: clip.seconds, useMs };
    });
}

// 逐段取原文的连续切片，优先在标点和空格处呼吸。短台词结束后只保留表演，不从头复读。
function sliceSpeech(text: string, lengths: number[]) {
    const chars = Array.from(text);
    const total = lengths.reduce((sum, n) => sum + n, 0);
    let offset = 0,
        elapsed = 0;
    return lengths.map((length, i) => {
        elapsed += length;
        const target = Math.round((chars.length * elapsed) / total);
        let end = target;
        if (i === lengths.length - 1) end = chars.length;
        else {
            const radius = Math.max(1, Math.floor((target - offset) * 0.38));
            const max = Math.min(chars.length, target + radius);
            let distance = Infinity;
            for (let j = Math.max(offset + 1, target - radius); j <= max; j++) {
                if (!/[。！？、…，；：!?.,;:\s]/u.test(chars[j - 1])) continue;
                if (/[0-9]/.test(chars[j - 2]) && /[.,:]/.test(chars[j - 1]) && /[0-9]/.test(chars[j])) continue;
                if (Math.abs(j - target) < distance) {
                    distance = Math.abs(j - target);
                    end = j;
                }
            }
        }
        end = Math.max(offset, end);
        const value = chars.slice(offset, end).join("").trim();
        offset = end;
        return value;
    });
}

function blockText(block: Block, seed: VideoSeriesSeed, lengths: number[]) {
    const text = block.text.trim();
    const { spoken } = seed;
    // 商品脚本已由 shotPrompt 拼好，保留画面和机位，只切分末尾有明确标签的口播。
    const speech = spoken ? undefined : /(?:^|\n)((?:口播|台词|旁白|对白)(?:（[^）\n]*）)?[：:])([\s\S]+)$/.exec(text);
    const visual = speech ? text.slice(0, speech.index).trim() : spoken ? "" : text;
    const format = seed.performance?.format;
    const splitAction = seed.source === "digital-human" && (format === "act" || format === "silent") && !block.references?.some((ref) => ref.kind === "audio");
    const visuals = (splitAction && actionSequence(visual, lengths)) || lengths.map(() => visual);
    if (!spoken && !speech) return visuals;
    const chunks = sliceSpeech(speech?.[2] ?? text, lengths);
    const label = speech?.[1] ?? "本段台词：";
    return chunks.map((line, i) => [visuals[i], line ? label + line : "本段无台词，只延续动作，不复述前文。"].filter(Boolean).join("\n"));
}

function buildParts(seed: VideoSeriesSeed, index: number, allocation: Allocation): VideoSeriesPart[] {
    const block = seed.blocks[index];
    const clips = requestedClips(allocation);
    const texts = blockText(
        block,
        seed,
        clips.map((c) => c.useMs),
    );
    return clips.map(({ input, seconds, useMs }, i) => {
        const prompt = [
            seed.prefix?.trim(),
            seed.source === "ecommerce" ? "沿用同一商品的外观、尺寸比例、材质和包装标识，不新增未核实的卖点。" : "保持角色身份、五官比例、服装、发型与道具一致。同一场景延续原机位与光线，有对白时保持原声线、语速与情绪。",
            input.link && (seed.source === "digital-human" ? personaRules("link") : "沿用上段的持物手、视线和光线方向，从动作落点自然续拍，不重演上一段。"),
            clips.length > 1 && `同一镜头的第 ${i + 1}/${clips.length} 段，${i === 0 ? "交代起势" : i === clips.length - 1 ? "完成动作并自然收束" : "渐进推进动作"}，不重复整套动作。`,
            useMs < seconds * 1000 && `请在前 ${useMs / 1000} 秒完成本段内容，余下时间保持落幅，不安排新对白或关键动作。`,
            texts[i],
            i < clips.length - 1 && "结束时保留清晰稳定的动作姿态，便于下一段衔接。",
        ]
            .filter(Boolean)
            .join("\n");
        const error = modelPromptLengthError(seed.config, seed.model, "video", prompt);
        if (error || Array.from(prompt).length > 32000) throw new Error("第 " + (index + 1) + " 镜 · " + (error || "提示词超出 32000 字，请缩短分镜描述"));
        return { seconds, useMs, link: input.link, prompt, ...(block.generateAudio !== undefined ? { generateAudio: block.generateAudio } : {}), ...(input.references.length ? { references: input.references } : {}) };
    });
}

export function planVideoSeries(seed: VideoSeriesSeed, totalSeconds: number, mode: VideoSeriesMode, merge: boolean): VideoSeriesPlan {
    if (!Number.isInteger(totalSeconds) || totalSeconds < 1 || totalSeconds > MAX_VIDEO_SERIES_SECONDS) throw new Error(`请填写 1 至 ${MAX_VIDEO_SERIES_SECONDS} 的整数秒数`);
    // 原片占用成片时长，但不占本批生成额度。未获得实测时长时，由服务端在报价前核验。
    if (seed.baseResourceId && seed.baseDurationMs !== undefined && seed.baseDurationMs + totalSeconds * 1000 > MAX_VIDEO_SERIES_SECONDS * 1000) {
        throw new Error(`原片与新增内容合计不能超过 ${MAX_VIDEO_SERIES_SECONDS} 秒，请缩短续拍时长`);
    }
    if (!["smart", "continuous", "independent"].includes(mode)) throw new Error("请选择衔接方式");
    if (!seed.blocks.length || seed.blocks.length > MAX_PARTS) throw new Error("请提供 1 至 60 个分镜或表演片段");
    const title = seed.title.trim();
    if (!title || Array.from(title).length > 120) throw new Error("作品名称请填写 1 至 120 个字符");
    const { profile, identity } = modelFor(seed);
    const inputs = inputsFor(seed, profile, identity.ratio, identity.resolution);
    const audio = new Set<string>();
    const options = seed.blocks.map((block, index) => {
        try {
            if (!block.text.trim() && !block.references?.some((r) => r.kind === "audio") && (seed.spoken || (!seed.prefix?.trim() && !(seed.baseResourceId && mode !== "independent"))))
                throw new Error(seed.spoken ? "请填写本段台词" : "请填写分镜内容或表演要求");
            const limit = profile.references.maxTotalAudioDurationSeconds;
            if (limit && limit > 0 && block.references?.some((r) => r.kind === "audio") && (block.seconds ?? 0) > limit) throw new Error("配音超出模型参考时长上限，请拆分配音或选择其他模型");
            const item = blockOptions(block, index, mode, !!seed.baseResourceId, totalSeconds, inputs, audio, !!seed.spoken);
            if (!item.choices.some(Boolean)) throw new Error(item.issue || "当前模型不支持本段输入");
            return item;
        } catch (error) {
            throw new Error("第 " + (index + 1) + " 镜 · " + (error instanceof Error ? error.message : "请检查素材与时长"));
        }
    });
    let best = distribute(options, totalSeconds);
    if (best && best.count > MAX_PARTS) best = distribute(options, totalSeconds, "exact");
    if (best && best.count > MAX_PARTS) best = distribute(options, totalSeconds, "fewest");
    if (best && totalSeconds + best.waste > MAX_VIDEO_SERIES_SECONDS) {
        best = withinGenerationLimit(options, totalSeconds);
        if (!best) throw new Error(`按当前模型档位，分段生成总时长超过单批 ${MAX_VIDEO_SERIES_SECONDS} 秒上限。请缩短时长、减少镜头或改选支持更短档位的模型`);
    }
    if (!best || best.count > MAX_PARTS) {
        const problem = options.find((item) => item.issue);
        if (problem) throw new Error(problem.issue + "，请调整镜头时长或衔接方式");
        if (audio.size) throw new Error("当前档位无法在目标时长内完整使用配音，请调整时长或另行准备分段配音");
        throw new Error("按当前模型档位无法在 60 段内完成，请缩短时长或选择更长档位的模型");
    }
    const allocations: Allocation[] = [];
    for (let current: Allocation | undefined = best; current; current = current.previous) allocations.push(current);
    const parts = allocations.reverse().flatMap((allocation, i) => buildParts(seed, i, allocation));
    const plan: VideoSeriesPlan = {
        ...identity,
        source: seed.source,
        projectId: seed.projectId,
        title,
        mode,
        merge,
        totalSeconds,
        generateAudio: seed.generateAudio,
        personaId: seed.personaId,
        personaVersion: seed.personaVersion,
        ...(seed.source === "digital-human" && seed.performance ? { performance: seed.performance } : {}),
        baseResourceId: seed.baseResourceId,
        parts,
    };
    if (new TextEncoder().encode(JSON.stringify(plan)).byteLength > 2 * 1024 * 1024) throw new Error("分镜内容超出 2 MiB，请缩短提示词或分批制作");
    return plan;
}
