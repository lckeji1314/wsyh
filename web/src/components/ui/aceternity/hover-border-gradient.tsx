import { useReducedMotion } from "motion/react";
import type { CSSProperties, ComponentPropsWithoutRef, ElementType, ReactNode } from "react";

import { cn } from "@/lib/utils";

type HoverBorderGradientProps<T extends ElementType = "button"> = {
    as?: T;
    containerClassName?: string;
    className?: string;
    duration?: number;
    clockwise?: boolean;
    children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "children">;

// Aceternity Hover Border Gradient：纯 CSS 合成层连续旋转锥形光束，避免切窗口或打开弹层后 JS 悬停态锁死卡顿。
export function HoverBorderGradient<T extends ElementType = "button">({ children, containerClassName, className, as, duration = 1, clockwise = true, style, ...props }: HoverBorderGradientProps<T>) {
    const Tag = (as || "button") as any;
    const reducedMotion = useReducedMotion();
    const spinSeconds = Math.max(2.4, duration * 2.6);

    return (
        <Tag
            {...(props as any)}
            style={
                {
                    ...style,
                    "--hbg-duration": `${spinSeconds}s`,
                    "--hbg-direction": clockwise ? "normal" : "reverse",
                } as CSSProperties
            }
            className={cn("hover-border-gradient-root group/hbg relative flex h-min w-full content-center items-center overflow-hidden p-px", containerClassName)}
        >
            <div className={cn("relative z-10 w-full rounded-[inherit]", className)}>{children}</div>
            {reducedMotion ? null : (
                <div aria-hidden="true" className="hover-border-gradient-beam-clip pointer-events-none absolute inset-0 z-0 overflow-hidden rounded-[inherit]">
                    <span className="hover-border-gradient-beam" />
                </div>
            )}
            <div aria-hidden="true" className="hover-border-gradient-highlight pointer-events-none absolute inset-0 z-0 rounded-[inherit]" />
            <div aria-hidden="true" className="pointer-events-none absolute inset-px z-[1] rounded-[inherit] bg-[var(--user-surface)]" />
        </Tag>
    );
}
