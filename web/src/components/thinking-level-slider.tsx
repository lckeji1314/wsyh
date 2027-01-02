import { useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { THINKING_LEVEL_LABEL_KEYS, type ThinkingLevel, type ThinkingRequest } from "@/lib/text-thinking";
import "./thinking-level-slider.css";

type Props = {
    levels: ThinkingLevel[];
    value: ThinkingRequest | "";
    resolvedLevel?: ThinkingLevel | "";
    onChange: (value: ThinkingRequest) => void;
    disabled?: boolean;
};

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

export function ThinkingLevelSlider({ levels, value, resolvedLevel, onChange, disabled = false }: Props) {
    const { t } = useTranslation();
    const id = useId();
    const dragging = useRef(false);
    const pending = useRef(0);
    const [draft, setDraft] = useState<number | null>(null);
    const [isDragging, setIsDragging] = useState(false);

    const options = useMemo<Array<ThinkingLevel | "auto">>(() => ["auto", ...levels], [levels]);
    const maxIndex = Math.max(1, options.length - 1);
    const automatic = !value || value === "auto";
    const effective = resolvedLevel || (value === "deep" ? levels.filter((level) => level !== "off" && level !== "max").at(-1) : value);
    const savedIndex = levels.length ? (automatic ? 0 : Math.max(1, options.indexOf(effective as ThinkingLevel))) : 0;
    const position = clamp(draft ?? savedIndex, 0, maxIndex);
    const index = Math.max(0, Math.min(options.length - 1, Math.round(position)));
    const selected = options[index] ?? "auto";
    const label = t(THINKING_LEVEL_LABEL_KEYS[selected]);
    const tone = selected === "max" ? "max" : selected === "off" || selected === "auto" ? "off" : "on";
    const targetRatio = levels.length ? clamp(position / maxIndex, 0, 1) : 0;
    const isMaxLevel = levels.length > 0 && selected === "max";

    if (!levels.length) return <span className="thinking-level-unavailable">{t("create.composer.notAdjustable")}</span>;

    const commit = () => {
        if (!dragging.current) return;
        dragging.current = false;
        setIsDragging(false);
        const nextIndex = Math.max(0, Math.min(options.length - 1, Math.round(pending.current)));
        if (!disabled && nextIndex !== savedIndex) {
            onChange(options[nextIndex]);
        }
        setDraft(null);
    };

    const cancelGesture = () => {
        if (!dragging.current) return;
        dragging.current = false;
        setIsDragging(false);
        setDraft(null);
    };

    return (
        <div
            className="thinking-level-slider"
            data-tone={tone}
            data-max={isMaxLevel || undefined}
            data-dragging={isDragging || undefined}
            data-disabled={disabled || undefined}
            style={
                {
                    "--thinking-count": options.length,
                    "--thinking-pos": position,
                    "--thinking-fraction": targetRatio,
                } as CSSProperties
            }
        >
            <div className="thinking-level-track">
                <div className="thinking-level-rail" aria-hidden="true">
                    <div className="thinking-level-thumb" />
                    <div className="thinking-level-stops">
                        {options.map((option, point) => {
                            const optionLabel = t(THINKING_LEVEL_LABEL_KEYS[option]);
                            const active = point === index;
                            return (
                                <span key={option} className="thinking-level-stop" data-active={active || undefined} data-stop-max={option === "max" || undefined}>
                                    {option === "max" ? <i className="thinking-level-max-dot" /> : null}
                                    <span className="thinking-level-stop-text">{optionLabel}</span>
                                </span>
                            );
                        })}
                    </div>
                </div>
                <input
                    id={id}
                    type="range"
                    min={0}
                    max={options.length - 1}
                    step="any"
                    value={position}
                    disabled={disabled}
                    aria-label={t("create.composer.thinkingLevel")}
                    aria-valuemin={0}
                    aria-valuemax={options.length - 1}
                    aria-valuenow={index}
                    aria-valuetext={label}
                    onPointerDown={(event) => {
                        if (disabled || event.button !== 0) return;
                        event.stopPropagation();
                        dragging.current = true;
                        pending.current = savedIndex;
                        setIsDragging(true);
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
            <label htmlFor={id} className="thinking-level-value sr-only">
                {label}
            </label>
        </div>
    );
}
