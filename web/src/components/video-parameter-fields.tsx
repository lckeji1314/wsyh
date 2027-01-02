import { useEffect, useState, type ReactNode } from "react";
import { Popover } from "antd";
import { useTranslation } from "react-i18next";
import { ChevronDown, Clock3, SlidersHorizontal } from "lucide-react";

import { Switch } from "@/components/ui/base/switch";
import { formatVideoResolutionLabel as videoResolutionLabel } from "@/lib/video-generation-options";
import { videoDurationAllowed, videoDurationOptions, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { preserveVideoSettings as normalizeVideoValue } from "@/lib/media-settings";

// 创作端与后台模型预览共用的视频参数控件：选项来自模型 capabilityConfig，
// 两处必须保持同一套控件与取值口径，避免预览参数与真实生成参数漂移。

export function ParameterSettingSection({ title, value, children }: { title: string; value?: string; children: ReactNode }) {
    return (
        <section className="creation-parameter-section">
            <header>
                <h3>{title}</h3>
                {value ? <span>{value}</span> : null}
            </header>
            {children}
        </section>
    );
}

export function VideoSettingsMenu({
    profile,
    ratio,
    onRatioChange,
    videoQuality,
    onVideoQualityChange,
    videoPromptOptimization,
    onVideoPromptOptimizationChange,
    onOpenChange,
    popoverClassName,
}: {
    profile: VideoCapabilityConfig;
    ratio: string;
    onRatioChange: (value: string) => void;
    videoQuality: string;
    onVideoQualityChange: (value: string) => void;
    videoPromptOptimization?: string;
    onVideoPromptOptimizationChange?: (value: string) => void;
    onOpenChange?: (open: boolean) => void;
    popoverClassName?: string;
}) {
    const { t } = useTranslation();
    return (
        <FrameSettingsMenu
            ratios={profile.ratios}
            ratio={ratio}
            onRatioChange={onRatioChange}
            resolutions={profile.resolutions.map((value) => value.replace(/p$/i, ""))}
            resolution={videoQuality}
            onResolutionChange={onVideoQualityChange}
            resolutionLabel={videoResolutionLabel}
            onOpenChange={onOpenChange}
            popoverClassName={popoverClassName}
        >
            {profile.promptOptimization?.supported && onVideoPromptOptimizationChange ? (
                <section className="creation-parameter-section">
                    <label className="media-switch-row">
                        <span className="media-switch-row-label">{t("create.videoOptions.optimizePrompt")}</span>
                        <Switch size="sm" aria-label={t("create.videoOptions.optimizePrompt")} checked={videoPromptOptimization === "true"} onChange={(checked) => onVideoPromptOptimizationChange(String(checked))} />
                    </label>
                </section>
            ) : null}
        </FrameSettingsMenu>
    );
}

// 共用创作台的画幅与清晰度弹层。只格式化显示文案，回写模型原始档位。
export function FrameSettingsMenu({
    ratios,
    ratio,
    onRatioChange,
    ratioLabel = (value) => value,
    resolutions,
    resolution,
    onResolutionChange,
    resolutionLabel,
    disabled = false,
    onOpenChange,
    popoverClassName,
    children,
}: {
    ratios: string[];
    ratio: string;
    onRatioChange: (value: string) => void;
    ratioLabel?: (value: string) => string;
    resolutions: string[];
    resolution: string;
    onResolutionChange: (value: string) => void;
    resolutionLabel: (value: string) => string;
    disabled?: boolean;
    onOpenChange?: (open: boolean) => void;
    popoverClassName?: string;
    children?: ReactNode;
}) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    useEffect(() => {
        if (disabled) setOpen(false);
    }, [disabled]);
    useEffect(() => {
        onOpenChange?.(open);
    }, [open, onOpenChange]);
    const ratioSupported = ratios.length > 0;
    const resolutionSupported = resolutions.length > 0;
    const summary = [ratioSupported && ratioLabel(ratio), resolutionSupported && resolutionLabel(resolution)].filter(Boolean).join(" · ");
    const panel = (
        <div className="creation-parameter-menu">
            {ratioSupported ? (
                <ParameterSettingSection title={t("canvasPage.imageCollage.aspect")} value={ratioLabel(ratio)}>
                    <div className="creation-choice-grid is-ratio">
                        {ratios.map((value) => (
                            <button key={value} type="button" aria-pressed={value === ratio} className={value === ratio ? "is-selected" : ""} onClick={() => onRatioChange(value)}>
                                <span className="creation-ratio-preview">
                                    <span style={ratioPreviewStyle(value)} />
                                </span>
                                <span>{ratioLabel(value)}</span>
                            </button>
                        ))}
                    </div>
                </ParameterSettingSection>
            ) : null}
            {resolutionSupported ? (
                <ParameterSettingSection title={t("create.videoOptions.definition")} value={resolutionLabel(resolution)}>
                    <div className="creation-choice-grid is-resolution">
                        {resolutions.map((value) => (
                            <button key={value} type="button" aria-pressed={value === resolution} className={value === resolution ? "is-selected" : ""} onClick={() => onResolutionChange(value)}>
                                {resolutionLabel(value)}
                            </button>
                        ))}
                    </div>
                </ParameterSettingSection>
            ) : null}
            {children}
        </div>
    );
    return (
        <Popover
            open={open}
            onOpenChange={setOpen}
            trigger="click"
            placement="bottom"
            arrow={false}
            classNames={{ root: `creation-control-popover${popoverClassName ? ` ${popoverClassName}` : ""}`, container: "creation-control-popover-surface", content: "creation-control-popover-content" }}
            content={panel}
        >
            <button type="button" disabled={disabled} className="creation-chat-control is-parameter is-action" aria-label={t("create.composer.generationSettings", { summary })}>
                <SlidersHorizontal />
                <span>{summary}</span>
                <ChevronDown className={open ? "is-open" : ""} />
            </button>
        </Popover>
    );
}

export function VideoDurationMenu({
    profile,
    seconds,
    onChange,
    disabled = false,
    validOnly = false,
    durationLabel,
    protocol,
    popoverClassName,
    onOpenChange,
}: {
    profile: VideoCapabilityConfig;
    seconds: string;
    onChange: (value: string) => void;
    disabled?: boolean;
    /** 调用方的状态直接用于档案和报价时，未输入完整的秒数只留在输入框。 */
    validOnly?: boolean;
    durationLabel?: string;
    protocol?: string;
    popoverClassName?: string;
    onOpenChange?: (open: boolean) => void;
}) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const [editingSeconds, setEditingSeconds] = useState<string>();
    useEffect(() => {
        if (disabled) setOpen(false);
        if (!open || disabled) setEditingSeconds(undefined);
    }, [disabled, open]);
    useEffect(() => {
        onOpenChange?.(open);
    }, [open, onOpenChange]);
    const value = Number(normalizeVideoValue(profile, { seconds }, protocol).seconds);
    const presets = profile.duration.selection === "enum" ? videoDurationOptions(profile) : [];
    const fallbackPreset = presets.length ? presets : [profile.duration.default];
    const min = profile.duration.selection === "range" ? profile.duration.min || 1 : Math.min(...fallbackPreset);
    const max = profile.duration.selection === "range" ? Math.max(min, profile.duration.max || min) : Math.max(...fallbackPreset);
    const step = Math.max(1, profile.duration.step || 1);
    const videoDurationLabel = durationLabel ?? t("create.videoOptions.videoDuration");
    const compactDuration = (seconds: number) => t("library.tasks.detail.durationSeconds", { seconds });
    const durationControl =
        profile.duration.selection === "range" ? (
            <>
                <input className="media-range-input my-1 w-full" type="range" min={min} max={max} step={step} value={value} aria-label={t("create.videoOptions.durationInSeconds")} onChange={(event) => onChange(event.target.value)} />
                <div className="flex justify-between px-0.5 text-[var(--fs-tiny)] text-[var(--user-ink-muted)]">
                    <span>{compactDuration(min)}</span>
                    <span>{compactDuration(max)}</span>
                </div>
                <label className="creation-custom-value is-duration">
                    <span>{t("create.videoOptions.customDuration")}</span>
                    <span className="creation-duration-custom-field">
                        <input
                            type="number"
                            min={min}
                            max={max}
                            step={step}
                            inputMode="numeric"
                            value={editingSeconds ?? seconds}
                            onFocus={(event) => event.currentTarget.select()}
                            onBlur={() => {
                                if (validOnly) setEditingSeconds(undefined);
                                else onChange(String(value));
                            }}
                            onChange={(event) => {
                                const next = event.target.value;
                                if (!validOnly) return onChange(next);
                                setEditingSeconds(next);
                                if (/^\d+$/.test(next) && videoDurationAllowed(profile, Number(next))) onChange(String(Number(next)));
                            }}
                            aria-label={t("create.videoOptions.customInSeconds")}
                        />
                        <em>{t("account.settings.models.unitSecond")}</em>
                    </span>
                </label>
            </>
        ) : (
            <div className="creation-duration-choices" role="group" aria-label={videoDurationLabel}>
                {presets.map((item) => (
                    <button key={item} type="button" aria-pressed={item === value} className={item === value ? "is-selected" : ""} onClick={() => onChange(String(item))}>
                        {compactDuration(item)}
                    </button>
                ))}
            </div>
        );
    return (
        <Popover
            open={open}
            onOpenChange={setOpen}
            trigger="click"
            placement="bottom"
            arrow={false}
            classNames={{ root: `creation-control-popover${popoverClassName ? ` ${popoverClassName}` : ""}`, container: "creation-control-popover-surface", content: "creation-control-popover-content" }}
            content={
                <div className="creation-duration-menu">
                    <div className="creation-duration-heading">
                        <span>{durationLabel ?? t("library.tasks.params.duration")}</span>
                        <strong>{t("library.tasks.params.seconds", { seconds: value })}</strong>
                    </div>
                    {durationControl}
                </div>
            }
        >
            <button type="button" disabled={disabled} className="creation-chat-control is-duration is-parameter is-action" aria-label={t("create.videoOptions.durationValue", { label: videoDurationLabel, duration: compactDuration(value) })}>
                <Clock3 />
                <span>{compactDuration(value)}</span>
                <ChevronDown className={open ? "is-open" : ""} />
            </button>
        </Popover>
    );
}

function ratioPreviewStyle(value: string) {
    const [width, height] = value.replace("x", ":").split(":").map(Number);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width: 12, height: 12 };
    // 画幅容器的可用空间是 18×13；同时计算宽高，保持与图片画幅一致的线框取景器比例。
    const scale = Math.min(18 / width, 13 / height);
    return { width: Math.max(6, Math.round(width * scale)), height: Math.max(6, Math.round(height * scale)) };
}
