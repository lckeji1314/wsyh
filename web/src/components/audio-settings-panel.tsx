import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input, InputNumber, Radio, Select } from "antd";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { ImageParameterInput } from "@/components/image-parameter-fields";
import { Switch } from "@/components/ui/base/switch";
import { IconButton } from "@/components/ui/base/buttons/icon-button";
import { audioOptionLabel, audioParameterHint, audioParameterIssue, audioParameterLabel, type AudioCapabilityConfig, type AudioDialogueLine, type AudioParameter } from "@/lib/audio-parameters";
import type { ImageParameterValue } from "@/lib/image-parameters";
import {
    audioCapabilityForConfig,
    audioParameterValuesForConfig,
    audioFormatOptionsForConfig,
    audioSpeedLabel,
    audioVoiceOptionsForConfig,
    isDoubaoAudioConfig,
    isEvoLinkSeedAudioConfig,
    isEvoLinkQwenAudioConfig,
    isMiniMaxSpeechConfig,
    normalizeAudioFormatForConfig,
    normalizeAudioSpeedValue,
    normalizeAudioVoiceForConfig,
} from "@/lib/audio-generation";
import type { CanvasTheme } from "@/lib/canvas-theme";
import type { AiConfig } from "@/stores/use-config-store";
import type { CanvasAudioSettingKey } from "@/components/canvas/canvas-audio-settings-popover";
import { canvasReferenceDisplayName, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { CanvasAudioVoiceBinding } from "@/lib/canvas/canvas-audio-voice-bindings";
import { CanvasReferenceAudioPreview } from "@/components/canvas/canvas-reference-audio-preview";

type AudioSettingsPanelProps = {
    voicePicker?: ReactNode;
    config: AiConfig & { audioVoiceBindings?: CanvasAudioVoiceBinding[] };
    referenceAudioLabels?: string[];
    references?: CanvasResourceReference[];
    onBindingsChange?: (bindings: CanvasAudioVoiceBinding[]) => void;
    onConfigChange: (key: CanvasAudioSettingKey, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function AudioSettingsPanel({ config, voicePicker, referenceAudioLabels, references = [], onBindingsChange, onConfigChange, theme, showTitle = true, className = "w-[var(--panel-width-compact)] space-y-4" }: AudioSettingsPanelProps) {
    const { t, i18n } = useTranslation();
    const listId = useId();
    const capability = audioCapabilityForConfig(config);
    if (capability) return <ProtocolAudioSettings key={config.model || config.audioModel} config={config} capability={capability} onConfigChange={onConfigChange} theme={theme} showTitle={showTitle} className={className} />;
    const doubao = isDoubaoAudioConfig(config);
    const evoLinkSeed = isEvoLinkSeedAudioConfig(config);
    const qwenAudio = isEvoLinkQwenAudioConfig(config);
    const miniMax = isMiniMaxSpeechConfig(config);
    const voice = normalizeAudioVoiceForConfig(config, config.audioVoice);
    const voices = audioVoiceOptionsForConfig(config);
    const currentVoice = voices.some((item) => item.value === voice) ? voices : [{ value: voice, label: voice || t("canvasA.audioSettings.noVoice") }, ...voices];
    const formats = audioFormatOptionsForConfig(config);
    const format = normalizeAudioFormatForConfig(config, config.audioFormat);
    const speed = normalizeAudioSpeedValue(config.audioSpeed);
    const selectVoice = (value: string) => onConfigChange("audioVoice", value);
    const referenceVoice = config.audioMode === "unified_edit" && Boolean(referenceAudioLabels?.length);
    const audioReferences = references.filter((reference) => reference.active && reference.kind === "audio");
    const characterReferences = references.filter((reference) => reference.active && reference.kind === "character");
    return (
        <ImageSettingsTheme theme={theme}>
            <section className={`audio-settings-panel ${className}`} style={{ color: theme.node.text }} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} aria-label={t("create.audioSettings.group")}>
                {showTitle ? <h3 className="media-settings-panel-title">{t("create.audioSettings.title")}</h3> : null}
                <Radio.Group
                    aria-label={t("create.sound.mode")}
                    className="media-segmented-radios"
                    value={config.audioMode === "tts" || config.audioMode === "unified_edit" ? config.audioMode : referenceAudioLabels?.length ? "unified_edit" : "tts"}
                    onChange={(event) => onConfigChange("audioMode", event.target.value)}
                    options={[
                        { label: t("create.sound.readAloud"), value: "tts" },
                        { label: t("create.sound.dub"), value: "unified_edit" },
                    ]}
                />
                {referenceVoice && characterReferences.length && onBindingsChange ? (
                    <fieldset className="image-param-section">
                        <legend className="image-param-title">
                            {t("create.sound.voiceMapping")} <span className="opacity-70">{t("create.sound.thisRunOnly")}</span>
                        </legend>
                        {characterReferences.map((character) => {
                            const audioNodeId = config.audioVoiceBindings?.find((binding) => binding.characterNodeId === character.nodeId)?.audioNodeId || "";
                            const boundAudio = audioReferences.find((audio) => audio.nodeId === audioNodeId);
                            return (
                                <div key={character.nodeId} className="grid grid-cols-[minmax(48px,96px)_28px_minmax(0,160px)] items-center gap-2 text-xs">
                                    <span className="truncate" title={character.title}>
                                        {character.title || character.label}
                                    </span>
                                    <div className="flex w-7 items-center justify-center">{boundAudio ? <CanvasReferenceAudioPreview reference={boundAudio} compact buttonOnly /> : null}</div>
                                    <Select
                                        aria-label={t("create.sound.audioForCharacter", { name: character.title || character.label })}
                                        size="small"
                                        className="min-w-0 w-full"
                                        value={boundAudio?.nodeId}
                                        placeholder={t("create.sound.selectAudio")}
                                        options={audioReferences.map((audio) => ({ value: audio.nodeId, label: canvasReferenceDisplayName(audio) }))}
                                        onChange={(value) => onBindingsChange([...(config.audioVoiceBindings || []).filter((binding) => binding.characterNodeId !== character.nodeId), { characterNodeId: character.nodeId, audioNodeId: value }])}
                                    />
                                    {!boundAudio && audioNodeId ? (
                                        <span role="alert" className="col-span-3 text-xs">
                                            {t("create.sound.expiredReference")}
                                        </span>
                                    ) : null}
                                </div>
                            );
                        })}
                    </fieldset>
                ) : null}
                <fieldset className="image-param-section">
                    <legend className="image-param-title">{t("create.audioSettings.fields.voice")}</legend>
                    {referenceVoice ? (
                        <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                            {t("create.sound.activeVoices", { voices: referenceAudioLabels!.join(i18n.language === "zh-CN" || i18n.language === "ja-JP" ? "、" : ", ") })}
                        </p>
                    ) : voicePicker ? (
                        voicePicker
                    ) : evoLinkSeed ? (
                        <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                            {t("create.sound.seedReferences")}
                        </p>
                    ) : doubao ? (
                        <>
                            <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                                {t("create.sound.doubaoReferences")}
                            </p>
                            <Input aria-label={t("create.sound.doubaoVoice")} value={voice} allowClear placeholder={t("create.sound.voicePlaceholder")} onChange={(event) => selectVoice(event.target.value.trim())} />
                            {referenceAudioLabels !== undefined ? (
                                <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                                    {config.audioMode === "unified_edit" ? t("create.sound.connectAudio") : t("create.sound.readVoice")}
                                </p>
                            ) : null}
                            <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                                {t("create.sound.doubaoVoiceHint")}
                            </p>
                        </>
                    ) : (
                        <>
                            <Input aria-label={t("create.sound.channelVoice")} value={qwenAudio ? voice : config.audioVoice || ""} list={listId} placeholder={t("create.sound.enterChannelVoice")} onChange={(event) => selectVoice(event.target.value)} />
                            <datalist id={listId}>
                                {currentVoice.map((item) => (
                                    <option value={item.value} key={item.value}>
                                        {item.label}
                                    </option>
                                ))}
                            </datalist>
                            <Radio.Group aria-label={t("create.sound.commonVoices")} value={voice} onChange={(event) => selectVoice(event.target.value)} options={currentVoice} className="media-pill-radios" />
                        </>
                    )}
                </fieldset>
                <fieldset className="image-param-section">
                    <legend className="image-param-title">{t("create.audioSettings.fields.response_format")}</legend>
                    <Radio.Group aria-label={t("create.audioSettings.fields.response_format")} value={format} options={formats} onChange={(event) => onConfigChange("audioFormat", event.target.value)} className="media-pill-radios" />
                </fieldset>
                <fieldset className="image-param-section">
                    <legend className="image-param-title">{t("create.audioSettings.fields.speed")}</legend>
                    {referenceVoice ? (
                        <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                            {t("create.sound.referencePace")}
                        </p>
                    ) : (
                        <>
                            <Radio.Group
                                aria-label={t("create.sound.commonSpeeds")}
                                className="media-segmented-radios"
                                value={speed}
                                options={["0.75", "1", "1.25", "1.5"].map((value) => ({ value, label: audioSpeedLabel(value) }))}
                                onChange={(event) => onConfigChange("audioSpeed", event.target.value)}
                            />
                            <InputNumber
                                aria-label={t("create.sound.customSpeed")}
                                min={miniMax || evoLinkSeed || qwenAudio ? 0.5 : 0.25}
                                max={miniMax || evoLinkSeed || qwenAudio ? 2 : 4}
                                step={0.05}
                                value={Number(speed)}
                                className="w-full"
                                onChange={(value) => {
                                    if (value !== null) onConfigChange("audioSpeed", normalizeAudioSpeedValue(String(value)));
                                }}
                            />
                            {doubao ? (
                                <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                                    {t("create.sound.normalSpeed")}
                                </p>
                            ) : null}
                        </>
                    )}
                </fieldset>
                {evoLinkSeed ? (
                    <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                        {t("create.sound.seedInstructions")}
                    </p>
                ) : qwenAudio ? (
                    <label className="image-param-section text-xs" style={{ color: theme.node.muted }}>
                        <span className="image-param-title">{t("create.sound.instructionsOptional")}</span>
                        <Input.TextArea
                            aria-label={t("create.sound.instructions")}
                            rows={3}
                            value={config.audioInstructions || ""}
                            placeholder={t("create.sound.calmExample")}
                            onChange={(event) => onConfigChange("audioInstructions", event.target.value)}
                        />
                        <span>{t("create.sound.qwenInstructions")}</span>
                    </label>
                ) : doubao ? (
                    <details className="space-y-2 text-xs" style={{ color: theme.node.muted }}>
                        <summary className="image-param-title cursor-pointer">{t("create.sound.doubaoGuide")}</summary>
                        <p className="leading-5">{t("create.sound.doubaoGuideInput")}</p>
                        <p className="leading-5">{t("create.sound.doubaoStructure")}</p>
                        <p className="leading-5">{t("create.sound.doubaoExample")}</p>
                        <p className="leading-5">{t("create.sound.doubaoAudio")}</p>
                        <p className="leading-5">{t("create.sound.doubaoImage")}</p>
                        <p className="leading-5">{t("create.sound.doubaoLimits")}</p>
                    </details>
                ) : miniMax ? (
                    <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                        {voicePicker ? t("create.sound.readOnly") : t("create.sound.miniMaxGuide")}
                    </p>
                ) : (
                    <label className="image-param-section text-xs" style={{ color: theme.node.muted }}>
                        <span className="image-param-title">{t("create.sound.instructions")}</span>
                        <Input.TextArea
                            aria-label={t("create.sound.instructions")}
                            rows={3}
                            value={config.audioInstructions || ""}
                            placeholder={t("create.sound.narrationExample")}
                            onChange={(event) => onConfigChange("audioInstructions", event.target.value)}
                        />
                    </label>
                )}
            </section>
        </ImageSettingsTheme>
    );
}

function ProtocolAudioSettings({ config, capability, onConfigChange, theme, showTitle, className }: Pick<AudioSettingsPanelProps, "config" | "onConfigChange" | "theme" | "showTitle" | "className"> & { capability: AudioCapabilityConfig }) {
    const { t } = useTranslation();
    const fieldPrefix = useId();
    const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
    let values: Record<string, unknown> = {};
    let parseIssue = "";
    try {
        values = audioParameterValuesForConfig(config, undefined, false);
    } catch (error) {
        parseIssue = error instanceof Error ? error.message : t("create.audioSettings.invalidJson");
    }
    const fields = capability.parameters || [];
    const primary = fields.filter((field) => !field.advanced || field.required || field.type === "dialogue");
    const advanced = fields.filter((field) => field.advanced && !primary.includes(field));
    const update = (field: AudioParameter, value: unknown) => {
        setTouched((previous) => new Set(previous).add(field.name));
        const next = { ...values };
        if (value === undefined) delete next[field.name];
        else next[field.name] = value;
        onConfigChange("audioParameters", JSON.stringify(next));
    };
    const renderField = (parameter: AudioParameter) => {
        const field = { ...parameter, label: audioParameterLabel(parameter), description: audioParameterHint(parameter) };
        const value = values[field.name];
        const issue = (value !== undefined && value !== "") || touched.has(field.name) ? audioParameterIssue(field, value) : "";
        const inputId = `${fieldPrefix}-${field.name}`;
        const title = (
            <>
                {field.label}
                {field.required ? <span className="ml-1">{t("create.modelSettings.required")}</span> : null}
            </>
        );
        return (
            <fieldset key={field.name} className="image-param-section" disabled={Boolean(parseIssue)}>
                {field.type === "boolean" && !field.values?.length ? (
                    <div className="image-param-header media-switch-row">
                        <label className="image-param-title" htmlFor={inputId}>
                            {title}
                        </label>
                        <Switch id={inputId} size="sm" aria-label={field.label} disabled={Boolean(parseIssue)} checked={value === true} onChange={(next) => update(field, next)} />
                    </div>
                ) : (
                    <>
                        <legend className="image-param-title">{title}</legend>
                        {field.type === "dialogue" ? (
                            <AudioDialogueInput field={field} value={value} onChange={(next) => update(field, next)} />
                        ) : field.type === "json" ? (
                            <AudioJSONInput field={field} value={value} onChange={(next) => update(field, next)} />
                        ) : field.type === "string" && !field.values?.length && (field.multiline || (field.maxLength || 0) > 160) ? (
                            <Input.TextArea
                                aria-label={field.label}
                                rows={3}
                                maxLength={field.maxLength}
                                value={typeof value === "string" ? value : ""}
                                status={issue ? "error" : undefined}
                                onChange={(event) => update(field, event.target.value || undefined)}
                            />
                        ) : (
                            <ImageParameterInput
                                field={field}
                                placeholder={t("create.modelSettings.defaultValue")}
                                optionLabel={(option) => audioOptionLabel(field, option)}
                                value={value as ImageParameterValue | undefined}
                                onChange={(next) => update(field, next)}
                            />
                        )}
                    </>
                )}
                {field.description ? (
                    <span className="text-xs leading-relaxed break-words" style={{ color: theme.node.muted }}>
                        {field.description}
                    </span>
                ) : null}
                {issue ? (
                    <p role="alert" className="text-xs text-status-error">
                        {issue}
                    </p>
                ) : null}
            </fieldset>
        );
    };
    return (
        <ImageSettingsTheme theme={theme}>
            <section className={`audio-settings-panel ${className}`} style={{ color: theme.node.text }} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} aria-label={t("create.audioSettings.group")}>
                {showTitle ? <h3 className="media-settings-panel-title">{t("create.audioSettings.title")}</h3> : null}
                {parseIssue ? (
                    <div className="space-y-2">
                        <p role="alert" className="text-xs text-status-error">
                            {parseIssue}
                        </p>
                        <Input.TextArea aria-label={t("create.audioSettings.repairJson")} rows={5} value={config.audioParameters || ""} onChange={(event) => onConfigChange("audioParameters", event.target.value)} />
                    </div>
                ) : null}
                {primary.map(renderField)}
                {advanced.length ? (
                    <details className="audio-settings-more" open={advanced.some((field) => audioParameterIssue(field, values[field.name])) || undefined}>
                        <summary className="image-param-title cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{t("create.audioSettings.more")}</summary>
                        {advanced.map(renderField)}
                    </details>
                ) : null}
                {!fields.length ? (
                    <p className="text-xs leading-5" style={{ color: theme.node.muted }}>
                        {t("create.audioSettings.empty")}
                    </p>
                ) : null}
            </section>
        </ImageSettingsTheme>
    );
}

function AudioJSONInput({ field, value, onChange }: { field: AudioParameter; value: unknown; onChange: (value: unknown) => void }) {
    const { t } = useTranslation();
    const displayValue = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value, null, 2);
    const [draft, setDraft] = useState(displayValue);
    const editing = useRef(false);
    useEffect(() => {
        if (!editing.current) setDraft(displayValue);
    }, [displayValue]);
    return (
        <Input.TextArea
            aria-label={field.label}
            aria-invalid={Boolean(audioParameterIssue(field, value, false))}
            status={audioParameterIssue(field, value, false) ? "error" : undefined}
            rows={4}
            value={draft}
            placeholder={t("create.audioSettings.enterJson")}
            onFocus={() => {
                editing.current = true;
            }}
            onBlur={() => {
                editing.current = false;
            }}
            onChange={(event) => {
                const next = event.target.value;
                setDraft(next);
                if (!next.trim()) return onChange(undefined);
                try {
                    onChange(JSON.parse(next));
                } catch {
                    onChange(next);
                }
            }}
        />
    );
}

function AudioDialogueInput({ field, value, onChange }: { field: AudioParameter; value: unknown; onChange: (value: AudioDialogueLine[]) => void }) {
    const { t } = useTranslation();
    const lines: AudioDialogueLine[] = Array.isArray(value) ? value.map((line) => ({ text: typeof line?.text === "string" ? line.text : "", voice: typeof line?.voice === "string" ? line.voice : "" })) : [];
    const update = (index: number, patch: Partial<AudioDialogueLine>) => onChange(lines.map((line, i) => (i === index ? { ...line, ...patch } : line)));
    const move = (index: number, offset: number) => {
        const next = [...lines];
        [next[index], next[index + offset]] = [next[index + offset], next[index]];
        onChange(next);
    };
    return (
        <div className="space-y-3" role="group" aria-label={field.label}>
            {lines.map((line, index) => (
                <div key={index} className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs">{t("create.audioSettings.line", { index: index + 1 })}</span>
                        <div className="flex items-center gap-2">
                            <IconButton icon={ArrowUp} aria-label={t("create.audioSettings.moveUp", { index: index + 1 })} disabled={index === 0} onClick={() => move(index, -1)} />
                            <IconButton icon={ArrowDown} aria-label={t("create.audioSettings.moveDown", { index: index + 1 })} disabled={index === lines.length - 1} onClick={() => move(index, 1)} />
                            <IconButton icon={Trash2} aria-label={t("create.audioSettings.remove", { index: index + 1 })} onClick={() => onChange(lines.filter((_, i) => i !== index))} />
                        </div>
                    </div>
                    <label className="block space-y-1 text-xs">
                        <span>{t("create.audioSettings.voice")}</span>
                        <Input aria-label={t("create.audioSettings.lineVoice", { index: index + 1 })} value={line.voice} onChange={(event) => update(index, { voice: event.target.value })} />
                    </label>
                    <label className="block space-y-1 text-xs">
                        <span>{t("create.audioSettings.text")}</span>
                        <Input.TextArea aria-label={t("create.audioSettings.lineText", { index: index + 1 })} rows={2} value={line.text} onChange={(event) => update(index, { text: event.target.value })} />
                    </label>
                </div>
            ))}
            <Button block icon={<Plus aria-hidden className="size-4" />} disabled={field.max !== undefined && lines.length >= field.max} onClick={() => onChange([...lines, { text: "", voice: lines.at(-1)?.voice || "" }])}>
                {t("create.audioSettings.add")}
            </Button>
        </div>
    );
}
