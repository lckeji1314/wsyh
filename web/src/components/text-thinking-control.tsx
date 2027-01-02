import { useId, useRef, useState } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Popover } from "antd";
import { ThinkingLevelSlider } from "@/components/thinking-level-slider";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { resolveThinkingLevel, thinkingLevelsFor, THINKING_LEVEL_LABEL_KEYS, type ThinkingLevel, type ThinkingRequest } from "@/lib/text-thinking";

/** 思考等级悬浮面板的主体：全站唯一渲染处，供纯思考入口与创作台聚合入口共用。 */
export function ThinkingPanelBody({ levels, value, resolvedLevel, onChange, disabled }: { levels: ThinkingLevel[]; value: ThinkingRequest; resolvedLevel: ThinkingLevel | ""; onChange: (value: ThinkingRequest) => void; disabled?: boolean }) {
    if (!levels.length) return null;
    return (
        <div className="creation-thinking-inline text-thinking-panel-body">
            <ThinkingLevelSlider levels={levels} value={value} resolvedLevel={resolvedLevel} onChange={onChange} disabled={Boolean(disabled)} />
        </div>
    );
}

type TextThinkingControlProps = {
    config: Parameters<typeof modelCapabilityConfigFor>[0];
    model: string;
    value?: ThinkingRequest;
    onChange: (value: ThinkingRequest) => void;
    disabled?: boolean;
    /** 窄容器（画布节点、抽屉顶栏）用紧凑高度。 */
    compact?: boolean;
    className?: string;
};

/**
 * 文本模型思考等级的全站统一入口：与创作台主输入框「参数」芯片同源的触发样式，
 * 点开是承载 ThinkingLevelSlider 的悬浮面板。模型不支持思考时不渲染。
 */
export function TextThinkingControl({ config, model, value = "auto", onChange, disabled, compact, className }: TextThinkingControlProps) {
    const { t } = useTranslation();
    const panelId = useId();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);

    const thinking = model ? modelCapabilityConfigFor(config, model).text?.thinking : undefined;
    const levels = thinkingLevelsFor(thinking);
    if (!thinking || !levels.length) return null;

    const resolvedLevel = resolveThinkingLevel(thinking, value);
    const selectedLevel: ThinkingLevel | "auto" = value === "auto" ? "auto" : resolvedLevel || "auto";
    const levelLabel = t(THINKING_LEVEL_LABEL_KEYS[selectedLevel]);
    const title = t("create.composer.thinkingLevel");

    const focusFirstControl = () => panelRef.current?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)")?.focus({ preventScroll: true });

    return (
        <Popover
            open={open && !disabled}
            destroyOnHidden
            onOpenChange={(next) => setOpen(next && !disabled)}
            afterOpenChange={(visible) => {
                if (visible) focusFirstControl();
            }}
            trigger="click"
            placement="bottomLeft"
            arrow={false}
            classNames={{ root: "creation-control-popover", container: "creation-control-popover-surface", content: "creation-control-popover-content" }}
            content={
                <div
                    ref={panelRef}
                    id={panelId}
                    className="creation-text-settings"
                    role="dialog"
                    aria-label={title}
                    data-canvas-no-zoom
                    onKeyDown={(event) => {
                        if (event.key !== "Escape") return;
                        event.preventDefault();
                        event.stopPropagation();
                        setOpen(false);
                        triggerRef.current?.focus({ preventScroll: true });
                    }}
                >
                    <ThinkingPanelBody levels={levels} value={value} resolvedLevel={resolvedLevel} onChange={onChange} disabled={disabled} />
                </div>
            }
        >
            <button
                ref={triggerRef}
                type="button"
                className={`creation-chat-control is-parameter ${compact ? "is-compact" : ""} ${className || ""}`}
                disabled={disabled}
                aria-haspopup="dialog"
                aria-expanded={open && !disabled}
                aria-controls={open && !disabled ? panelId : undefined}
                aria-label={`${title}：${levelLabel}`}
                title={`${title} · ${levelLabel}`}
                onMouseDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                    if (event.key !== "ArrowDown" || disabled) return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (open) focusFirstControl();
                    else setOpen(true);
                }}
            >
                <SlidersHorizontal aria-hidden="true" />
                <span className="truncate">
                    {title} · {levelLabel}
                </span>
                <ChevronDown aria-hidden="true" className={open ? "is-open" : ""} />
            </button>
        </Popover>
    );
}
