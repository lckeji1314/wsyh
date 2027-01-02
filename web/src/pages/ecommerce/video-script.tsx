import { Button, Input, InputNumber, Popconfirm, Select } from "antd";
import { ArrowLeft, ArrowRight, Clapperboard, Copy, FolderOpen, Plus, Sparkles, Trash2 } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { DigitalHumanPicker } from "@/components/digital-human/picker";
import { VideoSeriesEntry } from "@/components/video-series";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { createClientUUID } from "@/lib/client-id";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { hasSkillLibraryAccess } from "@/lib/skill-access";
import type { ThinkingRequest } from "@/lib/text-thinking";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { getEcommerceMCPScript, syncEcommerceScript, type EcommerceDraft, type EcommerceMCPScript, type EcommerceMCPShot, type EcommercePlan } from "@/services/api/ecommerce";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel } from "@/services/api/logical-models";
import { ApiError } from "@/services/api/request";
import { playbackVariantUrl, resourceStorageKey } from "@/services/api/resources";
import { createGenerationTask, isGenerationTaskTerminalError, queryGenerationTask, subscribeGenerationTasks, waitForGenerationTask } from "@/services/api/task-center";
import type { VideoSeriesSeed } from "@/services/api/video-series";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { isActiveWorkbenchTask, workbenchTaskOutputs, workbenchTaskStateLabel, type ProductShotRequest, type ProductShotSubmit } from "../workbench/workbench-batches";
import { WORKBENCH_INSPIRATIONS } from "../workbench/workbench-presets";
import { labelOf, languages, platforms } from "./catalog";
import { COMMERCE_IMAGE_ACCEPT, importCommerceImageTransfer, type CommerceImageTransfer } from "./image-transfer";
import { ProductVideoVoice, type VoiceSelection } from "./video-voice";
import type { SoundtrackInput } from "./video-soundtrack";
import { advertisingGoals, readScriptShots, scriptPrompt, shotPrompt, shotFrame, shotTimeline, voiceoverSeconds, type VideoSource, type ScriptShot, type VideoScriptDraft, type VideoScriptSettings, type ShotVersion } from "./video-script-plan";
import { handoffShotIssue as shotClaimIssue } from "./handoff-identity";
import "./video-script.css";

type EditableVideoScript = VideoScriptDraft & {
    reviewDraft?: { message: string; shots: ScriptShot[]; replacement?: Partial<VideoScriptSettings> };
};

type ScriptProps = {
    projectId: string;
    projectRevision?: number;
    activeRoundId?: string;
    draft: EcommerceDraft;
    onProductChange: (patch: Partial<EcommerceDraft>) => void;
    productDisabled: boolean;
    plan: EcommercePlan | null;
    planningModel: string;
    thinkingLevel?: ThinkingRequest;
    sources: VideoSource[];
    active: boolean;
    collapsed: boolean;
    focusShot?: { id: string; shotId: string };
    remake?: { script: VideoScriptDraft };
    onRemakeApplied?: () => void;
    onSoundtrack?: (source: SoundtrackInput) => void;
    shotSubmitRef?: RefObject<ProductShotSubmit | null>;
    seriesSeedRef?: RefObject<((shots: ProductShotRequest[]) => VideoSeriesSeed) | null>;
    onUseShot: (shot: ProductShotRequest) => void;
};

const WorkbenchAssetPicker = lazy(() => import("../workbench/workbench-asset-picker").then((module) => ({ default: module.WorkbenchAssetPicker })));
const ProductVideoPresenter = lazy(() => import("./video-presenter").then((module) => ({ default: module.ProductVideoPresenter })));
const SaveCommerceTemplate = lazy(() => import("./template-bridge").then((module) => ({ default: module.SaveCommerceTemplate })));
const durations = [10, 15, 20, 30, 45, 60].map((value) => ({ value, label: `${value} 秒` }));
const errorText = (error: unknown) => (error instanceof Error ? error.message : "暂时无法读取广告脚本");

export function ProductVideoScript(props: ScriptProps) {
    const scope = getActiveUserScope();
    return <ScriptEditor key={JSON.stringify([scope, props.projectId])} {...props} scope={scope} />;
}

function OriginalShot({ resourceId, original }: { resourceId: string; original: NonNullable<ScriptShot["original"]> }) {
    const player = useRef<HTMLVideoElement>(null);
    const [error, setError] = useState(false);
    const start = original.startMs / 1000;
    const end = original.endMs / 1000;
    const replay = () => {
        const video = player.current;
        if (!video) return;
        video.currentTime = start;
        void video.play().catch(() => setError(true));
    };
    return (
        <div className="ecs-shot-original">
            <div className="ecs-video-frame">
                {error ? (
                    <span>原片暂时无法播放</span>
                ) : (
                    <video
                        ref={player}
                        aria-label="回看原片镜头"
                        playsInline
                        controls
                        preload="metadata"
                        src={playbackVariantUrl(resourceId)}
                        onLoadedMetadata={(event) => {
                            event.currentTarget.currentTime = start;
                        }}
                        onPlay={(event) => {
                            const video = event.currentTarget;
                            if (video.currentTime < start || video.currentTime >= end) video.currentTime = start;
                        }}
                        onTimeUpdate={(event) => {
                            const video = event.currentTarget;
                            if (!video.paused && video.currentTime >= end) video.pause();
                        }}
                        onError={() => setError(true)}
                    />
                )}
            </div>
            <div className="ecs-video-heading">
                <h3>
                    原片 · {start}–{end} 秒
                </h3>
                <Button size="small" onClick={replay} disabled={error}>
                    回看此镜
                </Button>
            </div>
            <p>{[original.description, original.camera].filter(Boolean).join(" · ")}</p>
            {original.caption && <p>原片字幕 · {original.caption}</p>}
            {original.voiceover && <p>原片口播 · {original.voiceover}</p>}
        </div>
    );
}

function scriptText(shots: EcommerceMCPShot[]) {
    // Only the ordered text and timing belong to the server snapshot.
    return JSON.stringify(shots.map(({ goal, seconds, description, camera, voiceover }) => ({ goal, seconds, description, camera, voiceover })));
}

function scriptSyncEnabled(state: ReturnType<typeof useUserStore.getState>) {
    return hasSkillLibraryAccess(state) && state.features.ecommerceEnabled && state.features.ecommerceVideoEnabled;
}

function ScriptSyncStatus({ scope, projectId, script, active, onSynced }: { scope: string; projectId: string; script: VideoScriptDraft; active: boolean; onSynced: (version: string) => void }) {
    const payload = useMemo(() => scriptText(script.shots), [script.shots]);
    const base = useRef(script.syncedAt ?? "");
    const server = useRef<EcommerceMCPScript | null>(null);
    const queue = useRef(Promise.resolve());
    const flush = useRef<(() => void) | null>(null);
    const revision = useRef(0);
    const started = useRef(false);
    const [attempt, setAttempt] = useState(0);
    const [status, setStatus] = useState<"idle" | "pending" | "saved" | "incomplete" | "conflict" | "error">("idle");
    const [failure, setFailure] = useState("");

    useEffect(() => {
        if (!active) return;
        server.current = null;
        const refresh = () => {
            server.current = null;
            setAttempt((n) => n + 1);
        };
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
    }, [active]);

    useEffect(() => {
        const edit = ++revision.current;
        flush.current = null;
        // The script editor is also mounted behind the video workbench.
        if (!active && !started.current) return;
        if (payload === "[]" && !base.current && !started.current) return;
        started.current = true;
        const shots: EcommerceMCPShot[] = JSON.parse(payload);
        if (shots.some((shot) => !(shot.description + shot.voiceover).trim())) {
            setStatus("incomplete");
            return;
        }
        const current = () => edit === revision.current && scope === getActiveUserScope() && useUserStore.getState().user?.id === scope && scriptSyncEnabled(useUserStore.getState());
        setStatus("pending");
        const sync = async () => {
            if (!current()) return;
            try {
                const session = captureUserSession();
                const read = () => getEcommerceMCPScript(projectId, session.signal);
                let snapshot = server.current ?? (await read());
                assertCurrentUserSession(session);
                if (!current()) return;
                server.current = snapshot;
                if (scriptText(snapshot.shots) !== payload) {
                    if (snapshot.sharedAt !== base.current) {
                        setStatus("conflict");
                        return;
                    }
                    try {
                        snapshot = await syncEcommerceScript(projectId, snapshot.sharedAt, shots, session.signal);
                    } catch (cause) {
                        // A lost receipt may already have committed. Reconcile before any later write.
                        assertCurrentUserSession(session);
                        server.current = null;
                        if (cause instanceof ApiError && cause.status && cause.status < 500 && cause.status !== 409) throw cause;
                        snapshot = await read();
                        assertCurrentUserSession(session);
                        server.current = snapshot;
                        if (scriptText(snapshot.shots) !== payload) {
                            if (snapshot.sharedAt === base.current) throw cause;
                            if (current()) setStatus("conflict");
                            return;
                        }
                    }
                    assertCurrentUserSession(session);
                    if (!snapshot.sharedAt || scriptText(snapshot.shots) !== payload) throw new Error("分镜同步回执不完整");
                }
                server.current = snapshot;
                base.current = snapshot.sharedAt;
                onSynced(snapshot.sharedAt);
                if (current()) setStatus("saved");
            } catch (cause) {
                server.current = null;
                if (!current()) return;
                setFailure(cause instanceof ApiError ? cause.message : "无法连接服务器");
                setStatus("error");
            }
        };
        // One write at a time. The next edit always uses the previous receipt's version.
        const enqueue = () => {
            flush.current = null;
            queue.current = queue.current.then(sync);
        };
        flush.current = enqueue;
        const timer = window.setTimeout(enqueue, active ? 500 : 0);
        return () => window.clearTimeout(timer);
    }, [scope, projectId, active, payload, attempt, onSynced]);

    // Leaving a project must not discard the final edit during the debounce window.
    useEffect(() => () => flush.current?.(), []);

    useEffect(() => {
        if (status !== "error") return;
        const retry = () => setAttempt((n) => n + 1);
        window.addEventListener("online", retry);
        return () => window.removeEventListener("online", retry);
    }, [status]);

    if (status === "idle" || (status === "saved" && !script.shots.length)) return null;
    if (status === "conflict")
        return (
            <p role="alert" className="ecs-video-warning">
                本机分镜与服务器版本不同，未覆盖服务器。
                <Popconfirm
                    title="用本机分镜替换服务器版本？"
                    description="其他设备已同步的修改将被替换。"
                    okText="替换"
                    cancelText="取消"
                    onConfirm={() => {
                        if (!server.current) return;
                        base.current = server.current.sharedAt;
                        setAttempt((n) => n + 1);
                    }}
                >
                    <Button type="link" size="small">
                        使用本机版本
                    </Button>
                </Popconfirm>
            </p>
        );
    if (status === "error")
        return (
            <p role="alert" className="ecs-video-warning">
                分镜未同步，{failure}
                <Button type="link" size="small" onClick={() => setAttempt((n) => n + 1)}>
                    重试
                </Button>
            </p>
        );
    return <span role="status">{status === "incomplete" ? "填写画面或口播后自动同步" : status === "saved" ? "分镜已同步" : "分镜待同步"}</span>;
}

function ScriptEditor({
    scope,
    projectId,
    projectRevision,
    activeRoundId,
    draft,
    onProductChange,
    productDisabled,
    plan,
    planningModel,
    thinkingLevel,
    sources: library,
    active,
    collapsed,
    focusShot,
    onUseShot,
    remake,
    onRemakeApplied,
    onSoundtrack,
    shotSubmitRef,
    seriesSeedRef,
}: ScriptProps & { scope: string }) {
    const config = useEffectiveConfig();
    const textProfile = planningModel ? modelCapabilityConfigFor(config, planningModel).text : undefined;
    const maxImages = textProfile?.references.maxImages || 0;
    const visionCount = Math.min(4, maxImages, library.length);
    const canBrief = Boolean(draft.productName.trim() || draft.description.trim() || draft.claims.trim() || plan?.confirmedFacts?.length || visionCount);
    const storage = useMemo(() => localForageStorageForScope(scope), [scope]);
    const cacheKey = "ecommerce-video-script:" + projectId;
    const canSync = useUserStore((state) => state.user?.id === scope && scriptSyncEnabled(state)) && !!projectId;
    const [script, setScript] = useState<EditableVideoScript>({ brief: "", duration: 15, shots: [] });
    const rememberSync = useCallback((syncedAt: string) => {
        setScript((current) => (current.syncedAt === syncedAt ? current : { ...current, syncedAt }));
    }, []);
    // 重新策划只暂存修改的选项，成功后再随新分镜一起替换。
    const [replacement, setReplacement] = useState<Partial<VideoScriptSettings>>();
    const settings = { ...script, ...replacement };
    const changeSettings = (patch: Partial<VideoScriptSettings>) => {
        if (replacement) setReplacement({ ...replacement, ...patch });
        else setScript((before) => ({ ...before, ...patch }));
    };
    const [confirmReplace, setConfirmReplace] = useState(false);
    const [previewId, setPreviewId] = useState("");
    const [viewTask, setViewTask] = useState("");
    const [temporaryVideo, setTemporaryVideo] = useState<{ taskId: string; url: string }>();
    const [voiceSelection, setVoiceSelection] = useState<VoiceSelection>();
    const [showMissing, setShowMissing] = useState(false);
    const videoPlayer = useRef<HTMLVideoElement>(null);
    const [submittingShots, setSubmittingShots] = useState(false);
    const applied = useRef<ScriptProps["remake"]>(undefined);
    const frameInput = useRef<HTMLInputElement>(null);
    const frameVersion = useRef(0);
    const [framePicker, setFramePicker] = useState<number>();
    const [importingFrame, setImportingFrame] = useState(false);
    const [frameError, setFrameError] = useState("");
    const handledFocus = useRef("");
    const activeThumb = useRef<HTMLButtonElement>(null);
    const [ready, setReady] = useState(false);
    const cacheReadFailed = useRef(false);
    const [savingError, setSavingError] = useState("");
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    const [starting, setStarting] = useState(false);
    const [reconnecting, setReconnecting] = useState(false);
    const [received, setReceived] = useState(0);
    const lock = useRef(false);
    const owner = useRef(false);
    const busy = !ready || starting || !!script.pending || submittingShots;
    const [price, setPrice] = useState<{ key: string; cost?: number; error?: string }>();
    const [quoteAttempt, setQuoteAttempt] = useState(0);
    const request = useMemo(
        () =>
            systemModelQuoteRequest(config, planningModel, "text", {
                capability: "text",
                input: { textCount: 1, imageCount: visionCount, referenceImageCount: visionCount, videoCount: 0, audioCount: 0, characterCount: 0 },
            }),
        [config, planningModel, visionCount],
    );
    const quoteKey = JSON.stringify([request, quoteAttempt]);
    const cost = price?.key === quoteKey ? price.cost : undefined;
    const available = () => owner.current && getActiveUserScope() === scope;

    useEffect(() => {
        owner.current = true;
        let live = true;
        void (async () => {
            try {
                const raw = await storage.getItem(cacheKey);
                if (!raw || !live || !available()) return;
                const saved = JSON.parse(raw) as EditableVideoScript;
                if (
                    saved.reviewDraft &&
                    (typeof saved.reviewDraft.message !== "string" ||
                        !Array.isArray(saved.reviewDraft.shots) ||
                        !saved.reviewDraft.shots.length ||
                        saved.reviewDraft.shots.length > 12 ||
                        saved.reviewDraft.shots.some(
                            (item) =>
                                !item?.id ||
                                typeof item.description !== "string" ||
                                typeof item.camera !== "string" ||
                                typeof item.goal !== "string" ||
                                typeof item.voiceover !== "string" ||
                                !Number.isInteger(item.seconds) ||
                                item.seconds < 1 ||
                                item.seconds > 60 ||
                                item.versions ||
                                item.adoptedTaskId,
                        ))
                )
                    delete saved.reviewDraft;
                if (
                    !Array.isArray(saved.shots) ||
                    !Number.isFinite(saved.duration) ||
                    saved.duration <= 0 ||
                    typeof saved.brief !== "string" ||
                    saved.shots.some(
                        (s) =>
                            typeof s?.goal !== "string" ||
                            typeof s.camera !== "string" ||
                            typeof s.voiceover !== "string" ||
                            typeof s.description !== "string" ||
                            !Number.isInteger(s.seconds) ||
                            (s.versions && (!Array.isArray(s.versions) || s.versions.some((v) => !v?.taskId))),
                    ) ||
                    (saved.pending && (!saved.pending.taskId || !Array.isArray(saved.pending.sourceIds)))
                )
                    throw new Error();
                const ids = new Set<string>();
                saved.shots = saved.shots.map((shot) => {
                    const id = typeof shot.id === "string" && shot.id && !ids.has(shot.id) ? shot.id : createClientUUID();
                    ids.add(id);
                    return { ...shot, id };
                });
                if (!advertisingGoals.includes(saved.goal || advertisingGoals[0]) || (saved.audience != null && typeof saved.audience !== "string") || saved.shots.some((s) => s.seconds < 1 || s.seconds > 60)) throw new Error();
                setScript(saved);
            } catch {
                if (live) {
                    cacheReadFailed.current = true;
                    setError("本机脚本读取失败，重新策划前请在任务中心确认是否已有脚本任务。");
                }
            } finally {
                if (live) setReady(true);
            }
        })();
        return () => {
            live = false;
            owner.current = false;
        };
    }, [storage, cacheKey]);

    useEffect(() => {
        if (!remake || applied.current === remake || !active || !ready || starting || submittingShots || !available()) return;
        applied.current = remake;
        setScript((before) => ({ ...remake.script, syncedAt: before.syncedAt }));
        setReplacement(undefined);
        setConfirmReplace(false);
        setViewTask("");
        setError("");
        setReconnecting(false);
        onRemakeApplied?.();
    }, [remake, active, ready, starting, submittingShots, onRemakeApplied]);

    useEffect(() => {
        if (!ready || !available() || (cacheReadFailed.current && !script.pending && !script.shots.length)) return;
        cacheReadFailed.current = false;
        let current = true;
        void Promise.resolve(storage.setItem(cacheKey, JSON.stringify(script)))
            .then(() => {
                if (current) setSavingError("");
            })
            .catch(() => {
                if (current) setSavingError("本机脚本缓存失败，刷新后可能无法恢复编辑内容。");
            });
        return () => {
            current = false;
        };
    }, [storage, cacheKey, script, ready]);

    useEffect(() => {
        if (!active || !canBrief || !request || !projectId) return;
        const controller = new AbortController();
        void quoteModel(request, controller.signal)
            .then(({ quote }) => {
                if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) throw new Error("脚本报价无效");
                if (!controller.signal.aborted) setPrice({ key: quoteKey, cost: quote.amountMicrocredits / 1_000_000 });
            })
            .catch((cause) => {
                if (!controller.signal.aborted) setPrice({ key: quoteKey, error: errorText(cause) });
            });
        return () => controller.abort();
    }, [request, quoteKey, canBrief, active, projectId]);

    useEffect(() => {
        const pending = script.pending;
        setReceived(0);
        if (!pending) return;
        const controller = new AbortController();
        const current = () => !controller.signal.aborted && available();
        const finish = (shots?: ScriptShot[]) => {
            if (shots) setReplacement(undefined);
            setScript((before) =>
                before.pending !== pending
                    ? before
                    : { ...before, ...(shots && pending.replacement), ...(shots ? { remake: undefined, reviewDraft: undefined } : {}), pending: undefined, shots: shots ?? before.shots, activeShotId: shots?.[0]?.id || before.activeShotId },
            );
        };
        // 网络断开只重新追踪同一任务，绝不重新发起计费请求。
        void waitForGenerationTask(pending.taskId, {
            signal: controller.signal,
            onTextDelta: (text) => {
                if (current()) setReceived(text.length);
            },
        })
            .then((task) => {
                if (!current()) return;
                try {
                    const metadata = JSON.parse(task.inputJson || "{}").metadata;
                    if (task.id !== pending.taskId || task.projectId !== projectId || metadata?.ecommerceProjectId !== projectId || metadata.source !== "ecommerce-agent" || metadata.stage !== "video-script") throw new Error("脚本任务与当前商品不符");
                    const result = parseBackendGenerationResult(task);
                    const shots = readScriptShots(result.text || "", pending.sourceIds);
                    if (result.skillReview?.status === "needs_review") {
                        const reviewDraft = { message: result.skillReview.message || "请核对本轮草稿。", shots, replacement: pending.replacement };
                        setScript((before) => (before.pending === pending ? { ...before, pending: undefined, reviewDraft } : before));
                        setReplacement(undefined);
                    } else finish(shots);
                    setError("");
                } catch (cause) {
                    finish();
                    setError(cause instanceof SyntaxError ? "脚本格式不完整，原分镜已保留，可在任务中心查看原文。" : errorText(cause));
                }
            })
            .catch((cause) => {
                if (!current()) return;
                if (isGenerationTaskTerminalError(cause) || (cause instanceof ApiError && cause.status === 404)) finish();
                else setReconnecting(true);
                setError(errorText(cause));
            });
        return () => controller.abort();
    }, [script.pending, retry, projectId]);

    const generate = async () => {
        if (!active || !available() || !canBrief || !projectId || !planningModel || cost == null || lock.current || busy) return;
        setConfirmReplace(false);
        lock.current = true;
        setStarting(true);
        setError("");
        try {
            const identity = captureUserSession();
            const input = await prepareBackendGenerationTask({
                projectId,
                mode: "text",
                prompt: scriptPrompt(draft, plan, settings, library, visionCount),
                config: { ...config, model: planningModel, taskWorkflowProvider: "model" },
                thinkingLevel,
                streamText: textProfile?.streaming !== false,
                referenceImages: library.slice(0, visionCount).map(({ resourceId, label }) => ({ id: resourceId, name: label, type: "image/*", dataUrl: "", storageKey: resourceStorageKey(resourceId) })),
                metadata: { source: "ecommerce-agent", ecommerceProjectId: projectId, stage: "video-script", ecommerceSkillMode: "auto" },
            });
            assertCurrentUserSession(identity);
            if (!available()) return;
            const task = await createGenerationTask(input);
            if (!task.id) throw new Error("没有收到脚本任务编号，请在任务中心确认提交状态");
            const pending = { taskId: task.id, sourceIds: library.map((item) => item.resourceId), replacement };
            if (available()) setScript((before) => ({ ...before, pending }));
            else await storage.setItem(cacheKey, JSON.stringify({ ...script, pending }));
        } catch (cause) {
            if (available()) setError(errorText(cause));
        } finally {
            lock.current = false;
            if (available()) setStarting(false);
        }
    };

    const timeline = shotTimeline(script.shots);
    const index = Math.max(
        0,
        script.shots.findIndex((item) => item.id === script.activeShotId),
    );
    const shot = script.shots[index];
    const editing = !!shot && !replacement;
    const total = timeline.at(-1)?.end ?? 0;
    const source = editing ? shotFrame(shot, library) : library.find((item) => item.resourceId === previewId) || library[0];
    const frameOptions = source && !library.includes(source) ? [...library, source] : library;
    const frameBusy = busy || importingFrame || framePicker != null;
    const independentVoice = (item: ScriptShot) => !!(voiceSelection?.byShot[item.id] || voiceSelection?.narration?.shotIds?.includes(item.id));
    const selectedVideos = script.shots.map((item) => (item.adoptedTaskId ? item.versions?.find((v) => v.taskId === item.adoptedTaskId && v.status === "succeeded") : item.versions?.findLast((v) => v.status === "succeeded")));
    const missing = selectedVideos.flatMap((video, i) => (video ? [] : [i + 1]));
    const openSoundtrack = () => {
        if (!active || !available() || !onSoundtrack || !voiceSelection || frameBusy) return;
        setShowMissing(!!missing.length);
        if (missing.length) return;
        const clips: SoundtrackInput["clips"] = [];
        const warnings: string[] = [];
        script.shots.forEach((item, position) => {
            const versions = item.versions || [];
            const video = selectedVideos[position]!;
            const name = `镜头 ${position + 1} · V${versions.indexOf(video) + 1}${item.adoptedTaskId ? "" : "（最近成功）"}`;
            const voice = voiceSelection.byShot[item.id];
            if (voice && voice.text !== item.voiceover.trim()) warnings.push(`镜头 ${position + 1} 的口播已更改，当前仍使用之前采用的配音。`);
            clips.push({ id: item.id, name, taskId: video.taskId, resourceId: video.resourceId, ratio: video.ratio, voice: voice && { name: `镜头 ${position + 1} 配音`, storageKey: voice.storageKey, durationMs: voice.durationMs } });
        });
        const full = voiceSelection.narration;
        const spoken = script.shots.filter((item) => item.voiceover.trim());
        const aligned = full && full.shotIds?.length === spoken.length && spoken.every((item, i) => item.id === full.shotIds?.[i]);
        if (full && !aligned) warnings.push("镜头顺序或范围已变化，未带入旧旁白。需要旁白时请回到分镜重新配音。");
        else if (full && full.text !== spoken.map((item) => item.voiceover.trim()).join("\n")) warnings.push("口播已更改，当前仍使用之前采用的整篇旁白。");
        videoPlayer.current?.pause();
        onSoundtrack({ clips, warnings, script, goal: script.goal || advertisingGoals[0], narration: full && aligned ? { name: "整篇旁白", storageKey: full.storageKey, durationMs: full.durationMs, shotIds: full.shotIds } : undefined });
    };
    const unknown = editing && !!shot.resourceId && !source;
    const claimIssue = editing ? shotClaimIssue(shot, draft, plan) : "";
    const spoken = editing ? voiceoverSeconds(shot.voiceover) : 0;
    const quote = cost == null ? "等待报价" : `约 ${cost.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分`;
    const issue = !projectId ? "请先选择商品项目" : !canBrief ? "请填写商品名称、商品说明或已核实卖点，也可使用商品图" : !planningModel ? "请检查后台配置的电商策划模型" : !request ? "当前策划模型无法报价" : price?.key === quoteKey ? price.error : "";
    const patchShot = (patch: Partial<ScriptShot>) => {
        setScript((before) => ({ ...before, shots: before.shots.map((item) => (item.id === shot.id ? { ...item, ...patch } : item)) }));
    };
    const versions = shot?.versions || [];
    const version = versions.find((v) => v.taskId === viewTask) || versions.find((v) => v.taskId === shot.adoptedTaskId) || versions.at(-1);
    const compare = active && editing && script.remake && shot.original;
    const completed = active && editing && version?.status === "succeeded" ? version : undefined;
    const videoUrl = completed?.resourceId ? playbackVariantUrl(completed.resourceId) : completed && temporaryVideo?.taskId === completed.taskId ? temporaryVideo.url : "";
    const remaining = script.shots.filter((item) => !item.versions?.length);
    const working = versions.some(isActiveWorkbenchTask);
    const pendingIds = script.shots.flatMap((item) => item.versions?.filter(isActiveWorkbenchTask).map((v) => v.taskId) || []);
    // 部分渠道返回短期播放地址，切换镜头或刷新时按任务重新读取，地址不进入脚本缓存。
    const previewTask = completed && !completed.resourceId ? completed.taskId : undefined;
    if (previewTask) pendingIds.push(previewTask);
    const follow = JSON.stringify(pendingIds);
    useEffect(() => {
        if (!active || !ready || follow === "[]") return;
        return subscribeGenerationTasks(JSON.parse(follow), (task) => {
            if (!available() || task.projectId !== projectId) return;
            const output = workbenchTaskOutputs(task, "video")[0];
            const resourceId = output?.resourceId;
            if (task.id === previewTask && output?.url && !resourceId) setTemporaryVideo({ taskId: task.id, url: output.url });
            setScript((before) => {
                const target = before.shots.find((item) => item.versions?.some((v) => v.taskId === task.id));
                const current = target?.versions?.find((v) => v.taskId === task.id);
                if (!target || !current || (current.batchId && task.clientContext?.batchId && current.batchId !== task.clientContext.batchId) || (current.status === task.status && current.resourceId === resourceId)) return before;
                return { ...before, shots: before.shots.map((item) => (item !== target ? item : { ...item, versions: item.versions?.map((v) => (v === current ? { ...v, status: task.status, resourceId } : v)) })) };
            });
        });
    }, [active, ready, follow, projectId, previewTask]);

    const seriesDisabled = !active || !editing || frameBusy || productDisabled || !voiceSelection || !projectId;
    const seriesWorking = script.shots.some((item) => item.versions?.some(isActiveWorkbenchTask));
    // 长视频按整稿重新报价。续拍只取当前可回看的成功版本，原首帧不能和接续尾帧同时指定。
    const buildSeries = async (base?: ShotVersion): Promise<VideoSeriesSeed> => {
        const { features } = useUserStore.getState();
        if (seriesDisabled || !available() || lock.current || !features.ecommerceEnabled || !features.ecommerceVideoEnabled) throw new Error("请返回可用的商品分镜后再试");
        if (!seriesSeedRef?.current) throw new Error("视频工作台尚未就绪，请稍后重试");
        const items = base ? [shot] : script.shots;
        const requests = items.map((item): ProductShotRequest => {
            const ordinal = script.shots.indexOf(item) + 1;
            const start = base ? { ...item, resourceId: undefined, frameName: undefined } : item;
            const problem = !item.description.trim() || !item.goal.trim() ? "请补充营销目的和画面" : start.resourceId && !shotFrame(start, library) ? "请重新选择首帧或改用纯文字" : shotClaimIssue(start, draft, plan);
            if (problem) throw new Error(`镜头 ${ordinal} · ${problem}`);
            if (item.versions?.some(isActiveWorkbenchTask)) throw new Error(`镜头 ${ordinal} 正在生成，请等任务完成后再试`);
            if (!Number.isSafeInteger(item.seconds) || item.seconds < 1 || item.seconds > 60) throw new Error(`请将镜头 ${ordinal} 的时长调整为 1 到 60 秒`);
            const dubbed = independentVoice(item);
            return {
                shotId: item.id,
                ordinal,
                prompt: shotPrompt(start, draft, plan, script.platform, dubbed),
                seconds: item.seconds,
                resourceId: start.resourceId,
                ratio: base?.ratio || script.remake?.source.ratio,
                independentVoice: dubbed,
            };
        });
        const seed = seriesSeedRef.current(requests);
        if (seed.source !== "ecommerce" || seed.projectId !== projectId) throw new Error("当前商品已切换，请重新打开分镜");
        if (!base) {
            // 先读原始画面说明，避免平台、商品和视觉要求遮住开头的换场指令。
            return { ...seed, blocks: seed.blocks.map((block, i) => (/^(?:换场|转场|切至|切到|硬切|新场景|场景切换)/.test(items[i].description.trim()) ? { ...block, cut: true } : block)) };
        }
        if (!base.resourceId || base.taskId !== completed?.taskId) throw new Error("请选择已保存的成功视频版本");
        const session = captureUserSession();
        const task = await queryGenerationTask(base.taskId, { signal: session.signal });
        assertCurrentUserSession(session);
        if (!available() || task.id !== base.taskId || task.projectId !== projectId || (task.clientContext?.shotId && task.clientContext.shotId !== shot.id) || workbenchTaskOutputs(task, "video")[0]?.resourceId !== base.resourceId)
            throw new Error("无法核对当前镜头的视频来源，请重新选择版本");
        const style = plan?.visualStrategy || draft.stylePrompt || draft.style;
        const appearance = [draft.colors, draft.materials, draft.packaging].filter(Boolean).join("，");
        return {
            ...seed,
            baseResourceId: base.resourceId,
            title: `镜头 ${index + 1} · V${versions.indexOf(base) + 1} 续拍`,
            prefix: [seed.prefix, appearance && `商品外观：${appearance}`, style && `视觉风格：${style}`].filter(Boolean).join("\n"),
            blocks: [{ text: "", generateAudio: seed.blocks[0]?.generateAudio }],
        };
    };

    const submitShots = async (items: ScriptShot[]) => {
        if (!active || !available() || frameBusy || !voiceSelection || lock.current || !items.length) return;
        const submit = shotSubmitRef?.current;
        if (!submit) return setError("视频工作台尚未就绪，请稍后重试。");
        const requests: ProductShotRequest[] = [];
        for (const item of items) {
            if (item.versions?.some(isActiveWorkbenchTask)) continue;
            const ordinal = script.shots.indexOf(item) + 1;
            const problem = !item.description.trim() || !item.goal.trim() ? "请补充营销目的和画面" : item.resourceId && !shotFrame(item, library) ? "请重新选择首帧或改用纯文字" : shotClaimIssue(item, draft, plan);
            if (problem) {
                setScript((before) => ({ ...before, activeShotId: item.id }));
                return setError(`镜头 ${ordinal} · ${problem}`);
            }
            const dubbed = independentVoice(item);
            requests.push({ shotId: item.id, ordinal, prompt: shotPrompt(item, draft, plan, script.platform, dubbed), seconds: item.seconds, resourceId: item.resourceId, ratio: script.remake?.source.ratio, ...(dubbed ? { independentVoice: true } : {}) });
        }
        if (!requests.length) return;
        lock.current = true;
        setSubmittingShots(true);
        setError("");
        try {
            await submit(requests, (request, task) => {
                if (!available()) return;
                if (!task.id || task.projectId !== projectId) throw new Error("镜头任务回执与当前商品不符，请先到作品中核对。");
                const receipt: ShotVersion = { taskId: task.id, batchId: task.clientContext?.batchId, seconds: request.seconds, ratio: request.ratio, status: task.status, resourceId: workbenchTaskOutputs(task, "video")[0]?.resourceId };
                if (request.shotId === shot.id) setViewTask(task.id);
                setScript((before) => ({ ...before, shots: before.shots.map((item) => (item.id !== request.shotId || item.versions?.some((v) => v.taskId === task.id) ? item : { ...item, versions: [...(item.versions || []), receipt] })) }));
            });
        } catch (cause) {
            if (available()) setError(errorText(cause));
        } finally {
            lock.current = false;
            if (available()) setSubmittingShots(false);
        }
    };
    useEffect(() => {
        setFramePicker(undefined);
        setImportingFrame(false);
        setFrameError("");
        // 切换镜头或离开分镜后，忽略尚未完成的素材选择和上传。
        return () => {
            frameVersion.current++;
        };
    }, [active, editing, shot?.id]);
    const changeFrame = (resourceId?: string, frameName?: string) => {
        setFrameError("");
        patchShot({ resourceId: resourceId || undefined, frameName });
    };
    const importFrame = async (input: CommerceImageTransfer, version: number) => {
        const current = () => available() && version === frameVersion.current;
        if (!active || !editing || busy || importingFrame || !current()) return;
        setImportingFrame(true);
        setFrameError("");
        try {
            const { references, errors } = await importCommerceImageTransfer(input, "primary", { maxReferences: 1 });
            if (!current()) return;
            const frame = references[0];
            if (!frame?.resourceId) throw new Error(errors[0] || "未读取到可用的首帧图片");
            changeFrame(frame.resourceId, frame.name?.trim() || "镜头首帧");
        } catch (cause) {
            if (!current()) return;
            if (input.resourceId) throw cause;
            setFrameError(cause instanceof Error ? cause.message : "首帧上传失败，请重试");
        } finally {
            if (current()) setImportingFrame(false);
        }
    };
    const insertShot = (copy: boolean) => {
        const item: ScriptShot = {
            ...(copy ? shot : { goal: "商品展示", seconds: 5, description: "", camera: "", voiceover: "" }),
            id: createClientUUID(),
            versions: undefined,
            adoptedTaskId: undefined,
        };
        const shots = [...script.shots];
        shots.splice(index + 1, 0, item);
        setScript({ ...script, shots, activeShotId: item.id });
    };
    const moveShot = (step: number) => {
        const shots = [...script.shots];
        shots.splice(index, 1);
        shots.splice(index + step, 0, shot);
        setScript({ ...script, shots, activeShotId: shot.id });
    };
    const deleteShot = () => {
        if (busy) return;
        const shots = script.shots.filter((item) => item.id !== shot.id);
        setScript({ ...script, shots, activeShotId: (shots[index] || shots.at(-1))?.id });
    };
    useEffect(() => {
        if (!active) setConfirmReplace(false);
        if (!active || !ready || !focusShot || handledFocus.current === focusShot.id) return;
        handledFocus.current = focusShot.id;
        setReplacement(undefined);
        if (script.shots.some((item) => item.id === focusShot.shotId)) {
            setScript((before) => ({ ...before, activeShotId: focusShot.shotId }));
        } else setError("原镜头已被删除或替换，请重新选择镜头。");
    }, [focusShot, ready, active, script.shots]);
    useEffect(() => {
        if (active && editing) activeThumb.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [active, editing, shot?.id, index]);
    if (!ready)
        return (
            <p className="ecs-notice" role="status">
                正在读取本机脚本…
            </p>
        );
    return (
        <section className="ecs-body ecs-video-script" data-collapsed={collapsed} aria-label="商品广告策划">
            <div className="ecs-main" data-canvas-wheel-scroll>
                <div className="ecs-video-heading ecs-video-title">
                    <h2>{editing ? `分镜脚本 · ${script.shots.length} 镜` : "商品预览"}</h2>
                    <p>{editing ? `总时长 ${total} 秒 · 目标 ${script.duration} 秒` : [draft.productName, labelOf(languages, draft.language), draft.region].filter(Boolean).join(" · ")}</p>
                    {editing && active && seriesSeedRef && <VideoSeriesEntry source="ecommerce" projectId={projectId} label="生成长视频" compact disabled={seriesDisabled || seriesWorking} buildSeed={() => buildSeries()} />}
                    {editing && active && (
                        <Suspense fallback={null}>
                            <ProductVideoPresenter projectId={projectId} projectRevision={projectRevision} activeRoundId={activeRoundId} scope={scope} draft={draft} plan={plan} shots={script.shots} disabled={frameBusy || productDisabled} />
                        </Suspense>
                    )}
                    {editing && onSoundtrack && (
                        <Button size="small" icon={<Clapperboard />} disabled={frameBusy || !voiceSelection} onClick={openSoundtrack}>
                            合成完整视频
                        </Button>
                    )}
                </div>
                {script.reviewDraft && (
                    <section aria-label="待复核的分镜草稿" className="ecs-notice">
                        <p role="status">
                            {script.reviewDraft.message} {script.shots.length ? "原分镜未替换。" : ""}
                        </p>
                        <details>
                            <summary>查看草稿 · {script.reviewDraft.shots.length} 镜</summary>
                            <ol>
                                {script.reviewDraft.shots.map((item) => (
                                    <li key={item.id}>
                                        {item.seconds} 秒 · {item.description} {item.voiceover}
                                    </li>
                                ))}
                            </ol>
                        </details>
                        <Button
                            disabled={busy || frameBusy || seriesWorking}
                            onClick={() => {
                                if (!available()) return;
                                setScript((before) => {
                                    const review = before.reviewDraft;
                                    if (!review || before.pending) return before;
                                    return { ...before, ...review.replacement, shots: review.shots, activeShotId: review.shots[0]?.id, remake: undefined, reviewDraft: undefined };
                                });
                                setReplacement(undefined);
                            }}
                        >
                            {script.shots.length ? "用此稿替换当前分镜" : "采用草稿并编辑"}
                        </Button>
                        <Button type="text" disabled={busy} onClick={() => setScript((before) => ({ ...before, reviewDraft: undefined }))}>
                            忽略此稿
                        </Button>
                    </section>
                )}
                {editing && active && seriesSeedRef && (script.shots.some(independentVoice) || selectedVideos.some(Boolean)) && (
                    <p className="ecs-video-warning">
                        {selectedVideos.some(Boolean) && "长视频会按全稿重新生成。复用已有镜头请选择「合成完整视频」。"}
                        {script.shots.some(independentVoice) && "已采用的独立配音不会随长视频自动合入，请另行混音。"}
                    </p>
                )}
                {editing && showMissing && !!missing.length && (
                    <p role="alert" className="ecs-video-warning">
                        镜头 {missing.join("、")} 还没有可用的视频，请先生成或选择成功版本。
                    </p>
                )}
                <div className={compare ? "ecs-shot-compare" : editing && source && !version ? "ecs-shot-stage" : undefined}>
                    {compare && script.remake && <OriginalShot key={shot.id} original={compare} resourceId={script.remake.source.resourceId} />}
                    <div className="ecs-shot-output">
                        <div className="ecs-video-frame" data-empty={!videoUrl && !source}>
                            {videoUrl ? (
                                <video ref={videoPlayer} key={version?.taskId} aria-label="镜头生成结果" src={videoUrl} playsInline controls preload="metadata" />
                            ) : source ? (
                                <CachedResourceImage storageKey={resourceStorageKey(source.resourceId)} alt={source.label} fallback={<span>预览不可用</span>} />
                            ) : (
                                <span>
                                    <Clapperboard size={24} />
                                    {unknown ? "首帧已移出素材库" : editing ? "纯文字镜头" : "可先填写商品资料，用文字策划脚本"}
                                </span>
                            )}
                        </div>
                        {!videoUrl && source && (
                            <p className="ecs-video-caption" title={source.label}>
                                {source.label}
                            </p>
                        )}
                        {editing && version && (
                            <div className="ecs-shot-versions">
                                <div className="ecs-video-choices" aria-label="镜头生成版本">
                                    {versions.map((v, i) => (
                                        <button type="button" key={v.taskId} aria-pressed={v.taskId === version.taskId} onClick={() => setViewTask(v.taskId)}>
                                            V{i + 1} · {shot.adoptedTaskId === v.taskId ? "已采用" : workbenchTaskStateLabel(v)}
                                        </button>
                                    ))}
                                </div>
                                <div className="ecs-video-heading">
                                    <p>
                                        生成规格 · {version.seconds} 秒{version.ratio && ` · ${version.ratio}`}
                                    </p>
                                    {completed?.resourceId && seriesSeedRef && (
                                        <VideoSeriesEntry
                                            key={completed.taskId}
                                            source="ecommerce"
                                            projectId={projectId}
                                            compact
                                            label="继续生成"
                                            disabled={seriesDisabled || working || !!claimIssue || !shot.description.trim() || !shot.goal.trim()}
                                            buildSeed={() => buildSeries(completed)}
                                        />
                                    )}
                                    {videoUrl && (
                                        <Button size="small" disabled={busy || version.taskId === shot.adoptedTaskId} onClick={() => patchShot({ adoptedTaskId: version.taskId })}>
                                            {version.taskId === shot.adoptedTaskId ? "已采用" : "采用此版本"}
                                        </Button>
                                    )}
                                </div>
                                {completed?.resourceId && seriesSeedRef && <p>继续生成从所选版本的末帧接拍，原首帧不参与。</p>}
                                {version.status === "succeeded" && !videoUrl && <p>视频已完成，请到作品中查看。</p>}
                            </div>
                        )}
                    </div>
                </div>
                {editing ? (
                    <>
                        <div className="ecs-video-strip" aria-label="全部镜头">
                            {timeline.map(({ shot: item, start, end }, position) => {
                                const frame = shotFrame(item, library);
                                return (
                                    <button type="button" key={item.id} ref={item.id === shot.id ? activeThumb : undefined} aria-pressed={item.id === shot.id} onClick={() => setScript((before) => ({ ...before, activeShotId: item.id }))}>
                                        {frame ? <CachedResourceImage storageKey={resourceStorageKey(frame.resourceId)} variant="thumbnail" alt={frame.label} fallback={<span>无法预览</span>} /> : <span>{item.resourceId ? "缺少素材" : "纯文字"}</span>}
                                        <strong>镜头 {position + 1}</strong>
                                        <small>
                                            {start}–{end} 秒
                                        </small>
                                        {!!item.versions?.length && <small>{item.versions.some(isActiveWorkbenchTask) ? "生成中" : item.adoptedTaskId ? "已采用" : workbenchTaskStateLabel(item.versions.at(-1)!)}</small>}
                                        {independentVoice(item) && <small>已采用配音</small>}
                                    </button>
                                );
                            })}
                        </div>
                        <div className="ecs-video-actions ecs-shot-tools">
                            <Button size="small" disabled={busy} icon={<Plus size={14} />} onClick={() => insertShot(false)}>
                                添加镜头
                            </Button>
                            <Button size="small" disabled={busy} icon={<Copy size={14} />} onClick={() => insertShot(true)}>
                                复制
                            </Button>
                            <Button size="small" disabled={busy || !index} icon={<ArrowLeft size={14} />} onClick={() => moveShot(-1)}>
                                前移
                            </Button>
                            <Button size="small" disabled={busy || index === script.shots.length - 1} icon={<ArrowRight size={14} />} onClick={() => moveShot(1)}>
                                后移
                            </Button>
                            <Popconfirm key={shot.id} title={`删除镜头 ${index + 1}？`} okText="删除" cancelText="保留" onConfirm={deleteShot} disabled={busy || working}>
                                <Button size="small" disabled={busy || working} icon={<Trash2 size={14} />}>
                                    删除
                                </Button>
                            </Popconfirm>
                        </div>
                        <div key={shot.id} className="ecs-video-frame-field">
                            <label>
                                镜头首帧
                                <Select
                                    aria-label="镜头首帧"
                                    disabled={frameBusy}
                                    value={unknown ? undefined : shot.resourceId || ""}
                                    placeholder="重新选择首帧"
                                    onChange={(value) => changeFrame(value)}
                                    options={[{ value: "", label: "不指定首帧 · 纯文字" }, ...frameOptions.map(({ resourceId, label }, n) => ({ value: resourceId, label: `${n + 1} · ${label}` }))]}
                                />
                            </label>
                            <div className="ecs-video-actions">
                                <input
                                    hidden
                                    ref={frameInput}
                                    type="file"
                                    aria-label="上传镜头首帧"
                                    accept={COMMERCE_IMAGE_ACCEPT}
                                    disabled={frameBusy}
                                    onChange={(event) => {
                                        const file = event.currentTarget.files?.[0];
                                        event.currentTarget.value = "";
                                        if (file) void importFrame({ files: [file] }, ++frameVersion.current);
                                    }}
                                />
                                <Button size="small" disabled={frameBusy} loading={importingFrame && framePicker == null} icon={<Plus size={14} />} onClick={() => frameInput.current?.click()}>
                                    本地上传
                                </Button>
                                <Button size="small" disabled={frameBusy} loading={framePicker != null} icon={<FolderOpen size={14} />} onClick={() => setFramePicker(++frameVersion.current)}>
                                    素材库
                                </Button>
                                {shot.resourceId && (
                                    <Button type="text" size="small" disabled={frameBusy} onClick={() => changeFrame()}>
                                        移除首帧
                                    </Button>
                                )}
                            </div>
                            <label>
                                用数字人造型替换本镜首帧
                                {active && (
                                    <DigitalHumanPicker
                                        key={shot.resourceId}
                                        requireImage
                                        emptyText="暂无数字人配置"
                                        disabled={frameBusy}
                                        onChange={(person) => {
                                            if (person?.imageResourceId)
                                                void importFrame({ files: [], resourceId: person.imageResourceId, name: person.name + " · v" + person.version }, ++frameVersion.current).catch((cause) => setFrameError(errorText(cause)));
                                        }}
                                    />
                                )}
                            </label>
                            {frameError && (
                                <p className="ecs-video-warning" role="alert">
                                    {frameError}
                                </p>
                            )}
                        </div>
                        {active && !busy && (
                            <Suspense fallback={null}>
                                <SaveCommerceTemplate kind="video" draft={draft} script={script} />
                            </Suspense>
                        )}
                        {script.remake && (
                            <div className="ecs-shot-summary">
                                <h3>原片分析 · {script.remake.source.name}</h3>
                                <p>{script.remake.summary}</p>
                            </div>
                        )}
                    </>
                ) : (
                    <>
                        {library.length > 1 && (
                            <div className="ecs-video-strip" aria-label="脚本参考素材">
                                {library.map((item, position) => (
                                    <button type="button" key={item.resourceId} aria-pressed={source?.resourceId === item.resourceId} title={item.label} onClick={() => setPreviewId(item.resourceId)}>
                                        <CachedResourceImage storageKey={resourceStorageKey(item.resourceId)} variant="thumbnail" alt={item.label} fallback={<span>无法预览</span>} />
                                        <small>
                                            {position + 1} · {item.group}
                                        </small>
                                    </button>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </div>
            <aside className="ecs-composer" aria-label={editing ? "编辑镜头" : "脚本设置"}>
                <div className="ecs-composer-scroll" data-canvas-wheel-scroll>
                    {editing ? (
                        <article className="ecs-video-lines" key={shot.id} aria-label={`镜头 ${index + 1}`}>
                            <div className="ecs-video-heading">
                                <h3>
                                    镜头 {index + 1} · {timeline[index].start}–{timeline[index].end} 秒
                                </h3>
                                <Button size="small" disabled={busy} onClick={() => setReplacement({})}>
                                    重新策划
                                </Button>
                            </div>
                            <div className="ecs-video-brief">
                                <label>
                                    营销目的
                                    <Input value={shot.goal} disabled={busy} aria-label="营销目的" placeholder="营销目的" onChange={(e) => patchShot({ goal: e.target.value })} />
                                </label>
                                <label>
                                    时长
                                    <InputNumber
                                        aria-label="镜头时长"
                                        min={1}
                                        max={60}
                                        precision={0}
                                        disabled={busy}
                                        value={shot.seconds}
                                        suffix="秒"
                                        onChange={(seconds) => {
                                            if (seconds) patchShot({ seconds });
                                        }}
                                    />
                                </label>
                            </div>
                            <label>
                                画面动作
                                <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} value={shot.description} disabled={busy} onChange={(e) => patchShot({ description: e.target.value })} />
                            </label>
                            <label>
                                运镜
                                <Input value={shot.camera} disabled={busy} onChange={(e) => patchShot({ camera: e.target.value })} />
                            </label>
                            <div className="ecs-video-choices ecs-camera-choices" aria-label="快捷运镜">
                                {WORKBENCH_INSPIRATIONS.video
                                    .find((item) => item.key === "camera")
                                    ?.phrases.map((phrase) => (
                                        <button type="button" key={phrase} disabled={busy} aria-pressed={shot.camera === phrase} onClick={() => patchShot({ camera: shot.camera === phrase ? "" : phrase })}>
                                            {phrase}
                                        </button>
                                    ))}
                            </div>
                            <label className="ecs-shot-narration">
                                <span>口播{spoken > 0 && <small>约 {spoken} 秒</small>}</span>
                                <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} placeholder="无口播" value={shot.voiceover} disabled={busy} onChange={(e) => patchShot({ voiceover: e.target.value })} />
                            </label>
                            {spoken > 0 && <p className={spoken > shot.seconds ? "ecs-video-warning" : ""}>{spoken > shot.seconds ? "口播可能说不完，可精简文案或延长镜头。" : "实际语速和声音取决于视频模型及音频设置。"}</p>}
                        </article>
                    ) : (
                        <div className="ecs-video-lines">
                            <div className="ecs-video-heading">
                                <h2>广告脚本与分镜</h2>
                                {shot && (
                                    <Button size="small" onClick={() => setReplacement(undefined)}>
                                        返回分镜
                                    </Button>
                                )}
                            </div>
                            <h3>广告目标</h3>
                            <div className="ecs-video-choices" aria-label="广告目标">
                                {advertisingGoals.map((goal) => (
                                    <button type="button" key={goal} disabled={busy} aria-pressed={(settings.goal || advertisingGoals[0]) === goal} onClick={() => changeSettings({ goal })}>
                                        {goal}
                                    </button>
                                ))}
                            </div>
                            <label>
                                补充需求（选填）
                                <Input.TextArea
                                    disabled={busy}
                                    autoSize={{ minRows: 3, maxRows: 6 }}
                                    maxLength={1200}
                                    value={settings.brief}
                                    onChange={(e) => changeSettings({ brief: e.target.value })}
                                    placeholder="例如，开场展示随身收纳，最后用佩戴特写收尾。留空按商品资料策划。"
                                />
                            </label>
                            <div className="ecs-video-brief">
                                <label>
                                    投放平台
                                    <Select aria-label="投放平台" value={settings.platform || draft.platform} disabled={busy} options={platforms.map(([value, label]) => ({ value, label }))} onChange={(platform) => changeSettings({ platform })} />
                                </label>
                                <label>
                                    目标时长
                                    <Select aria-label="广告目标时长" value={settings.duration} disabled={busy} options={durations} onChange={(duration) => changeSettings({ duration })} />
                                </label>
                            </div>
                            <label>
                                目标人群
                                <Input disabled={busy} value={settings.audience ?? draft.audience} placeholder="例如，经常出差的上班族" maxLength={300} onChange={(event) => changeSettings({ audience: event.target.value })} />
                            </label>
                            <p>{visionCount ? `结合商品资料和前 ${visionCount} 张素材，其他素材按说明选择。 ` : "使用商品文字资料。"}平台和人群只用于视频策划。</p>
                        </div>
                    )}
                    {editing && (
                        <ProductVideoVoice
                            scope={scope}
                            projectId={projectId}
                            shots={script.shots}
                            shot={shot}
                            issues={Object.fromEntries(script.shots.map((item) => [item.id, shotClaimIssue(item, draft, plan)]))}
                            active={active}
                            video={videoPlayer}
                            videoKey={version?.taskId}
                            onSelection={setVoiceSelection}
                        />
                    )}
                    {savingError && (
                        <p role="alert" className="ecs-video-warning">
                            {savingError}
                        </p>
                    )}
                    {error && (
                        <p role="alert" className="ecs-video-warning">
                            {error}
                            {reconnecting && (
                                <Button
                                    type="link"
                                    size="small"
                                    onClick={() => {
                                        setError("");
                                        setReconnecting(false);
                                        setRetry((n) => n + 1);
                                    }}
                                >
                                    重新连接原任务
                                </Button>
                            )}
                        </p>
                    )}
                    {script.pending && !reconnecting && <p role="status">{received ? `正在生成分镜，已接收 ${received} 个字符。` : "策划中，离开后可回来继续查看。"}</p>}
                </div>
                <footer className="ecs-video-submit">
                    <div className="ecs-script-status">
                        {canSync && <ScriptSyncStatus scope={scope} projectId={projectId} script={script} active={active || !!script.pending} onSynced={rememberSync} />}
                        {editing && <span>{shotSubmitRef ? "确认费用后逐镜生成" : "带入后请核对模型时长和费用，手动生成视频。"}</span>}
                    </div>
                    {editing ? (
                        <>
                            {(unknown || claimIssue) && <p className="ecs-video-warning">{unknown ? "请重新选择首帧或改用纯文字。" : claimIssue}</p>}
                            {shotSubmitRef && (
                                <div className="ecs-video-actions">
                                    {!!remaining.length && script.shots.length > 1 && (
                                        <Button disabled={frameBusy || !voiceSelection} onClick={() => void submitShots(remaining)}>
                                            {remaining.length === script.shots.length ? "生成全部" : "生成剩余"} {remaining.length} 镜
                                        </Button>
                                    )}
                                    <Button type="primary" disabled={frameBusy || !voiceSelection || working || !!claimIssue || unknown || !shot.description.trim() || !shot.goal.trim()} onClick={() => void submitShots([shot])}>
                                        {working ? "生成中" : !versions.length ? "试做这一镜" : ["failed", "cancelled"].includes(versions.at(-1)!.status) ? "重试这一镜" : "再做一版"}
                                    </Button>
                                </div>
                            )}
                            <Button
                                type={shotSubmitRef ? "text" : "primary"}
                                block
                                disabled={frameBusy || !voiceSelection || !!claimIssue || unknown || !shot.description.trim() || !shot.goal.trim()}
                                onClick={() => {
                                    if (active && available()) {
                                        const dubbed = independentVoice(shot);
                                        onUseShot({ shotId: shot.id, ordinal: index + 1, prompt: shotPrompt(shot, draft, plan, script.platform, dubbed), seconds: shot.seconds, resourceId: shot.resourceId, ...(dubbed ? { independentVoice: true } : {}) });
                                    }
                                }}
                            >
                                带入镜头 {index + 1}
                                <ArrowRight size={14} />
                            </Button>
                        </>
                    ) : (
                        <>
                            {issue && (
                                <p className="ecs-video-warning">
                                    {issue}
                                    {price?.key === quoteKey && price.error && (
                                        <Button type="link" size="small" onClick={() => setQuoteAttempt((n) => n + 1)}>
                                            重新报价
                                        </Button>
                                    )}
                                </p>
                            )}
                            <p>脚本策划 · {quote}，视频另行确认费用</p>
                            <Button type="primary" block loading={starting || (!!script.pending && !reconnecting)} disabled={busy || !!issue || cost == null} icon={<Sparkles size={15} />} onClick={() => (shot ? setConfirmReplace(true) : void generate())}>
                                {script.pending ? "正在策划" : shot ? "重新策划并替换分镜" : "生成广告脚本"}
                            </Button>
                        </>
                    )}
                </footer>
            </aside>
            {active && editing && framePicker != null && (
                <Suspense fallback={null}>
                    <WorkbenchAssetPicker
                        open
                        accept={["image"]}
                        maxCount={1}
                        slotName={`镜头 ${index + 1} 首帧`}
                        onClose={() => {
                            if (frameVersion.current === framePicker) setFramePicker(undefined);
                        }}
                        onPick={([asset]) => importFrame({ files: [], resourceId: asset.resourceId, name: asset.name }, framePicker)}
                    />
                </Suspense>
            )}
            <AppModal open={active && confirmReplace} title="确认重新策划？" okText="确认策划" cancelText="保留分镜" onCancel={() => setConfirmReplace(false)} onOk={() => void generate()} okButtonProps={{ disabled: busy || !!issue || cost == null }}>
                <p>
                    本次脚本策划{quote}。成功后会替换现有 {script.shots.length} 个镜头和手动编辑的内容，已生成的视频不受影响。
                </p>
            </AppModal>
        </section>
    );
}
