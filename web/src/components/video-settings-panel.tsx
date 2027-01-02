import { preserveVideoSettings } from "@/lib/media-settings";
import { MediaSettingsNotice } from "@/components/media-settings-notice";
import { type ReactNode } from "react";
import { Switch } from "@/components/ui/base/switch";

import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { boolConfig, isSeedanceFastModel, isSeedanceVideoConfig, normalizeSeedanceRatio } from "@/lib/seedance-video";
import { isVolcengineArkVideoProtocol } from "@/lib/model-protocols";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { formatVideoResolutionLabel, isVideoResolutionMatch, normalizeVideoDuration, videoDimensionsForRatioAndResolution, videoResolutionComparisonKey, VIDEO_DURATION_MIN } from "@/lib/video-generation-options";
import { modelCapabilityConfigFor, videoDurationOptions, videoProfileForOperation, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { modelOptionName, resolveModelChannel, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

const sizeOptions = [
    { value: "1280x720", label: "横屏", width: 1280, height: 720 },
    { value: "720x1280", label: "竖屏", width: 720, height: 1280 },
    { value: "1024x1024", label: "方形", width: 1024, height: 1024 },
    { value: "1792x1024", label: "宽屏", width: 1792, height: 1024 },
    { value: "1024x1792", label: "长图", width: 1024, height: 1792 },
    { value: "auto", label: "auto", width: 0, height: 0 },
];

type VideoSettingsPanelProps = {
    operation?: string;
    config: AiConfig;
    onConfigChange: (key: "vquality" | "size" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoPromptOptimization" | "videoArkPrivateAssetUpload", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function VideoSettingsPanel(props: VideoSettingsPanelProps) {
    return (
        <>
            <MediaSettingsNotice config={props.config} capability="video" onChange={(field, value) => props.onConfigChange(field as Parameters<VideoSettingsPanelProps["onConfigChange"]>[0], value)} />
            <VideoSettingsControls {...props} />
        </>
    );
}

function VideoSettingsControls({ config, operation, onConfigChange, theme, showTitle = true, className = "w-[312px] space-y-3" }: VideoSettingsPanelProps) {
    const modelProfile = modelCapabilityConfigFor(config, config.model).video!;
    const operationProfile = operation ? videoProfileForOperation(modelProfile, operation) : modelProfile;
    const draft = config.videoDraftMode ? operationProfile.draft : undefined;
    const profile = draft ? { ...operationProfile, resolutions: [draft.resolution], defaultResolution: draft.resolution } : operationProfile;
    const priceTiers = modelPriceTiers(config);
    if (resolveModelRequestConfig(config, config.model).interfaceType === "volcengine-jimeng-video") {
        return <JiMengVideoSettingsPanel config={config} profile={profile} priceTiers={priceTiers} onConfigChange={onConfigChange} theme={theme} showTitle={showTitle} className={className} />;
    }
    if (isSeedanceVideoConfig(config)) {
        return <SeedanceVideoSettingsPanel config={config} profile={profile} priceTiers={priceTiers} onConfigChange={onConfigChange} theme={theme} showTitle={showTitle} className={className} />;
    }

    return (
        <VideoProfileControls profile={profile} config={config} protocol={resolveModelRequestConfig(config, config.model).interfaceType} priceTiers={priceTiers} theme={theme} onConfigChange={onConfigChange} showTitle={showTitle} className={className} />
    );
}

export function VideoProfileControls({
    profile,
    config,
    protocol,
    priceTiers = [],
    theme,
    onConfigChange,
    showTitle,
    className,
}: Omit<VideoSettingsPanelProps, "config"> & {
    profile: VideoCapabilityConfig;
    config: Partial<Pick<AiConfig, "size" | "vquality" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoPromptOptimization">>;
    protocol?: string;
    priceTiers?: ReturnType<typeof modelPriceTiers>;
}) {
    const { seconds, resolution, ratio } = preserveVideoSettings(profile, { seconds: config.videoSeconds, resolution: config.vquality, ratio: config.size }, protocol);
    const dimensions = resolution === "auto" ? undefined : videoDimensionsForRatioAndResolution(ratio, resolution);
    const sizeSupported = profile.ratios.length > 0;
    const configuredResolutions = profile.resolutions.map((value) => ({ value, label: formatVideoResolutionLabel(value) }));
    const activeResolutionSummary = configuredResolutions.find((item) => isVideoResolutionMatch(resolution, item.value))?.label || (resolution === "auto" ? "自动" : undefined);
    const activeRatioSummary = dimensions ? `${ratioDisplayLabel(ratio)} · ${dimensions.width} × ${dimensions.height}` : ratioDisplayLabel(ratio);
    const generateAudio = boolConfig(config.videoGenerateAudio, profile.generateAudio.default);
    const watermark = boolConfig(config.videoWatermark, profile.watermark.default);

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="media-settings-panel-title">视频设置</div> : null}
                {configuredResolutions.length ? (
                    <SettingSection title="分辨率" current={activeResolutionSummary}>
                        <div className={configuredResolutions.length > 4 ? "image-size-tiers is-multi-row" : "image-size-tiers"}>
                            {configuredResolutions.map((item) => (
                                <button
                                    key={item.value}
                                    type="button"
                                    aria-pressed={isVideoResolutionMatch(resolution, item.value)}
                                    disabled={!hasPriceTierForVideoSelection(priceTiers, item.value, Number(seconds))}
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={() => onConfigChange("vquality", item.value)}
                                >
                                    {item.label}
                                </button>
                            ))}
                        </div>
                    </SettingSection>
                ) : null}
                {sizeSupported ? (
                    <SettingSection title="画幅比例" current={activeRatioSummary}>
                        <VideoRatioGrid ratios={profile.ratios} value={ratio} onChange={(next) => onConfigChange("size", next)} />
                    </SettingSection>
                ) : null}
                <SettingSection title="时长" current={`${Number(seconds)}s`}>
                    <VideoDurationControl profile={profile} value={Number(seconds)} disabled={(value) => !hasPriceTierForVideoSelection(priceTiers, resolution, value)} onChange={(value) => onConfigChange("videoSeconds", String(value))} />
                </SettingSection>
                {profile.generateAudio.supported || profile.watermark.supported || profile.promptOptimization?.supported ? (
                    <SettingSection title="输出">
                        <div className="media-switch-list">
                            {profile.generateAudio.supported ? <SwitchRow label="生成声音" checked={generateAudio} onChange={(checked) => onConfigChange("videoGenerateAudio", String(checked))} /> : null}
                            {profile.watermark.supported ? <SwitchRow label="添加水印" checked={watermark} onChange={(checked) => onConfigChange("videoWatermark", String(checked))} /> : null}
                            {profile.promptOptimization?.supported ? (
                                <SwitchRow label="提示词优化" checked={boolConfig(config.videoPromptOptimization, profile.promptOptimization.default)} onChange={(checked) => onConfigChange("videoPromptOptimization", String(checked))} />
                            ) : null}
                        </div>
                    </SettingSection>
                ) : null}
            </div>
        </ImageSettingsTheme>
    );
}

function JiMengVideoSettingsPanel({ config, profile, priceTiers, onConfigChange, theme, showTitle, className }: VideoSettingsPanelProps & { profile: VideoCapabilityConfig; priceTiers: ReturnType<typeof modelPriceTiers> }) {
    const { seconds, ratio } = preserveVideoSettings(profile, { seconds: config.videoSeconds, ratio: config.size });
    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="media-settings-panel-title">视频设置</div> : null}
                {profile.ratios.length ? (
                    <SettingSection title="画幅比例" current={ratioDisplayLabel(ratio)}>
                        <VideoRatioGrid ratios={profile.ratios} value={ratio} onChange={(next) => onConfigChange("size", next)} />
                    </SettingSection>
                ) : null}
                <SettingSection title="时长" current={`${Number(seconds)}s`}>
                    <VideoDurationControl profile={profile} value={Number(seconds)} disabled={(value) => !hasPriceTierForVideoSelection(priceTiers, "*", value)} onChange={(value) => onConfigChange("videoSeconds", String(value))} />
                </SettingSection>
            </div>
        </ImageSettingsTheme>
    );
}

function SeedanceVideoSettingsPanel({ config, profile, priceTiers, onConfigChange, theme, showTitle, className }: VideoSettingsPanelProps & { profile: VideoCapabilityConfig; priceTiers: ReturnType<typeof modelPriceTiers> }) {
    const model = modelOptionName(config.model || config.videoModel);
    const { resolution, ratio, seconds } = preserveVideoSettings(profile, { resolution: config.vquality, ratio: config.size, seconds: config.videoSeconds }, resolveModelRequestConfig(config, config.model || config.videoModel).interfaceType);
    const duration = Number(seconds);
    const generateAudio = boolConfig(config.videoGenerateAudio, profile.generateAudio.default);
    const watermark = boolConfig(config.videoWatermark, profile.watermark.default);
    const useArkPrivateAssets = boolConfig(config.videoArkPrivateAssetUpload, true);
    const isArkSeedance = isVolcengineArkVideoProtocol(resolveModelRequestConfig(config, config.model).interfaceType);
    const activeResolutionSummary = resolution === "auto" ? "自动" : resolution ? resolution.toUpperCase() : undefined;
    const hasOutputSwitches = profile.generateAudio.supported || profile.watermark.supported || profile.promptOptimization?.supported;

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="media-settings-panel-title">视频设置</div> : null}
                {profile.resolutions.length ? (
                    <SettingSection title="分辨率" current={activeResolutionSummary}>
                        <div className={profile.resolutions.length > 4 ? "image-size-tiers is-multi-row" : "image-size-tiers"}>
                            {profile.resolutions.map((value) => {
                                const label = value.toUpperCase();
                                const disabled = (value === "1080p" && isSeedanceFastModel(model)) || !hasPriceTierForVideoSelection(priceTiers, value, duration);
                                return (
                                    <button key={value} type="button" disabled={disabled} aria-pressed={resolution === value} onMouseDown={(event) => event.stopPropagation()} onClick={() => onConfigChange("vquality", value)}>
                                        {label}
                                    </button>
                                );
                            })}
                        </div>
                        {isSeedanceFastModel(model) ? <div className="text-[var(--fs-tiny)] leading-4 opacity-55">fast 模型自动使用 720P</div> : null}
                    </SettingSection>
                ) : null}
                {profile.ratios.length ? (
                    <SettingSection title="画幅比例" current={ratioDisplayLabel(ratio)}>
                        <VideoRatioGrid ratios={profile.ratios} value={ratio} onChange={(next) => onConfigChange("size", next)} />
                    </SettingSection>
                ) : null}
                <SettingSection title="时长" current={`${duration}s`}>
                    <VideoDurationControl profile={profile} value={duration} disabled={(value) => !hasPriceTierForVideoSelection(priceTiers, resolution, value)} onChange={(value) => onConfigChange("videoSeconds", String(value))} />
                </SettingSection>
                {hasOutputSwitches ? (
                    <SettingSection title="输出">
                        <div className="media-switch-list">
                            {profile.generateAudio.supported ? <SwitchRow label="生成声音" checked={generateAudio} onChange={(checked) => onConfigChange("videoGenerateAudio", String(checked))} /> : null}
                            {profile.watermark.supported ? <SwitchRow label="添加水印" checked={watermark} onChange={(checked) => onConfigChange("videoWatermark", String(checked))} /> : null}
                            {profile.promptOptimization?.supported ? (
                                <SwitchRow label="提示词优化" checked={boolConfig(config.videoPromptOptimization, profile.promptOptimization.default)} onChange={(checked) => onConfigChange("videoPromptOptimization", String(checked))} />
                            ) : null}
                        </div>
                    </SettingSection>
                ) : null}
                {isArkSeedance ? (
                    <SettingSection title="参考图">
                        <div className="media-switch-list">
                            <SwitchRow label="自动同步可信素材（确认拥有使用权）" checked={useArkPrivateAssets} onChange={(checked) => onConfigChange("videoArkPrivateAssetUpload", String(checked))} />
                        </div>
                    </SettingSection>
                ) : null}
            </div>
        </ImageSettingsTheme>
    );
}

export function videoResolutionLabel(value: string) {
    return value === "auto" ? "自动" : formatVideoResolutionLabel(value);
}

export function videoSizeLabel(value: string) {
    const ratio = normalizeSeedanceRatio(value);
    if (value === "adaptive" || value === "auto") return "自适应";
    // The compact summary must mirror the selected value (for example 16:9),
    // while the settings panel can still use semantic labels such as 横屏.
    if (ratio === value) return ratio;
    const size = normalizeVideoSizeValue(value);
    return sizeOptions.find((item) => item.value === size)?.label || size;
}

export function videoSecondsLabel(value: string) {
    return `${normalizeVideoDuration(value)}s`;
}

export function normalizeVideoSizeValue(value: string) {
    if (value === "auto") return "auto";
    if (/^\d+x\d+$/.test(value || "")) return value;
    return ["9:16", "2:3", "3:4"].includes(value) ? "720x1280" : "1280x720";
}

function ratioDisplayLabel(value: string) {
    return value === "adaptive" || value === "auto" ? "自适应" : value;
}

function SettingSection({ title, current, children }: { title: string; current?: string; children: ReactNode }) {
    return (
        <div className="image-param-section">
            <div className="image-param-header">
                <span className="image-param-title">{title}</span>
                {current ? <span className="image-param-current">{current}</span> : null}
            </div>
            {children}
        </div>
    );
}

function VideoRatioGrid({ ratios, value, onChange }: { ratios: string[]; value: string; onChange: (value: string) => void }) {
    return (
        <div className="image-size-ratios">
            {ratios.map((item) => {
                const preview = ratioPreview(item);
                const isAdaptive = !preview.width || !preview.height;
                return (
                    <button key={item} type="button" aria-pressed={value === item} onMouseDown={(event) => event.stopPropagation()} onClick={() => onChange(item)}>
                        <span
                            aria-hidden="true"
                            className="image-size-ratio-icon"
                            style={
                                isAdaptive
                                    ? { width: 14, height: 14, borderStyle: "dashed" }
                                    : {
                                          width: Math.max(7, Math.round(20 * Math.min(1, preview.width / preview.height))),
                                          height: Math.max(7, Math.round(20 * Math.min(1, preview.height / preview.width))),
                                      }
                            }
                        />
                        <span>{ratioDisplayLabel(item)}</span>
                    </button>
                );
            })}
        </div>
    );
}

function DurationInput({ value, min, max, onChange }: { value: number; min: number; max?: number; onChange: (value: number) => void }) {
    const commit = (input: HTMLInputElement) => {
        const next = Math.min(max || Number.POSITIVE_INFINITY, Math.max(min, Math.floor(Number(input.value) || value || min)));
        input.value = String(next);
        onChange(next);
    };

    return (
        <label className="media-unit-field">
            <input
                key={`${min}-${value}`}
                type="number"
                inputMode="numeric"
                min={min}
                max={max}
                defaultValue={value}
                aria-label="视频时长（秒）"
                className="[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
            <span>秒</span>
        </label>
    );
}

function VideoDurationControl({ profile, value, disabled, onChange }: { profile: VideoCapabilityConfig; value: number; disabled?: (value: number) => boolean; onChange: (value: number) => void }) {
    if (profile.duration.selection === "range") {
        const min = profile.duration.min || VIDEO_DURATION_MIN;
        const max = Math.max(min, profile.duration.max || min);
        const step = Math.max(1, profile.duration.step || 1);
        const normalized = normalizeDurationValue(value, profile.duration.default, min, max, step);
        return (
            <DurationRangeControl
                value={normalized}
                min={min}
                max={max}
                step={step}
                onChange={(next) => {
                    if (!disabled?.(next)) onChange(next);
                }}
            />
        );
    }

    const options = videoDurationOptions(profile);
    return (
        <div className={options.length > 5 ? "image-size-tiers is-multi-row" : "image-size-tiers"}>
            {options.map((option) => (
                <button key={option} type="button" aria-pressed={normalizedNumber(value) === option} disabled={disabled?.(option)} onMouseDown={(event) => event.stopPropagation()} onClick={() => onChange(option)}>
                    {option}s
                </button>
            ))}
        </div>
    );
}

function modelPriceTiers(config: AiConfig) {
    const channel = resolveModelChannel(config, config.model);
    const cost = channel.modelCosts?.find((item) => item.model === modelOptionName(config.model));
    return cost?.logicalPriceTiers || [];
}

function hasPriceTierForVideoSelection(tiers: ReturnType<typeof modelPriceTiers>, resolution: string, seconds: number) {
    if (!tiers.length) return true;
    const normalizedResolution = normalizeTierResolution(resolution);
    return tiers.some((tier) => {
        const selector = tier.selector || {};
        const tierResolution = selector.vquality || tier.resolution;
        const tierSeconds = selector.videoSeconds ? Number(selector.videoSeconds) : tier.videoSeconds;
        return (tierResolution === "*" || !tierResolution || normalizeTierResolution(tierResolution) === normalizedResolution) && (!tierSeconds || tierSeconds === seconds);
    });
}

function normalizeTierResolution(value: string) {
    return videoResolutionComparisonKey(value);
}

function DurationRangeControl({ value, min, max, step, onChange }: { value: number; min: number; max: number; step: number; onChange: (value: number) => void }) {
    return (
        <div className="media-duration-range">
            <div className="media-range-row">
                <input
                    type="range"
                    min={min}
                    max={max}
                    step={step}
                    value={value}
                    aria-label="视频时长（秒）"
                    className="video-duration-range media-range-input"
                    onChange={(event) => onChange(Number(event.target.value))}
                    onMouseDown={(event) => event.stopPropagation()}
                />
                <DurationInput value={value} min={min} max={max} onChange={onChange} />
            </div>
            <div className="media-range-scale">
                <span>{min}s</span>
                <span>{max}s</span>
            </div>
        </div>
    );
}

function normalizeDurationValue(value: number, fallback: number, min: number, max: number, step: number) {
    const candidate = Number.isFinite(value) ? value : fallback;
    const clamped = Math.min(max, Math.max(min, Math.floor(candidate)));
    const maxStep = Math.max(0, Math.floor((max - min) / step));
    return min + Math.min(maxStep, Math.max(0, Math.round((clamped - min) / step))) * step;
}

function normalizedNumber(value: number) {
    return Number.isFinite(value) ? Math.floor(value) : 0;
}

function ratioPreview(ratio: string) {
    if (ratio === "9:16") return { width: 9, height: 16 };
    if (ratio === "1:1") return { width: 1, height: 1 };
    if (ratio === "4:3") return { width: 4, height: 3 };
    if (ratio === "3:4") return { width: 3, height: 4 };
    if (ratio === "21:9") return { width: 21, height: 9 };
    if (ratio === "3:2") return { width: 3, height: 2 };
    if (ratio === "2:3") return { width: 2, height: 3 };
    if (ratio === "adaptive" || ratio === "auto") return { width: 0, height: 0 };
    const parts = ratio.replace("x", ":").split(":").map(Number);
    if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) return { width: parts[0], height: parts[1] };
    return { width: 16, height: 9 };
}

function SwitchRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
    return (
        <label className="media-switch-row">
            <span className="media-switch-row-label">{label}</span>
            <span className="shrink-0" onMouseDown={(event) => event.stopPropagation()}>
                <Switch size="sm" checked={checked} onChange={onChange} />
            </span>
        </label>
    );
}
