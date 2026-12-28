import { useDeferredValue, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Checkbox, Collapse, ConfigProvider, Input, Segmented, Select, Slider } from "antd";
import { Check, Mic2, PersonStanding, Shirt } from "lucide-react";
import { type DigitalHumanProfile, type PersonaData, fromCharacter, personaFromRecord } from "@/lib/digital-human/profile";
import { createClientUUID } from "@/lib/client-id";
import { getActiveUserScope } from "@/lib/user-scope";
import { listCreativeVersions } from "@/services/api/creative-library";
import { listCharacters, listVoiceProfiles } from "@/services/api/projects";
import { ttsModels } from "@/services/voice-generation";
import { ModelPicker } from "@/components/model-picker";
import { type AiConfig, useEffectiveConfig } from "@/stores/use-config-store";
import { MediaInput, Preview, type Medium } from "./media";
import { usePersonaVoice } from "./voice";

// 沿用创作台的系列和渠道选择，候选范围由数字人生成与配音流程决定。
export function PersonaModelSelect({
    config,
    label,
    models,
    value,
    capability,
    compact = false,
    disabled,
    placeholder,
    onChange,
}: {
    config: AiConfig;
    label: string;
    models: string[];
    value?: string;
    capability: Medium;
    compact?: boolean;
    disabled?: boolean;
    placeholder: string;
    onChange: (model: string) => void;
}) {
    const { componentDisabled } = ConfigProvider.useConfig();
    const blocked = disabled || componentDisabled;
    const allowed = new Set(models);
    return (
        <ModelPicker
            config={config}
            capability={capability}
            className="creation-model-picker"
            variant="creation"
            fullWidth={!compact}
            preferGroupListOnMobile
            ariaLabel={label}
            placeholder={placeholder}
            disabled={blocked}
            value={value}
            modelFilter={(model) => allowed.has(model)}
            showSelectedPrice={false}
            showOptionPrices
            onChange={(next) => {
                if (!blocked && next !== value && allowed.has(next)) onChange(next);
            }}
        />
    );
}

export function addOutfit(person: DigitalHumanProfile, id: string) {
    const outfits = person.outfits.some((v) => v.imageResourceId === id) ? person.outfits : [...person.outfits, { id: createClientUUID(), imageResourceId: id, name: "造型 " + (person.outfits.length + 1) }];
    return { ...person, outfits, imageResourceId: id, consent: person.source === "authorized" ? false : person.consent };
}

function ImportCharacter({ onImport }: { onImport: (data: DigitalHumanProfile) => void }) {
    const [input, setInput] = useState("");
    const term = useDeferredValue(input);
    const [open, setOpen] = useState(false);
    const people = useQuery({ queryKey: ["digital-characters", getActiveUserScope(), term], queryFn: () => listCharacters({ query: term, page: 1, pageSize: 40 }), enabled: open });
    return (
        <Select
            aria-label="从角色库导入"
            placeholder="从角色库导入形象和声音"
            value={undefined}
            onOpenChange={setOpen}
            loading={people.isFetching}
            showSearch={{ filterOption: false, onSearch: setInput }}
            options={people.data?.characters.map(({ asset }) => ({ value: asset.id, label: asset.title }))}
            notFoundContent={people.isError ? "角色列表加载失败" : people.isFetching ? "正在查找" : "没有匹配的角色"}
            onChange={(id) => {
                const source = people.data?.characters.find((p) => p.asset.id === id);
                if (source) onImport({ ...fromCharacter(source), id: "", version: 0, name: source.asset.title });
            }}
        />
    );
}

function VoiceSettings({ person, patch }: { person: DigitalHumanProfile; patch: (data: Partial<DigitalHumanProfile>) => void }) {
    const config = useEffectiveConfig();
    const models = ttsModels(config);
    const voices = useQuery({ queryKey: ["digital-voices", getActiveUserScope()], queryFn: () => listVoiceProfiles() });
    const available = voices.data?.profiles.filter((v) => v.status === "active" && !!v.sampleResourceId) ?? [];
    const model = person.voiceModel || models[0] || "";
    const missing = !models.includes(model);
    const voice = usePersonaVoice(config, missing ? "" : model, person);
    return (
        <div className="dh-stack">
            <span className="dh-setting-label">配音模型</span>
            <PersonaModelSelect
                config={config}
                capability="audio"
                models={models}
                label="配音模型"
                value={missing ? undefined : model}
                placeholder={models.length ? "请重新选择配音模型" : "没有可用的配音模型"}
                onChange={(voiceModel) => patch({ voiceModel, ...(person.voiceId ? { consent: false } : {}) })}
            />
            {voice.loading ? (
                <p role="status">正在读取音色…</p>
            ) : voice.error ? (
                <div className="dh-line" role="alert">
                    音色加载失败
                    <Button size="small" onClick={() => void voice.retry()}>
                        重试
                    </Button>
                </div>
            ) : !missing ? (
                <>
                    <Select<string>
                        aria-label={voice.managed ? "朗读音色" : "系统音色"}
                        showSearch={{ optionFilterProp: "label" }}
                        placeholder={voice.managed ? "选择我的音色或系统音色" : "系统音色"}
                        value={voice.issue || voice.manual ? undefined : voice.value}
                        options={
                            voice.managed
                                ? [
                                      { label: "我的音色", options: voice.profiles },
                                      { label: "系统音色", options: voice.system },
                                  ]
                                : voice.system
                        }
                        onChange={(value) => patch(value.startsWith("profile:") ? { voiceModel: model, voiceId: value, presetVoice: undefined, consent: false } : { voiceModel: model, presetVoice: value, voiceId: undefined })}
                    />
                    {!voice.managed && (
                        <Input aria-label="授权音色 ID" placeholder="或填写该模型已授权的音色 ID" maxLength={160} value={voice.manual} onChange={(e) => patch({ voiceId: e.target.value.trim() || undefined, voiceModel: model, consent: false })} />
                    )}
                    {voice.issue && (
                        <p className="dh-error" role="alert">
                            {voice.issue}
                        </p>
                    )}
                </>
            ) : null}
            <div className="dh-line">
                <span>语速 · {person.speed}×</span>
                <Slider aria-label="语速" className="dh-grow" min={0.5} max={2} step={0.05} value={Number(person.speed)} onChange={(speed) => patch({ speed: String(speed) })} />
            </div>
            <Input aria-label="语言与口音" placeholder="语言与口音，如普通话、粤语" value={person.language || ""} onChange={(e) => patch({ language: e.target.value })} />
            <Input.TextArea aria-label="声线和情绪" placeholder="声线、语言和情绪，如低声讲述，句尾略停顿" value={person.voiceInstructions} onChange={(e) => patch({ voiceInstructions: e.target.value })} />
            <Select
                aria-label="角色库声音"
                placeholder="从角色库选择声音样本"
                value={available.find((v) => v.sampleResourceId === person.sampleResourceId)?.id}
                loading={voices.isLoading}
                notFoundContent={voices.isError ? "加载声音失败" : "暂无可用的角色声音样本"}
                options={available.map((v) => ({ value: v.id, label: v.name }))}
                onChange={(id) => patch({ sampleResourceId: available.find((v) => v.id === id)?.sampleResourceId, consent: false })}
            />
            <MediaInput label="声音样本" kind="audio" value={person.sampleResourceId} onChange={(id) => patch({ sampleResourceId: id || undefined, consent: false })} />
            <p>样本可试听或用作视频的声音参考。文字配音使用选定的音色，不会从样本自动克隆声音。语速、口音与情绪支持范围由模型决定。</p>
        </div>
    );
}

export function ProfileEditor({ person, onChange, onReplace }: { person: DigitalHumanProfile; onChange: (person: DigitalHumanProfile) => void; onReplace: (p: DigitalHumanProfile) => void }) {
    const [versionOpen, setVersionOpen] = useState(false);
    const versions = useQuery({ queryKey: ["digital-persona-history", getActiveUserScope(), person.id, person.version], enabled: versionOpen && !!person.id, queryFn: ({ signal }) => listCreativeVersions<PersonaData>(person.id, signal) });
    const current = person.outfits.find((o) => o.imageResourceId === person.imageResourceId);
    function patch(data: Partial<DigitalHumanProfile>) {
        onChange({ ...person, ...data });
    }
    const consent = person.source === "authorized" || person.sampleResourceId || person.voiceId || person.motionResourceId;
    const outfits = (
        <div className="dh-stack">
            <div className="dh-outfits">
                {person.outfits.map((o) => (
                    <button key={o.id} type="button" aria-pressed={o === current} onClick={() => patch({ imageResourceId: o.imageResourceId })} title={o.name}>
                        <Preview id={o.imageResourceId} kind="image" compact />
                        <span>{o.name}</span>
                        {o === current && <Check size={15} />}
                    </button>
                ))}
            </div>
            {current && (
                <>
                    <Input aria-label="造型名称" value={current.name} onChange={(e) => patch({ outfits: person.outfits.map((o) => (o === current ? { ...o, name: e.target.value } : o)) })} />
                    <Input aria-label="服饰细节" placeholder="服装、配饰和不能改变的细节" value={current.clothing || ""} onChange={(e) => patch({ outfits: person.outfits.map((o) => (o === current ? { ...o, clothing: e.target.value } : o)) })} />
                    <Button
                        size="small"
                        type="text"
                        onClick={() => {
                            const outfits = person.outfits.filter((o) => o !== current);
                            patch({ outfits, imageResourceId: outfits[0]?.imageResourceId });
                        }}
                    >
                        移除此造型
                    </Button>
                </>
            )}
            <MediaInput label="添加造型" kind="image" onChange={(id) => onChange(addOutfit(person, id))} />
            <p>没有参考图也可以保存档案，再用「形象设计」生成定妆照。</p>
        </div>
    );
    return (
        <div className="dh-stack">
            {person.id ? (
                <Select
                    aria-label="查看历史版本"
                    placeholder={"当前档案 v" + person.version + " · 查看历史版本"}
                    value={undefined}
                    onOpenChange={setVersionOpen}
                    loading={versions.isLoading}
                    options={versions.data?.map((v) => ({ value: v.version, label: "v" + v.version + " · " + v.name + " · " + new Date(v.updatedAt).toLocaleString() }))}
                    notFoundContent={versions.isError ? "版本加载失败" : "暂无版本"}
                    onChange={(version) => {
                        const row = versions.data?.find((v) => v.version === version);
                        if (row) onReplace({ ...personaFromRecord(row), version: person.version });
                    }}
                />
            ) : (
                <ImportCharacter onImport={onReplace} />
            )}
            <Input aria-label="数字人名称" placeholder="数字人名称" maxLength={60} showCount value={person.name} onChange={(e) => patch({ name: e.target.value })} />
            <Segmented<DigitalHumanProfile["source"]>
                block
                value={person.source}
                options={[
                    { label: "原创 / 虚拟", value: "original" },
                    { label: "真人授权", value: "authorized" },
                ]}
                onChange={(source) => patch({ source, consent: false })}
            />
            <Input aria-label="人物身份" placeholder="身份与性格，如沉着冷静的星际领航员" value={person.identity} onChange={(e) => patch({ identity: e.target.value })} />
            <Input.TextArea aria-label="外观特征" placeholder="外形、年龄感、发型、身体特征、画风等" value={person.appearance} onChange={(e) => patch({ appearance: e.target.value })} />
            <Collapse
                ghost
                defaultActiveKey={["looks"]}
                items={[
                    {
                        key: "looks",
                        label: (
                            <span className="dh-line">
                                <Shirt size={16} />
                                造型 · {person.outfits.length}
                            </span>
                        ),
                        children: outfits,
                    },
                    {
                        key: "voice",
                        label: (
                            <span className="dh-line">
                                <Mic2 size={16} />
                                声线与语速
                            </span>
                        ),
                        children: <VoiceSettings person={person} patch={patch} />,
                    },
                    {
                        key: "performance",
                        label: (
                            <span className="dh-line">
                                <PersonStanding size={16} />
                                表演与场景
                            </span>
                        ),
                        children: (
                            <div className="dh-stack">
                                <Input.TextArea aria-label="表演习惯" placeholder="动作习惯、表情和视线" value={person.performance} onChange={(e) => patch({ performance: e.target.value })} />
                                <Input aria-label="镜头偏好" placeholder="镜头偏好，如中近景，缓慢推进" value={person.camera} onChange={(e) => patch({ camera: e.target.value })} />
                                <Checkbox checked={person.lockBackground} onChange={(e) => patch({ lockBackground: e.target.checked })}>
                                    沿用造型原背景、光线和机位
                                </Checkbox>
                                {!person.lockBackground && <Input aria-label="固定场景" value={person.background} onChange={(e) => patch({ background: e.target.value })} placeholder="指定固定场景" />}
                                <MediaInput label="动作参考" kind="video" value={person.motionResourceId} onChange={(motionResourceId) => patch({ motionResourceId: motionResourceId || undefined, consent: false })} />
                            </div>
                        ),
                    },
                ]}
            />
            {consent && (
                <Checkbox checked={person.consent} onChange={(e) => patch({ consent: e.target.checked })}>
                    我已获得所涉肖像、动作和声音的使用授权
                </Checkbox>
            )}
        </div>
    );
}
