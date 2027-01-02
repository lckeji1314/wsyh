import { describe, expect, test } from "bun:test";
import { commerceCopyLayout } from "../src/pages/ecommerce/copy-layout";
import { layoutPalette, paletteChange, layoutEstimateBytes, layoutMinimumSize, measureLayout, type LayoutOptions } from "../src/pages/ecommerce/layout-engine";

const standard: LayoutOptions = { copy: "保温杯\n容量 500 mL", position: "bottom", font: "sans", size: 0 };

// Fixed glyph metrics test geometry without assuming installed fonts or a graphical browser.
function layout(options: Partial<LayoutOptions> = {}, width = 1000, height = 1200) {
    const context = {
        font: "",
        measureText(text: string) {
            const size = Number(this.font.match(/([\d.]+)px/)?.[1]);
            const extent = Array.from(text).length * size;
            return { width: extent, actualBoundingBoxLeft: 2, actualBoundingBoxRight: extent + 1, actualBoundingBoxAscent: size, actualBoundingBoxDescent: size * 0.35 };
        },
    };
    return measureLayout(context as unknown as CanvasRenderingContext2D, { ...standard, ...options }, width, height);
}

describe("commerce precise copy layout", () => {
    test("distinguishes palette transitions from unavailable pixels without judging SKU colour", () => {
        const light = layoutPalette(new Uint8ClampedArray([240, 245, 248, 255, 0, 0, 0, 0]));
        const dark = layoutPalette(new Uint8ClampedArray([5, 8, 9, 255]));
        expect(paletteChange(light, dark)).toBe(1);
        expect(paletteChange(light, light)).toBe(0);
        expect(paletteChange(dark, layoutPalette(new Uint8ClampedArray(4)))).toBeUndefined();
    });
    test("wraps whole words and grapheme clusters without losing or duplicating copy", () => {
        const copy = "保温杯 ☕\r\nProtective lid, 500 mL | cafe\u0301 👩‍🔬".repeat(2);
        const { lines } = layout({ copy });
        expect(lines.length).toBeGreaterThan(3);
        expect(lines.map((line) => line.text).join("")).toBe(copy.replaceAll("\r\n", ""));
        expect(lines.some((line) => line.text.includes("cafe\u0301"))).toBe(true);
        expect(lines.some((line) => line.text.includes("👩‍🔬"))).toBe(true);
        expect(lines.some((line) => line.text.includes("Protective"))).toBe(true);
    });

    test("Arabic follows paragraph direction, leaves the safe margin and avoids adjacent lines", () => {
        const { lines } = layout({ copy: "زجاجة\nCapacity 500 mL\n瓶口尺寸" });
        expect(lines.map((line) => line.rtl)).toEqual([true, false, false]);
        expect(lines[0].x + Array.from(lines[0].text).length * lines[0].size + 1).toBeCloseTo(940);
        expect(lines[1].x - 2).toBe(60);
        for (const [index, line] of lines.entries()) {
            const next = lines[index + 1];
            if (next) expect(line.baseline + line.size * 0.35).toBeLessThan(next.baseline - next.size);
        }
    });

    for (const position of ["top", "bottom"] as const) {
        test(position + " band protects the entire photo and maps callouts from original coordinates", () => {
            const { metrics, lines, leader } = layout({ position, anchor: { line: 2, x: 0.8, y: 0.4 } });
            const { photo, bandHeight } = metrics;
            expect(photo.width / photo.height).toBeCloseTo(1000 / 1200);
            expect(photo.x * 2 + photo.width).toBeCloseTo(1000);
            expect(photo.y).toBe(position === "top" ? bandHeight : 0);
            expect(photo.height + bandHeight).toBe(1200);
            for (const line of lines) {
                if (position === "top") expect(line.middle + line.height / 2).toBeLessThan(photo.y);
                else expect(line.middle - line.height / 2).toBeGreaterThan(photo.height);
            }
            expect(leader?.y).toBe(lines[1].middle);
            expect(leader?.targetX).toBeCloseTo(photo.x + 0.8 * photo.width);
            expect(leader?.targetY).toBeCloseTo(photo.y + 0.4 * photo.height);
        });
    }

    test("rejects out-of-range and orphaned parameter labels", () => {
        expect(() => layout({ anchor: { line: 1, x: NaN, y: 0 } })).toThrow("标注位置");
        expect(() => layout({ anchor: { line: 1, x: 0, y: 1.1 } })).toThrow("标注位置");
        expect(() => layout({ anchor: { line: 3, x: 0, y: 1 } })).toThrow("段落不存在");
    });

    test("auto layout respects the readability floor while explicit size cannot silently shrink", () => {
        const auto = layout({ copy: "第一屏\n" + "容量".repeat(80) });
        expect(auto.metrics.size).toBeGreaterThanOrEqual(layoutMinimumSize(1000));
        expect(auto.metrics.bandHeight).toBeLessThanOrEqual(1200 * 0.42);
        expect(layout({ size: 42 }).metrics.size).toBe(42);
        expect(() => layout({ size: 24 })).toThrow("字号过小");
        expect(() => layout({ size: 80, copy: "规格尺寸".repeat(30) })).toThrow("未被截断");
        expect(() => layout({ copy: "不应截断".repeat(300) })).toThrow("未被截断");
        expect(() => layout({ copy: "   " })).toThrow("填写");
        expect(() => layout({ copy: "\ufffd" })).toThrow("损坏字符");
    });

    test("an oversize glyph is rejected even when it is the first character", () => {
        expect(() => commerceCopyLayout("货", 320, 400, () => 300)).toThrow("未被截断");
    });

    test("checks pixel count and side length before output allocation", () => {
        expect(layoutEstimateBytes(1024, 768)).toBe(1024 * 768 * 12);
        expect(() => layoutEstimateBytes(8192, 8192)).toThrow("内存预算");
        expect(() => layoutEstimateBytes(16385, 500)).toThrow("内存预算");
        expect(() => layoutEstimateBytes(0, 500)).toThrow("像素尺寸");
    });
});
