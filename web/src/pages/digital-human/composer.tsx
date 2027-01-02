import { useMemo, useState } from "react";
import { Button, Checkbox, Input, Select } from "antd";
import { FrameSettingsMenu, VideoDurationMenu } from "@/components/video-parameter-fields";
import { formatVideoResolutionLabel } from "@/lib/video-generation-options";
import { ModelIcon } from "@/components/model-picker";
import { RollingCreditAmount } from "@/components/rolling-credit-text";
import { CreditStar } from "@/components/ui/credit-star";
import { VideoSeriesEntry } from "@/components/video-series";
import { captureUserSession } from "@/lib/user-scope";
import { PersonaModelSelect } from "./profile-editor";
import { type DigitalHumanProfile, confirmedPersonaImages, personaIssue, splitSpokenText } from "@/lib/digital-human/profile";
import { recommendProduction } from "@/lib/digital-human/production-recommendation";
import { modelCapabilityConfigFor, videoDurationOptions, videoProfileForOperation } from "@/lib/model-capabilities";
import { inferVideoOperation, modelCompatibilityError, resolveModelGenerationDefaults } from "@/lib/model-selection";
import { type AiConfig, modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { MediaInput, Preview } from "./media";
import { digitalHumanSeriesSeed, formats, medium, models, videoInput, type Format, type PerformanceData, type Segment } from "./production";
import { priceText, useBatchPrice, type GeneratePerformance } from "./use-batch-price";
import { usePersonaVoice } from "./voice";
import { NarrationEditor } from "./narration-editor";
import { ProfessionalStudio, type ProfessionalRow } from "./professional-studio";

const MODE_ORDER: Format[] = ["act", "speak", "silent", "drive", "image", "audio"];

const scenarios: Record<Format, { summary: string; label: string; placeholder: string }> = {
    act: {
        summary: "情境剧情调度与自然表演，每行独立成镜",
        label: "分镜表演内容",
        placeholder: "深夜的天台，人物慢慢合上信纸，望向远处亮起的灯。镜头从手部缓推到眼神。",
    },
    speak: {
        summary: "输入台词由视频模型直接开口演绎",
        label: "口播与角色台词",
        placeholder: "输入角色要说的台词，每行作为一段独立视频生成。镜头与神态可在下方补充。",
    },
    silent: {
        summary: "纯肢体动作、走位与情绪特写，无对白",
        label: "动作与神态描述",
        placeholder: "走到展示台前，左手轻触器物边缘，抬眼平视镜头。全程无对白。",
    },
    drive: {
        summary: "上传配音或使用试听音轨，按声音节奏编排镜头",
        label: "配音音轨",
        placeholder: "",
    },
    image: {
        summary: "生成标准定妆照与新服饰造型，可一键入库",
        label: "定妆画面描述",
        placeholder: "中性灰影棚柔光，人物身着剪裁利落的炭灰西装，半身正面平视，肤质与织物细节清晰。",
    },
    audio: {
        summary: "按档案专属声线合成试听或分段旁白",
        label: "朗读文稿",
        placeholder: "输入试听台词或完整旁白，每行一段，完成后可带回视频作为参考或后期配音。",
    },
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
    rows?: ProfessionalRow[];
    tracks?: (Pick<Segment, "person" | "pauseMs" | "direction" | "productResourceId" | "productConsent" | "text"> & { audioResourceId: string })[];
    videoSetup?: PerformanceData["videoSetup"];
    consent?: boolean;
};

export function freshDraft(format: Format = "act"): Draft {
    return { format, text: "", direction: "", motion: false };
}

// 配音作品只带回当次视频参数，旧记录沿用人物默认值。时长、音频授权由本次配音重新确定。
function savedVideoSetup(data: PerformanceData): PerformanceData["videoSetup"] {
    const setup = data.format === "audio" ? data.videoSetup : undefined;
    if (!setup || typeof setup.model !== "string" || typeof setup.direction !== "string") return;
    return {
        model: setup.model,
        ratio: typeof setup.ratio === "string" ? setup.ratio : undefined,
        resolution: typeof setup.resolution === "string" ? setup.resolution : undefined,
        direction: setup.direction,
        useMotion: setup.useMotion === true && !!data.person.motionResourceId,
    };
}

function videoDraft(format: Format, setup?: PerformanceData["videoSetup"]): Draft {
    const draft = freshDraft(format);
    if (!setup) return draft;
    return { ...draft, model: setup.model, ratio: setup.ratio, resolution: setup.resolution, direction: setup.direction, motion: setup.useMotion };
}

// 从历史带回的仅是本段创作设定，不沿用旧的任务号、扣费回执或完成状态。
function lineSettings({ text, person, pauseMs, direction, productResourceId, productConsent }: Segment) {
    return { text, person, pauseMs, direction, productResourceId, productConsent };
}

function resetProductConsent(rows?: ProfessionalRow[]) {
    return rows?.map((row) => (row.productResourceId ? { ...row, productConsent: undefined } : row));
}

export function draftFromVoice(data: PerformanceData, indices: number[]): Draft {
    return {
        ...videoDraft("drive", savedVideoSetup(data)),
        tracks: indices.map((i) => ({ ...lineSettings(data.segments[i]), audioResourceId: data.segments[i].resourceId! })),
        consent: false,
    };
}

export function draftFromPerformance(data: PerformanceData): Draft {
    const active = data.format === "drive";
    const arranged = !active && data.segments.some((row) => row.person || row.productResourceId);
    return {
        format: data.format,
        text: active ? "" : data.segments.map((s) => s.text).join("\n"),
        direction: data.direction,
        model: data.model,
        ratio: data.ratio,
        seconds: data.seconds,
        resolution: data.resolution,
        motion: data.useMotion,
        videoSetup: savedVideoSetup(data),
        audioId: active ? data.audioResourceId : undefined,
        rows: arranged ? data.segments.map((s) => ({ ...lineSettings(s), person: s.person ?? data.person, productConsent: undefined })) : undefined,
        tracks: active && !data.audioResourceId ? data.segments.flatMap((s) => (s.audioResourceId ? [{ ...lineSettings(s), audioResourceId: s.audioResourceId }] : [])) : undefined,
    };
}

function ratioLabel(value: string) {
    if (value === "adaptive") return "自适应";
    return value === "auto" ? "自动" : value.replace(/(\d)x(\d)/i, "$1×$2");
}

function resolutionLabel(value: string, video: boolean) {
    if (value === "auto") return "自动";
    return video && /^\d+$/.test(value) ? formatVideoResolutionLabel(value) : value.replace(/(\d)k$/i, "$1K");
}

// 推荐只检查本地模型目录和输入组合。不可用的档案默认模型不自动改派到别的渠道。
function supportedSuggestion(config: AiConfig, catalog: Record<"video" | "audio" | "image", string[]>, draft: Draft, person: DigitalHumanProfile, lines: string[], useMotion: boolean) {
    if (draft.format === "drive") return;
    const rows = draft.rows?.length ? draft.rows : undefined;
    const hint = recommendProduction({ lines, person: rows?.[0]?.person ?? person, rows, hasRecording: !!(draft.audioId || draft.tracks?.length), useMotion });
    if (!hint || hint.target === draft.format) return;
    if (hint.target === "roles") {
        if (draft.format === "image" || draft.format === "silent" || !catalog[medium(draft.format)].length) return;
        return hint;
    }
    const kind = medium(hint.target);
    const options = catalog[kind];
    const canNarrate = catalog.audio.length > 0 && (rows ? rows.every((row) => !!row.person.voiceModel && catalog.audio.includes(row.person.voiceModel)) : !person.voiceModel || catalog.audio.includes(person.voiceModel));
    if (kind === "audio") return canNarrate ? hint : undefined;
    const drive = hint.target === "drive";
    const shots = drive && draft.tracks?.length ? draft.tracks : (rows ?? [{ person, productResourceId: undefined }]);
    const first = shots[0].person ?? person;
    const videoModel = medium(draft.format) === "video" ? draft.model : draft.videoSetup?.model;
    const targetModel = (kind === "video" ? videoModel || first.videoDefaults?.model : first.imageDefaults?.model) || options[0];
    if (hint.target === "speak" && (!options.length || (options.includes(targetModel) && !modelCapabilityConfigFor(config, targetModel).video?.generateAudio.supported))) {
        if (draft.format !== "audio" && canNarrate) return { target: "audio" as const, reason: "当前没有可控的同步发声选项，可先配音" };
        return;
    }
    if (!options.includes(targetModel)) return;
    const capability = modelCapabilityConfigFor(config, targetModel);
    const motion = kind === "video" && (draft.videoSetup?.useMotion ?? draft.motion);
    const counts = new Set<number>();
    for (const shot of shots) {
        const actor = shot.person ?? person;
        if (motion && !actor.motionResourceId) return;
        counts.add(confirmedPersonaImages(actor).length + (shot.productResourceId ? 1 : 0));
    }
    for (const count of counts) {
        const input = videoInput(config, targetModel, count, motion, drive);
        const videoOperation = kind === "video" ? inferVideoOperation(input) : undefined;
        if (kind === "video") {
            if (!capability.video) return;
            const profile = videoProfileForOperation(capability.video, videoOperation);
            if (count < profile.references.minImages || count > profile.references.maxImages) return;
        } else if (!capability.image) return;
        if (modelCompatibilityError(config, targetModel, { capability: kind, input, videoOperation })) return;
    }
    return hint;
}

// 作品的模型参数来自实际渠道能力。重新选择模型时，清空只对上一模型有效的设置。
export function Composer({
    draft,
    person,
    disabled,
    onChange,
    onGenerate,
    onKeep,
}: {
    draft: Draft;
    person: DigitalHumanProfile;
    disabled: boolean;
    onChange: (draft: Draft) => void;
    onGenerate: GeneratePerformance;
    onKeep: (person: DigitalHumanProfile) => void;
}) {
    const config = useEffectiveConfig();
    const { format, text, direction } = draft;
    const mode = medium(format);
    const catalog = useMemo(() => ({ video: models(config, "video"), image: models(config, "image"), audio: models(config, "audio") }), [config]);
    const available = catalog[mode];
    const audio = mode === "audio";
    const speech = format === "speak" || audio;
    const drive = format === "drive";
    const video = mode === "video";
    const studioFormat = format === "act" || format === "speak" || format === "audio" ? format : undefined;
    const rows = studioFormat && draft.rows?.length ? draft.rows : undefined;
    const leading = rows?.[0] ?? (drive ? draft.tracks?.[0] : undefined);
    const cast = leading?.person ?? person;
    const preset = video ? cast.videoDefaults : cast.imageDefaults;
    const selected = (audio ? cast.voiceModel : draft.model || preset?.model) || "";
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
    const useMotion = !!(video && draft.motion && cast.motionResourceId);
    const images = confirmedPersonaImages(cast);
    const operation = inferVideoOperation(videoInput(config, model, images.length + (leading?.productResourceId ? 1 : 0), useMotion, drive));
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
    const voice = usePersonaVoice(config, audio && !missing && !rows ? model : "", cast);
    const voiceIssue = rows
        ? audio && rows.some((row) => !row.person.voiceModel || !available.includes(row.person.voiceModel))
            ? "编排中的角色缺少可用配音模型，请重新编排"
            : ""
        : voice.loading
          ? "正在读取音色…"
          : voice.error
            ? "音色加载失败"
            : voice.issue;
    const segmentLength = format === "speak" && seconds ? Math.max(8, Math.min(50, Math.floor(Number(seconds) * 4))) : 50;
    const lines =
        rows?.map((r) => r.text) ??
        text
            .split(/\r?\n/)
            .map((t) => t.trim())
            .filter(Boolean);
    const segments: Segment[] = drive ? (draft.tracks?.length ? draft.tracks.map((t) => ({ ...t, state: "ready" })) : [{ text: "", state: "ready" }]) : lines.map((t, i) => ({ ...rows?.[i], text: t, state: "ready" }));
    const readyIndices = drive ? (draft.tracks?.length ? segments.map((_, i) => i) : draft.audioId ? [0] : []) : lines.map((_, i) => i);
    // 配音记录同样持有后续画面要使用的商品资源，保存前需确认授权。
    const products = segments.some((row) => row.productResourceId);
    const needsProductConsent = products && segments.some((row) => row.productResourceId && !row.productConsent);
    const many = readyIndices.length > 1;
    const long = speech && lines.some((line) => Array.from(line).length > segmentLength);
    const scenario = scenarios[format];
    const suggestion = supportedSuggestion(config, catalog, draft, person, lines, useMotion);
    const proposedMode = suggestion?.target === "roles" ? undefined : suggestion?.target;
    const [switchBack, setSwitchBack] = useState<{ previous: Draft; next: Draft; person: DigitalHumanProfile }>();
    const previous = switchBack && switchBack.next === draft && switchBack.person === person ? switchBack.previous : undefined;
    const [focus, setFocus] = useState(0);
    const selectedIndex = focus < segments.length ? focus : 0;

    const data: PerformanceData = {
        person: audio && !rows ? { ...cast, voiceModel: model, presetVoice: cast.voiceId ? undefined : voice.value } : cast,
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
        ...(audio && draft.videoSetup ? { videoSetup: draft.videoSetup } : {}),
    };

    const { price, display, single, quoting, refresh } = useBatchPrice(config, data, readyIndices, !missing && !!model && !(audio && !!voiceIssue));
    const trial = single(selectedIndex);

    const blocked = disabled || !readyIndices.length || missing || (audio && !!voiceIssue) || (drive && !draft.consent) || needsProductConsent;
    const profileCheck = personaIssue(data.person);
    const generateLabel = audio
        ? many
            ? `生成全部 ${readyIndices.length} 段试听`
            : "生成试听"
        : mode === "image"
          ? many
              ? `生成全部 ${readyIndices.length} 张定妆`
              : "生成定妆照"
          : drive
            ? many
                ? "按原配音逐段生成"
                : "单段生成"
            : many
              ? `生成全部 ${readyIndices.length} 段视频`
              : "开始生成";

    function patch(next: Partial<Draft>) {
        // 切到形象或静默工序后会改用纯文本。正文已改时，不能重新套用先前的角色或商品匹配。
        const textEdited = next.text !== undefined && next.text !== draft.text;
        onChange({ ...draft, ...next, ...(textEdited ? { rows: undefined } : {}) });
    }
    function applyRows(nextRows: ProfessionalRow[], to: "speak" | "act" | "audio") {
        setFocus(0);
        const setup = audio ? draft.videoSetup : { model, ratio, resolution, direction, useMotion };
        const next = to === "audio" ? { ...freshDraft("audio"), videoSetup: setup } : audio ? videoDraft(to, setup) : { ...freshDraft(to), model, ratio, resolution, direction, motion: useMotion, seconds };
        onChange({ ...next, audioId: draft.audioId, tracks: draft.tracks, rows: nextRows, text: nextRows.map((row) => row.text).join("\n") });
    }
    function switchFormat(to: Format, suggested = false) {
        if (to === format) return;
        setFocus(0);
        const sameMedium = medium(to) === mode;
        const next: Draft = {
            ...draft,
            ...(!sameMedium && { model: undefined, ratio: undefined, seconds: undefined, resolution: undefined, rows: resetProductConsent(draft.rows) }),
            ...(audio && draft.videoSetup && medium(to) === "video" && videoDraft(to, draft.videoSetup)),
            format: to,
            text,
            consent: false,
            videoSetup: video && to === "audio" ? { model, ratio, resolution, direction, useMotion } : undefined,
        };
        setSwitchBack(suggested && to !== "drive" ? { previous: draft, next, person } : undefined);
        onChange(next);
    }

    return (
        <div className="dh-composer">
            <header className="dh-desk-head">
                <div className="dh-mode-rail" role="group" aria-label="创作方式">
                    {MODE_ORDER.map((key) => (
                        <button key={key} type="button" className="dh-mode-tab" aria-pressed={format === key} disabled={disabled} onClick={() => switchFormat(key)}>
                            {formats[key]}
                        </button>
                    ))}
                </div>
                <div className="dh-desk-subbar">
                    <div className="dh-line">
                        <span className="dh-hint">{previous ? scenario.summary : (suggestion?.reason ?? scenario.summary)}</span>
                        {previous ? (
                            <Button size="small" type="text" disabled={disabled} onClick={() => onChange(previous)}>
                                撤销切换
                            </Button>
                        ) : proposedMode ? (
                            <Button size="small" disabled={disabled} onClick={() => switchFormat(proposedMode, true)}>
                                推荐用「{formats[proposedMode]}」
                            </Button>
                        ) : null}
                    </div>
                    <span className="dh-cast-summary">
                        {cast.imageResourceId && (
                            <span className="dh-cast-dot-avatar">
                                <Preview id={cast.imageResourceId} kind="image" compact />
                            </span>
                        )}
                        <strong>{cast.name.trim() || "未命名角色"}</strong>
                        <span>· {leading?.person ? "按段选角" : cast.outfits.length ? `${cast.outfits.length} 套造型` : "未绑定参考图"}</span>
                    </span>
                </div>
            </header>

            <div className="dh-desk-stage">
                {drive ? (
                    <div className="dh-editor-block">
                        {draft.tracks?.length ? (
                            <div className="dh-form-stack">
                                <div className="dh-editor-head">
                                    <strong>已载入 {draft.tracks.length} 段配音</strong>
                                    <Button type="text" size="small" disabled={disabled} onClick={() => patch({ tracks: undefined, consent: false })}>
                                        改用其他音频
                                    </Button>
                                </div>
                                <div className="dh-track-list">
                                    {draft.tracks.map((track, i) => (
                                        <div key={i} className="dh-track-row">
                                            <p>
                                                <span className="dh-shot-idx">{String(i + 1).padStart(2, "0")}</span> {track.person && <strong>{track.person.name}　</strong>}
                                                {track.text}
                                                {!!track.pauseMs && <span className="dh-hint"> · 合并后停顿 {track.pauseMs} ms</span>}
                                            </p>
                                            <Preview id={track.audioResourceId} kind="audio" />
                                        </div>
                                    ))}
                                </div>
                            </div>
                        ) : (
                            <div className="dh-form-stack">
                                <MediaInput kind="audio" label="参考音频" description="上传配音或从素材库选择，自动分析停顿和时长" value={draft.audioId} disabled={disabled} onChange={(id) => patch({ audioId: id, consent: false })} />
                                {person.sampleResourceId && (
                                    <div>
                                        <Button size="small" disabled={disabled} onClick={() => patch({ audioId: person.sampleResourceId, consent: false })}>
                                            选用当前档案声音样本
                                        </Button>
                                    </div>
                                )}
                            </div>
                        )}
                        <p className="dh-hint">
                            音频参考不保证口型同步。
                            {products || draft.tracks?.some((track) => track.person)
                                ? "要保留各段角色或商品图，请按原配音逐段生成。"
                                : secondsList.length
                                  ? "长配音可在时间轴调整切点并连续生成，底栏按原音频逐段提交。"
                                  : "当前模型自动决定时长，建议先试做单段确认效果。"}
                        </p>
                        <div className="dh-consent-row">
                            <Checkbox
                                disabled={disabled || !readyIndices.length}
                                checked={!!draft.consent}
                                onChange={(e) =>
                                    patch({
                                        consent: e.target.checked,
                                        tracks: draft.tracks?.map((row) => (row.productResourceId ? { ...row, productConsent: e.target.checked } : row)),
                                    })
                                }
                            >
                                已试听并确认有权使用配音、肖像和动作{products && "及本镜商品图"}，允许按所选方式提交给模型
                            </Checkbox>
                        </div>
                        {!!readyIndices.length && <NarrationEditor key={draft.audioId || JSON.stringify(draft.tracks?.map((track) => [track.audioResourceId, track.pauseMs]))} data={data} disabled={disabled} />}
                    </div>
                ) : (
                    <div className="dh-editor-block">
                        <div className="dh-editor-head">
                            <div className="dh-line">
                                <span className="dh-field-label">{scenario.label}</span>
                                <span className="dh-meta-tag">{lines.length ? `共 ${lines.length} 段` : "每行一段"}</span>
                            </div>
                            <div className="dh-line">
                                {studioFormat && (
                                    <ProfessionalStudio
                                        person={person}
                                        disabled={disabled}
                                        initialRows={rows}
                                        initialFormat={suggestion?.target === "roles" && !audio ? "speak" : studioFormat}
                                        initialText={text}
                                        suggestRoles={suggestion?.target === "roles"}
                                        videoModel={audio ? draft.videoSetup?.model || person.videoDefaults?.model : model}
                                        onApply={applyRows}
                                    />
                                )}
                                {speech && !rows && (
                                    <Button size="small" type="text" disabled={disabled || !text.trim()} onClick={() => patch({ text: splitSpokenText(text, segmentLength).join("\n") })}>
                                        按标点分段
                                    </Button>
                                )}
                                {format === "speak" && proposedMode !== "audio" && (
                                    <Button size="small" type="text" disabled={disabled} onClick={() => switchFormat("audio")}>
                                        先配音
                                    </Button>
                                )}
                            </div>
                        </div>
                        {rows ? (
                            <>
                                <div className="dh-track-list" aria-label="已编排片段">
                                    {rows.map((row, i) => (
                                        <div key={i} className="dh-track-row">
                                            <p>
                                                <span className="dh-shot-idx">{String(i + 1).padStart(2, "0")}</span> <strong>{row.person.name}</strong>　{row.text}
                                            </p>
                                            <span className="dh-hint">
                                                {[row.person.language, audio && row.person.speed + "×", row.person.voiceInstructions, row.pauseMs && "停顿 " + row.pauseMs + " ms", row.productResourceId && "商品参考", row.direction]
                                                    .filter(Boolean)
                                                    .join(" · ")}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                                <div className="dh-editor-head">
                                    <span className="dh-hint">各段沿用编排时的角色设定，请在「重新编排」中更改。</span>
                                    <Button size="small" type="text" disabled={disabled} onClick={() => patch({ rows: undefined, text: lines.join("\n") })}>
                                        仅保留文稿，改用当前档案
                                    </Button>
                                </div>
                                {products && (
                                    <Checkbox disabled={disabled} checked={!needsProductConsent} onChange={(e) => patch({ rows: rows.map((row) => (row.productResourceId ? { ...row, productConsent: e.target.checked } : row)) })}>
                                        {audio ? "已确认有权随配音记录保存各段商品图，图片不会发送给配音模型" : "已确认各段商品图授权，允许提交给本次所选视频模型"}
                                    </Checkbox>
                                )}
                            </>
                        ) : (
                            <Input.TextArea
                                className="dh-script-textarea"
                                aria-label={scenario.label}
                                autoSize={{ minRows: 7, maxRows: 15 }}
                                placeholder={scenario.placeholder}
                                value={text}
                                disabled={disabled}
                                onChange={(e) => patch({ text: e.target.value })}
                            />
                        )}
                        {long && (
                            <p role="status" className="dh-inline-alert is-warning">
                                部分段落超过建议的 {segmentLength} 字，建议{rows ? "重新编排" : "按标点分段"}并先试做单段，避免尾音截断。
                            </p>
                        )}
                        {format === "speak" && proposedMode !== "audio" && <p className="dh-hint">当前由视频模型直接演绎。使用档案绑定的专属音色时，可点「先配音」合成语音后带回视频。</p>}
                    </div>
                )}

                {!audio && (
                    <div className="dh-direction-block">
                        <div className="dh-editor-head">
                            <span className="dh-field-label">{video ? "导演调度与镜头补充（选填）" : "画面光线与构图补充（选填）"}</span>
                            {video && cast.motionResourceId && (
                                <Checkbox checked={useMotion} disabled={disabled} onChange={(e) => patch({ motion: e.target.checked, consent: false })}>
                                    启用档案动作参考视频
                                </Checkbox>
                            )}
                        </div>
                        <Input.TextArea
                            aria-label="全片要求"
                            autoSize={{ minRows: 2, maxRows: 5 }}
                            disabled={disabled}
                            value={direction}
                            onChange={(e) => patch({ direction: e.target.value })}
                            placeholder={video ? "统一约束所有片段的景别、运镜、光线氛围或视线朝向" : "补充服饰材质、背景层次、光影色调与构图细节"}
                        />
                    </div>
                )}
            </div>

            <footer className="dh-desk-foot">
                {audio ? (
                    <div className="dh-voice-summary">
                        {!missing && (
                            <span className="dh-voice-model-icon">
                                <ModelIcon config={config} model={model} capability="audio" />
                            </span>
                        )}
                        <span role="status" className="dh-grow">
                            {rows ? voiceIssue || "按各段角色的配音模型、音色与语速分别核价" : missing ? "请在左侧档案「声线」分区选择可用的配音模型" : voiceIssue || `${modelSelectionLabel(config, model)} · ${voice.label} · ${cast.speed}× 语速`}
                        </span>
                        {voice.error && (
                            <Button size="small" onClick={() => void voice.retry()}>
                                重试
                            </Button>
                        )}
                    </div>
                ) : (
                    <div className="dh-toolbar" role="group" aria-label="生成参数">
                        <PersonaModelSelect
                            compact
                            config={config}
                            label="生成模型"
                            models={available}
                            capability={mode}
                            disabled={disabled}
                            placeholder={available.length ? "选择系统模型" : "暂无可用的系统模型"}
                            value={missing ? undefined : model}
                            onChange={(model) =>
                                patch({
                                    model,
                                    ratio: undefined,
                                    seconds: undefined,
                                    resolution: undefined,
                                    consent: false,
                                    rows: resetProductConsent(draft.rows),
                                })
                            }
                        />
                        {(ratios.length > 0 || resolutions.length > 0) && (
                            <FrameSettingsMenu
                                key={model}
                                disabled={disabled}
                                popoverClassName="dh-parameter-popover"
                                ratios={ratios}
                                ratio={ratio ?? ""}
                                ratioLabel={ratioLabel}
                                onRatioChange={(ratio) => patch({ ratio })}
                                resolutions={resolutions}
                                resolution={resolution ?? ""}
                                resolutionLabel={(value) => resolutionLabel(value, video)}
                                onResolutionChange={(resolution) => patch({ resolution })}
                            />
                        )}
                        {!drive && videoSpec && seconds && (
                            <VideoDurationMenu
                                key={model + ":" + operation}
                                disabled={disabled || secondsList.length === 1}
                                profile={videoSpec}
                                seconds={seconds}
                                validOnly
                                durationLabel="每段时长"
                                popoverClassName="dh-parameter-popover"
                                onChange={(next) => {
                                    if (secondsList.includes(next)) patch({ seconds: next });
                                }}
                            />
                        )}
                        {video && !leading?.person && (
                            <VideoSeriesEntry source="digital-human" compact label={drive ? "普通长视频" : undefined} disabled={disabled || missing} buildSeed={() => digitalHumanSeriesSeed(config, data, captureUserSession().signal)} />
                        )}
                        {!missing && (
                            <Button className="dh-keep-defaults" disabled={disabled} type="text" onClick={() => onKeep({ ...person, [video ? "videoDefaults" : "imageDefaults"]: { model, ratio, resolution, seconds } })}>
                                设为档案默认
                            </Button>
                        )}
                    </div>
                )}

                {missing && (
                    <p role="status" className="dh-error dh-inline-alert">
                        {selected ? "所选模型暂不可用，请重新选择系统模型。" : "当前账号没有适用的系统模型，请检查模型权限。"}
                    </p>
                )}
                {price.note && price.amountCredits === null && (
                    <p className="dh-hint" role="status">
                        {drive ? "原段试算" : "积分试算"} · {price.note}
                        <Button size="small" type="link" disabled={disabled} onClick={refresh}>
                            重新试算
                        </Button>
                    </p>
                )}

                <div className="dh-submit-bar">
                    <div className="dh-submit-actions">
                        <Button type="primary" className="dh-submit-btn" disabled={blocked || !display} onClick={() => display && onGenerate(data, readyIndices, display)}>
                            {generateLabel}
                        </Button>
                        {(price.amountCredits !== null || quoting) && (
                            <span className="dh-price-pill" aria-live="polite">
                                <CreditStar className="dh-price-star" />
                                {price.amountCredits !== null ? (
                                    <>
                                        <span className="dh-price-amount">
                                            <RollingCreditAmount value={price.amountCredits} maximumFractionDigits={6} />
                                        </span>
                                        <span className="dh-price-unit">{price.unitLabel}</span>
                                    </>
                                ) : (
                                    <span className="dh-price-unit">{quoting ? "积分试算中…" : price.note}</span>
                                )}
                                {price.amountCredits !== null && price.note && <span className="dh-price-meta">· {price.note}</span>}
                            </span>
                        )}
                        {many && (
                            <div className="dh-trial-group">
                                <Select<number> aria-label="试做片段" disabled={disabled} value={selectedIndex} onChange={setFocus} options={segments.map((_, index) => ({ value: index, label: "第 " + (index + 1) + " 段" }))} />
                                <Button disabled={blocked || !trial} onClick={() => trial && onGenerate(data, [selectedIndex], trial)}>
                                    {audio ? "试听本段" : "试做本段"}
                                </Button>
                                {trial && <span className="dh-hint">{priceText(trial)}</span>}
                            </div>
                        )}
                    </div>
                    <span className="dh-submit-note">
                        {!readyIndices.length
                            ? drive
                                ? "选择参考音频并勾选授权后即可生成"
                                : "输入正文后即可直接生成"
                            : drive && !draft.consent
                              ? "请先勾选上方参考音频使用授权"
                              : needsProductConsent
                                ? "请先确认各段商品图授权"
                                : !display
                                  ? quoting
                                      ? "请等待积分试算完成"
                                      : "请取得有效报价后生成"
                                  : profileCheck
                                    ? profileCheck
                                    : many
                                      ? "按顺序逐段生成，如遇单段失败自动暂停后续扣费"
                                      : "点击直接提交生成，可在制作记录随时查看进度"}
                    </span>
                </div>
            </footer>
        </div>
    );
}
