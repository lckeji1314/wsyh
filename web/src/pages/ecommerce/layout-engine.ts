import { commerceCopyLayout } from "./copy-layout";

export type LayoutOptions = {
    copy: string;
    position: "top" | "bottom";
    font: "sans" | "serif";
    size: number;
    /** Relative to the uncropped original. The paragraph index is one-based, excluding empty rows. */
    anchor?: { x: number; y: number; line: number };
};

export type LayoutMetrics = {
    size: number;
    lineCount: number;
    bandHeight: number;
    width: number;
    height: number;
    estimatedBytes: number;
    photo: { x: number; y: number; width: number; height: number };
};

// A small sample of the actual preview is enough to flag an abrupt change in palette.
// It cannot establish product colour, SKU identity or an advertising verdict.
export function layoutPalette(pixels: Uint8ClampedArray) {
    const bins = new Array<number>(64).fill(0);
    let weight = 0;
    for (let i = 0; i + 3 < pixels.length; i += 4) {
        const alpha = pixels[i + 3] / 255;
        const bin = ((pixels[i] >> 6) << 4) | ((pixels[i + 1] >> 6) << 2) | (pixels[i + 2] >> 6);
        bins[bin] += alpha;
        weight += alpha;
    }
    return weight ? bins.map((n) => n / weight) : undefined;
}

export function paletteChange(a?: number[], b?: number[]) {
    if (!a || !b || a.length !== 64 || b.length !== 64) return undefined;
    // Total variation between normalized histograms. Use as a review hint only.
    return a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / 2;
}

export function previewPalette(image: HTMLImageElement) {
    if (!image.naturalWidth || !image.naturalHeight) return;
    try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 24;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(image, 0, 0, 24, 24);
        return layoutPalette(ctx.getImageData(0, 0, 24, 24).data);
    } catch {
        // A cross-origin image may be displayable but not readable in a canvas.
        return undefined;
    }
}

export function layoutMinimumSize(width: number) {
    return Math.max(12, Math.ceil(width / 40));
}

export function layoutEstimateBytes(width: number, height: number) {
    if (![width, height].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error("请提供有效的图片像素尺寸");
    // Decoded source, composition canvas and an encoder buffer. Check before allocating the output canvas.
    const bytes = width * height * 4 * 3;
    if (Math.max(width, height) > 16384 || bytes > 384 * 1024 * 1024) throw new Error("单屏图片超出排版内存预算，请降低分辨率或分屏制作");
    return bytes;
}

const fontFamilies = {
    sans: '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", Arial, sans-serif',
    serif: '"Noto Serif SC", "Songti SC", SimSun, Georgia, serif',
};

function layoutFont(options: LayoutOptions, size: number, heading: boolean) {
    return (heading ? "700 " : "500 ") + size + "px " + fontFamilies[options.font];
}

function validateOptions(options: LayoutOptions, width: number, height: number) {
    layoutEstimateBytes(width, height);
    if (!options.copy.trim()) throw new Error("请先填写要排版的文案");
    if (new TextEncoder().encode(options.copy).length > 32000 || /[\ufffd\p{Cs}]/u.test(options.copy)) throw new Error("文案过长或含有损坏字符，请校对后再排版");
    if (!["top", "bottom"].includes(options.position) || !["sans", "serif"].includes(options.font)) throw new Error("请重新选择文案位置与字体");
    if (!Number.isSafeInteger(options.size) || options.size < 0 || options.size > height) throw new Error("字号无效，请选择自动或输入合适的像素值");
    const anchor = options.anchor;
    if (anchor && (![anchor.x, anchor.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) || !Number.isSafeInteger(anchor.line) || anchor.line < 1)) {
        throw new Error("标注位置或段落无效，请重新选择");
    }
}

// Preflight and rendering use the same line boxes and image transform at the actual output resolution.
export function measureLayout(context: CanvasRenderingContext2D, options: LayoutOptions, width: number, height: number) {
    validateOptions(options, width, height);
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    const measure = (text: string, size: number, heading: boolean, rtl: boolean) => {
        context.font = layoutFont(options, size, heading);
        context.direction = rtl ? "rtl" : "ltr";
        const box = context.measureText(text);
        const left = Math.max(0, box.actualBoundingBoxLeft);
        const right = Math.max(box.width, box.actualBoundingBoxRight);
        const ascent = Math.max(0, box.actualBoundingBoxAscent);
        const descent = Math.max(0, box.actualBoundingBoxDescent);
        if (![left, right, ascent, descent].every(Number.isFinite)) throw new Error("浏览器无法测量字体边界，请更换浏览器重试");
        return { width: left + right, height: ascent + descent, left, ascent };
    };
    const block = commerceCopyLayout(options.copy, width, height, measure, { size: options.size, minSize: layoutMinimumSize(width), autoSize: Math.round(width * 0.035) });
    const bandHeight = Math.ceil(block.barHeight);
    const atTop = options.position === "top";
    let y = (atTop ? 0 : height - bandHeight) + block.padding;
    const margin = width * 0.06;
    const lines = block.lines.map((line) => {
        const bounds = measure(line.text, line.size, line.heading, line.rtl);
        const x = (line.rtl ? width - margin - bounds.width : margin) + bounds.left;
        const baseline = y + (line.height - bounds.height) / 2 + bounds.ascent;
        const middle = y + line.height / 2;
        if (bounds.width > width - margin * 2 + 0.001 || bounds.height > line.height || y + line.height > (atTop ? bandHeight : height)) throw new Error("文案超出排版安全区域，请调整字号或分屏");
        y += line.height;
        return { ...line, x, baseline, middle };
    });
    const expected = options.copy
        .split(/\r\n?|\n/)
        .map((line) => line.trim())
        .join("");
    if (lines.map((line) => line.text).join("") !== expected) throw new Error("排版文字与文案不一致，请重新校对");
    const scale = (height - bandHeight) / height;
    const photo = { x: (width * (1 - scale)) / 2, y: atTop ? bandHeight : 0, width: width * scale, height: height - bandHeight };
    const metrics: LayoutMetrics = { width, height, size: block.size, estimatedBytes: layoutEstimateBytes(width, height), lineCount: lines.length, bandHeight, photo };
    const anchor = options.anchor;
    if (!anchor) return { metrics, lines };
    const start = lines.find((line) => line.paragraph === anchor.line);
    if (!start) throw new Error("标注引用的文案段落不存在，请重新选择");
    const leader = {
        x: start.rtl ? width - margin / 2 : margin / 2,
        y: start.middle,
        edge: atTop ? bandHeight : height - bandHeight,
        targetX: photo.x + photo.width * anchor.x,
        targetY: photo.y + photo.height * anchor.y,
    };
    return { metrics, lines, leader };
}

async function prepareLayout(options: LayoutOptions, width: number, height: number) {
    validateOptions(options, width, height);
    if (typeof document === "undefined" || !document.fonts?.load) throw new Error("当前环境不支持字体加载检查，请使用浏览器完成排版");
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("浏览器无法创建文字测量画布");
    const size = options.size || layoutMinimumSize(width);
    await Promise.all([document.fonts.load(layoutFont(options, size, false), options.copy), document.fonts.load(layoutFont(options, size * 1.15, true), options.copy)]);
    await document.fonts.ready;
    return measureLayout(context, options, width, height);
}

export async function layoutPreflight(options: LayoutOptions, width: number, height: number): Promise<LayoutMetrics> {
    return (await prepareLayout(options, width, height)).metrics;
}

export async function drawLayout(canvas: HTMLCanvasElement, source: ImageBitmap, options: LayoutOptions): Promise<LayoutMetrics> {
    const { metrics, lines, leader } = await prepareLayout(options, source.width, source.height);
    const { width, height, photo } = metrics;
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法创建排版画布，请尝试较小的图片");
    // Output colors are fixed, independent of the editor's light or dark theme.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingQuality = "high";
    context.drawImage(source, photo.x, photo.y, photo.width, photo.height);
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = "#181818";
    for (const line of lines) {
        context.direction = line.rtl ? "rtl" : "ltr";
        context.font = layoutFont(options, line.size, line.heading);
        context.fillText(line.text, line.x, line.baseline);
    }
    if (leader) {
        const stroke = Math.max(1, Math.min(width, height) / 540);
        context.lineCap = "round";
        context.beginPath();
        context.moveTo(leader.x, leader.y);
        context.lineTo(leader.x, leader.edge);
        context.lineTo(leader.targetX, leader.targetY);
        context.moveTo(leader.targetX + 3 * stroke, leader.targetY);
        context.arc(leader.targetX, leader.targetY, 3 * stroke, 0, 2 * Math.PI);
        context.lineWidth = stroke * 2.5;
        context.strokeStyle = "#ffffff";
        context.stroke();
        context.lineWidth = stroke;
        context.strokeStyle = "#181818";
        context.stroke();
    }
    return metrics;
}
