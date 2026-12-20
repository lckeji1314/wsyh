import { useId, type SVGProps } from "react";
import { cn } from "@/lib/utils";

/** 全站统一的积分符号：暖金彩色四角星（明暗主题与画布共用）。 */
export function CreditStar({ className, monochrome = false, ...props }: SVGProps<SVGSVGElement> & { monochrome?: boolean }) {
    const gradientId = `credit-star-${useId().replace(/:/g, "")}`;
    return (
        <svg viewBox="0 0 24 24" width="1em" height="1em" fill={monochrome ? "currentColor" : `url(#${gradientId})`} className={cn(!monochrome && "credit-star-icon", className)} aria-hidden="true" {...props}>
            {!monochrome ? (
                <defs>
                    <linearGradient id={gradientId} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
                        <stop stopColor="var(--credit-star-start, #fbbf24)" />
                        <stop offset="1" stopColor="var(--credit-star-end, #d97706)" />
                    </linearGradient>
                </defs>
            ) : null}
            <path d="M12 2.75c1.02 5.33 3.92 8.23 9.25 9.25-5.33 1.02-8.23 3.92-9.25 9.25-1.02-5.33-3.92-8.23-9.25-9.25 5.33-1.02 8.23-3.92 9.25-9.25Z" />
        </svg>
    );
}
