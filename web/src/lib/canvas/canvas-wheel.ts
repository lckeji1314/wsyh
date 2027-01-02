export type CanvasZoomProfile = "auto" | "standard" | "sensitive";

// 浏览器可能将一个滚轮刻度拆成若干事件。速度只依赖输入协议和用户偏好，禁止从单次幅度推断。
export function canvasWheelZoomFactor(deltaY: number, deltaMode: number, profile: CanvasZoomProfile, macPinch: boolean) {
    if (!Number.isFinite(deltaY)) return 1;
    if (profile === "auto") {
        const units = deltaMode === 0 ? 0.002 : deltaMode === 1 ? 0.05 : 1;
        return 2 ** (-deltaY * units * (macPinch ? 10 : 1));
    }
    const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 720 : 1);
    return 1.1 ** (-pixels / (profile === "sensitive" ? 24 : 72));
}

// event.timeStamp 可能使用 Unix 毫秒。无有效时间源时继续逐帧预览。
export function canvasWheelQueueDelay(received: number, stamp: number, origin: number) {
    const time = stamp > 1e12 ? stamp - origin : stamp;
    return Number.isFinite(time) && time > 0 && time <= received ? received - time : 0;
}

export function canvasWheelBacklogged(lag: number, previousLag: number) {
    return lag >= 100 && previousLag >= 100;
}

// 只对连续排队的滚轮让出绘制机会。每个事件已经按自己的锚点和边界计入相机。
// 没有更新的输入时下一帧一定执行，避免停手后再播放过时的中间位置。
export function shouldDeferCanvasWheelFrame(lag: number, previousLag: number, sinceInput: number, sincePaint: number, skipped: number) {
    if (!canvasWheelBacklogged(lag, previousLag) || sinceInput >= 18) return false;
    return lag >= 180 ? skipped < 2 && sincePaint < 80 : skipped < 1 && sincePaint < 30;
}
