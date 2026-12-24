import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";

import { cn } from "@/lib/utils";
import "./magnet-dot-field.css";

export type MagnetDotFieldProps = {
    /** 相邻圆点的目标间距（px），容器尺寸变化时自动计算行列数。 */
    spacing?: number;
    /** SSR 或初次测算前的回退列数 / 行数。 */
    fallbackColumns?: number;
    fallbackRows?: number;
    /** 指针感知半径（px）。 */
    radius?: number;
    /** 最大向心牵引位移（px）。 */
    maxPull?: number;
    /** 静息圆点直径（px）。 */
    dotSize?: number;
    /** 中心区域静息不透明度。 */
    baseOpacity?: number;
    /**
     * 边缘羽化方向：
     * - center：向四周椭圆余弦平滑衰减至 0，消除矩形硬切边；
     * - right：焦点偏右翼，左侧靠近文案处与上下右边界均余弦衰减至 0。
     */
    maskVariant?: "center" | "right";
    /**
     * 监听指针移动的宿主容器。传入后点阵保持 pointer-events: none，
     * 鼠标在周围空白或上层卡片外缘游走时均可平滑牵引点阵。
     */
    listenRef?: RefObject<HTMLElement | null>;
    /** 暂停指针吸附并平滑回到静息态（例如用户正在输入提示词时）。 */
    paused?: boolean;
    className?: string;
    style?: CSSProperties;
};

const PADDING_PX = 14;
const MAX_TOTAL_DOTS = 1400;

function computeEdgeWeight(u: number, v: number, variant: "center" | "right"): number {
    // 四边独立余弦护栏：保证最外圈圆点在到达容器矩形边界前自然归零，绝不产生硬裁切。
    const rim = Math.min(u / 0.18, (1 - u) / 0.18, v / 0.2, (1 - v) / 0.2, 1);
    const rimSmooth = rim <= 0 ? 0 : rim * rim * (3 - 2 * rim);

    if (variant === "right") {
        // 右翼焦点在 (0.68, 0.5)，向左柔和淡出，避免突兀竖切与文字干扰。
        const dx = u < 0.68 ? (0.68 - u) / 0.64 : (u - 0.68) / 0.34;
        const dy = (v - 0.5) / 0.52;
        const radial = Math.min(1, Math.hypot(dx, dy));
        const bell = Math.cos(radial * Math.PI * 0.5);
        return Number((bell * bell * rimSmooth).toFixed(3));
    }

    const dx = (u - 0.5) / 0.5;
    const dy = (v - 0.5) / 0.5;
    const radial = Math.min(1, Math.hypot(dx, dy));
    if (radial >= 1) return 0;
    const bell = Math.cos(radial * Math.PI * 0.5);
    return Number((Math.pow(bell, 1.55) * rimSmooth).toFixed(3));
}

/**
 * MagnetDotField — 自适应加密磁吸点阵（基于 UI Moments #magnet-grid 升级版）。
 * 采用像素间距自适应铺排、三次平滑衰减力场与逐点余弦边缘羽化，消除边缘硬切断。
 */
export function MagnetDotField({ spacing = 22, fallbackColumns = 28, fallbackRows = 12, radius = 144, maxPull = 11.5, dotSize = 3, baseOpacity = 0.22, maskVariant = "center", listenRef, paused = false, className, style }: MagnetDotFieldProps) {
    const gridRef = useRef<HTMLDivElement>(null);
    const [gridShape, setGridShape] = useState<{ cols: number; rows: number }>({
        cols: fallbackColumns,
        rows: fallbackRows,
    });

    useEffect(() => {
        const grid = gridRef.current;
        if (!grid || typeof ResizeObserver === "undefined") return;

        const updateShape = () => {
            const innerW = Math.max(0, grid.clientWidth - PADDING_PX * 2);
            const innerH = Math.max(0, grid.clientHeight - PADDING_PX * 2);
            if (innerW <= 0 || innerH <= 0) return;

            let cols = Math.max(8, Math.round(innerW / spacing));
            let rows = Math.max(5, Math.round(innerH / spacing));
            if (cols * rows > MAX_TOTAL_DOTS) {
                const scale = Math.sqrt(MAX_TOTAL_DOTS / (cols * rows));
                cols = Math.max(8, Math.floor(cols * scale));
                rows = Math.max(5, Math.floor(rows * scale));
            }
            setGridShape((prev) => (prev.cols === cols && prev.rows === rows ? prev : { cols, rows }));
        };

        updateShape();
        const observer = new ResizeObserver(updateShape);
        observer.observe(grid);
        return () => observer.disconnect();
    }, [spacing]);

    const { cols, rows } = gridShape;

    const edgeWeights = useMemo(() => {
        const total = cols * rows;
        const weights = new Float32Array(total);
        for (let index = 0; index < total; index += 1) {
            const col = index % cols;
            const row = Math.floor(index / cols);
            const u = cols > 1 ? (col + 0.5) / cols : 0.5;
            const v = rows > 1 ? (row + 0.5) / rows : 0.5;
            weights[index] = computeEdgeWeight(u, v, maskVariant);
        }
        return weights;
    }, [cols, rows, maskVariant]);

    useEffect(() => {
        const grid = gridRef.current;
        if (!grid || typeof window === "undefined") return;
        const motionMedia = window.matchMedia?.("(prefers-reduced-motion: reduce)");
        if (motionMedia?.matches) return;

        const target = listenRef?.current ?? grid;
        const nodes = Array.from(grid.querySelectorAll<HTMLSpanElement>(".magnet-dot-field-node"));
        if (!nodes.length) return;

        let frame = 0;
        let pointerX = 0;
        let pointerY = 0;
        let active = false;

        const resetNodes = () => {
            active = false;
            grid.classList.remove("is-tracking");
            for (const node of nodes) {
                node.style.setProperty("--x", "0px");
                node.style.setProperty("--y", "0px");
                node.style.setProperty("--p", "0");
            }
        };

        const updateNodes = () => {
            frame = 0;
            if (!active) return;
            const rect = grid.getBoundingClientRect();
            const innerW = rect.width - PADDING_PX * 2;
            const innerH = rect.height - PADDING_PX * 2;
            if (innerW <= 0 || innerH <= 0) return;

            const localX = pointerX - rect.left - PADDING_PX;
            const localY = pointerY - rect.top - PADDING_PX;
            if (localX < -radius || localX > innerW + radius || localY < -radius || localY > innerH + radius) {
                resetNodes();
                return;
            }

            grid.classList.add("is-tracking");
            const cellW = innerW / cols;
            const cellH = innerH / rows;

            for (let index = 0; index < nodes.length; index += 1) {
                const edge = edgeWeights[index] ?? 0;
                const node = nodes[index];
                if (edge <= 0.01) continue;

                const col = index % cols;
                const row = Math.floor(index / cols);
                const cx = (col + 0.5) * cellW;
                const cy = (row + 0.5) * cellH;
                const dx = localX - cx;
                const dy = localY - cy;
                const dist = Math.hypot(dx, dy);

                if (dist < radius) {
                    const linear = 1 - dist / radius;
                    // Smoothstep 三次平滑曲线：中心饱满群聚，光圈外缘零突变融入静息点阵。
                    const smooth = linear * linear * (3 - 2 * linear);
                    // 越靠近外缘羽化带，位移与缩放同步收敛，防止任何圆点冲出边界。
                    const damper = 0.35 + 0.65 * edge;
                    const ux = dx / (dist || 1);
                    const uy = dy / (dist || 1);
                    const pull = smooth * maxPull * damper;
                    node.style.setProperty("--x", `${(ux * pull).toFixed(2)}px`);
                    node.style.setProperty("--y", `${(uy * pull).toFixed(2)}px`);
                    node.style.setProperty("--p", (smooth * damper).toFixed(3));
                } else {
                    node.style.setProperty("--x", "0px");
                    node.style.setProperty("--y", "0px");
                    node.style.setProperty("--p", "0");
                }
            }
        };

        if (paused) {
            resetNodes();
            return;
        }

        const handlePointerMove = (event: PointerEvent) => {
            if (event.pointerType === "touch") return;
            pointerX = event.clientX;
            pointerY = event.clientY;
            active = true;
            if (!frame) frame = window.requestAnimationFrame(updateNodes);
        };

        const handlePointerLeave = () => {
            if (frame) {
                window.cancelAnimationFrame(frame);
                frame = 0;
            }
            resetNodes();
        };

        target.addEventListener("pointermove", handlePointerMove, { passive: true });
        target.addEventListener("pointerleave", handlePointerLeave);
        return () => {
            if (frame) window.cancelAnimationFrame(frame);
            target.removeEventListener("pointermove", handlePointerMove);
            target.removeEventListener("pointerleave", handlePointerLeave);
        };
    }, [cols, rows, radius, maxPull, edgeWeights, listenRef, paused]);

    return (
        <div
            ref={gridRef}
            aria-hidden="true"
            className={cn("magnet-dot-field", !listenRef && "is-interactive", className)}
            style={
                {
                    "--magnet-cols": cols,
                    "--magnet-rows": rows,
                    "--magnet-dot-size": `${dotSize}px`,
                    "--magnet-base-opacity": baseOpacity,
                    "--magnet-base-opacity-dark": Math.max(0.15, baseOpacity - 0.025),
                    ...style,
                } as CSSProperties
            }
        >
            {Array.from({ length: cols * rows }, (_, index) => (
                <span key={index} className="magnet-dot-field-node" style={{ "--edge": edgeWeights[index] ?? 0 } as CSSProperties} />
            ))}
        </div>
    );
}
