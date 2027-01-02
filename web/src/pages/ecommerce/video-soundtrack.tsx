import { Button, Checkbox, Input, Select } from "antd";
import { Download, FolderOpen, Headphones, Music2, Upload, X } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { createClientUUID } from "@/lib/client-id";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { probeMediaDurationMs } from "@/lib/media-metadata";
import { captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import type { EcommerceDraft, EcommercePlan } from "@/services/api/ecommerce";
import { ApiError } from "@/services/api/request";
import { playbackVariantUrl, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { createGenerationTask, isGenerationTaskTerminalError, queryGenerationTask } from "@/services/api/task-center";
import { downloadCutFile } from "@/services/drama-cut-media";
import { resolveMediaUrl } from "@/services/file-storage";
import { finishMusicTask, musicModels, musicPlan, prepareMusicTask, quoteMusic } from "@/services/music-generation";
import { generationTaskMaterializedStorageKeys, materializeGenerationTaskAssets } from "@/services/project-asset-sync";
import { modelSelectionLabel } from "@/stores/config-model-options";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { workbenchTaskOutputs } from "../workbench/workbench-batches";
import { labelOf, styles } from "./catalog";
import { prepareMix, renderMix, saveMix, type MixAudio, type MixSettings, type MixSource, type PreparedMix } from "./video-mix";
import type { VideoScriptDraft } from "./video-script-plan";
import "./video-soundtrack.css";

const AssetPicker = lazy(() => import("../workbench/workbench-asset-picker").then((module) => ({ default: module.WorkbenchAssetPicker })));
const VideoQualityEntry = lazy(() => import("./video-quality-panel").then((module) => ({ default: module.VideoQualityEntry })));
const moods = ["轻快", "高级", "温馨", "动感", "科技", "舒缓"];
type SourceClip = Omit<MixSource["clips"][number], "resourceId"> & { taskId: string; outputIndex?: number; resourceId?: string };
export type SoundtrackInput = { clips: SourceClip[]; narration?: MixSource["narration"]; goal?: string; warnings?: string[]; script?: VideoScriptDraft };
type Props = { source: SoundtrackInput; projectId: string; scope: string; draft: EcommerceDraft; plan?: EcommercePlan | null; planningModel?: string; onClose: () => void };
type Order = { model: string; prompt: string; durationMs: number; signature: string; operationId: string; taskId?: string };
type Library = { tracks: MixAudio[]; pending?: Order };
type Output = { blob: Blob; durationMs: number; url: string; audioOnly: boolean };
const message = (cause: unknown) => (cause instanceof Error ? cause.message : "暂时无法处理音频，请稍后重试。");
const seconds = (ms: number) => Number((ms / 1000).toFixed(2)) + " 秒";

async function resolveSource(source: SoundtrackInput, projectId: string, signal: AbortSignal) {
    const clips: MixSource["clips"] = [];
    for (const clip of source.clips) {
        signal.throwIfAborted();
        let resourceId = clip.resourceId;
        if (!resourceId) {
            const task = await queryGenerationTask(clip.taskId, { signal });
            // 作品入口可使用「全部历史」里选中的输出。脚本只取当前商品各镜头的首个输出。
            if (task.id !== clip.taskId || task.status !== "succeeded" || (clip.outputIndex == null && task.projectId !== projectId)) throw new Error(clip.name + " 的视频尚未就绪。");
            const index = clip.outputIndex ?? 0;
            resourceId = workbenchTaskOutputs(task, "video").find((item) => item.index === index)?.resourceId;
            if (!resourceId) {
                const stored = await materializeGenerationTaskAssets(task, signal);
                const output = stored.outputs?.find((item) => item.outputIndex === index && item.mediaType === "video");
                if (output) resourceId = resourceIdFromStorageKey(generationTaskMaterializedStorageKeys({ ...stored, outputs: [output] })[0]);
            }
        }
        if (!resourceId) throw new Error(clip.name + " 的视频尚未同步，请在作品中确认后重试。");
        clips.push({ ...clip, resourceId });
    }
    return prepareMix({ clips, narration: source.narration }, signal);
}

export function VideoSoundtrack({ source, projectId, scope, draft, plan: productPlan, planningModel, onClose }: Props) {
    const config = useEffectiveConfig();
    const credits = useUserStore((state) => state.features.creditsEnabled);
    const models = useMemo(() => musicModels(config), [config]);
    const [chosen, setChosen] = useState("");
    const model = chosen || (models.includes(config.audioModel) ? config.audioModel : models[0]) || "";
    const [mood, setMood] = useState("轻快");
    const [description, setDescription] = useState(() =>
        [(draft.productName || "商品") + "广告，" + (source.goal || "产品展示"), draft.claims && "突出" + draft.claims.slice(0, 100), draft.stylePrompt || labelOf(styles, draft.style), "纯音乐，无人声，节奏适合画面切换，给口播留出空间。"]
            .filter(Boolean)
            .join("。"),
    );
    const [prepared, setPrepared] = useState<PreparedMix>();
    const [settings, setSettings] = useState<MixSettings>({ original: 1, voice: 1, bgm: 0.2, fade: true, duck: true });
    const [quote, setQuote] = useState<{ price: string; signature: string }>();
    const [picker, setPicker] = useState(false);
    const [library, setLibrary] = useState<Library>();
    const [track, setTrack] = useState<MixAudio>();
    const [trackUrl, setTrackUrl] = useState("");
    const [clipIndex, setClipIndex] = useState(0);
    const [output, setOutput] = useState<Output>();
    const [saved, setSaved] = useState("");
    const [savedVideo, setSavedVideo] = useState<string>();
    const [progress, setProgress] = useState("");
    const [rendering, setRendering] = useState(false);
    const [error, setError] = useState("");
    const [loadError, setLoadError] = useState("");
    const [cacheError, setCacheError] = useState("");
    const [attempt, setAttempt] = useState(0);
    const [allowTrim, setAllowTrim] = useState(false);
    const file = useRef<HTMLInputElement>(null);
    const body = useRef<HTMLDivElement>(null);
    const running = useRef<AbortController | null>(null);
    const storage = useMemo(() => localForageStorageForScope(scope), [scope]);
    const key = "ecommerce-video-music:" + projectId;
    const prompt = [mood, description.trim()].filter(Boolean).join("，");
    const plan = useMemo(() => (model && prepared ? musicPlan(config, model, prompt, prepared.durationMs) : undefined), [config, model, prompt, prepared]);
    const voice = !!source.narration || source.clips.some((clip) => clip.voice);
    const busy = !!progress;
    const mixedVideo = output && !output.audioOnly ? output : undefined;
    const fileName = (draft.productName || "商品视频").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) + " · 成片.mp4";

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        setLoadError("");
        setCacheError("");
        void resolveSource(source, projectId, signal)
            .then((value) => {
                if (!signal.aborted) setPrepared(value);
            })
            .catch((cause) => {
                if (!signal.aborted) setLoadError(message(cause));
            });
        void Promise.resolve(storage.getItem(key))
            .then((raw) => {
                if (signal.aborted) return;
                const data: Library = raw ? JSON.parse(raw) : { tracks: [] };
                if (!Array.isArray(data.tracks) || data.tracks.some((item) => !item?.storageKey || !item.name) || (data.pending && !data.pending.operationId)) throw new Error("音乐记录格式有误。");
                setLibrary(data);
            })
            .catch((cause) => {
                if (!signal.aborted) setCacheError("本机配乐记录无法读取，请重试后再生成。" + message(cause));
            });
        return () => {
            controller.abort();
            running.current?.abort();
        };
    }, [source, projectId, storage, key, attempt]);

    useEffect(() => {
        let live = true;
        setTrackUrl("");
        if (track)
            void resolveMediaUrl(track.storageKey)
                .then((url) => {
                    if (!live) return;
                    if (url) setTrackUrl(url);
                    else setError("无法读取音乐，请重新选择。");
                })
                .catch((cause) => {
                    if (live) setError(message(cause));
                });
        return () => {
            live = false;
        };
    }, [track]);
    useEffect(
        () => () => {
            if (output) URL.revokeObjectURL(output.url);
        },
        [output],
    );

    function stopPlayers(except?: EventTarget) {
        body.current?.querySelectorAll("video,audio").forEach((el) => {
            if (el !== except) (el as HTMLMediaElement).pause();
        });
    }

    async function run(label: string, action: (signal: AbortSignal) => Promise<void>) {
        if (running.current) return;
        const controller = new AbortController();
        running.current = controller;
        setProgress(label);
        setError("");
        try {
            const session = captureUserSession();
            if (session.scope !== scope || !projectId) throw new Error("当前商品或账号已经变化，请重新打开。");
            await action(AbortSignal.any([controller.signal, session.signal]));
        } catch (cause) {
            if (!controller.signal.aborted) setError(message(cause));
        } finally {
            running.current = null;
            setRendering(false);
            setProgress("");
        }
    }

    async function storeLibrary(next: Library, signal: AbortSignal) {
        signal.throwIfAborted();
        const serialized = JSON.stringify(next);
        try {
            await storage.setItem(key, serialized);
            if (next.pending && !next.pending.taskId && (await storage.getItem(key)) !== serialized) throw new Error("未能读取保存的操作号。");
        } catch (cause) {
            const reason = next.pending && !next.pending.taskId ? "本机未能保存配乐操作，本次未提交。" : "配乐记录保存失败，请找回原任务或到任务中心核实。";
            throw new Error(reason + message(cause));
        }
        signal.throwIfAborted();
        setLibrary(next);
    }

    async function collect(order: Order, signal: AbortSignal) {
        if (!library || workspaceTeamId) return;
        const { tracks } = library;
        let taskId = order.taskId;
        if (!taskId) {
            const request = musicPlan(config, order.model, order.prompt, order.durationMs);
            if (request.issue || request.signature !== order.signature) throw new Error("作曲模型或参数已变化，请到任务中心核实原任务。");
            const input = await prepareMusicTask(request, projectId, order.operationId, signal);
            // 回执不确定时只允许以同一个操作号找回。操作号必须在发起计费前落盘。
            await storeLibrary({ tracks, pending: order }, signal);
            try {
                const receipt = await createGenerationTask(input);
                if (!receipt.id || receipt.projectId !== projectId) throw new Error("音乐任务回执不完整，请先找回原任务。");
                taskId = receipt.id;
            } catch (cause) {
                if (cause instanceof ApiError && cause.status && cause.status < 500 && cause.status !== 408 && cause.status !== 409) await storeLibrary({ tracks }, signal);
                throw cause;
            }
            await storeLibrary({ tracks, pending: { ...order, taskId } }, signal);
        }
        try {
            const results = await finishMusicTask(taskId, projectId, order.operationId, signal);
            const added = results.map((item, i) => ({ ...item, name: "AI 配乐 " + (tracks.length + i + 1) }));
            await storeLibrary({ tracks: [...tracks.filter((prev) => !added.some((item) => item.storageKey === prev.storageKey)), ...added] }, signal);
            setTrack(added[0]);
        } catch (cause) {
            if (isGenerationTaskTerminalError(cause)) await storeLibrary({ tracks }, signal);
            throw cause;
        }
    }

    function confirmMusic() {
        if (!quote || !library || library.pending || !prepared || !plan || running.current) return;
        setQuote(undefined);
        if (plan.issue || quote.signature !== plan.signature) return setError("音乐设置已变化，请重新确认报价。");
        const order = { model, prompt: plan.prompt, durationMs: prepared.durationMs, signature: plan.signature, operationId: createClientUUID() };
        void run("正在生成音乐…", (signal) => collect(order, signal));
    }

    function changeMix(patch: Partial<MixSettings>) {
        stopPlayers();
        setSettings((prev) => ({ ...prev, ...patch }));
        setOutput(undefined);
        setSaved("");
        setSavedVideo(undefined);
        setError("");
    }

    function addTrack(item: MixAudio) {
        setTrack(item);
        changeMix({ music: item });
    }

    function compose(audioOnly: boolean) {
        if (!prepared) return;
        stopPlayers();
        void run(audioOnly ? "正在合成试听…" : "正在生成成片…", async (signal) => {
            setRendering(true);
            const result = await renderMix(
                prepared,
                settings,
                signal,
                (info) => {
                    if (!signal.aborted) setProgress(info.label + (info.kind === "determinate" ? " " + Math.round(info.percent) + "%" : ""));
                },
                audioOnly,
            );
            signal.throwIfAborted();
            setSaved("");
            setSavedVideo(undefined);
            setOutput({ ...result, audioOnly, url: URL.createObjectURL(result.blob) });
        });
    }

    const originalMuted = !!prepared && !settings.keepDubbedOriginal && prepared.clips.every((clip) => prepared.dubbedShotIds.has(clip.id));
    const volumes = [
        ["original", "视频原声", originalMuted],
        ["voice", "AI 配音", !voice],
        ["bgm", "背景音乐", !settings.music],
    ] as const;
    const trimRisk = !!prepared?.warnings.length && settings.voice > 0;
    const disabled = busy || !prepared || (trimRisk && !allowTrim);
    const currentClip = prepared?.clips[clipIndex];
    const close = () => {
        stopPlayers();
        running.current?.abort();
        onClose();
    };
    return (
        <AppModal open centered title="配乐与合成" onCancel={close} footer={null} width="min(960px, 96vw)" maskClosable={false}>
            <div className="ecs-soundtrack" ref={body} onPlayCapture={(event) => stopPlayers(event.target)}>
                <div className="ecs-soundtrack-content">
                    <section className="ecs-soundtrack-preview" aria-label="视频预览">
                        <div className="ecs-soundtrack-row">
                            <h3>{mixedVideo ? "成片预览" : "原片预览"}</h3>
                            {prepared && (
                                <span>
                                    共 {prepared.clips.length} 镜 · {seconds(prepared.durationMs)}
                                </span>
                            )}
                        </div>
                        {mixedVideo ? (
                            <video controls playsInline src={mixedVideo.url} aria-label="成片预览" />
                        ) : currentClip ? (
                            <video key={currentClip.id} controls playsInline preload="metadata" src={playbackVariantUrl(currentClip.asset.id)} aria-label={currentClip.asset.name} />
                        ) : loadError ? (
                            <div role="alert">
                                {loadError}{" "}
                                <Button size="small" onClick={() => setAttempt((n) => n + 1)}>
                                    重新读取
                                </Button>
                            </div>
                        ) : (
                            <p role="status">正在读取视频和配音时长…</p>
                        )}
                        {prepared && !mixedVideo && (
                            <div className="ecs-soundtrack-shots" aria-label="合成顺序">
                                {prepared.clips.map((clip, i) => (
                                    <button type="button" key={clip.id} aria-pressed={clipIndex === i} onClick={() => setClipIndex(i)}>
                                        {clip.asset.name} · {seconds(clip.asset.durationMs)}
                                    </button>
                                ))}
                            </div>
                        )}
                        {output?.audioOnly && (
                            <>
                                <h3>混音试听</h3>
                                <audio aria-label="混音试听" controls src={output.url} />
                            </>
                        )}
                        {mixedVideo && (
                            <>
                                <div className="ecs-soundtrack-row">
                                    <Button icon={<Download />} onClick={() => downloadCutFile(mixedVideo.blob, fileName)}>
                                        下载 MP4
                                    </Button>
                                    <Button
                                        disabled={busy || !!saved}
                                        onClick={() =>
                                            void run("正在保存成片…", async (signal) => {
                                                const result = await saveMix(mixedVideo.blob, fileName, mixedVideo.durationMs);
                                                if (!signal.aborted) {
                                                    setSaved(result.warning || "成片已保存到素材库。");
                                                    setSavedVideo(result.resourceId);
                                                }
                                            })
                                        }
                                    >
                                        保存到素材库
                                    </Button>
                                    {savedVideo && (
                                        <Suspense fallback={null}>
                                            <VideoQualityEntry projectId={projectId} review={{ draft, plan: productPlan, planningModel: planningModel || "", script: source.script }} video={{ resourceId: savedVideo, name: fileName }} />
                                        </Suspense>
                                    )}
                                </div>
                                <p role="status">{saved || "成片暂存于本次预览，关闭或调整混音前请先下载或保存。"}</p>
                            </>
                        )}
                        {source.warnings?.map((warning) => (
                            <p className="ecs-soundtrack-notice" key={warning}>
                                {warning}
                            </p>
                        ))}
                        {trimRisk && (
                            <div className="ecs-soundtrack-notice">
                                {prepared?.warnings.map((warning) => (
                                    <p key={warning}>{warning}</p>
                                ))}
                                <Checkbox checked={allowTrim} disabled={busy} onChange={(event) => setAllowTrim(event.target.checked)}>
                                    允许截去超出的配音
                                </Checkbox>
                            </div>
                        )}
                    </section>
                    <section className="ecs-soundtrack-tools" aria-label="音乐和音量">
                        <div className="ecs-soundtrack-row">
                            <h3>背景音乐</h3>
                            <Button size="small" disabled={busy} icon={<FolderOpen />} onClick={() => setPicker(true)}>
                                素材库
                            </Button>
                            <Button size="small" disabled={busy} icon={<Upload />} onClick={() => file.current?.click()}>
                                上传音乐
                            </Button>
                            <input
                                ref={file}
                                hidden
                                type="file"
                                aria-label="上传背景音乐"
                                accept="audio/*"
                                onChange={(event) => {
                                    const item = event.target.files?.[0];
                                    event.target.value = "";
                                    if (!item) return;
                                    void run("正在上传音乐…", async (signal) => {
                                        const durationMs = item.type.startsWith("audio/") && (await probeMediaDurationMs(item));
                                        if (!durationMs) throw new Error("请选择能正常播放的音频文件。");
                                        signal.throwIfAborted();
                                        const resource = await uploadResourceFile(item, "audio", { fileName: item.name, durationMs, signal, expectedUserId: scope });
                                        signal.throwIfAborted();
                                        if (!resource.id) throw new Error("音乐尚未上传成功，请重试。");
                                        addTrack({ storageKey: resourceStorageKey(resource.id), name: item.name, durationMs });
                                    });
                                }}
                            />
                        </div>
                        {models.length ? (
                            <>
                                <Select aria-label="作曲模型" disabled={busy} value={model} options={models.map((value) => ({ value, label: modelSelectionLabel(config, value) }))} onChange={setChosen} />
                                <div className="ecs-soundtrack-moods" aria-label="音乐风格">
                                    {moods.map((item) => (
                                        <button type="button" key={item} disabled={busy} aria-pressed={mood === item} onClick={() => setMood(item === mood ? "" : item)}>
                                            {item}
                                        </button>
                                    ))}
                                </div>
                                <Input.TextArea aria-label="音乐描述" placeholder="描述想要的音乐氛围、节奏或乐器" autoSize={{ minRows: 2, maxRows: 4 }} disabled={busy} value={description} onChange={(event) => setDescription(event.target.value)} />
                                <div className="ecs-soundtrack-row">
                                    <Button
                                        icon={<Music2 />}
                                        disabled={busy || !plan || !!plan.issue || !library || !!library.pending || !description.trim()}
                                        onClick={() => {
                                            if (!plan) return;
                                            void run("正在获取音乐报价…", async (signal) => {
                                                const price = credits ? await quoteMusic(plan, signal) : "未启用积分报价，费用按实际渠道结算。";
                                                if (!signal.aborted) setQuote({ price, signature: plan.signature });
                                            });
                                        }}
                                    >
                                        AI 生成配乐
                                    </Button>
                                    {plan?.durationSeconds && <span>生成 {plan.durationSeconds} 秒</span>}
                                </div>
                                {plan?.issue && <p>{plan.issue}</p>}
                            </>
                        ) : (
                            <p>{workspaceTeamId ? "团队空间暂不支持 AI 作曲。" : "暂无可用的作曲模型。"}可从素材库选择或上传音乐，也可以直接合成。</p>
                        )}
                        {cacheError && (
                            <p role="alert">
                                {cacheError}{" "}
                                <Button disabled={busy} size="small" onClick={() => setAttempt((n) => n + 1)}>
                                    重试读取
                                </Button>
                            </p>
                        )}
                        {library?.pending && !busy && (
                            <div className="ecs-soundtrack-notice">
                                <p>{library.pending.taskId ? "音乐任务已提交，可取回结果。" : "提交回执丢失。找回会复用原操作，若上次未送达，将按已确认的设置生成并计费。"}</p>
                                <Button size="small" disabled={!!workspaceTeamId} onClick={() => void run("正在找回音乐…", (signal) => collect(library.pending!, signal))}>
                                    找回音乐任务
                                </Button>
                            </div>
                        )}
                        {!!library?.tracks.length && (
                            <div className="ecs-soundtrack-shots" aria-label="音乐版本">
                                {library.tracks.map((item) => (
                                    <button type="button" disabled={busy} key={item.storageKey} aria-pressed={track?.storageKey === item.storageKey} onClick={() => setTrack(item)}>
                                        {item.name}
                                        {settings.music?.storageKey === item.storageKey && " · 已采用"}
                                    </button>
                                ))}
                            </div>
                        )}
                        {track && (
                            <>
                                <div className="ecs-soundtrack-row">
                                    <strong>
                                        {track.name}
                                        {track.durationMs ? " · " + seconds(track.durationMs) : ""}
                                    </strong>
                                    {settings.music?.storageKey !== track.storageKey && (
                                        <Button size="small" disabled={busy || !trackUrl} onClick={() => addTrack(track)}>
                                            采用配乐
                                        </Button>
                                    )}
                                </div>
                                {trackUrl && <audio controls preload="metadata" aria-label="配乐试听" src={trackUrl} />}
                            </>
                        )}
                        {settings.music && (
                            <div className="ecs-soundtrack-row">
                                <span>当前配乐 · {settings.music.name}</span>
                                <Button type="text" icon={<X />} size="small" disabled={busy} onClick={() => changeMix({ music: undefined })}>
                                    移除
                                </Button>
                            </div>
                        )}
                        <h3 className="ecs-soundtrack-levels">音量{voice && (source.narration ? " · 已带入整篇旁白" : " · 已带入逐镜配音")}</h3>
                        {volumes.map(([field, name, unavailable]) => (
                            <label className="ecs-soundtrack-volume" key={field}>
                                <span>{name}</span>
                                <input
                                    type="range"
                                    aria-label={name}
                                    min={0}
                                    max={100}
                                    disabled={busy || unavailable}
                                    value={unavailable ? 0 : Math.round(settings[field] * 100)}
                                    onChange={(event) => changeMix({ [field]: Number(event.target.value) / 100 })}
                                />
                                <span>{unavailable ? (field === "original" ? "已静音" : "未添加") : Math.round(settings[field] * 100) + "%"}</span>
                            </label>
                        ))}
                        {voice && (
                            <Checkbox checked={!!settings.keepDubbedOriginal} disabled={busy} onChange={(event) => changeMix({ keepDubbedOriginal: event.target.checked })}>
                                配音镜头也保留原声
                            </Checkbox>
                        )}
                        {settings.music && (
                            <div className="ecs-soundtrack-row">
                                {voice && (
                                    <Checkbox checked={settings.duck} disabled={busy} onChange={(event) => changeMix({ duck: event.target.checked })}>
                                        人声优先
                                    </Checkbox>
                                )}
                                <Checkbox checked={settings.fade} disabled={busy} onChange={(event) => changeMix({ fade: event.target.checked })}>
                                    音乐淡入淡出
                                </Checkbox>
                            </div>
                        )}
                        {settings.music && <p>背景音乐自动对齐片长，过长裁剪，过短循环。</p>}
                    </section>
                </div>
                {error && (
                    <div role="alert" className="ecs-soundtrack-notice">
                        {error}
                    </div>
                )}
                <footer className="ecs-soundtrack-row">
                    <span role="status">{progress || "本机混音和合成不消耗 AI 积分"}</span>
                    {rendering ? (
                        <Button onClick={() => running.current?.abort()}>取消合成</Button>
                    ) : (
                        <>
                            <Button icon={<Headphones />} disabled={disabled || !!mixedVideo} onClick={() => compose(true)}>
                                试听混音
                            </Button>
                            <Button type="primary" disabled={disabled || !!mixedVideo} onClick={() => compose(false)}>
                                合成视频
                            </Button>
                        </>
                    )}
                </footer>
            </div>
            {picker && (
                <Suspense fallback={null}>
                    <AssetPicker
                        open
                        accept={["audio"]}
                        maxCount={1}
                        slotName="背景音乐"
                        onClose={() => setPicker(false)}
                        onPick={([item]) => {
                            if (item?.kind === "audio" && item.resourceId) addTrack({ name: item.name, storageKey: resourceStorageKey(item.resourceId) });
                        }}
                    />
                </Suspense>
            )}
            <AppModal open={!!quote} title="确认生成背景音乐" okText="确认生成" cancelText="取消" onCancel={() => setQuote(undefined)} onOk={confirmMusic} okButtonProps={{ disabled: busy }}>
                <p>
                    {modelSelectionLabel(config, model)}
                    {plan?.durationSeconds ? " · " + plan.durationSeconds + " 秒" : ""}
                </p>
                <p>{quote?.price}</p>
                <p>仅本次 AI 作曲计费，试听、采用和重新混音不重复计费。</p>
            </AppModal>
        </AppModal>
    );
}
