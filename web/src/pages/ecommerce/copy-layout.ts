type Measure = (text: string, size: number, heading: boolean, rtl: boolean) => number | { width: number; height: number };
type CopyLine = { text: string; heading: boolean; size: number; height: number; paragraph: number; rtl: boolean };

// Prefer whole words. A long model number can wrap, but never in the middle of a grapheme.
function prepareParagraph(text: string) {
    const firstLetter = text.match(/\p{L}/u)?.[0] || "";
    const rtl = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/.test(firstLetter);
    if (typeof Intl.Segmenter !== "function") {
        if (/[\p{M}\u200d\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/u.test(text)) throw new Error("浏览器无法安全拆分组合文字，请使用支持分词的浏览器");
        return { rtl, chars: Array.from(text), breaks: new Set<number>() };
    }
    const chars = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);
    const breaks = new Set(Array.from(new Intl.Segmenter(undefined, { granularity: "word" }).segment(text), (part) => part.index + part.segment.length));
    return { rtl, chars, breaks };
}

export function commerceCopyLayout(copy: string, width: number, height: number, measure: Measure, options: { size?: number; minSize?: number; autoSize?: number } = {}) {
    const paragraphs = copy
        .split(/\r\n?|\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map(prepareParagraph);
    const minSize = options.minSize ?? Math.max(12, Math.floor(width * 0.016));
    if (options.size && options.size < minSize) throw new Error("字号过小，正文至少需要 " + minSize + " px");
    const fit = (size: number) => {
        const lines: CopyLine[] = [];
        const padding = size * 0.9;
        let barHeight = paragraphs.length ? padding * 2 : 0;
        for (const [index, { chars, breaks, rtl }] of paragraphs.entries()) {
            const heading = index === 0;
            const fontSize = heading ? size * 1.15 : size;
            let offset = 0;
            for (let start = 0; start < chars.length;) {
                let text = "";
                let end = start;
                let preferred = start;
                while (end < chars.length) {
                    const next = text + chars[end];
                    const bounds = measure(next, fontSize, heading, rtl);
                    const measured = typeof bounds === "number" ? bounds : bounds.width;
                    if (!Number.isFinite(measured) || measured < 0) throw new Error("无法测量文字宽度");
                    if (measured > width * 0.88) break;
                    text = next;
                    end++;
                    if (breaks.has(offset + text.length) && !/[（【《「『(]$/.test(text) && !/^[，。！？：、；】）》」』,.!?;:)]/.test(chars[end] || "")) preferred = end;
                }
                if (end === start) return;
                if (end < chars.length && preferred > start) {
                    end = preferred;
                    text = chars.slice(start, end).join("");
                }
                const box = measure(text, fontSize, heading, rtl);
                const lineHeight = Math.max(fontSize * 1.45, typeof box === "number" ? 0 : box.height + fontSize * 0.2);
                barHeight += lineHeight;
                if (barHeight > height * 0.42) return;
                lines.push({ text, heading, size: fontSize, height: lineHeight, paragraph: index + 1, rtl });
                offset += text.length;
                start = end;
            }
        }
        return { lines, padding, barHeight, size };
    };
    // Explicit sizes must fit exactly. Auto mode searches only the readable interval.
    let low = options.size || minSize;
    let high = options.size || Math.max(minSize, options.autoSize ?? Math.round(width * 0.03));
    let best: ReturnType<typeof fit>;
    while (low <= high) {
        const size = Math.floor((low + high) / 2);
        const result = fit(size);
        if (result) {
            best = result;
            low = size + 1;
        } else high = size - 1;
    }
    if (best) return best;
    throw new Error("文案超出当前画幅的可读排版空间，请缩短文案或选择更高的画幅；内容未被截断");
}
