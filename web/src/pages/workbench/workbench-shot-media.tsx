import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "antd";
import { ArrowLeft, ArrowRight, Film, FolderOpen, ImageOff, ImagePlus, Play, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { canvasThemes } from "@/lib/canvas-theme";
import { resolvedMediaConfig } from "@/lib/media-settings";
import { modelCompatibilityError, type ModelRequirements } from "@/lib/model-selection";
import { selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { getResourceAccess, resolveResourceAccessURL, resourceStorageKey } from "@/services/api/resources";
import type { WorkbenchShot } from "@/services/api/workbench-runs";
import { WorkbenchAssetPicker, type PickedWorkbenchAsset } from "./workbench-asset-picker";
import { editShotImages, MAX_SHOT_IMAGES, shotSourceRange } from "./workbench-run-progress";

type SourceRange = NonNullable<ReturnType<typeof shotSourceRange>>;
const timestamp = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round((seconds - minutes * 60) * 1000) / 1000;
    return String(minutes).padStart(2, "0") + ":" + (rest < 10 ? "0" : "") + rest;
};

function SourcePlayer({ range }: { range: SourceRange }) {
    const player = useRef<HTMLVideoElement>(null);
    const [attempt, setAttempt] = useState(0);
    const [url, setUrl] = useState("");
    const [error, setError] = useState("");
    const [ready, setReady] = useState(false);
    useEffect(() => {
        let active = true;
        void getResourceAccess(resourceStorageKey(range.id), "display", "playback", "", { forceRefresh: attempt > 0 })
            .then((access) => {
                if (!active) return;
                const src = resolveResourceAccessURL(access.url);
                if (!src) throw new Error();
                setUrl(src);
            })
            .catch(() => {
                if (active) setError("原片暂时无法读取");
            });
        return () => {
            active = false;
        };
    }, [range.id, attempt]);

    useEffect(() => {
        const video = player.current;
        if (!video) return;
        let frame = 0;
        const stop = () => window.cancelAnimationFrame(frame);
        const watchEnd = () => {
            stop();
            if (video.paused) return;
            if (video.currentTime >= range.end) {
                video.pause();
                video.currentTime = range.end;
            } else frame = window.requestAnimationFrame(watchEnd);
        };
        const pauseHidden = () => {
            if (document.hidden) video.pause();
        };
        video.addEventListener("playing", watchEnd);
        video.addEventListener("pause", stop);
        document.addEventListener("visibilitychange", pauseHidden);
        return () => {
            stop();
            video.removeEventListener("playing", watchEnd);
            video.removeEventListener("pause", stop);
            document.removeEventListener("visibilitychange", pauseHidden);
            video.pause();
        };
    }, [url, range.end, error]);

    if (error)
        return (
            <div className="wb-run-actions" role="alert">
                <span className="wb-inline-error">{error}</span>
                <Button
                    size="small"
                    onClick={() => {
                        setReady(false);
                        setError("");
                        setUrl("");
                        setAttempt((value) => value + 1);
                    }}
                >
                    重新加载原片
                </Button>
            </div>
        );
    if (!url)
        return (
            <span className="wb-muted-note" role="status">
                正在读取原片…
            </span>
        );
    return (
        <div className="wb-shot-player">
            <video
                ref={player}
                aria-label="分镜原片片段"
                src={url}
                controls
                playsInline
                preload="metadata"
                onLoadedMetadata={({ currentTarget: video }) => {
                    if (!Number.isFinite(video.duration) || video.duration <= range.start || video.duration + 0.1 < range.end) {
                        setError("片段超出原片时长，请核对来源");
                        return;
                    }
                    video.currentTime = range.start;
                    setReady(true);
                }}
                onSeeking={({ currentTarget: video }) => {
                    if (video.currentTime < range.start - 0.001) video.currentTime = range.start;
                    if (video.currentTime > range.end + 0.001) {
                        video.pause();
                        video.currentTime = range.end;
                    }
                }}
                onPlay={({ currentTarget: video }) => {
                    if (!ready) {
                        video.pause();
                        return;
                    }
                    if (video.currentTime < range.start || video.currentTime >= Math.min(video.duration, range.end) - 0.001) video.currentTime = range.start;
                }}
                onError={() => setError("无法播放原片，请检查视频格式或重新加载")}
            />
            <div className="wb-run-actions">
                <Button
                    size="small"
                    icon={<RotateCcw className="size-3.5" />}
                    disabled={!ready}
                    onClick={() => {
                        const video = player.current;
                        if (!video) return;
                        video.currentTime = range.start;
                        void video.play().catch((cause) => {
                            if (cause?.name !== "AbortError") setError("播放失败，请重新加载原片");
                        });
                    }}
                >
                    重播片段
                </Button>
                {range.keyframe !== undefined && (
                    <Button
                        size="small"
                        disabled={!ready}
                        onClick={() => {
                            const video = player.current;
                            if (!video || range.keyframe === undefined) return;
                            video.pause();
                            video.currentTime = range.keyframe;
                        }}
                    >
                        关键帧 {timestamp(range.keyframe)}
                    </Button>
                )}
            </div>
        </div>
    );
}

function ShotThumb({ id }: { id: string }) {
    return <CachedResourceImage storageKey={resourceStorageKey(id)} variant="thumbnail" alt="" loadingFallback={<span>…</span>} fallback={<ImageOff aria-label="缩略图不可用" className="size-4" />} />;
}

export function ShotImageQuote({ config, imageCount, blocked, quoted, independentFrame, onQuote }: { config: AiConfig; independentFrame: boolean; imageCount: number; blocked: string; quoted: boolean; onQuote: (config: AiConfig) => void }) {
    const theme = useThemeStore((state) => state.theme);
    const [selected, setSelected] = useState("");
    const [patch, setPatch] = useState<Partial<AiConfig>>({});
    const requirements: ModelRequirements = { capability: "image", input: { textCount: 1, imageCount, videoCount: 0, audioCount: 0, characterCount: 0 } };
    const models = selectableModelsByCapability(config, "image");
    const available = models.filter((value) => !modelCompatibilityError(config, value, requirements));
    const model = selected && models.includes(selected) ? selected : available.includes(config.imageModel) ? config.imageModel : available[0];
    if (!model)
        return (
            <p className="wb-muted-note" role="status">
                {models.length ? "没有支持当前参考图数量的图片模型，请减少图片。" : "暂无可用图片模型，可上传或从素材库选图。"}
            </p>
        );
    const settings = resolvedMediaConfig({ ...config, ...patch, model, imageModel: model, taskWorkflowProvider: "model", count: "1" }, "image", model);
    const issue = blocked || modelCompatibilityError(config, model, requirements);
    return (
        <div className="wb-shot-chooser">
            <div className="wb-run-actions">
                <div className="wb-shot-model">
                    <ModelPicker
                        config={settings}
                        capability="image"
                        requirements={requirements}
                        value={model}
                        fullWidth
                        onChange={(value) => {
                            setSelected(value);
                            setPatch({});
                        }}
                    />
                </div>
                <Button size="small" disabled={Boolean(issue)} onClick={() => onQuote(settings)}>
                    {quoted ? "重新报价参考图" : "获取单图报价"}
                </Button>
            </div>
            <details className="wb-run-details">
                <summary>图片规格 · {settings.size || "模型默认"}</summary>
                <ImageSettingsPanel config={settings} showCount={false} showTitle={false} className="space-y-3" theme={canvasThemes[theme]} onConfigChange={(key, value) => setPatch((prev) => ({ ...prev, [key]: value }))} />
            </details>
            <p className="wb-muted-note" role="status">
                {issue || (independentFrame ? "按独立静帧描述" : "按本镜画面描述") + (imageCount ? "和已选参考图" : "") + "生成一张候选图。确认费用后才生成，不自动替换。"}
            </p>
        </div>
    );
}

type ShotMediaProps = {
    shot: WorkbenchShot;
    sourceLabel: string;
    showSource: boolean;
    onToggleSource: () => void;
    available: string[];
    candidates: string[];
    disabled: boolean;
    onChange: (patch: Partial<WorkbenchShot>) => void;
    onImport: (items: (PickedWorkbenchAsset | File)[]) => Promise<string[]>;
    children?: ReactNode;
};

export function WorkbenchShotMedia({ shot, sourceLabel, showSource, onToggleSource, available, candidates, disabled, onChange, onImport, children }: ShotMediaProps) {
    const [panel, setPanel] = useState<"add" | "replace" | "generate" | null>(null);
    const [target, setTarget] = useState<string>();
    const [library, setLibrary] = useState(false);
    const [error, setError] = useState("");
    const file = useRef<HTMLInputElement>(null);
    const add = useRef<HTMLButtonElement>(null);
    const toolbar = useRef<HTMLDivElement>(null);
    const focusIndex = useRef<number | null>(null);
    useEffect(() => {
        if (panel !== null || disabled || focusIndex.current === null) return;
        const thumbs = toolbar.current?.querySelectorAll<HTMLButtonElement>(".wb-shot-thumb");
        (thumbs?.[focusIndex.current] ?? add.current)?.focus();
        focusIndex.current = null;
    }, [panel, disabled]);
    const refs = shot.referenceResourceIds || [];
    const index = target === undefined ? -1 : refs.indexOf(target);
    const replacing = panel === "replace" && index >= 0;
    const choosing = panel === "add" || replacing;
    const frames = shot.videoReferenceMode === "frames";
    const remaining = replacing ? 1 : (frames ? 2 : MAX_SHOT_IMAGES) - refs.length;
    const range = shotSourceRange(shot);
    const toggle = (next: typeof panel, image?: string) => {
        setPanel(panel === next && target === image ? null : next);
        setTarget(image);
        setError("");
    };
    const finish = (ids: string[]) => {
        focusIndex.current = replacing ? Math.min(index, ids.length - 1) : ids.length - 1;
        if (refs.length !== ids.length || refs.some((id, i) => id !== ids[i])) onChange({ referenceResourceIds: ids, videoReferenceMode: ids.length ? shot.videoReferenceMode : undefined });
        toggle(null);
    };
    const attach = async (items: (PickedWorkbenchAsset | File)[]) => {
        if (disabled || !items.length || !choosing) return;
        setError("");
        try {
            if (items.length > remaining) throw new Error(replacing ? "一次只能替换一张图片" : "本镜头还可添加 " + remaining + " 张图片");
            const ids = await onImport(items);
            finish(editShotImages(refs, ids, replacing ? target : undefined));
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "无法添加图片，请重试");
        }
    };
    const move = (offset: number) => {
        const next = [...refs];
        [next[index], next[index + offset]] = [next[index + offset], next[index]];
        onChange({ referenceResourceIds: next });
    };
    const choices = (ids: string[], label: string) => {
        const usable = ids.filter((id) => !refs.includes(id));
        if (!usable.length) return null;
        return (
            <div className="wb-run-actions">
                <span>{label}</span>
                {usable.map((id, i) => (
                    <button key={id} type="button" className="wb-shot-thumb" disabled={disabled} aria-label={(replacing ? "替换为" : "添加") + label + " " + (i + 1)} onClick={() => void attach([{ resourceId: id, kind: "image", name: label + (i + 1) }])}>
                        <ShotThumb id={id} />
                    </button>
                ))}
            </div>
        );
    };
    return (
        <div className="wb-shot-media">
            <div ref={toolbar} className="wb-run-actions wb-shot-toolbar">
                {range && sourceLabel ? (
                    <Button size="small" type="text" className="wb-shot-time" aria-expanded={showSource} icon={showSource ? <Film className="size-4" /> : <Play className="size-3.5" />} onClick={onToggleSource}>
                        {sourceLabel} {timestamp(range.start)}–{timestamp(range.end)}
                    </Button>
                ) : shot.sourceResourceId ? (
                    <span className="wb-muted-note">暂无可对照的原片片段</span>
                ) : null}
                {refs.length > 0 && (
                    <SegmentedControl<"reference" | "frames">
                        size="sm"
                        className="min-h-8"
                        ariaLabel="视频用图方式"
                        value={shot.videoReferenceMode ?? "reference"}
                        disabled={disabled}
                        options={[
                            { value: "reference", label: "普通参考", title: "只参考图片内容，不固定视频的起止画面" },
                            { value: "frames", label: refs.length > 2 ? "首尾帧（最多 2 张）" : "首尾帧", disabled: refs.length > 2, title: "第一张为首帧，第二张为可选尾帧" },
                        ]}
                        onChange={(value) => {
                            if (value === (shot.videoReferenceMode ?? "reference")) return;
                            toggle(null);
                            onChange({ videoReferenceMode: value === "frames" ? "frames" : undefined });
                        }}
                    />
                )}
                {!frames && (
                    <span>
                        <span className={refs.length ? "sr-only" : undefined}>参考图 </span>
                        {refs.length}/{MAX_SHOT_IMAGES}
                    </span>
                )}
                {refs.map((id, i) => {
                    const label = frames ? (i === 0 ? "首帧" : "尾帧") : "参考图 " + (i + 1);
                    return (
                        <span key={id} className="wb-shot-ref">
                            {frames && label}
                            <button type="button" className="wb-shot-thumb" aria-label={"编辑" + label} title={"替换、调整顺序或移除" + label} aria-expanded={replacing && target === id} disabled={disabled} onClick={() => toggle("replace", id)}>
                                <ShotThumb id={id} />
                            </button>
                        </span>
                    );
                })}
                {(!frames || refs.length < 2) && (
                    <Button ref={add} size="small" disabled={disabled || (refs.length >= MAX_SHOT_IMAGES && panel !== "add")} icon={<ImagePlus className="size-4" />} aria-expanded={panel === "add"} onClick={() => toggle("add")}>
                        {frames ? "添加尾帧" : "添加图片"}
                        {candidates.some((id) => !refs.includes(id)) && " · 有候选"}
                    </Button>
                )}
                {children && (
                    <Button size="small" type="text" aria-expanded={panel === "generate"} disabled={disabled} onClick={() => toggle("generate")}>
                        生成参考图
                    </Button>
                )}
            </div>
            {showSource && range && sourceLabel && <SourcePlayer key={JSON.stringify(range)} range={range} />}
            {panel === "generate" && children}
            {choosing && (
                <div className="wb-shot-chooser">
                    <div className="wb-run-actions">
                        {replacing && (
                            <>
                                <strong>第 {index + 1} 张</strong>
                                <span className="wb-muted-note">{frames && refs.length === 2 ? "调整顺序将互换首尾帧，请核对 @图片 编号。" : "调整顺序或移除后，请核对 @图片 编号。"}</span>
                                <Button size="small" type="text" icon={<ArrowLeft className="size-4" />} aria-label="前移参考图" disabled={disabled || index === 0} onClick={() => move(-1)} />
                                <Button size="small" type="text" icon={<ArrowRight className="size-4" />} aria-label="后移参考图" disabled={disabled || index === refs.length - 1} onClick={() => move(1)} />
                                <Button size="small" type="text" icon={<Trash2 className="size-3.5" />} disabled={disabled} onClick={() => finish(refs.filter((id) => id !== target))}>
                                    {frames && refs.length === 2 && index === 0 ? "移除并将尾帧改为首帧" : "移除"}
                                </Button>
                            </>
                        )}
                        <Button size="small" icon={<Upload className="size-3.5" />} disabled={disabled} onClick={() => file.current?.click()}>
                            {replacing ? "上传替换" : "本地上传"}
                        </Button>
                        <Button size="small" icon={<FolderOpen className="size-3.5" />} disabled={disabled} onClick={() => setLibrary(true)}>
                            素材库
                        </Button>
                        <Button
                            size="small"
                            type="text"
                            aria-label="关闭图片选择"
                            icon={<X className="size-4" />}
                            onClick={() => {
                                focusIndex.current = index;
                                toggle(null);
                            }}
                        />
                    </div>
                    {choices(candidates, "本镜候选图")}
                    {choices(
                        available.filter((id) => !candidates.includes(id)),
                        "本次素材",
                    )}
                    {error && (
                        <span role="alert" className="wb-inline-error">
                            {error}
                        </span>
                    )}
                    <input
                        ref={file}
                        type="file"
                        hidden
                        accept="image/*"
                        multiple={remaining > 1}
                        onChange={(event) => {
                            const files = Array.from(event.target.files || []);
                            event.target.value = "";
                            void attach(files);
                        }}
                    />
                    {library && <WorkbenchAssetPicker open accept={["image"]} slotName={replacing ? "替换分镜参考图" : "添加分镜参考图"} maxCount={remaining} onClose={() => setLibrary(false)} onPick={(items) => void attach(items)} />}
                </div>
            )}
        </div>
    );
}
