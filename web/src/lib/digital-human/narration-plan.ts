type SampleRange = { startSample: number; endSample: number };
export type NarrationWord = SampleRange & { text: string };
export type NarrationAnalysis = {
    resourceId: string;
    fingerprint: string;
    sampleRate: number;
    totalSamples: number;
    peaks: number[];
    pauses: SampleRange[];
    silent: boolean;
};
export type NarrationCut = SampleRange & { seconds: number; reviewRequired: boolean; boundarySource: string };

// 主音轨始终保留 [startSample, endSample)。只有提交时转换到毫秒，按绝对边界作差，避免每段单独向上取整。
export function narrationUseMs(cut: SampleRange, sampleRate: number) {
    return Math.ceil((cut.endSample * 1000) / sampleRate) - Math.ceil((cut.startSample * 1000) / sampleRate);
}

function limits({ sampleRate, totalSamples, silent }: NarrationAnalysis, tiers: number[], maxAudioSeconds?: number) {
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(totalSamples * 1000) || !Number.isInteger(totalSamples) || totalSamples <= 0) throw new Error("无法确认配音时长，请重新分析原音频");
    if (totalSamples > 300 * sampleRate) throw new Error("数字人配音最长 5 分钟，请缩短音频");
    if (totalSamples * 30 < sampleRate) throw new Error("配音不足一帧，请选择更长的音频");
    if (silent) throw new Error("没有检测到有效声音，请检查配音文件");
    if (maxAudioSeconds !== undefined && (!Number.isFinite(maxAudioSeconds) || maxAudioSeconds < 0)) throw new Error("模型的参考音频时长限制无效");
    const seconds = [...new Set(tiers.filter((n) => Number.isInteger(n) && n > 0 && n <= 120))].sort((a, b) => a - b);
    const largest = seconds.at(-1);
    if (!largest) throw new Error("请选择支持指定生成时长的视频模型");
    const capacity = Math.floor(Math.min(largest, maxAudioSeconds || largest) * sampleRate);
    return { seconds, capacity };
}

function validateBoundaries({ sampleRate, totalSamples }: NarrationAnalysis, boundaries: number[]) {
    if (boundaries.length < 2 || boundaries[0] !== 0 || boundaries.at(-1) !== totalSamples) throw new Error("切点必须覆盖整条原始配音");
    if (boundaries.length > 301) throw new Error("配音最多拆分为 300 段，请合并相邻片段");
    for (let i = 1; i < boundaries.length; i++) {
        const length = boundaries[i] - boundaries[i - 1];
        if (!Number.isSafeInteger(boundaries[i]) || length <= 0 || boundaries[i] > totalSamples) throw new Error("切点必须按时间递增且不能超出配音范围");
        if (length < sampleRate && boundaries.length > 2) throw new Error("第 " + i + " 段不足 1 秒，请移动切点或合并片段");
    }
}

export function checkNarrationCuts(analysis: NarrationAnalysis, tiers: number[], maxAudioSeconds: number | undefined, boundaries: number[]): NarrationCut[] {
    const { sampleRate, totalSamples } = analysis;
    const { capacity, seconds } = limits(analysis, tiers, maxAudioSeconds);
    validateBoundaries(analysis, boundaries);
    return boundaries.slice(1).map((endSample, i) => {
        const startSample = boundaries[i];
        const length = endSample - startSample;
        const tier = seconds.find((n) => n * sampleRate >= length);
        if (!tier || length > capacity) throw new Error("第 " + (i + 1) + " 段超出当前模型 " + capacity / sampleRate + " 秒的可用时长，请调整切点或重新拆分");
        // 保留原停顿和时长。整段落在停顿内或连续停顿达到两秒时，提示试听后再决定是否生成。
        const longPause = analysis.pauses?.some((pause) => Math.min(endSample, pause.endSample) - Math.max(startSample, pause.startSample) >= Math.min(length, sampleRate * 2));
        return { startSample, endSample, seconds: tier, boundarySource: endSample === totalSamples ? "音频末尾" : "手动", reviewRequired: !!longPause };
    });
}

type Boundary = { at: number; penalty: number; source: string; review: boolean };

// 多人同时说话时，任何一人的词内区间都不宜自动切开。合并重叠区间，保留最后结束的词的标点。
function intervals<T extends SampleRange>(ranges: T[], totalSamples: number) {
    const merged: T[] = [];
    for (const row of [...ranges].sort((a, b) => a.startSample - b.startSample)) {
        if (!Number.isSafeInteger(row.startSample) || !Number.isSafeInteger(row.endSample) || row.startSample < 0 || row.endSample > totalSamples || row.endSample <= row.startSample) throw new Error("时间标记超出原始音轨范围，请检查时间戳");
        const last = merged.at(-1);
        if (!last || last.endSample <= row.startSample) merged.push(row);
        else if (row.endSample > last.endSample) merged[merged.length - 1] = { ...row, startSample: last.startSample };
    }
    return merged;
}

function preceding<T extends SampleRange>(ranges: T[], sample: number): T | undefined {
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ranges[mid].startSample < sample) lo = mid + 1;
        else hi = mid;
    }
    return ranges[lo - 1];
}

function candidates(analysis: NarrationAnalysis, words: NarrationWord[]) {
    const { sampleRate: rate, totalSamples, peaks } = analysis;
    const speech = intervals(words, totalSamples);
    const pauses = intervals(analysis.pauses ?? [], totalSamples);
    function inspect(at: number): Boundary {
        const word = preceding(speech, at);
        if (word && at < word.endSample) return { at, penalty: 120, source: "待复核", review: true };
        const pause = preceding(pauses, at);
        const margin = pause ? Math.min(at - pause.startSample, pause.endSample - at) / rate : -1;
        const gap = word ? (at - word.endSample) / rate : Infinity;
        if (word && gap <= 0.12) {
            const sentence = /[。！？…；.!?;][”’"'」』）)]*$/u.test(word.text.trim());
            return { at, penalty: (sentence ? 0 : 1.5) + (0.12 - gap) * 3, source: sentence ? "句尾" : "词间", review: false };
        }
        if (margin >= 0.06) return { at, penalty: margin >= 0.15 ? 0.6 : 2, source: "停顿", review: margin < 0.1 };
        const index = Math.round((at * peaks.length) / totalSamples);
        const local = Math.max(peaks[index - 1] ?? 1, peaks[index] ?? 1);
        const neighborhood = Math.max(peaks[index - 4] ?? 0, peaks[index + 3] ?? 0, 0.01);
        const valley = local < neighborhood * 0.4;
        return { at, penalty: (valley ? 13 : 18) + 3 * local, source: valley ? "低音量" : "待复核", review: true };
    }

    // 每 100ms 只保留最安全的采样位置。单独保留整秒档位和等分兜底，防止极限档位恰好落在两个候选点间。
    const buckets = new Map<number, Boundary>();
    function consider(sample: number) {
        const at = Math.round(sample);
        if (at < rate || totalSamples - at < rate) return;
        const point = inspect(at);
        const key = Math.floor((at * 10) / rate);
        const previous = buckets.get(key);
        if (!previous || point.penalty < previous.penalty) buckets.set(key, point);
    }
    for (const [i, word] of speech.entries()) {
        const next = speech[i + 1]?.startSample ?? totalSamples;
        consider(word.endSample);
        consider(word.endSample + Math.min((next - word.endSample) / 2, rate * 0.12));
    }
    for (const pause of pauses) consider((pause.startSample + pause.endSample) / 2);
    // 没有标注时，只将低能量区间作为复核建议。将这类候选吸附到 30fps 画面帧，保留真实语音标记的原始位置。
    for (let i = 1; i < peaks.length; i++) {
        const frame = Math.round((i * totalSamples * 30) / (peaks.length * rate));
        consider((frame * rate) / 30);
    }
    return { inspect, points: [...buckets.values()].sort((a, b) => a.at - b.at) };
}

// 在相邻锁定点之间独立寻路。代价只用于权衡切词风险、镜头数、档位浪费及过短尾段，实际费用由服务端核价。
function splitWindow(start: number, end: number, rate: number, { seconds, capacity }: ReturnType<typeof limits>, { inspect, points }: ReturnType<typeof candidates>) {
    if (end - start <= capacity) return [];
    const count = Math.ceil((end - start) / capacity);
    if (count * rate > end - start) throw new Error("当前模型时长与切点无法兼顾每段至少 1 秒，请移动锁定切点或更换模型");
    const options = new Map<number, Boundary>();
    for (const point of points) {
        if (point.at >= start + rate && point.at <= end - rate) options.set(point.at, point);
    }
    for (let i = start; i <= end - rate; i += rate) options.set(i, inspect(i));
    for (let i = 1; i < count; i++) {
        const at = start + Math.round(((end - start) * i) / count);
        options.set(at, inspect(at));
    }
    const nodes = [...options.values(), inspect(end)].sort((a, b) => a.at - b.at);
    const cost = new Float64Array(nodes.length).fill(Infinity);
    const from = new Int32Array(nodes.length).fill(-1);
    cost[0] = 0;
    for (let i = 1; i < nodes.length; i++) {
        let tier = 0;
        for (let j = i - 1; j >= 0; j--) {
            const span = nodes[i].at - nodes[j].at;
            if (span > capacity) break;
            if (span < rate || !Number.isFinite(cost[j])) continue;
            while (seconds[tier] * rate < span) tier++;
            const duration = span / rate;
            const shortfall = Math.max(0, Math.min(3, capacity / rate / 4) - duration);
            const waste = seconds[tier] - duration;
            const score = cost[j] + nodes[i].penalty + 7 + waste * 0.65 + 5 * (1 - span / capacity) ** 2 + 3 * shortfall ** 2;
            if (score < cost[i]) {
                cost[i] = score;
                from[i] = j;
            }
        }
    }
    if (from[nodes.length - 1] < 0) throw new Error("未找到可用切点，请调整配音或更换模型");
    const path: Boundary[] = [];
    for (let i = from[nodes.length - 1]; i > 0; i = from[i]) path.push(nodes[i]);
    return path.reverse();
}

export function planNarration(analysis: NarrationAnalysis, tiers: number[], maxAudioSeconds?: number, locked: number[] = [], words: NarrationWord[] = []): NarrationCut[] {
    const { sampleRate, totalSamples } = analysis;
    const spec = limits(analysis, tiers, maxAudioSeconds);
    const anchors = [0, ...[...locked].sort((a, b) => a - b), totalSamples];
    validateBoundaries(analysis, anchors);
    if (analysis.peaks.some((n) => !Number.isFinite(n) || n < 0)) throw new Error("配音波形无效，请重新分析原音频");
    const hints = candidates(analysis, words);
    const cuts: Boundary[] = [];
    for (let i = 1; i < anchors.length; i++) {
        const end = anchors[i];
        cuts.push(...splitWindow(anchors[i - 1], end, sampleRate, spec, hints));
        cuts.push({ at: end, source: end === totalSamples ? "音频末尾" : "已锁定", penalty: 0, review: end !== totalSamples && hints.inspect(end).review });
    }
    return checkNarrationCuts(analysis, tiers, maxAudioSeconds, [0, ...cuts.map((cut) => cut.at)]).map((cut, i) => ({ ...cut, boundarySource: cuts[i].source, reviewRequired: cut.reviewRequired || cuts[i].review }));
}
