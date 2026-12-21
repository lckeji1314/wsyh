import { Alert, Button, Form, InputNumber, Select } from "antd";
import { useTranslation } from "react-i18next";
import { ImageParameterInput } from "@/components/image-parameter-fields";
import { audioOptionLabel, audioParameterHint, audioParameterLabel, type AudioParameter, type AudioReferenceConfig } from "@/lib/audio-parameters";
import type { ImageParameterValue } from "@/lib/image-parameters";
import type { ModelCapabilityConfig } from "@/lib/model-capabilities";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { Checkbox, Switch } from "@/pages/admin/ui/controls";
import { protocolAudioConfig } from "./channel-model-editor-form";

type Props = {
    model: string;
    definition?: ModelProtocolDefinition;
    value?: ModelCapabilityConfig;
    disabled?: boolean;
    onChange: (next: ModelCapabilityConfig) => void;
};

export function AudioCapabilityEditor({ model, definition, value, disabled, onChange }: Props) {
    const { t } = useTranslation();
    const defaults = protocolAudioConfig(definition?.audio, model)?.audio;
    const audio = value?.audio ?? defaults;
    if (!defaults || !audio) return <Alert type="info" title="当前协议没有可调整的音频参数" description="可在基本信息中选择其他协议版本。" />;
    const parameters = audio.parameters || [];
    const update = (field: AudioParameter, patch: Partial<Pick<AudioParameter, "enabled" | "pricing" | "default">> & { values?: ImageParameterValue[] }) => {
        const next = parameters.map((item) => (item === field ? ({ ...item, ...patch } as AudioParameter) : item));
        onChange({ version: 1, audio: { ...audio, parameters: next } });
    };
    const limits = defaults.references;
    const refs = audio.references;
    const referenceFields: Array<[keyof AudioReferenceConfig, string, number, number]> = [
        ["minAudios", "最少音频数", limits.minAudios || 0, refs.maxAudios || 0],
        ["maxAudios", "最多音频数", refs.minAudios || 0, limits.maxAudios || 0],
        ["maxImages", "最多图片数", 0, limits.maxImages || 0],
        ["maxVideos", "最多视频数", 0, limits.maxVideos || 0],
    ];
    return (
        <>
            <section className="admin-model-editor-section">
                <header className="admin-model-editor-section-heading">
                    <h2>音频参数</h2>
                    <p>只显示此型号支持的参数。勾选「参与定价」后，可在积分定价中按该选项设置价格。</p>
                    <Button className="ml-auto" size="small" disabled={disabled} onClick={() => onChange({ version: 1, audio: defaults })}>
                        恢复协议默认值
                    </Button>
                </header>
                <div className="admin-model-editor-section-content divide-y divide-[var(--admin-divider)]">
                    {!parameters.length && <p>此型号无需填写额外参数。</p>}
                    {parameters.map((field) => {
                        const label = audioParameterLabel(field);
                        const hint = audioParameterHint(field);
                        const declared = defaults.parameters?.find((p) => p.name === field.name) || field;
                        const choices = "values" in declared ? declared.values : undefined;
                        const enabled = field.enabled !== false;
                        const selected = ("values" in field && field.values?.length ? field.values : choices) || [];
                        const canPrice = Boolean(choices?.length) || (field.type === "boolean" && !field.required);
                        return (
                            <section key={field.name} aria-label={label} className="grid min-w-0 items-center gap-3 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)]">
                                <div className="min-w-0 space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Switch size="sm" aria-label={`启用${label}`} checked={enabled} disabled={disabled || field.required} onChange={(checked) => update(field, checked ? { enabled: true } : { enabled: false, pricing: false })} />
                                        <strong>{label}</strong>
                                        {field.required ? <span className="text-xs text-[var(--admin-text-muted)]">必填</span> : null}
                                    </div>
                                    {hint && <p className="text-xs leading-relaxed text-[var(--admin-text-secondary)]">{hint}</p>}
                                </div>
                                {enabled && (
                                    <div className="grid min-w-0 gap-2">
                                        {choices?.length ? (
                                            <Form.Item label="可选值">
                                                <Select
                                                    aria-label={`${label}可选值`}
                                                    mode="multiple"
                                                    maxTagCount="responsive"
                                                    disabled={disabled}
                                                    value={selected.map(String)}
                                                    options={choices.map((v) => ({ value: String(v), label: audioOptionLabel(field, v), disabled: selected.length === 1 && selected[0] === v }))}
                                                    onChange={(keys: string[]) => {
                                                        const values = choices.filter((v) => keys.includes(String(v)));
                                                        if (!values.length) return;
                                                        const current = values.find((v) => v === field.default);
                                                        update(field, { values, default: current ?? values[0] });
                                                    }}
                                                />
                                            </Form.Item>
                                        ) : null}
                                        {canPrice && (
                                            <Checkbox
                                                disabled={disabled}
                                                checked={field.pricing === true}
                                                aria-label={`${label}参与定价`}
                                                onChange={(event) => {
                                                    const pricing = event.target.checked;
                                                    update(field, { pricing, default: pricing ? (field.default ?? selected[0] ?? false) : field.default });
                                                }}
                                            >
                                                参与定价
                                            </Checkbox>
                                        )}
                                    </div>
                                )}
                                {enabled && field.type !== "dialogue" && field.type !== "json" && !(field.type === "boolean" && field.required) && (
                                    <Form.Item label="默认值">
                                        <ImageParameterInput
                                            field={{ ...field, label: label + "默认值", required: field.required || Boolean(selected.length && (field.pricing || selected.length !== choices?.length)) }}
                                            placeholder={t("create.modelSettings.defaultValue")}
                                            optionLabel={(v) => audioOptionLabel(field, v)}
                                            value={field.default}
                                            disabled={disabled}
                                            onChange={(next) => update(field, { default: next ?? declared.default })}
                                        />
                                    </Form.Item>
                                )}
                            </section>
                        );
                    })}
                </div>
            </section>
            {referenceFields.some(([, , , max]) => max > 0) && (
                <section className="admin-model-editor-section">
                    <header className="admin-model-editor-section-heading">
                        <h2>参考素材</h2>
                        <p>在协议允许的范围内设置素材数量。</p>
                    </header>
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        {referenceFields.map(
                            ([name, label, min, max]) =>
                                max > 0 && (
                                    <Form.Item key={name} label={label}>
                                        <InputNumber
                                            className="w-full"
                                            aria-label={label}
                                            precision={0}
                                            min={min}
                                            max={max}
                                            disabled={disabled || min === max}
                                            value={refs[name] ?? 0}
                                            onChange={(count) => {
                                                if (count !== null) onChange({ version: 1, audio: { ...audio, references: { ...refs, [name]: count } } });
                                            }}
                                        />
                                    </Form.Item>
                                ),
                        )}
                    </div>
                </section>
            )}
        </>
    );
}
