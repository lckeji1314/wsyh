import { useDeferredValue, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Checkbox, ConfigProvider, Input, Select, Slider } from "antd";
import { VoiceLibraryDrawer } from "@/components/canvas/voice-library-drawer";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { type DigitalHumanOutfit, type DigitalHumanProfile, type PersonaData, confirmedPersonaImages, fromCharacter, personaFromRecord } from "@/lib/digital-human/profile";
import { createClientUUID } from "@/lib/client-id";
import { getActiveUserScope } from "@/lib/user-scope";
import { listCreativeVersions } from "@/services/api/creative-library";
import { listCharacters, listVoiceProfiles } from "@/services/api/projects";
import type { VoiceAction } from "@/services/api/voice-library";
import { ttsModels } from "@/services/voice-generation";
import { ModelPicker } from "@/components/model-picker";
import { type AiConfig, modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { MediaInput, Preview, type Medium } from "./media";
import { PortraitPreflight } from "./portrait-preflight";
import { usePersonaVoice } from "./voice";

type ProfileTab = "looks" | "basics" | "voice" | "performance";

const referenceAngles = [
    ["frontResourceId", "正面图"],
    ["sideResourceId", "侧面图"],
    ["backResourceId", "背面图"],
] as const;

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
    return { ...person, outfits, imageResourceId: person.identityLocked ? person.imageResourceId : id, consent: person.source === "authorized" ? false : person.consent };
}

function ImportCharacter({ onImport }: { onImport: (data: DigitalHumanProfile) => void }) {
    const [input, setInput] = useState("");
    const term = useDeferredValue(input);
    const [open, setOpen] = useState(false);
    const people = useQuery({ queryKey: ["digital-characters", getActiveUserScope(), term], queryFn: () => listCharacters({ query: term, page: 1, pageSize: 40 }), enabled: open });
    return (
        <Select
            aria-label="从角色库导入"
            placeholder="从角色库导入已有形象与声音"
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

function VoiceLibraryActions({ manager, value, loading, disabled, onSelect }: { manager: NonNullable<ReturnType<typeof usePersonaVoice>["manager"]>; value?: string; loading: boolean; disabled: boolean; onSelect: (value: string) => void }) {
    const [tab, setTab] = useState<"list" | VoiceAction>();
    const { view } = manager;
    return (
        <div className="dh-line">
            <Button size="small" disabled={disabled || loading} onClick={() => setTab("list")}>
                音色库
            </Button>
            {!!view.previewLimits?.clone && view.clone && (
                <Button size="small" disabled={disabled || loading} onClick={() => setTab("clone")}>
                    克隆音色
                </Button>
            )}
            {!!view.previewLimits?.design && (
                <Button size="small" disabled={disabled || loading} onClick={() => setTab("design")}>
                    设计音色
                </Button>
            )}
            {tab && !disabled && (
                <VoiceLibraryDrawer
                    {...manager}
                    initialTab={tab}
                    selectedId={value?.startsWith("profile:") ? value.slice("profile:".length) : undefined}
                    onClose={() => setTab(undefined)}
                    onSelect={(id) => {
                        if (loading || !view.profiles.some((row) => row.id === id && !row.expired)) return;
                        onSelect("profile:" + id);
                        setTab(undefined);
                    }}
                />
            )}
        </div>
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
    const { componentDisabled } = ConfigProvider.useConfig();
    const locked = !!person.voiceLocked;
    const disabled = componentDisabled || locked;
    function selectVoice(value: string) {
        if (disabled || missing || voice.loading || voice.error) return;
        patch(value.startsWith("profile:") ? { voiceModel: model, voiceId: value, presetVoice: undefined, consent: false } : { voiceModel: model, presetVoice: value, voiceId: undefined });
    }

    return (
        <div className="dh-form-stack">
            <div className="dh-field">
                <span className="dh-field-label">配音模型</span>
                <PersonaModelSelect
                    config={config}
                    capability="audio"
                    disabled={disabled}
                    models={models}
                    label="配音模型"
                    value={missing ? undefined : model}
                    placeholder={models.length ? "选择配音模型" : "没有可用的配音模型"}
                    onChange={(voiceModel) => patch({ voiceModel, ...(person.voiceId ? { consent: false } : {}) })}
                />
            </div>
            {voice.loading ? (
                <p role="status" className="dh-hint">
                    正在读取音色…
                </p>
            ) : voice.error ? (
                <div className="dh-inline-alert" role="alert">
                    <span className="dh-error">音色加载失败</span>
                    <Button size="small" onClick={() => void voice.retry()}>
                        重试
                    </Button>
                </div>
            ) : !missing ? (
                <div className="dh-field">
                    <span className="dh-field-label">{voice.managed ? "朗读音色" : "系统音色"}</span>
                    <Select<string>
                        disabled={disabled}
                        aria-label={voice.managed ? "朗读音色" : "系统音色"}
                        showSearch={{ optionFilterProp: "label" }}
                        placeholder={voice.managed ? "选择我的音色或系统音色" : "选择系统音色"}
                        value={voice.issue || voice.manual ? undefined : voice.value}
                        options={
                            voice.managed
                                ? [
                                      { label: "我的音色", options: voice.profiles },
                                      { label: "系统音色", options: voice.system },
                                  ]
                                : voice.system
                        }
                        onChange={selectVoice}
                    />
                    {!voice.managed && (
                        <Input
                            disabled={disabled}
                            aria-label="授权音色 ID"
                            placeholder="或填写该模型已授权的音色 ID"
                            maxLength={160}
                            value={voice.manual}
                            onChange={(e) => patch({ voiceId: e.target.value.trim() || undefined, presetVoice: undefined, voiceModel: model, consent: false })}
                        />
                    )}
                    {voice.issue && !locked && (
                        <p className="dh-error" role="alert">
                            {voice.issue}
                        </p>
                    )}
                </div>
            ) : null}
            {voice.manager && (
                <VoiceLibraryActions key={JSON.stringify([person.version, model, voice.manager.targetId, voice.manager.selection])} manager={voice.manager} value={voice.value} loading={voice.loading} disabled={!!disabled} onSelect={selectVoice} />
            )}
            <Checkbox
                checked={locked}
                disabled={componentDisabled || (!locked && (missing || voice.loading || voice.error || !!voice.issue || !voice.value))}
                onChange={(e) => {
                    if (!e.target.checked) return patch({ voiceLocked: false });
                    if (voice.value) patch({ voiceLocked: true, voiceModel: model, presetVoice: person.voiceId ? undefined : voice.value });
                }}
            >
                锁定已确认的配音模型、音色和样本
            </Checkbox>
            {locked && (missing || !!voice.issue) && !voice.loading && !voice.error && (
                <p className="dh-error" role="alert">
                    锁定的声线不可用，请先解锁并重新选择。
                </p>
            )}
            <div className="dh-field">
                <div className="dh-field-head">
                    <span className="dh-field-label">朗读语速</span>
                    <span className="dh-field-counter">{person.speed}×</span>
                </div>
                <Slider aria-label="语速" min={0.5} max={2} step={0.05} value={Number(person.speed)} onChange={(speed) => patch({ speed: String(speed) })} />
            </div>
            <div className="dh-field">
                <span className="dh-field-label">语言与口音</span>
                <Input aria-label="语言与口音" placeholder="如普通话、粤语、沉稳女中音" value={person.language || ""} onChange={(e) => patch({ language: e.target.value })} />
            </div>
            <div className="dh-field">
                <span className="dh-field-label">声线与情绪</span>
                <Input.TextArea aria-label="声线和情绪" autoSize={{ minRows: 2, maxRows: 5 }} placeholder="如克制平实、自然停顿、句尾不拖音" value={person.voiceInstructions} onChange={(e) => patch({ voiceInstructions: e.target.value })} />
            </div>
            <div className="dh-field">
                <span className="dh-field-label">参考声音样本</span>
                <Select
                    aria-label="角色库声音"
                    disabled={disabled}
                    placeholder="从角色库选用声音样本"
                    value={available.find((v) => v.sampleResourceId === person.sampleResourceId)?.id}
                    loading={voices.isLoading}
                    notFoundContent={voices.isError ? "加载声音失败" : "暂无可用的角色声音样本"}
                    options={available.map((v) => ({ value: v.id, label: v.name }))}
                    onChange={(id) => patch({ sampleResourceId: available.find((v) => v.id === id)?.sampleResourceId, consent: false })}
                />
                <MediaInput disabled={disabled} label="本地或素材库音频" kind="audio" description="供试听与节奏参考，口型效果取决于视频模型" value={person.sampleResourceId} onChange={(id) => patch({ sampleResourceId: id || undefined, consent: false })} />
            </div>
            <p className="dh-hint">文字配音使用选定音色，不会自动克隆样本。语速与情绪支持范围取决于所选模型。</p>
        </div>
    );
}

export function ProfileEditor({ person, onChange, onReplace }: { person: DigitalHumanProfile; onChange: (person: DigitalHumanProfile) => void; onReplace: (p: DigitalHumanProfile) => void }) {
    const config = useEffectiveConfig();
    const [tab, setTab] = useState<ProfileTab>("looks");
    const [versionOpen, setVersionOpen] = useState(false);
    const versions = useQuery({
        queryKey: ["digital-persona-history", getActiveUserScope(), person.id, person.version],
        enabled: versionOpen && !!person.id,
        queryFn: ({ signal }) => listCreativeVersions<PersonaData>(person.id, signal),
    });
    const current = person.outfits.find((o) => o.imageResourceId === person.imageResourceId);
    const portraits = confirmedPersonaImages(person).map((id) => {
        const angle = id === person.imageResourceId ? undefined : referenceAngles.find(([field]) => current?.[field] === id);
        return { id, label: angle?.[1] || "主图", expectFace: !angle || angle[0] === "frontResourceId" };
    });
    const { componentDisabled } = ConfigProvider.useConfig();
    const locked = !!person.identityLocked;
    const lookDisabled = componentDisabled || locked;

    function patch(data: Partial<DigitalHumanProfile>) {
        onChange({ ...person, ...data });
    }

    function changeLook(change: Partial<DigitalHumanOutfit>, referencesChanged = false) {
        if (!current || lookDisabled) return;
        const next = { ...current, ...change };
        if (!referenceAngles.some(([field]) => next[field] && next[field] !== next.imageResourceId)) next.useAngles = false;
        patch({
            outfits: person.outfits.map((o) => (o === current ? next : o)),
            ...(referencesChanged && person.source === "authorized" ? { consent: false } : {}),
        });
    }

    const needsConsent = Boolean(person.source === "authorized" || person.sampleResourceId || person.voiceId || person.motionResourceId);
    const tabs: { key: ProfileTab; label: string }[] = [
        { key: "looks", label: person.outfits.length ? `造型 ${person.outfits.length}` : "造型" },
        { key: "basics", label: "人设" },
        { key: "voice", label: "声线" },
        { key: "performance", label: "机位" },
    ];

    return (
        <div className="dh-profile-editor">
            <div className="dh-dossier-basics">
                {person.imageResourceId && (
                    <div className="dh-lookbook-stage">
                        <Preview id={person.imageResourceId} kind="image" />
                    </div>
                )}
                {portraits.length > 0 && <PortraitPreflight images={portraits} />}
                <div className="dh-field">
                    <div className="dh-field-head">
                        <span className="dh-field-label">角色名称</span>
                        <span className="dh-field-counter">{Array.from(person.name).length} / 60</span>
                    </div>
                    <Input aria-label="数字人名称" disabled={lookDisabled} placeholder="输入角色、演员或主播名称" maxLength={60} value={person.name} onChange={(e) => patch({ name: e.target.value })} />
                </div>
                <div className="dh-field">
                    <span className="dh-field-label">形象来源</span>
                    <SegmentedControl<DigitalHumanProfile["source"]>
                        block
                        size="md"
                        ariaLabel="形象来源"
                        disabled={lookDisabled}
                        value={person.source}
                        options={[
                            { label: "原创 / 虚拟", value: "original" },
                            { label: "真人授权", value: "authorized" },
                        ]}
                        onChange={(source) => patch({ source, consent: false })}
                    />
                </div>
                <div className="dh-field">
                    {person.id ? (
                        <Select
                            aria-label="查看历史版本"
                            placeholder={`当前 v${person.version} · 查看历史版本`}
                            value={undefined}
                            onOpenChange={setVersionOpen}
                            loading={versions.isLoading}
                            options={versions.data?.map((v) => ({ value: v.version, label: `v${v.version} · ${v.name} · ${new Date(v.updatedAt).toLocaleString()}` }))}
                            notFoundContent={versions.isError ? "版本加载失败" : "暂无历史版本"}
                            onChange={(version) => {
                                const row = versions.data?.find((v) => v.version === version);
                                if (row) onReplace({ ...personaFromRecord(row), version: person.version, consent: false });
                            }}
                        />
                    ) : (
                        <ImportCharacter onImport={onReplace} />
                    )}
                </div>
                {needsConsent && (
                    <div className="dh-consent-row">
                        <Checkbox checked={person.consent} onChange={(e) => patch({ consent: e.target.checked })}>
                            我已获得所涉肖像、动作和声音的使用授权
                        </Checkbox>
                    </div>
                )}
            </div>

            <nav className="dh-section-tabs" aria-label="档案配置分区">
                {tabs.map((item) => (
                    <button key={item.key} type="button" className="dh-section-tab" aria-pressed={tab === item.key} disabled={componentDisabled} onClick={() => setTab(item.key)}>
                        {item.label}
                    </button>
                ))}
            </nav>

            <div className="dh-section-body">
                {tab === "looks" && (
                    <div className="dh-form-stack">
                        {person.outfits.length > 0 && (
                            <div className="dh-outfits">
                                {person.outfits.map((o) => (
                                    <button key={o.id} type="button" disabled={lookDisabled} aria-pressed={o === current} onClick={() => patch({ imageResourceId: o.imageResourceId })} title={o.name}>
                                        <div className="dh-outfit-thumb">
                                            <Preview id={o.imageResourceId} kind="image" compact />
                                        </div>
                                        <span>{o.name || "未命名"}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                        {(current || locked) && (
                            <Checkbox checked={locked} onChange={(e) => patch({ identityLocked: e.target.checked })}>
                                锁定当前造型、人物特征和背景
                            </Checkbox>
                        )}
                        {current && (
                            <div className="dh-outfit-fields" key={current.id}>
                                <div className="dh-field-head">
                                    <span className="dh-field-label">当前造型信息</span>
                                    <Button
                                        size="small"
                                        type="text"
                                        danger
                                        disabled={lookDisabled}
                                        onClick={() => {
                                            const outfits = person.outfits.filter((o) => o !== current);
                                            patch({ outfits, imageResourceId: outfits[0]?.imageResourceId });
                                        }}
                                    >
                                        移除造型
                                    </Button>
                                </div>
                                <Input disabled={lookDisabled} aria-label="造型名称" placeholder="造型名称，如深灰西装、日常针织" value={current.name} onChange={(e) => changeLook({ name: e.target.value })} />
                                <Input disabled={lookDisabled} aria-label="服饰细节" placeholder="服装材质、配饰与保持连戏的细节（选填）" value={current.clothing || ""} onChange={(e) => changeLook({ clothing: e.target.value })} />
                                <Input disabled={lookDisabled} aria-label="发型与发色" placeholder="发型与发色，如黑色齐肩短发" value={current.hairstyle || ""} onChange={(e) => changeLook({ hairstyle: e.target.value })} />
                                <Input disabled={lookDisabled} aria-label="起始姿态" placeholder="起始姿态，如正面坐姿、双手放在桌上" value={current.posture || ""} onChange={(e) => changeLook({ posture: e.target.value })} />
                                <details className="dh-fold">
                                    <summary>同一造型的多角度参考{current.useAngles ? " · 已启用" : ""}</summary>
                                    <div className="dh-form-stack">
                                        {referenceAngles.map(([field, label]) => (
                                            <MediaInput key={field} label={label} kind="image" disabled={lookDisabled} value={current[field]} onChange={(id) => changeLook({ [field]: id || undefined }, true)} />
                                        ))}
                                        <Checkbox
                                            checked={!!current.useAngles}
                                            disabled={lookDisabled || !referenceAngles.some(([key]) => current[key] && current[key] !== current.imageResourceId)}
                                            onChange={(e) => changeLook({ useAngles: e.target.checked }, true)}
                                        >
                                            数字人制作时同时提交所选角度图
                                        </Checkbox>
                                        <p className="dh-hint">按主图、正面、侧面、背面去重后提交。模型需支持相应数量的参考图。</p>
                                    </div>
                                </details>
                            </div>
                        )}
                        <MediaInput disabled={lookDisabled} label={person.outfits.length ? "新增造型图" : "定妆参考图"} kind="image" description="正面或半身清晰人物照，支持拖入或从素材库选择" onChange={(id) => onChange(addOutfit(person, id))} />
                        {!person.outfits.length && <p className="dh-hint">暂无参考图也可先保存文字设定，或在右侧切换至「形象设计」生成定妆照后收入造型。</p>}
                    </div>
                )}

                {tab === "basics" && (
                    <div className="dh-form-stack">
                        <div className="dh-field">
                            <span className="dh-field-label">身份与气质</span>
                            <Input disabled={lookDisabled} aria-label="人物身份" placeholder="如沉着克制的科技主讲人、亲和自然的品牌主理人" value={person.identity} onChange={(e) => patch({ identity: e.target.value })} />
                        </div>
                        <div className="dh-field">
                            <span className="dh-field-label">外貌与辨识特征</span>
                            <Input.TextArea
                                disabled={lookDisabled}
                                aria-label="外观特征"
                                autoSize={{ minRows: 4, maxRows: 8 }}
                                placeholder="年龄感、骨相五官、发型、肤质光影与长期保持的视觉设定"
                                value={person.appearance}
                                onChange={(e) => patch({ appearance: e.target.value })}
                            />
                        </div>
                        {(person.videoDefaults?.model || person.imageDefaults?.model) && (
                            <div className="dh-defaults-list">
                                <span className="dh-field-label">默认生成规格</span>
                                {person.videoDefaults?.model && (
                                    <p>
                                        视频 · {modelSelectionLabel(config, person.videoDefaults.model)}
                                        {[person.videoDefaults.ratio, person.videoDefaults.resolution, person.videoDefaults.seconds ? `${person.videoDefaults.seconds}s` : undefined].filter(Boolean).map((item) => ` · ${item}`)}
                                    </p>
                                )}
                                {person.imageDefaults?.model && (
                                    <p>
                                        定妆 · {modelSelectionLabel(config, person.imageDefaults.model)}
                                        {[person.imageDefaults.ratio, person.imageDefaults.resolution].filter(Boolean).map((item) => ` · ${item}`)}
                                    </p>
                                )}
                            </div>
                        )}
                    </div>
                )}

                {tab === "voice" && <VoiceSettings person={person} patch={patch} />}

                {tab === "performance" && (
                    <div className="dh-form-stack">
                        <div className="dh-field">
                            <span className="dh-field-label">表演与神态习惯</span>
                            <Input.TextArea aria-label="表演习惯" autoSize={{ minRows: 3, maxRows: 6 }} placeholder="手势幅度、眼神交流、呼吸停顿与情绪基调" value={person.performance} onChange={(e) => patch({ performance: e.target.value })} />
                        </div>
                        <div className="dh-field">
                            <span className="dh-field-label">机位与景别偏好</span>
                            <Input aria-label="镜头偏好" placeholder="如中近景平视、50mm 浅景深、固定机位或轻微推镜" value={person.camera} onChange={(e) => patch({ camera: e.target.value })} />
                        </div>
                        <div className="dh-field">
                            <Checkbox disabled={lookDisabled} checked={person.lockBackground} onChange={(e) => patch({ lockBackground: e.target.checked })}>
                                沿用当前造型图的原背景、光线和机位
                            </Checkbox>
                            {!person.lockBackground && <Input disabled={lookDisabled} aria-label="固定场景" value={person.background} onChange={(e) => patch({ background: e.target.value })} placeholder="指定常驻空间，如极简混凝土影棚、暖光书房" />}
                        </div>
                        <MediaInput
                            label="动作参考视频"
                            disabled={componentDisabled}
                            kind="video"
                            description="可选上传肢体动作参考，在视频模式按需启用"
                            value={person.motionResourceId}
                            onChange={(motionResourceId) => patch({ motionResourceId: motionResourceId || undefined, consent: false })}
                        />
                    </div>
                )}
            </div>
        </div>
    );
}
