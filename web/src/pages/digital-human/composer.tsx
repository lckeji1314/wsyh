import { useMemo, useState } from "react";
import { Button, Checkbox, Input, Select } from "antd";
import { AudioLines, Clapperboard, Drama, Headphones, ImagePlus, Mic2, PersonStanding, Scissors } from "lucide-react";
import { type DigitalHumanProfile, splitSpokenText } from "@/lib/digital-human/profile";
import { modelCapabilityConfigFor, videoDurationOptions, videoProfileForOperation } from "@/lib/model-capabilities";
import { inferVideoOperation, resolveModelGenerationDefaults } from "@/lib/model-selection";
import { modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { MediaInput, Preview } from "./media";
import { formats, medium, models, videoInput, type Format, type PerformanceData, type Segment } from "./production";
import { usePersonaVoice } from "./voice";

const scenarios = {
    act: { icon: Drama, label: "表演内容", placeholder: "深夜的天台，人物慢慢合上信纸，望向远处亮起的灯。镜头从手部上移到眼睛。" },
    silent: { icon: PersonStanding, label: "动作与表情", placeholder: "走到白板前，左手指向图案，微笑点头。全程无对白。" },
    image: { icon: ImagePlus, label: "定妆照要求", placeholder: "想象中的森林守护者，身着苔绿色披风，半身正面，柔和的晨光。" },
    speak: { icon: Mic2, label: "台词", placeholder: "输入角色说的话，可粘贴多段台词。表演要求单独填写。" },
    audio: { icon: Headphones, label: "朗读内容", placeholder: "输入一段试听文字，或粘贴整篇旁白。可以只试第一段。" },
    drive: { icon: AudioLines, label: "声音参考", placeholder: "" },
};

export type Draft = {
    format: Format;
    text: string;
    direction: string;
    model?: string;
    ratio?: string;
    seconds?: string;
    resolution?: string;
    motion: boolean;
    audioId?: string;
    tracks?: { audioResourceId: string; text: string }[];
    consent?: boolean;
};

export function freshDraft(format: Format = "act"): Draft {
    return { format, text: "", direction: "", motion: false };
}

export function draftFromPerformance(data: PerformanceData): Draft {
    const active = data.format === "drive";
    return {
        format: data.format,
        text: active ? "" : data.segments.map((s) => s.text).join("\n"),
        direction: data.direction,
        model: data.model,
        ratio: data.ratio,
        seconds: data.seconds,
        resolution: data.resolution,
        motion: data.useMotion,
        audioId: active ? data.audioResourceId : undefined,
        tracks: active && !data.audioResourceId ? data.segments.flatMap((s) => (s.audioResourceId ? [{ audioResourceId: s.audioResourceId, text: s.text }] : [])) : undefined,
    };
}

// 作品的模型参数来自实际渠道能力。重新选择模型时，清空只对上一模型有效的设置。
export function Composer({
    draft,
    person,
    disabled,
    onChange,
    onQuote,
    onAudition,
    onKeep,
}: {
    draft: Draft;
    person: DigitalHumanProfile;
    disabled: boolean;
    onChange: (draft: Draft) => void;
    onQuote: (data: PerformanceData, indices: number[]) => void;
    onAudition: () => void;
    onKeep: (person: DigitalHumanProfile) => void;
}) {
    const config = useEffectiveConfig();
    const { format, text, direction } = draft;
    const mode = medium(format);
    const available = useMemo(() => models(config, mode), [config, mode]);
    const audio = mode === "audio";
    const speech = format === "speak" || audio;
    const drive = format === "drive";
    const video = mode === "video";
    const preset = video ? person.videoDefaults : person.imageDefaults;
    const selected = (audio ? person.voiceModel : draft.model || preset?.model) || "";
    const model = selected || available[0] || "";
    const missing = !available.includes(model);
    const capabilities = model && !missing ? modelCapabilityConfigFor(config, model) : undefined;
    const prefer = preset?.model === model ? preset : undefined;
    const defaults =
        !audio && capabilities
            ? resolveModelGenerationDefaults(config, model, mode, {
                  size: draft.ratio ?? prefer?.ratio,
                  videoSeconds: draft.seconds ?? prefer?.seconds,
                  vquality: draft.resolution ?? prefer?.resolution,
                  imageResolution: draft.resolution ?? prefer?.resolution,
              })
            : undefined;
    const useMotion = !!(video && draft.motion && person.motionResourceId);
    const operation = inferVideoOperation(videoInput(config, model, !!person.imageResourceId, useMotion, drive));
    const videoSpec = video && capabilities?.video ? videoProfileForOperation(capabilities.video, operation) : undefined;
    const imageSpec = mode === "image" ? capabilities?.image : undefined;
    const secondsList = videoSpec && videoSpec.durationSupported !== false ? videoDurationOptions(videoSpec).map(String) : [];
    const ratios = videoSpec?.ratios ?? imageSpec?.size.values ?? [];
    const resolutions = videoSpec?.resolutions.map((v) => v.replace(/p$/i, "")) ?? (imageSpec?.resolution.supported ? imageSpec.resolution.values : []);
    function choose(options: string[], value?: string) {
        return value && options.includes(value) ? value : options[0];
    }
    const seconds = drive ? undefined : choose(secondsList, defaults?.videoSeconds);
    const ratio = choose(ratios, defaults?.size);
    const resolution = choose(resolutions, video ? defaults?.vquality : defaults?.imageResolution);
    const voice = usePersonaVoice(config, audio && !missing ? model : "", person);
    const voiceIssue = voice.loading ? "正在读取音色…" : voice.error ? "音色加载失败" : voice.issue;
    const segmentLength = format === "speak" && seconds ? Math.max(8, Math.min(50, Math.floor(Number(seconds) * 4))) : 50;
    const lines = text
        .split(/\r?\n/)
        .map((t) => t.trim())
        .filter(Boolean);
    const segments: Segment[] = drive ? (draft.tracks?.length ? draft.tracks.map((t) => ({ ...t, state: "ready" })) : [{ text: "", state: "ready" }]) : lines.map((t) => ({ text: t, state: "ready" }));
    const many = segments.length > 1;
    const long = speech && lines.some((line) => Array.from(line).length > segmentLength);
    const scenario = scenarios[format];
    const [focus, setFocus] = useState(0);
    const selectedIndex = focus < segments.length ? focus : 0;
    const data: PerformanceData = {
        person: audio ? { ...person, voiceModel: model, presetVoice: person.voiceId ? undefined : voice.value } : person,
        format,
        model,
        seconds,
        ratio,
        resolution,
        direction: audio ? "" : direction.trim(),
        useMotion,
        segments,
        audioResourceId: drive ? draft.audioId : undefined,
        audioConsent: drive ? draft.consent : undefined,
    };
    const blocked = disabled || !segments.length || missing || (audio && !!voiceIssue) || (drive && (!draft.consent || !(draft.audioId || draft.tracks?.length)));
    function patch(next: Partial<Draft>) {
        onChange({ ...draft, ...next });
    }
    function switchFormat(to: Format) {
        if (to === format) return;
        setFocus(0);
        onChange({ ...draft, format: to, model: medium(to) === mode ? draft.model : undefined, ratio: undefined, seconds: undefined, resolution: undefined });
    }
    function spec(label: string, options: string[], value: string | undefined, change: (next: string) => void, unit = "") {
        return (
            options.length > 0 && (
                <label className="dh-field">
                    <span>{label}</span>
                    <Select<string> aria-label={label} disabled={disabled || options.length === 1} value={value} options={options.map((v) => ({ value: v, label: v + (unit === "p" && !/^\d+$/.test(v) ? "" : unit) }))} onChange={change} />
                </label>
            )
        );
    }
    return (
        <div className="dh-stack dh-composer">
            <div className="dh-modes" role="group" aria-label="创作方式">
                {(Object.keys(scenarios) as Format[]).map((key) => {
                    const Icon = scenarios[key].icon;
                    return (
                        <button key={key} type="button" aria-pressed={format === key} disabled={disabled} onClick={() => switchFormat(key)}>
                            <Icon size={18} />
                            {formats[key]}
                        </button>
                    );
                })}
            </div>
            {drive ? (
                <>
                    {draft.tracks?.length ? (
                        <div className="dh-stack">
                            <div className="dh-line">
                                <strong>已带入 {draft.tracks.length} 条配音</strong>
                                <Button type="text" size="small" disabled={disabled} onClick={() => patch({ tracks: undefined, consent: false })}>
                                    改用其他音频
                                </Button>
                            </div>
                            <div className="dh-track-list">
                                {draft.tracks.map((track, i) => (
                                    <div key={i}>
                                        <p>
                                            {i + 1}. {track.text}
                                        </p>
                                        <Preview id={track.audioResourceId} kind="audio" />
                                    </div>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <>
                            <MediaInput kind="audio" label="参考音频" value={draft.audioId} disabled={disabled} onChange={(id) => patch({ audioId: id, consent: false })} />
                            {person.sampleResourceId && (
                                <Button disabled={disabled} onClick={() => patch({ audioId: person.sampleResourceId, consent: false })}>
                                    使用档案声音样本
                                </Button>
                            )}
                        </>
                    )}
                    <p>音频用于引导演绎，口型精度取决于视频模型。{secondsList.some((v) => Number(v) > 0) ? "报价前逐段读取配音时长，自动选择能容纳该段的最短视频档位。" : "该模型自行决定输出时长，请先试做一段。"}</p>
                    <Checkbox disabled={disabled} checked={!!draft.consent} onChange={(e) => patch({ consent: e.target.checked })}>
                        已试听并确认有权使用所选音频
                    </Checkbox>
                </>
            ) : (
                <>
                    <div className="dh-line">
                        <strong>{scenario.label}</strong>
                        <span className="dh-subtle">每行一段 · 共 {segments.length} 段</span>
                        {speech && (
                            <Button icon={<Scissors size={14} />} size="small" type="text" disabled={disabled || !text.trim()} onClick={() => patch({ text: splitSpokenText(text, segmentLength).join("\n") })}>
                                按标点分段
                            </Button>
                        )}
                    </div>
                    <Input.TextArea aria-label={scenario.label} autoSize={{ minRows: 5, maxRows: 12 }} placeholder={scenario.placeholder} value={text} disabled={disabled} onChange={(e) => patch({ text: e.target.value })} />
                    {long && <p role="status">部分段落超过建议的 {segmentLength} 字，建议先分段并试听，避免尾音被截断。</p>}
                    {format === "speak" && (
                        <div className="dh-line">
                            <p className="dh-grow">台词由视频模型演绎。需要指定音色时，先做配音，再带入音频参考。</p>
                            <Button disabled={disabled} size="small" onClick={onAudition}>
                                先配音
                            </Button>
                        </div>
                    )}
                </>
            )}
            {!audio && (
                <Input.TextArea
                    aria-label="全片要求"
                    autoSize={{ minRows: 2, maxRows: 5 }}
                    disabled={disabled}
                    value={direction}
                    onChange={(e) => patch({ direction: e.target.value })}
                    placeholder={video ? "所有片段的表演、构图和镜头要求（选填）" : "画风、服装及构图要求（选填）"}
                />
            )}
            {video && person.motionResourceId && (
                <Checkbox checked={useMotion} disabled={disabled} onChange={(e) => patch({ motion: e.target.checked })}>
                    使用档案中的动作参考视频
                </Checkbox>
            )}
            {audio ? (
                <div className="dh-summary">
                    <Headphones size={17} />
                    <span role="status">{missing ? "请在档案的「声线与语速」中选择配音模型" : voiceIssue || modelSelectionLabel(config, model) + " · " + voice.label + " · " + person.speed + "×"}</span>
                    {voice.error && (
                        <Button size="small" onClick={() => void voice.retry()}>
                            重试
                        </Button>
                    )}
                </div>
            ) : (
                <div className="dh-specs">
                    <label className="dh-field dh-model">
                        <span>生成模型</span>
                        <Select<string>
                            aria-label="生成模型"
                            disabled={disabled}
                            placeholder={available.length ? "请重新选择系统模型" : "暂无可用的系统模型"}
                            value={missing ? undefined : model}
                            showSearch={{ optionFilterProp: "label" }}
                            options={available.map((value) => ({ value, label: modelSelectionLabel(config, value) }))}
                            onChange={(model) => patch({ model, ratio: undefined, seconds: undefined, resolution: undefined })}
                        />
                    </label>
                    {spec("画幅", ratios, ratio, (ratio) => patch({ ratio }))}
                    {spec("分辨率", resolutions, resolution, (resolution) => patch({ resolution }), video ? "p" : "")}
                    {!drive && spec("每段时长", secondsList, seconds, (seconds) => patch({ seconds }), " 秒")}
                </div>
            )}
            {!missing && !audio && (
                <div className="dh-line">
                    <Button disabled={disabled} type="text" size="small" onClick={() => onKeep({ ...person, [video ? "videoDefaults" : "imageDefaults"]: { model, ratio, resolution, seconds } })}>
                        将当前参数加入档案
                    </Button>
                    <span className="dh-subtle">保存档案后沿用模型和画面规格</span>
                </div>
            )}
            {missing && (
                <p role="status" className="dh-error">
                    {selected ? "所选模型暂不可用，请重新选择并核价。" : "当前账号没有适用的系统模型，请检查模型权限。"}
                </p>
            )}
            {video && !person.imageResourceId && <p>当前仅依靠文字设定人物。添加定妆照有助于多段保持同一形象。</p>}
            <div className="dh-line dh-actions">
                {many && (
                    <>
                        <Select<number> aria-label="试做片段" disabled={disabled} value={selectedIndex} onChange={setFocus} options={segments.map((_, index) => ({ value: index, label: "第 " + (index + 1) + " 段" }))} />
                        <Button disabled={blocked} onClick={() => onQuote(data, [selectedIndex])}>
                            {audio ? "先试听一段" : "先试做一段"}
                        </Button>
                    </>
                )}
                <Button
                    type="primary"
                    icon={<Clapperboard size={16} />}
                    disabled={blocked}
                    onClick={() =>
                        onQuote(
                            data,
                            segments.map((_, i) => i),
                        )
                    }
                >
                    {many ? "查看全部报价" : audio ? "查看试听报价" : "查看报价"}
                </Button>
            </div>
        </div>
    );
}
