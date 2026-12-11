import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { THINKING_LEVEL_LABELS, type ThinkingLevel, type ThinkingRequest } from "@/lib/text-thinking";
import "./thinking-level-slider.css";

type Props = {
    levels: ThinkingLevel[];
    value: ThinkingRequest | "";
    resolvedLevel?: ThinkingLevel | "";
    onChange: (value: ThinkingRequest) => void;
    disabled?: boolean;
};

type StarSeed = {
    x: number;
    y: number;
    r: number;
    alpha: number;
    speed: number;
    twinklePhase: number;
    twinkleRate: number;
};

const THUMB_SIZE = 12;
const THUMB_OFFSET = 2;
const MIN_FILL_WIDTH = 16;
const DEFAULT_TRACK_HEIGHT = 16;
const MAX_VELOCITY = 3.5;
const MAX_DEFORM = 0.46;
const SPRING_STIFFNESS = 400;
const SPRING_DAMPING = 23;
const GLIDE_DURATION_MS = 500;
const PRESS_DOWN_DURATION_S = 0.08;
const PRESS_UP_DURATION_S = 0.32;
const DEFORM_FOLLOW_S = 0.09;
const DRAG_IDLE_SETTLE_MS = 48;
const BAND_COUNT = 7;
const STAR_COUNT = 64;

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

function easeOutNoOvershoot(t: number): number {
    const clamped = clamp(t, 0, 1);
    return 1 - Math.pow(1 - clamped, 3.5);
}

function computeHue(ratio: number): number {
    const r = clamp(ratio, 0, 1);
    return 212 + r * r * 58;
}

function createStarSeeds(): StarSeed[] {
    let state = 0x51a7c3d9;
    const nextRand = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0xffffffff;
    };
    const stars: StarSeed[] = [];
    for (let i = 0; i < STAR_COUNT; i += 1) {
        stars.push({
            x: nextRand(),
            y: 0.12 + nextRand() * 0.76,
            r: 0.38 + nextRand() * 0.72,
            alpha: 0.22 + nextRand() * 0.5,
            speed: 0.35 + nextRand() * 0.9,
            twinklePhase: nextRand() * Math.PI * 2,
            twinkleRate: 1.4 + nextRand() * 2.4,
        });
    }
    return stars;
}

function isDarkThemeActive(): boolean {
    if (typeof document === "undefined") return false;
    return document.documentElement.classList.contains("dark");
}

function prefersReducedMotion(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function drawEffortField(ctx: CanvasRenderingContext2D, width: number, height: number, ratio: number, phase: number, stars: StarSeed[], isDark: boolean, reducedMotion: boolean) {
    if (width <= 0 || height <= 0) return;
    ctx.clearRect(0, 0, width, height);

    const r = clamp(ratio, 0, 1);
    const hue = computeHue(r);
    const startHue = hue - 12;
    const endHue = hue + 10;

    // 基底流光渐变：冷灰蓝 -> 站内 Indigo -> 淡紫（收细后降低厚重感）
    const baseGrad = ctx.createLinearGradient(0, 0, width, 0);
    if (isDark) {
        const satStart = 20 + r * 38;
        const satEnd = 28 + r * 42;
        const lightStart = 29 + r * 13;
        const lightEnd = 39 + r * 18;
        baseGrad.addColorStop(0, `hsl(${startHue.toFixed(1)}, ${satStart.toFixed(1)}%, ${lightStart.toFixed(1)}%)`);
        baseGrad.addColorStop(0.55, `hsl(${hue.toFixed(1)}, ${((satStart + satEnd) * 0.52).toFixed(1)}%, ${((lightStart + lightEnd) * 0.52).toFixed(1)}%)`);
        baseGrad.addColorStop(1, `hsl(${endHue.toFixed(1)}, ${satEnd.toFixed(1)}%, ${lightEnd.toFixed(1)}%)`);
    } else {
        const satStart = 20 + r * 36;
        const satEnd = 28 + r * 40;
        const lightStart = 50 + r * 9;
        const lightEnd = 61 + r * 11;
        baseGrad.addColorStop(0, `hsl(${startHue.toFixed(1)}, ${satStart.toFixed(1)}%, ${lightStart.toFixed(1)}%)`);
        baseGrad.addColorStop(0.55, `hsl(${hue.toFixed(1)}, ${((satStart + satEnd) * 0.52).toFixed(1)}%, ${((lightStart + lightEnd) * 0.52).toFixed(1)}%)`);
        baseGrad.addColorStop(1, `hsl(${endHue.toFixed(1)}, ${satEnd.toFixed(1)}%, ${lightEnd.toFixed(1)}%)`);
    }
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, width, height);

    // 7 条对角柔光带
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    const bandDrift = reducedMotion ? 0 : phase * 14;
    const bandSpan = width + height * 1.6;
    for (let i = 0; i < BAND_COUNT; i += 1) {
        const progress = ((i / BAND_COUNT) * bandSpan + bandDrift * (0.45 + (i % 3) * 0.22)) % bandSpan;
        const cx = progress - height * 0.8;
        const bandWidth = 10 + (i % 3) * 5;
        const bandHue = hue + (i - 3) * 4.5;
        const alpha = (isDark ? 0.11 : 0.13) + r * 0.09;
        ctx.save();
        ctx.translate(cx, height * 0.5);
        ctx.rotate(-0.48);
        const grad = ctx.createLinearGradient(-bandWidth, 0, bandWidth, 0);
        grad.addColorStop(0, `hsla(${bandHue.toFixed(1)}, 86%, 84%, 0)`);
        grad.addColorStop(0.5, `hsla(${bandHue.toFixed(1)}, 92%, 90%, ${alpha.toFixed(3)})`);
        grad.addColorStop(1, `hsla(${bandHue.toFixed(1)}, 86%, 84%, 0)`);
        ctx.fillStyle = grad;
        ctx.fillRect(-bandWidth, -height * 1.4, bandWidth * 2, height * 2.8);
        ctx.restore();
    }
    ctx.restore();

    // 64 个细微星点（积分相位保持连续）
    const starOpacityScale = (isDark ? 0.42 : 0.36) + r * 0.46;
    for (let i = 0; i < stars.length; i += 1) {
        const star = stars[i];
        const drift = reducedMotion ? 0 : (phase * 0.055 * star.speed) % 1;
        const sx = ((star.x + drift) % 1) * width;
        const sy = star.y * height;
        const twinkle = reducedMotion ? 0.82 : 0.55 + 0.45 * Math.sin(phase * star.twinkleRate + star.twinklePhase);
        const alpha = clamp(star.alpha * twinkle * starOpacityScale, 0, 0.9);
        ctx.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, star.r, 0, Math.PI * 2);
        ctx.fill();
    }

    // 顶部柔和内高光
    const topSheen = ctx.createLinearGradient(0, 0, 0, height);
    topSheen.addColorStop(0, isDark ? "rgba(255, 255, 255, 0.11)" : "rgba(255, 255, 255, 0.2)");
    topSheen.addColorStop(0.45, "rgba(255, 255, 255, 0)");
    topSheen.addColorStop(1, "rgba(15, 23, 42, 0.09)");
    ctx.fillStyle = topSheen;
    ctx.fillRect(0, 0, width, height);
}

export function ThinkingLevelSlider({ levels, value, resolvedLevel, onChange, disabled = false }: Props) {
    const id = useId();
    const trackRef = useRef<HTMLDivElement | null>(null);
    const fillRef = useRef<HTMLDivElement | null>(null);
    const thumbRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const redrawRef = useRef<(() => void) | null>(null);

    const dragging = useRef(false);
    const pending = useRef(0);
    const [draft, setDraft] = useState<number | null>(null);
    const stars = useMemo(createStarSeeds, []);

    const options = useMemo<ThinkingRequest[]>(() => ["auto", ...levels], [levels]);
    const maxIndex = Math.max(1, options.length - 1);
    const automatic = !value || value === "auto";
    const effective = resolvedLevel || (value === "deep" ? levels.filter((level) => level !== "off" && level !== "max").at(-1) : value);
    const savedIndex = levels.length ? (automatic ? 0 : Math.max(1, options.indexOf(effective as ThinkingRequest))) : 0;
    const position = draft ?? savedIndex;
    const index = Math.max(0, Math.min(options.length - 1, Math.round(position)));
    const selected = options[index] ?? "auto";
    const label = selected === "auto" ? "默认" : THINKING_LEVEL_LABELS[selected as ThinkingLevel];
    const tone = selected === "max" ? "max" : selected === "off" || selected === "auto" ? "off" : "on";
    const targetRatio = levels.length ? clamp(position / maxIndex, 0, 1) : 0;
    const isMaxLevel = levels.length > 0 && targetRatio >= 0.995;
    const activeHue = computeHue(targetRatio);

    // 动画与物理状态全部收口在 ref，避免逐帧触发 React 重渲染
    const motionRef = useRef({
        visualRatio: targetRatio,
        targetRatio,
        glideStartRatio: targetRatio,
        glideStartTime: 0,
        gliding: false,
        pressed: false,
        pressScale: 1,
        deform: 0,
        deformVel: 0,
        dragVelocity: 0,
        lastDragRatio: targetRatio,
        lastDragTime: 0,
        phase: 0,
        trackWidth: 0,
        trackHeight: DEFAULT_TRACK_HEIGHT,
        reducedMotion: false,
    });

    // 受控值或拖动目标变化时驱动 500ms 无超调滑行或连续跟随
    useEffect(() => {
        const m = motionRef.current;
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (dragging.current) {
            const dtMs = Math.max(4, now - m.lastDragTime);
            const instantVel = ((targetRatio - m.lastDragRatio) / (dtMs / 1000)) * 0.9;
            m.dragVelocity = clamp(instantVel, -MAX_VELOCITY, MAX_VELOCITY);
            m.lastDragRatio = targetRatio;
            m.lastDragTime = now;
            m.targetRatio = targetRatio;
            m.visualRatio = targetRatio;
            m.gliding = false;
            if (m.reducedMotion) {
                redrawRef.current?.();
            }
        } else if (Math.abs(targetRatio - m.targetRatio) > 0.0001) {
            m.glideStartRatio = m.visualRatio;
            m.targetRatio = targetRatio;
            m.glideStartTime = now;
            m.gliding = !m.reducedMotion;
            if (m.reducedMotion) {
                m.visualRatio = targetRatio;
                redrawRef.current?.();
            }
        }
    }, [targetRatio]);

    useEffect(() => {
        if (!levels.length) return;
        const trackEl = trackRef.current;
        const fillEl = fillRef.current;
        const thumbEl = thumbRef.current;
        const canvasEl = canvasRef.current;
        if (!trackEl || !fillEl || !thumbEl || !canvasEl) return;

        const m = motionRef.current;
        m.reducedMotion = prefersReducedMotion();

        let rafId = 0;
        let lastFrameTime = typeof performance !== "undefined" ? performance.now() : Date.now();
        let canvasPixelW = 0;
        let canvasPixelH = 0;
        let mounted = true;

        const syncSize = () => {
            const rect = trackEl.getBoundingClientRect();
            m.trackWidth = rect.width > 0 ? rect.width : 160;
            m.trackHeight = rect.height > 0 ? rect.height : DEFAULT_TRACK_HEIGHT;
            const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
            const nextW = Math.max(1, Math.round(m.trackWidth * dpr));
            const nextH = Math.max(1, Math.round(m.trackHeight * dpr));
            if (nextW !== canvasPixelW || nextH !== canvasPixelH) {
                canvasPixelW = nextW;
                canvasPixelH = nextH;
                canvasEl.width = nextW;
                canvasEl.height = nextH;
            }
            canvasEl.style.width = `${m.trackWidth}px`;
            canvasEl.style.height = `${m.trackHeight}px`;
        };

        const applyVisualFrame = () => {
            const width = m.trackWidth > 0 ? m.trackWidth : 160;
            const height = m.trackHeight > 0 ? m.trackHeight : DEFAULT_TRACK_HEIGHT;
            const ratio = clamp(m.visualRatio, 0, 1);
            const travel = Math.max(0, width - THUMB_SIZE - THUMB_OFFSET * 2);
            const thumbX = THUMB_OFFSET + travel * ratio;
            const fillWidth = Math.min(width, Math.max(MIN_FILL_WIDTH, thumbX + THUMB_SIZE + THUMB_OFFSET));

            fillEl.style.width = `${fillWidth.toFixed(2)}px`;
            thumbEl.style.left = "0px";

            const d = m.reducedMotion ? 0 : clamp(m.deform, -MAX_DEFORM, MAX_DEFORM);
            const absD = Math.abs(d);
            const scaleX = m.pressScale * (1 + absD * 0.3);
            const scaleY = m.pressScale * (1 - absD * 0.14);
            const skewDeg = -d * 9;
            const offsetX = d * 4.5;
            thumbEl.style.transform = `translate3d(${(thumbX + offsetX).toFixed(2)}px, 0, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)}) skewX(${skewDeg.toFixed(2)}deg)`;

            const ctx = typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;
            if (ctx) {
                const dpr = canvasPixelW / Math.max(1, width);
                ctx.save();
                ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
                drawEffortField(ctx, width, height, ratio, m.phase, stars, isDarkThemeActive(), m.reducedMotion);
                ctx.restore();
            }
        };

        const tick = (now: number) => {
            if (!mounted) return;
            const dt = clamp((now - lastFrameTime) / 1000, 0.001, 0.05);
            lastFrameTime = now;

            if (m.reducedMotion) {
                m.visualRatio = m.targetRatio;
                m.gliding = false;
                m.pressScale = 1;
                m.deform = 0;
                m.deformVel = 0;
                m.dragVelocity = 0;
                applyVisualFrame();
                return;
            }

            // 1. 位置 500ms 无超调滑行
            if (m.gliding) {
                const elapsed = now - m.glideStartTime;
                const t = clamp(elapsed / GLIDE_DURATION_MS, 0, 1);
                m.visualRatio = m.glideStartRatio + (m.targetRatio - m.glideStartRatio) * easeOutNoOvershoot(t);
                if (t >= 1) {
                    m.visualRatio = m.targetRatio;
                    m.gliding = false;
                }
            }

            // 2. 按下 80ms 缩至 0.96，松手 320ms 恢复
            const targetScale = m.pressed ? 0.96 : 1;
            const scaleTau = m.pressed ? PRESS_DOWN_DURATION_S : PRESS_UP_DURATION_S;
            m.pressScale += (targetScale - m.pressScale) * (1 - Math.exp(-dt / Math.max(0.016, scaleTau * 0.35)));
            if (Math.abs(targetScale - m.pressScale) < 0.0005) m.pressScale = targetScale;

            // 3. 速度驱动拉伸/偏移/倾斜（90ms 跟随），停顿或松手后 stiffness 400 / damping 23 弹簧归位
            const activelyMoving = dragging.current && now - m.lastDragTime < DRAG_IDLE_SETTLE_MS;
            if (activelyMoving) {
                const targetDeform = clamp(m.dragVelocity / MAX_VELOCITY, -1, 1) * MAX_DEFORM;
                const alpha = 1 - Math.exp(-dt / DEFORM_FOLLOW_S);
                const nextDeform = m.deform + (targetDeform - m.deform) * alpha;
                m.deformVel = (nextDeform - m.deform) / dt;
                m.deform = nextDeform;
            } else {
                m.dragVelocity *= Math.exp(-dt * 12);
                const force = -SPRING_STIFFNESS * m.deform - SPRING_DAMPING * m.deformVel;
                m.deformVel += force * dt;
                m.deform += m.deformVel * dt;
                if (Math.abs(m.deform) < 0.0005 && Math.abs(m.deformVel) < 0.005) {
                    m.deform = 0;
                    m.deformVel = 0;
                }
            }

            // 4. 星点积分相位：随强度与拖速连续提速
            const speedBoost = 0.35 + m.visualRatio * 1.45 + Math.min(MAX_VELOCITY, Math.abs(m.dragVelocity)) * 0.55;
            m.phase += dt * speedBoost;

            applyVisualFrame();
            if (typeof document === "undefined" || !document.hidden) {
                rafId = window.requestAnimationFrame(tick);
            }
        };

        const startLoop = () => {
            if (rafId) window.cancelAnimationFrame(rafId);
            lastFrameTime = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (m.reducedMotion) {
                applyVisualFrame();
                return;
            }
            if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
                rafId = window.requestAnimationFrame(tick);
            }
        };

        redrawRef.current = applyVisualFrame;
        syncSize();
        applyVisualFrame();
        startLoop();

        let resizeObserver: ResizeObserver | null = null;
        if (typeof ResizeObserver !== "undefined") {
            resizeObserver = new ResizeObserver(() => {
                syncSize();
                applyVisualFrame();
            });
            resizeObserver.observe(trackEl);
        }

        const handleVisibility = () => {
            if (document.hidden) {
                if (rafId) {
                    window.cancelAnimationFrame(rafId);
                    rafId = 0;
                }
            } else {
                startLoop();
            }
        };
        document.addEventListener("visibilitychange", handleVisibility);

        const mediaQuery = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
        const handleReducedMotion = () => {
            m.reducedMotion = Boolean(mediaQuery?.matches);
            startLoop();
        };
        mediaQuery?.addEventListener?.("change", handleReducedMotion);

        return () => {
            mounted = false;
            redrawRef.current = null;
            if (rafId && typeof window !== "undefined") window.cancelAnimationFrame(rafId);
            resizeObserver?.disconnect();
            document.removeEventListener("visibilitychange", handleVisibility);
            mediaQuery?.removeEventListener?.("change", handleReducedMotion);
        };
    }, [levels.length, stars]);

    if (!levels.length) return <span className="thinking-level-unavailable">不可调节</span>;

    const commit = () => {
        motionRef.current.pressed = false;
        if (!dragging.current) return;
        dragging.current = false;
        const nextIndex = Math.max(0, Math.min(options.length - 1, Math.round(pending.current)));
        if (!disabled && nextIndex !== savedIndex) {
            onChange(options[nextIndex]);
        }
        setDraft(null);
    };

    const cancelGesture = () => {
        motionRef.current.pressed = false;
        if (!dragging.current) return;
        dragging.current = false;
        setDraft(null);
    };

    return (
        <div className="thinking-level-slider" data-tone={tone} data-max={isMaxLevel || undefined} data-disabled={disabled || undefined} style={{ "--thinking-hue": activeHue.toFixed(1) } as CSSProperties}>
            <div ref={trackRef} className="thinking-level-track" style={{ "--thinking-fraction": targetRatio } as CSSProperties}>
                <div className="thinking-level-rail" aria-hidden="true">
                    <div ref={fillRef} className="thinking-level-fill">
                        <canvas ref={canvasRef} className="thinking-level-canvas" />
                    </div>
                    <div className="thinking-level-dots">
                        {options.map((level, point) => (
                            <i key={level} data-filled={point <= position || undefined} />
                        ))}
                    </div>
                </div>
                <div ref={thumbRef} className="thinking-level-thumb" aria-hidden="true" />
                <input
                    id={id}
                    type="range"
                    min={0}
                    max={options.length - 1}
                    step="any"
                    value={position}
                    disabled={disabled}
                    aria-label="思考等级"
                    aria-valuemin={0}
                    aria-valuemax={options.length - 1}
                    aria-valuenow={index}
                    aria-valuetext={label}
                    onPointerDown={(event) => {
                        if (disabled || event.button !== 0) return;
                        event.stopPropagation();
                        dragging.current = true;
                        pending.current = savedIndex;
                        motionRef.current.pressed = true;
                        motionRef.current.lastDragRatio = targetRatio;
                        motionRef.current.lastDragTime = typeof performance !== "undefined" ? performance.now() : Date.now();
                        setDraft(savedIndex);
                        event.currentTarget.setPointerCapture?.(event.pointerId);
                    }}
                    onChange={(event) => {
                        const next = Number(event.target.value);
                        pending.current = next;
                        // 拖动只更新当前滑块预览；松手才提交新档位。
                        if (dragging.current) {
                            setDraft(next);
                        } else {
                            const nextIndex = Math.max(0, Math.min(options.length - 1, Math.round(next)));
                            if (!disabled && nextIndex !== savedIndex) onChange(options[nextIndex]);
                        }
                    }}
                    onPointerUp={commit}
                    onLostPointerCapture={commit}
                    onPointerCancel={cancelGesture}
                    onBlur={commit}
                    onKeyDown={(event) => {
                        if (disabled) return;
                        const next =
                            event.key === "Home"
                                ? 0
                                : event.key === "End"
                                  ? options.length - 1
                                  : ["ArrowRight", "ArrowUp"].includes(event.key)
                                    ? Math.min(index + 1, options.length - 1)
                                    : ["ArrowLeft", "ArrowDown"].includes(event.key)
                                      ? Math.max(index - 1, 0)
                                      : undefined;
                        if (next === undefined) return;
                        event.preventDefault();
                        event.stopPropagation();
                        if (next !== savedIndex) onChange(options[next]);
                    }}
                />
            </div>
            <label htmlFor={id} className="thinking-level-value">
                {label}
            </label>
        </div>
    );
}
