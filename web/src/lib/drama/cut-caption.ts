import type { CutCaptionStyle } from "./episode-cut";

type CaptionMeasure = Pick<CanvasRenderingContext2D, "font" | "measureText">;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

// 预览、导出和预检用同一份排版。单词放不下才拆开，组合字符按字素换行。
function textLines(context: CaptionMeasure, text: string, maxWidth: number) {
    const lines: string[] = [];
    for (const paragraph of text.split(/\r\n?|\n/)) {
        let line = "";
        const chars = graphemes ? Array.from(graphemes.segment(paragraph), (entry) => entry.segment) : Array.from(paragraph);
        const words: string[] = [];
        for (const char of chars) {
            if (/^[a-z0-9]/i.test(char) && /^[a-z0-9]/i.test(words.at(-1) ?? "")) words[words.length - 1] += char;
            else words.push(char);
        }
        for (const word of words) {
            if (line && context.measureText(line + word).width > maxWidth) {
                lines.push(line.trimEnd());
                line = "";
            }
            if (!line && !word.trim()) continue;
            if (line || context.measureText(word).width <= maxWidth) line += word;
            else
                for (const char of word) {
                    if (line && context.measureText(line + char).width > maxWidth) {
                        lines.push(line);
                        line = "";
                    }
                    line += char;
                }
        }
        lines.push(line.trimEnd());
    }
    return lines;
}

export function paintCutTitleCard(canvas: HTMLCanvasElement, text: string) {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法绘制黑底字卡");
    const { width, height } = canvas;
    context.fillStyle = "black";
    context.fillRect(0, 0, width, height);
    const fontSize = Math.round(Math.min(width, height) / 16);
    context.font = `600 ${fontSize}px system-ui, sans-serif`;
    context.fillStyle = "white";
    context.textAlign = "center";
    context.textBaseline = "middle";
    const lines = textLines(context, text, width * 0.82);
    lines.forEach((line, index) => context.fillText(line, width / 2, height / 2 + (index - (lines.length - 1) / 2) * fontSize * 1.4));
}

export const CUT_CAPTION_STYLE_OPTIONS: Array<{ value: CutCaptionStyle; label: string }> = [
    { value: "classic", label: "经典描边白字" },
    { value: "drama_gold", label: "短剧爆款黄字" },
    { value: "cinema_bar", label: "影院黑底字幕条" },
    { value: "minimal_white", label: "极简质感白字" },
];

export function layoutCutCaption(context: CaptionMeasure, text: string, width: number, height: number, style: CutCaptionStyle = "classic") {
    const portrait = height > width;
    const baseSize = Math.round(Math.min(width, height) / (style === "drama_gold" ? 21 : style === "minimal_white" ? 26 : 24));
    // 与监看器竖屏安全区一致，右侧 15%、上 11%、下 18% 为平台控件预留空间。
    const safeWidth = width * (portrait ? 0.7 : 0.9);
    const padX = baseSize * (style === "cinema_bar" ? 0.65 : 0.1);
    const padY = baseSize * (style === "cinema_bar" ? 0.36 : 0.1);
    const maxWidth = Math.min(width * 0.86, safeWidth - 2 * padX);
    context.font = `${style === "minimal_white" ? 500 : 600} ${baseSize}px system-ui, -apple-system, sans-serif`;
    const lines = textLines(context, text, maxWidth);
    const lineHeight = baseSize * (style === "minimal_white" ? 1.4 : 1.32);
    const anchorY = height * (portrait ? 0.78 : 0.89);
    const widest = lines.reduce((value, line) => Math.max(value, context.measureText(line).width), 0);
    const top = anchorY - lines.length * lineHeight - padY;
    const bottom = anchorY + baseSize * 0.3 + padY;
    const overflow = widest + 2 * padX > safeWidth || top < height * (portrait ? 0.11 : 0.05) || bottom > height * (portrait ? 0.82 : 0.95);
    return { lines, baseSize, lineHeight, anchorY, widest, padX, padY, overflow };
}

export function paintCutCaption(canvas: HTMLCanvasElement, text: string, style: CutCaptionStyle = "classic") {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法绘制字幕");
    const { width, height } = canvas;
    context.clearRect(0, 0, width, height);
    if (!text.trim()) return;
    const { lines, baseSize, lineHeight, anchorY, widest, padX, padY } = layoutCutCaption(context, text, width, height, style);
    context.textAlign = "center";
    context.textBaseline = "alphabetic";
    context.lineJoin = "round";

    if (style === "cinema_bar") {
        const blockHeight = lines.length * lineHeight;
        const boxY = anchorY - blockHeight + (lineHeight - baseSize) * 0.45 - padY;
        const boxW = Math.min(width * 0.92, widest + padX * 2);
        const boxH = blockHeight + padY * 1.8;
        const boxX = (width - boxW) / 2;
        const radius = Math.round(baseSize * 0.28);
        context.fillStyle = "rgba(12, 12, 14, 0.76)";
        context.beginPath();
        context.roundRect(boxX, boxY, boxW, boxH, radius);
        context.fill();
        context.fillStyle = "#ffffff";
        lines.forEach((line, index) => {
            const baseline = anchorY - (lines.length - index - 1) * lineHeight;
            context.fillText(line, width / 2, baseline);
        });
        return;
    }

    if (style === "minimal_white") {
        context.shadowColor = "rgba(0, 0, 0, 0.72)";
        context.shadowBlur = baseSize * 0.28;
        context.shadowOffsetY = Math.max(1, Math.round(baseSize * 0.06));
        context.fillStyle = "rgba(255, 255, 255, 0.96)";
        lines.forEach((line, index) => {
            const baseline = anchorY - (lines.length - index - 1) * lineHeight;
            context.fillText(line, width / 2, baseline);
        });
        context.shadowColor = "transparent";
        return;
    }

    if (style === "drama_gold") {
        context.lineWidth = Math.max(3, baseSize / 7);
        context.strokeStyle = "#16120c";
        context.shadowColor = "rgba(0, 0, 0, 0.55)";
        context.shadowBlur = baseSize * 0.2;
        context.shadowOffsetY = Math.max(2, Math.round(baseSize * 0.08));
        context.fillStyle = "#FFE44D";
        lines.forEach((line, index) => {
            const baseline = anchorY - (lines.length - index - 1) * lineHeight;
            context.strokeText(line, width / 2, baseline);
            context.fillText(line, width / 2, baseline);
        });
        context.shadowColor = "transparent";
        return;
    }

    context.lineWidth = baseSize / 9;
    context.strokeStyle = "#161616";
    context.fillStyle = "white";
    lines.forEach((line, index) => {
        const baseline = anchorY - (lines.length - index - 1) * lineHeight;
        context.strokeText(line, width / 2, baseline);
        context.fillText(line, width / 2, baseline);
    });
}
