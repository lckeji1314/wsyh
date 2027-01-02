import { expect, test } from "bun:test";
import { canvasWheelZoomFactor, canvasWheelQueueDelay, shouldDeferCanvasWheelFrame } from "@/lib/canvas/canvas-wheel";
import { CANVAS_WHEEL_GESTURE_IDLE_MS, CANVAS_WHEEL_HOVER_MS, createCanvasWheelIntent } from "@/lib/canvas/canvas-wheel-intent";
test("缩放倍率在常见滚轮步长和系统缩放比例下与拆包方式无关", () => {
    for (const profile of ["auto", "standard", "sensitive"] as const) {
        for (const delta of [0.5, 4, 12, 37, 67, 83, 98, 99, 100, 101, -100, 120, -120, 124.999998, 125, 131, 250, -250, 300]) {
            const full = canvasWheelZoomFactor(delta, 0, profile, false);
            expect(full).toBeCloseTo(canvasWheelZoomFactor(delta / 2, 0, profile, false) ** 2, 12);
            expect(full * canvasWheelZoomFactor(-delta, 0, profile, false)).toBeCloseTo(1, 12);
        }
        for (const delta of [NaN, Infinity, 0]) expect(canvasWheelZoomFactor(delta, 0, profile, false)).toBe(1);
    }
});
test("自动档按像素、行和页处理，固定档保留可预测的捏合速度", () => {
    expect(canvasWheelZoomFactor(-1, 2, "auto", false)).toBe(2);
    expect(canvasWheelZoomFactor(-20, 1, "auto", false)).toBe(2);
    expect(canvasWheelZoomFactor(-50, 0, "auto", true)).toBe(2);
    expect(canvasWheelZoomFactor(-500, 0, "auto", false)).toBe(2);
    expect(canvasWheelZoomFactor(-1.5, 1, "sensitive", false)).toBeCloseTo(1.1, 12);
    expect(canvasWheelZoomFactor(-0.1, 2, "standard", false)).toBeCloseTo(1.1, 12);
    expect(30 * canvasWheelZoomFactor(-10, 0, "sensitive", true)).toBeCloseTo(31.21535, 5);
});
test("requires a settled hover and an idle boundary before handing a new wheel gesture to text", () => {
    const target = {};
    const intent = createCanvasWheelIntent<object>();
    const point = { clientX: 20, clientY: 30 };

    intent.move(target, point, 0);
    expect(intent.resolve(target, point, 0)).toBe("canvas");
    expect(intent.resolve(target, point, CANVAS_WHEEL_HOVER_MS)).toBe("canvas");
    expect(intent.resolve(target, point, CANVAS_WHEEL_HOVER_MS + CANVAS_WHEEL_GESTURE_IDLE_MS)).toBe("scroll");
    expect(intent.resolve(target, point, CANVAS_WHEEL_HOVER_MS + CANVAS_WHEEL_GESTURE_IDLE_MS + 20)).toBe("scroll");
});

test("keeps a fast canvas gesture while crossing a text target", () => {
    const target = {};
    const intent = createCanvasWheelIntent<object>();
    const canvasPoint = { clientX: 0, clientY: 0 };
    const textPoint = { clientX: 40, clientY: 40 };

    expect(intent.resolve(null, canvasPoint, 0)).toBe("canvas");
    intent.move(target, textPoint, 20);
    expect(intent.resolve(target, textPoint, 80)).toBe("canvas");
    expect(intent.resolve(target, textPoint, 150)).toBe("canvas");
});

test("modifier wheel can reclaim a text target without changing its scroll owner", () => {
    const target = {};
    const intent = createCanvasWheelIntent<object>();
    const point = { clientX: 20, clientY: 30 };

    intent.move(target, point, 0);
    expect(intent.resolve(target, point, 200)).toBe("scroll");
    expect(intent.resolve(target, point, 220, true)).toBe("canvas");
    expect(intent.resolve(target, point, 260)).toBe("canvas");
});

test("滚轮排队只使用有效的同源时间，兼容 Unix 毫秒", () => {
    const origin = 1_780_000_000_000;
    expect(canvasWheelQueueDelay(356, 211, origin)).toBe(145);
    expect(canvasWheelQueueDelay(356, origin + 211, origin)).toBe(145);
    for (const t of [0, NaN, Infinity, 361, -5]) expect(canvasWheelQueueDelay(356, t, origin)).toBe(0);
});

test("正常帧、孤立的慢事件、没有新输入的末帧不等待，连续积压只合并有限次数", () => {
    expect(shouldDeferCanvasWheelFrame(28, 42, 1, 9, 0)).toBe(false);
    expect(shouldDeferCanvasWheelFrame(450, 0, 1, 9, 0)).toBe(false);
    expect(shouldDeferCanvasWheelFrame(130, 110, 2, 14, 0)).toBe(true);
    expect(shouldDeferCanvasWheelFrame(130, 110, 2, 14, 1)).toBe(false);
    expect(shouldDeferCanvasWheelFrame(320, 235, 4, 40, 1)).toBe(true);
    expect(shouldDeferCanvasWheelFrame(320, 235, 4, 40, 2)).toBe(false);
    expect(shouldDeferCanvasWheelFrame(320, 235, 4, 80, 0)).toBe(false);
    expect(shouldDeferCanvasWheelFrame(320, 235, 19, 40, 0)).toBe(false);
});
