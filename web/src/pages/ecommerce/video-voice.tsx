import { Button, Input, Select } from "antd";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { audioVoiceOptionsForConfig, isDoubaoAudioConfig } from "@/lib/audio-generation";
import { createClientUUID } from "@/lib/client-id";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { generationResultAudios, parseBackendGenerationResult } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import { createGenerationTask, isGenerationTaskTerminalError, waitForGenerationTask } from "@/services/api/task-center";
import { downloadBrowserMedia } from "@/services/browser-download";
import { resolveMediaUrl } from "@/services/file-storage";
import { generationTaskMaterializedStorageKeys, materializeGenerationTaskAssets } from "@/services/project-asset-sync";
import { prepareEcommerceVoiceTask, quoteTts, ttsModels, ttsPlan } from "@/services/voice-generation";
import { modelSelectionLabel } from "@/stores/config-model-options";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ScriptShot } from "./video-script-plan";

const FULL = "__full__";
type Settings = { audioModel: string; audioVoice: string; audioSpeed: string };
type VoiceOrder = Settings & { operationId: string; text: string; signature: string; taskId?: string; shotIds?: string[] };
type VoiceVersion = VoiceOrder & { taskId: string; storageKey: string; durationMs?: number };
type Entry = { pending?: VoiceOrder; versions?: VoiceVersion[]; adoptedTaskId?: string; error?: string };
type VoiceDraft = { settings: Settings; mode: "shot" | "full" | "none"; entries: Record<string, Entry> };
type Quote = { ids: string[]; signatures: string[]; label: string; price?: string };
export type VoiceSelection = { narration?: VoiceVersion; byShot: Record<string, VoiceVersion> };

const empty = (): VoiceDraft => ({ settings: { audioModel: "", audioVoice: "", audioSpeed: "1" }, mode: "none", entries: {} });
const message = (error: unknown) => (error instanceof Error ? error.message : "配音暂时不可用");
const fullText = (shots: ScriptShot[]) =>
    shots
        .map((item) => item.voiceover.trim())
        .filter(Boolean)
        .join("\n");

export function ProductVideoVoice({
    scope,
    projectId,
    shots,
    shot,
    issues,
    active,
    video,
    videoKey,
    onSelection,
}: {
    scope: string;
    projectId: string;
    shots: ScriptShot[];
    shot: ScriptShot;
    issues: Record<string, string>;
    active: boolean;
    video: RefObject<HTMLVideoElement | null>;
    videoKey?: string;
    onSelection: (selection: VoiceSelection) => void;
}) {
    const config = useEffectiveConfig();
    const credits = useUserStore((state) => state.features.creditsEnabled);
    const storage = useMemo(() => localForageStorageForScope(scope), [scope]);
    const key = "ecommerce-video-voice:" + projectId;
    const [draft, setDraft] = useState<VoiceDraft>(empty);
    const current = useRef(draft);
    const persisted = useRef(draft);
    const writes = useRef<Promise<unknown>>(Promise.resolve());
    const mounted = useRef(false);
    const controller = useRef<AbortController | null>(null);
    const locked = useRef(false);
    const player = useRef<HTMLAudioElement>(null);
    const mutedVideo = useRef<{ element: HTMLVideoElement; muted: boolean } | undefined>(undefined);
    const [ready, setReady] = useState(false);
    const [readAttempt, setReadAttempt] = useState(0);
    const [error, setError] = useState("");
    const [progress, setProgress] = useState("");
    const [quote, setQuote] = useState<Quote>();
    const [displayFull, setDisplayFull] = useState(false);
    const [view, setView] = useState("");
    const [preview, setPreview] = useState<{ taskId: string; url: string }>();
    const models = useMemo(() => ttsModels(config), [config]);
    const preferred = draft.settings.audioModel || config.audioModel;
    const chosen = models.includes(preferred) ? preferred : draft.settings.audioModel ? "" : models[0] || "";
    const settings = { ...draft.settings, audioModel: chosen };
    const plan = ttsPlan(config, shot.voiceover, settings);
    const id = displayFull ? FULL : shot.id;
    const entry = draft.entries[id] || {};
    const text = displayFull ? fullText(shots) : shot.voiceover.trim();
    const versions = entry.versions || [];
    const version = versions.find((item) => item.taskId === view) || versions.find((item) => item.taskId === entry.adoptedTaskId) || versions.at(-1);
    const audioUrl = preview && preview.taskId === version?.taskId ? preview.url : "";
    const duration = (shot.versions?.find((item) => item.taskId === shot.adoptedTaskId)?.seconds || shot.seconds) * 1000;

    function restoreVideo() {
        if (mutedVideo.current) mutedVideo.current.element.muted = mutedVideo.current.muted;
        mutedVideo.current = undefined;
    }
    async function save(next: VoiceDraft) {
        current.current = next;
        if (mounted.current) setDraft(next);
        const write = writes.current
            .catch(() => undefined)
            .then(async () => {
                await storage.setItem(key, JSON.stringify(next));
                persisted.current = next;
            });
        writes.current = write;
        try {
            await write;
        } catch (reason) {
            if (current.current === next) {
                current.current = persisted.current;
                if (mounted.current) setDraft(persisted.current);
            }
            throw reason;
        }
    }
    async function updateEntry(entryId: string, patch: Partial<Entry>) {
        await save({ ...current.current, entries: { ...current.current.entries, [entryId]: { ...current.current.entries[entryId], ...patch } } });
    }
    useEffect(() => {
        mounted.current = true;
        let live = true;
        void Promise.resolve(storage.getItem(key))
            .then((raw) => {
                if (!live) return;
                const saved = raw ? (JSON.parse(raw) as VoiceDraft) : empty();
                if (!saved || !saved.settings || !saved.entries || !["none", "shot", "full"].includes(saved.mode)) throw new Error("本机配音记录格式有误");
                current.current = persisted.current = saved;
                setDraft(saved);
                setReady(true);
                setError("");
            })
            .catch((reason) => {
                if (!live) return;
                onSelection({ byShot: {} });
                setError("本机配音读取失败，视频将沿用原声设置。请重试读取后再配音。" + message(reason));
            });
        return () => {
            live = false;
            mounted.current = false;
            controller.current?.abort();
            restoreVideo();
        };
    }, [storage, key, readAttempt, onSelection]);
    useEffect(() => {
        if (!ready) return;
        const selection: VoiceSelection = { byShot: {} };
        for (const [entryId, item] of Object.entries(draft.entries)) {
            const adopted = item.versions?.find((version) => version.taskId === item.adoptedTaskId);
            if (!adopted) continue;
            if (entryId === FULL && draft.mode === "full") selection.narration = adopted;
            if (entryId !== FULL && draft.mode === "shot") selection.byShot[entryId] = adopted;
        }
        onSelection(selection);
    }, [ready, draft, onSelection]);
    useEffect(() => {
        setView("");
        player.current?.pause();
        restoreVideo();
    }, [shot.id, displayFull, videoKey]);
    useEffect(() => {
        let live = true;
        setPreview(undefined);
        if (version?.storageKey)
            void resolveMediaUrl(version.storageKey)
                .then((url) => {
                    if (live && url) setPreview({ taskId: version.taskId, url });
                    else if (live) setError("无法读取这版配音，请在素材库检查音频。");
                })
                .catch((reason) => {
                    if (live) setError(message(reason));
                });
        return () => {
            live = false;
            restoreVideo();
        };
    }, [version?.taskId, version?.storageKey]);
    useEffect(() => {
        const audio = player.current;
        return () => audio?.pause();
    }, [audioUrl]);
    useEffect(() => {
        if (!active) {
            player.current?.pause();
            restoreVideo();
            controller.current?.abort();
            setProgress("");
            setQuote(undefined);
        }
    }, [active]);

    async function complete(entryId: string, order: VoiceOrder, signal: AbortSignal) {
        if (!order.taskId) throw new Error("提交回执丢失，请使用“找回任务”或在任务中心核实。");
        const task = await waitForGenerationTask(order.taskId, { signal });
        const metadata = JSON.parse(task.inputJson || "{}").metadata;
        if (task.id !== order.taskId || task.projectId !== projectId || metadata?.source !== "ecommerce-agent" || metadata?.stage !== "video-voice" || metadata?.ecommerceProjectId !== projectId || metadata?.clientOperationId !== order.operationId)
            throw new Error("配音任务与当前商品不符");
        const audio = generationResultAudios(parseBackendGenerationResult(task))[0];
        if (!audio) throw new Error("任务未返回音频，请到任务中心核实");
        const materialized = await materializeGenerationTaskAssets(task, signal);
        const storageKey = generationTaskMaterializedStorageKeys(materialized)[0] || audio.storageKey;
        if (!storageKey) throw new Error("音频已生成，素材尚未保存，请重新取回结果");
        const result: VoiceVersion = { ...order, taskId: order.taskId, storageKey, durationMs: audio.durationMs };
        const previous = current.current.entries[entryId]?.versions || [];
        await updateEntry(entryId, { pending: undefined, error: undefined, versions: [...previous.filter((item) => item.taskId !== result.taskId), result] });
    }
    async function recover(entryId: string, order: VoiceOrder, signal: AbortSignal) {
        const session = captureUserSession();
        let input;
        if (!order.taskId) {
            const prepared = ttsPlan(config, order.text, order);
            if (prepared.issue || prepared.signature !== order.signature) throw new Error("模型或参数已变化，请先到任务中心核实原任务。");
            input = await prepareEcommerceVoiceTask(prepared, projectId, entryId === FULL ? undefined : entryId, order.operationId, signal);
            assertCurrentUserSession(session);
            try {
                await updateEntry(entryId, { pending: order, error: undefined });
            } catch (reason) {
                throw new Error("本机未能保存配音操作，本次未提交。" + message(reason));
            }
            signal.throwIfAborted();
            assertCurrentUserSession(session);
        }
        let pending: VoiceOrder | undefined = order;
        try {
            if (input) {
                const receipt = await createGenerationTask(input);
                if (!receipt.id || receipt.projectId !== projectId) throw new Error("任务回执不完整，请到任务中心核实。");
                pending = { ...pending, taskId: receipt.id };
                await updateEntry(entryId, { pending });
            }
            await complete(entryId, pending, signal);
        } catch (reason) {
            if (signal.aborted) return;
            const rejected = reason instanceof ApiError && reason.status && reason.status < 500 && reason.status !== 408 && reason.status !== 409 && !pending.taskId;
            if (isGenerationTaskTerminalError(reason) || rejected) pending = undefined;
            await updateEntry(entryId, { pending, error: message(reason) });
            throw reason;
        }
    }
    useEffect(() => {
        if (!ready || !active || locked.current || workspaceTeamId) return;
        const pending = Object.entries(current.current.entries).filter(([, item]) => item.pending?.taskId);
        if (!pending.length) return;
        const abort = new AbortController();
        controller.current = abort;
        locked.current = true;
        setProgress("正在取回已提交的配音…");
        void (async () => {
            for (const [entryId, item] of pending) {
                if (abort.signal.aborted) break;
                try {
                    await recover(entryId, item.pending!, abort.signal);
                } catch (reason) {
                    if (!abort.signal.aborted) setError(message(reason));
                }
            }
        })().finally(() => {
            if (controller.current === abort) {
                controller.current = null;
                locked.current = false;
                setProgress("");
            }
        });
        return () => {
            abort.abort();
            if (controller.current === abort) {
                controller.current = null;
                locked.current = false;
            }
        };
    }, [ready, active]);
    async function request(ids: string[], label: string) {
        if (!ready || locked.current || !active) return;
        if (workspaceTeamId) return setError("团队空间暂不支持音频生成");
        const invalidShot = shots.find((item) => (ids.includes(FULL) || ids.includes(item.id)) && item.voiceover.trim() && issues[item.id]);
        if (invalidShot) return setError(`镜头 ${shots.indexOf(invalidShot) + 1} · ${issues[invalidShot.id]}`);
        const plans = ids.map((entryId) => ttsPlan(config, entryId === FULL ? fullText(shots) : shots.find((item) => item.id === entryId)?.voiceover || "", settings));
        const issue = plans.find((item) => item.issue)?.issue;
        if (issue || !plans.length) return setError(issue || "没有需要配音的镜头");
        const abort = new AbortController();
        controller.current = abort;
        locked.current = true;
        setError("");
        setQuote({ ids, label, signatures: plans.map((item) => item.signature) });
        try {
            const price = credits ? await quoteTts(plans, abort.signal) : "未启用积分报价，费用以实际渠道结算为准";
            if (!abort.signal.aborted) setQuote({ ids, label, signatures: plans.map((item) => item.signature), price });
        } catch (reason) {
            if (!abort.signal.aborted) {
                setQuote(undefined);
                setError(message(reason));
            }
        } finally {
            if (controller.current === abort) {
                controller.current = null;
                locked.current = false;
            }
        }
    }
    async function generate() {
        if (!quote?.price || locked.current) return;
        const selected = quote;
        const plans = selected.ids.map((entryId) => ttsPlan(config, entryId === FULL ? fullText(shots) : shots.find((item) => item.id === entryId)?.voiceover || "", settings));
        if (
            plans.some((item, index) => item.issue || item.signature !== selected.signatures[index] || current.current.entries[selected.ids[index]]?.pending) ||
            shots.some((item) => (selected.ids.includes(FULL) || selected.ids.includes(item.id)) && item.voiceover.trim() && issues[item.id])
        ) {
            setQuote(undefined);
            return setError("口播、商品资料、参数或任务状态有变化，请重新确认费用。");
        }
        const abort = new AbortController();
        const session = captureUserSession();
        controller.current = abort;
        locked.current = true;
        setQuote(undefined);
        setError("");
        try {
            for (let i = 0; i < plans.length; i++) {
                if (abort.signal.aborted) break;
                assertCurrentUserSession(session);
                const selectedPlan = plans[i];
                const entryId = selected.ids[i];
                const order: VoiceOrder = {
                    ...settings,
                    text: selectedPlan.text,
                    signature: selectedPlan.signature,
                    operationId: createClientUUID(),
                    ...(entryId === FULL ? { shotIds: shots.filter((item) => item.voiceover.trim()).map((item) => item.id) } : {}),
                };
                setProgress(`配音中 ${i + 1} / ${plans.length}`);
                await recover(entryId, order, abort.signal);
            }
        } catch (reason) {
            if (!abort.signal.aborted) setError(message(reason));
        } finally {
            if (controller.current === abort) {
                controller.current = null;
                locked.current = false;
                if (!abort.signal.aborted) setProgress("");
            }
        }
    }
    async function retry(entryId: string, order: VoiceOrder) {
        if (locked.current || !active || workspaceTeamId) return;
        const abort = new AbortController();
        controller.current = abort;
        locked.current = true;
        setError("");
        setProgress("正在找回配音…");
        try {
            await recover(entryId, order, abort.signal);
        } catch (reason) {
            if (!abort.signal.aborted) setError(message(reason));
        } finally {
            if (controller.current === abort) {
                controller.current = null;
                locked.current = false;
                if (!abort.signal.aborted) setProgress("");
            }
        }
    }
    async function changeSettings(patch: Partial<Settings>) {
        try {
            await save({ ...current.current, settings: { ...current.current.settings, ...patch } });
        } catch (reason) {
            setError("配音设置保存失败，" + message(reason));
        }
    }
    async function adopt() {
        if (!version) return;
        try {
            await save({ ...current.current, mode: displayFull ? "full" : "shot", entries: { ...current.current.entries, [id]: { ...current.current.entries[id], adoptedTaskId: version.taskId } } });
        } catch (reason) {
            setError("采用失败，" + message(reason));
        }
    }
    const remaining = shots.filter((item) => item.voiceover.trim() && !draft.entries[item.id]?.pending && !draft.entries[item.id]?.versions?.some((saved) => saved.text === item.voiceover.trim()));
    const voices = audioVoiceOptionsForConfig(plan.config);
    const changed = version && version.text !== text;
    const busy = !ready || !!progress || !!quote;
    return (
        <section className="ecs-video-voice" aria-label="AI 配音">
            <div className="ecs-video-heading ecs-voice-heading">
                <h3>AI 配音</h3>
                <small>{draft.mode === "full" ? "已采用整篇" : draft.mode === "shot" ? "已采用逐镜" : "尚未采用"}</small>
                <div className="ecs-video-choices" aria-label="配音范围">
                    <button type="button" aria-pressed={!displayFull} onClick={() => setDisplayFull(false)}>
                        当前镜头
                    </button>
                    <button type="button" aria-pressed={displayFull} onClick={() => setDisplayFull(true)}>
                        整篇旁白
                    </button>
                </div>
            </div>
            {draft.mode !== "none" && (
                <Button size="small" type="text" onClick={() => void save({ ...current.current, mode: "none" }).catch((reason) => setError("保存失败，" + message(reason)))}>
                    停用独立配音
                </Button>
            )}
            <label className="ecs-voice-model">
                配音模型
                <Select
                    aria-label="配音模型"
                    disabled={busy}
                    value={chosen || undefined}
                    placeholder={models.length ? "请选择配音模型" : "暂无可用语音模型"}
                    options={models.map((model) => ({ value: model, label: modelSelectionLabel(config, model) }))}
                    onChange={(audioModel) => void changeSettings({ audioModel, audioVoice: "" })}
                />
            </label>
            {!models.length && <p>请在后台配置并启用支持文本朗读的系统语音模型。</p>}
            <div className="ecs-video-brief">
                <label>
                    音色
                    <Select
                        aria-label="配音音色"
                        showSearch
                        optionFilterProp="label"
                        disabled={busy || !chosen}
                        value={chosen ? plan.config.audioVoice || undefined : undefined}
                        placeholder="选择音色"
                        options={voices}
                        onChange={(audioVoice) => void changeSettings({ audioVoice })}
                    />
                </label>
                <label>
                    语速
                    <Select aria-label="配音语速" disabled={busy} value={settings.audioSpeed} options={["0.75", "1", "1.25", "1.5"].map((value) => ({ value, label: value + "×" }))} onChange={(audioSpeed) => void changeSettings({ audioSpeed })} />
                </label>
            </div>
            <label>
                自定义音色 ID（选填）
                <Input
                    aria-label="自定义配音音色 ID"
                    disabled={busy || !chosen}
                    placeholder="填写渠道已开通的音色 ID"
                    value={settings.audioVoice && !voices.some((item) => item.value === settings.audioVoice) ? settings.audioVoice : ""}
                    onChange={(event) => void changeSettings({ audioVoice: event.target.value })}
                />
            </label>
            {chosen && isDoubaoAudioConfig(plan.config) && <p>豆包音色需在所选渠道开通，请选择或填写已开通的音色 ID。</p>}
            <div className="ecs-video-actions">
                <Button type="primary" size="small" disabled={busy || !!entry.pending || !text || !chosen} onClick={() => void request([id], displayFull ? "整篇配音" : "试配当前镜头")}>
                    {versions.length ? "再配一版" : displayFull ? "生成整篇" : "试配当前镜头"}
                </Button>
                {!displayFull && (
                    <Button
                        size="small"
                        disabled={busy || !remaining.length || !chosen}
                        onClick={() =>
                            void request(
                                remaining.map((item) => item.id),
                                `补齐 ${remaining.length} 个镜头`,
                            )
                        }
                    >
                        批量补齐 {remaining.length} 镜
                    </Button>
                )}
            </div>
            {entry.pending && !busy && (
                <p role="status">
                    {entry.pending.taskId ? "配音任务已提交，可取回结果。" : "提交结果待核实。找回时会复用原操作，若上次未送达，将按已确认的设置生成并计费。"}{" "}
                    <Button type="link" size="small" onClick={() => void retry(id, entry.pending!)}>
                        找回任务
                    </Button>
                </p>
            )}
            {entry.error && entry.error !== error && (
                <p className="ecs-video-warning" role="alert">
                    {entry.error}
                </p>
            )}
            {!!versions.length && (
                <div className="ecs-video-choices" aria-label="配音版本">
                    {versions.map((item, index) => (
                        <button type="button" key={item.taskId} aria-pressed={version?.taskId === item.taskId} onClick={() => setView(item.taskId)}>
                            V{index + 1}
                            {entry.adoptedTaskId === item.taskId ? " · 已采用" : ""}
                        </button>
                    ))}
                </div>
            )}
            {version && (
                <>
                    {changed && <p className="ecs-video-warning">口播内容或镜头顺序已变化，此配音需要更新。</p>}
                    {audioUrl && (
                        <audio
                            ref={player}
                            controls
                            preload="metadata"
                            src={audioUrl}
                            aria-label={displayFull ? "整篇配音试听" : "当前镜头配音试听"}
                            onPlay={() => {
                                if (video.current && !mutedVideo.current) {
                                    mutedVideo.current = { element: video.current, muted: video.current.muted };
                                    video.current.muted = true;
                                }
                            }}
                            onPause={restoreVideo}
                            onEnded={restoreVideo}
                            onLoadedMetadata={(event) => {
                                const seconds = event.currentTarget.duration;
                                const latest = current.current.entries[id]?.versions || [];
                                if (Number.isFinite(seconds) && seconds > 0 && latest.some((item) => item.taskId === version.taskId && !item.durationMs))
                                    void updateEntry(id, { versions: latest.map((item) => (item.taskId === version.taskId ? { ...item, durationMs: Math.round(seconds * 1000) } : item)) }).catch((reason) =>
                                        setError("音频时长保存失败，" + message(reason)),
                                    );
                            }}
                        />
                    )}
                    {version.durationMs != null && (
                        <p>
                            配音 {(version.durationMs / 1000).toFixed(1)} 秒{!displayFull && version.durationMs > duration ? "，超过镜头时长，可精简文案、调整语速或延长镜头。" : ""}
                        </p>
                    )}
                    <div className="ecs-video-actions">
                        <Button size="small" disabled={entry.adoptedTaskId === version.taskId && draft.mode === (displayFull ? "full" : "shot")} onClick={() => void adopt()}>
                            采用配音
                        </Button>
                        <Button
                            size="small"
                            disabled={!audioUrl}
                            onClick={() => void downloadBrowserMedia({ fileName: displayFull ? "整篇配音.mp3" : `镜头配音.mp3`, storageKey: version.storageKey, url: audioUrl }).catch((reason) => setError(message(reason)))}
                        >
                            下载
                        </Button>
                    </div>
                </>
            )}
            {error && (
                <p className="ecs-video-warning" role="alert">
                    {error}
                </p>
            )}
            {!ready && error && (
                <Button size="small" onClick={() => setReadAttempt((value) => value + 1)}>
                    重试读取配音记录
                </Button>
            )}
            {progress && <p role="status">{progress}</p>}
            <AppModal
                open={!!quote}
                title={quote?.label || "确认配音"}
                okText="确认生成"
                cancelText="取消"
                onCancel={() => {
                    controller.current?.abort();
                    setQuote(undefined);
                }}
                onOk={() => void generate()}
                okButtonProps={{ disabled: !quote?.price }}
            >
                <p>{quote?.price || "正在获取报价…"}</p>
                <p>每次生成分别计费，试听已生成的结果不会再次扣费。</p>
            </AppModal>
        </section>
    );
}
