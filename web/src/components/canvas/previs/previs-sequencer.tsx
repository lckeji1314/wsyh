import { App, Popover } from "antd";
import { ChevronDown, ChevronRight, ChevronUp, KeyRound, Magnet, Pause, Play, Plus, Rows3, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { editPrevisSceneKeyframe, previsBoneLabel } from "@/lib/canvas/previs/previs-scene";
import { PREVIS_DEFAULT_TIME_BEZIER } from "@/lib/canvas/previs/previs-camera-curves";
import { PREVIS_MOTIONS, previsMotionLabel, previsMotionsOverlap } from "@/lib/canvas/previs/previs-motion";
import { editPrevisClipTiming, readPrevisClipTiming, type PrevisTimedTarget, type PrevisClipTiming } from "@/lib/canvas/previs/previs-track-edit";
import { PrevisTimeCurveEditor } from "./previs-path-section";
import { describePrevisCameraMove, resolvePrevisCameraTechnique } from "@/lib/canvas/previs/previs-camera-techniques";
import { isPrevisPathKeyframe, planPrevisMotionPath } from "@/lib/canvas/previs/previs-motion-path";
import { releasePrevisFocusAfterPointer } from "@/lib/canvas/previs/previs-shortcuts";
import type { PrevisCamera, PrevisKeyframeDeleteTarget, PrevisKeyframeEasing, PrevisObject, PrevisScene, PrevisShot, PrevisTimeBezier } from "@/types/previs";

type PrevisSequencerProps = {
    scene: PrevisScene;
    shot: PrevisShot;
    camera: PrevisCamera | null;
    objects: PrevisObject[];
    selectedObjectId: string | null;
    selectedBone: string | null;
    playhead: number;
    playing: boolean;
    autoKey: boolean;
    height: number;
    visible: boolean;
    onPlayToggle: () => void;
    onPlayheadChange: (time: number) => void;
    onAutoKeyChange: (value: boolean) => void;
    onHeightChange: (height: number) => void;
    onVisibilityChange: (visible: boolean) => void;
    onSelectObject: (id: string | null) => void;
    onSelectBone: (bone: string | null) => void;
    onRecordKeyframe: () => void;
    onAddShot: () => void;
    /** 删除某条可见轨道上的关键帧；覆盖 transform / camera / bone 三类。 */
    onDeleteKeyframe: (target: PrevisKeyframeDeleteTarget) => void;
    /** 更新关键帧到下一帧区间的缓动。 */
    onSetKeyframeEasing: (target: PrevisKeyframeDeleteTarget, easing: PrevisKeyframeEasing) => void;
    /** 删除摄影机的一段运镜（推拉、环绕、跟拍…）。 */
    onDeleteCameraMove: (cameraId: string, moveId: string) => void;
    /** 删除对象或摄影机画出的整条路径（连同路径展开的关键帧）。 */
    onDeletePath: (kind: "object" | "camera", id: string) => void;
    onSelectShot: (id: string) => void;
    onEditScene: (edit: (scene: PrevisScene) => PrevisScene) => void;
};

/**
 * 轨道上的一个关键帧标记。
 * 带 target 才可删除；镜头总轨等只读轨道不给 target。
 */
type TrackKey = { id: string; time: number; color?: string; label?: string; easing?: PrevisKeyframeEasing; target?: PrevisKeyframeDeleteTarget };

type ClipTarget = PrevisTimedTarget | { kind: "path"; owner: "object" | "camera"; ownerId: string };
const clipNames = { move: "运镜", path: "路径", motion: "动作", model: "模型动画", lens: "光学帧" } as const;

export function PrevisSequencer({
    scene,
    shot,
    camera,
    objects,
    selectedObjectId,
    selectedBone,
    playhead,
    playing,
    autoKey,
    height,
    visible,
    onPlayToggle,
    onPlayheadChange,
    onAutoKeyChange,
    onHeightChange,
    onVisibilityChange,
    onSelectObject,
    onSelectBone,
    onRecordKeyframe,
    onAddShot,
    onDeleteKeyframe,
    onSetKeyframeEasing,
    onDeleteCameraMove,
    onDeletePath,
    onSelectShot,
    onEditScene,
}: PrevisSequencerProps) {
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [snapEnabled, setSnapEnabled] = useState(true);
    const [showDetails, setShowDetails] = useState(true);
    const [timelineScale, setTimelineScale] = useState(1);
    const [selectedKey, setSelectedKey] = useState<TrackKey | null>(null);
    const [selectedClip, setSelectedClip] = useState<ClipTarget | null>(null);
    const { message } = App.useApp();
    const duration = Math.max(0.1, shot.duration);
    const fps = shot.fps || 24;
    const rootRef = useRef<HTMLDivElement>(null);
    const ticks = useMemo(() => Array.from({ length: Math.ceil(duration) + 1 }, (_, index) => index), [duration]);
    const [actorObjects, otherObjects] = useMemo(() => {
        const actors: PrevisObject[] = [],
            rest: PrevisObject[] = [];
        for (const item of objects) (item.kind === "actor" || item.primitive === "character" ? actors : rest).push(item);
        return [actors, rest];
    }, [objects]);
    const activeSelectedKey = selectedKey?.target && previsKeyframeTargetExists(selectedKey.target, camera, objects) ? selectedKey : null;
    const activeSelectedClip = selectedClip && previsClipTargetExists(selectedClip, camera, objects) ? selectedClip : null;
    const timed = activeSelectedClip && activeSelectedClip.kind !== "path" ? activeSelectedClip : null;
    const timing = timed ? readPrevisClipTiming(timed, camera, objects) : undefined;
    const keyTarget = activeSelectedKey?.target;
    const frame = keyTarget && readKeyframe(keyTarget, camera, objects);
    const snap = (time: number) => (snapEnabled ? Math.round(time * fps) / fps : time);
    const editKey = (patch: { time?: number; timeBezier?: PrevisTimeBezier }) => {
        if (!keyTarget || !frame) return;
        if (patch.time !== undefined) {
            const time = Math.min(duration, snap(patch.time));
            if (frame.time === time) return;
            patch = { time };
            if (editPrevisSceneKeyframe(scene, keyTarget, patch) === scene) {
                message.warning("目标时间已有关键帧，请选择其他时间");
                return;
            }
            onPlayheadChange(time);
        }
        onEditScene((current) => editPrevisSceneKeyframe(current, keyTarget, patch));
    };

    // 选择只对当前可见轨道有效。切换镜头/摄影机或外部删帧后立即废弃旧 target，
    // 避免顶部缓动与删除控件继续修改已经不可见的轨道。
    useEffect(() => {
        setSelectedKey((current) => (current?.target && !previsKeyframeTargetExists(current.target, camera, objects) ? null : current));
        setSelectedClip((current) => (current && !previsClipTargetExists(current, camera, objects) ? null : current));
    }, [camera, objects]);

    const selectClip = (target: ClipTarget, time: number) => {
        setSelectedKey(null);
        setSelectedClip(target);
        onPlayheadChange(time);
    };
    const retimeClip = (target: PrevisTimedTarget, input: PrevisClipTiming) => {
        const before = readPrevisClipTiming(target, camera, objects);
        if (!before) return;
        const limit = target.kind === "move" ? Math.max(0, duration - (input.duration ?? before.duration ?? 0)) : Math.max(0, (Math.ceil(duration * fps - 1e-8) - 1) / fps);
        const latest = snapEnabled ? Math.floor(limit * fps + 1e-8) / fps : limit;
        const start = input.start === before.start ? input.start : Math.max(0, Math.min(latest, snap(input.start)));
        const next = { ...input, start };
        if (start === before.start && (input.duration ?? before.duration) === before.duration && (input.playbackRate ?? before.playbackRate) === before.playbackRate) return;
        if (editPrevisClipTiming(scene, target, next, duration) === scene) {
            message.warning(target.kind === "lens" ? "目标时间已有光学帧" : "片段超出范围，请先调整时长或起点");
            return;
        }
        onEditScene((current) => editPrevisClipTiming(current, target, next, duration));
        selectClip(target.kind === "lens" ? { ...target, time: start } : target, start);
    };
    const deleteClip = (target: ClipTarget) => {
        if (target.kind === "move") onDeleteCameraMove(target.cameraId, target.moveId);
        else if (target.kind === "path") onDeletePath(target.owner, target.ownerId);
        else onEditScene((current) => editPrevisClipTiming(current, target, null, duration));
        setSelectedClip(null);
    };
    const selectOwner = (objectId: string | null) => {
        onSelectObject(objectId);
        onSelectBone(null);
    };

    const setTimeFromPointer = (event: React.PointerEvent<HTMLDivElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const rawTime = Math.max(0, Math.min(duration, ((event.clientX - rect.left) / Math.max(rect.width, 1)) * duration));
        onPlayheadChange(snapEnabled ? Math.round(rawTime * fps) / fps : rawTime);
    };

    const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
        event.preventDefault();
        const startY = event.clientY;
        const startHeight = rootRef.current?.getBoundingClientRect().height ?? height;
        const move = (moveEvent: PointerEvent) => onHeightChange(startHeight + startY - moveEvent.clientY);
        const stop = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", stop);
            window.removeEventListener("pointercancel", stop);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", stop, { once: true });
        window.addEventListener("pointercancel", stop, { once: true });
    };

    const resizeWithKeyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
        const currentHeight = rootRef.current?.getBoundingClientRect().height ?? height;
        const step = event.shiftKey ? 64 : 16;
        const nextHeight = event.key === "ArrowUp" ? currentHeight + step : event.key === "ArrowDown" ? currentHeight - step : event.key === "Home" ? 180 : event.key === "End" ? 620 : null;
        if (nextHeight === null) return;
        event.preventDefault();
        onHeightChange(nextHeight);
    };

    // 摄影机关键帧只在摄影机行提供删除入口；Camera Cut 是概览轨，保持只读。
    const cameraKeys: TrackKey[] =
        camera?.keyframes
            .filter((key) => !camera.motionPath || !isPrevisPathKeyframe(key, camera.id))
            .map((key) => ({ id: key.id, time: key.time, color: "#78a9ff", label: `${camera.name} 镜头`, easing: key.easing, target: { track: "camera", cameraId: camera.id, keyframeId: key.id } })) || [];

    const selectTrackKey = (key: TrackKey) => {
        if (!key.target) return;
        setSelectedClip(null);
        setSelectedKey(key);
        onPlayheadChange(key.time);
        if (key.target.track === "camera") {
            onSelectObject(null);
            onSelectBone(null);
        } else {
            onSelectObject(key.target.objectId);
            onSelectBone(key.target.track === "object-bone" ? key.target.bone : null);
        }
    };

    const deleteTrackKey = (target: PrevisKeyframeDeleteTarget) => {
        onDeleteKeyframe(target);
        if (selectedKey?.target && previsKeyframeTargetId(selectedKey.target) === previsKeyframeTargetId(target)) setSelectedKey(null);
    };

    if (!visible) {
        return (
            <section className="previs-sequencer shrink-0 border-t" style={{ height: "var(--space-8)", minHeight: 0, background: "var(--previs-sequencer-surface)", borderColor: "var(--previs-sequencer-border)" }}>
                <div className="flex h-full items-center justify-end px-3">
                    <button type="button" className="previs-sequencer-tool" title="显示时间轴" aria-label="显示时间轴" onClick={() => onVisibilityChange(true)}>
                        <ChevronUp className="size-3.5" />
                        <span>显示时间轴</span>
                    </button>
                </div>
            </section>
        );
    }

    return (
        <section ref={rootRef} className="previs-sequencer shrink-0 border-t" style={{ height, minHeight: "var(--previs-sequencer-min-height)", background: "var(--previs-sequencer-surface)", borderColor: "var(--previs-sequencer-border)" }}>
            <div
                className="previs-sequencer-resizer"
                onPointerDown={startResize}
                onKeyDown={resizeWithKeyboard}
                role="separator"
                aria-orientation="horizontal"
                aria-label="调整时间轴高度"
                aria-valuemin={180}
                aria-valuemax={620}
                aria-valuenow={Math.round(rootRef.current?.getBoundingClientRect().height ?? height)}
                tabIndex={0}
            />
            <header className="thin-scrollbar flex h-10 overflow-x-auto whitespace-nowrap [&>*]:shrink-0 shrink-0 items-center gap-2 border-b px-3" style={{ borderColor: "var(--previs-sequencer-border)" }}>
                <button type="button" className="previs-sequencer-transport" onClick={onPlayToggle} aria-label={playing ? "暂停" : "播放"} title={playing ? "暂停" : "播放"}>
                    {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                </button>
                <span className="w-14 text-right text-[var(--fs-caption)] font-medium tabular-nums text-white/75">{formatTime(playhead)}</span>
                <span className="text-[var(--fs-micro)] text-white/35">
                    / {formatTime(duration)} · {fps}fps
                </span>
                <span className="mx-1 h-4 w-px bg-white/10" />
                <select className="previs-sequencer-shot-select" value={shot.id} aria-label="当前镜头" onChange={(event) => onSelectShot(event.target.value)}>
                    {scene.shots.map((item, index) => (
                        <option key={item.id} value={item.id}>
                            {index + 1}. {item.name}
                        </option>
                    ))}
                </select>
                <button type="button" className={`previs-sequencer-tool ${autoKey ? "is-active" : ""}`} onClick={() => onAutoKeyChange(!autoKey)} aria-pressed={autoKey} title="自动关键帧">
                    <KeyRound className="size-3.5" />
                    <span>自动关键帧</span>
                </button>
                <button type="button" className={`previs-sequencer-tool ${snapEnabled ? "is-active" : ""}`} title="吸附到帧" aria-pressed={snapEnabled} onClick={() => setSnapEnabled((value) => !value)}>
                    <Magnet className="size-3.5" />
                    <span>吸附</span>
                </button>
                <button type="button" className="previs-sequencer-tool" title="记录当前关键帧" onClick={onRecordKeyframe}>
                    <KeyRound className="size-3.5" />
                    <span>记录</span>
                </button>
                {activeSelectedKey?.target ? (
                    <>
                        <select
                            className="previs-sequencer-shot-select"
                            value={frame?.timeBezier ? "bezier" : frame?.easing || "linear"}
                            aria-label="关键帧缓动"
                            title="关键帧到下一帧的缓动"
                            onChange={(event) => {
                                if (event.target.value === "bezier") {
                                    editKey({ timeBezier: PREVIS_DEFAULT_TIME_BEZIER });
                                    return;
                                }
                                const easing = event.target.value as PrevisKeyframeEasing;
                                onSetKeyframeEasing(activeSelectedKey.target!, easing);
                                setSelectedKey((current) => (current ? { ...current, easing } : current));
                            }}
                        >
                            <option value="step">保持</option>
                            <option value="linear">线性</option>
                            <option value="smooth">平滑</option>
                            <option value="bezier">贝塞尔</option>
                        </select>
                        {frame && (
                            <TimingPopover label="时间与曲线" key={previsKeyframeTargetId(activeSelectedKey.target)}>
                                <MomentInput label="关键帧时间（秒）" value={frame.time} max={duration} onCommit={(time) => editKey({ time })} />
                                <span>到下一帧的进度曲线</span>
                                {frame.timeBezier ? (
                                    <PrevisTimeCurveEditor value={frame.timeBezier} onChange={(timeBezier) => editKey({ timeBezier })} />
                                ) : (
                                    <button type="button" className="pv-world__chip" onClick={() => editKey({ timeBezier: PREVIS_DEFAULT_TIME_BEZIER })}>
                                        自定义贝塞尔缓动
                                    </button>
                                )}
                            </TimingPopover>
                        )}
                        <button type="button" className="previs-sequencer-icon" title="删除所选关键帧" aria-label="删除所选关键帧" onClick={() => deleteTrackKey(activeSelectedKey.target!)}>
                            <Trash2 className="size-3.5" />
                        </button>
                    </>
                ) : null}
                {timed && timing && (
                    <TimingPopover label={timed.kind === "lens" ? "光学帧时间" : "编辑片段"}>
                        <MomentInput label="开始（秒）" value={timing.start} max={duration} onCommit={(start) => retimeClip(timed, { start })} />
                        {timing.duration !== undefined && (
                            <MomentInput
                                label="时长（秒）"
                                value={timing.duration}
                                min={timed.kind === "motion" ? 0.2 : 0.1}
                                max={timed.kind === "move" ? duration - timing.start : 60}
                                onCommit={(value) => retimeClip(timed, { start: timing.start, duration: value })}
                            />
                        )}
                        {timing.playbackRate !== undefined && <MomentInput label="播放倍速" value={timing.playbackRate} min={0.1} max={4} onCommit={(playbackRate) => retimeClip(timed, { start: timing.start, playbackRate })} />}
                        {timed.kind === "motion" && hasMotionConflict(timed, objects) ? <span className="text-[var(--status-warning)]">同层动作重叠，将优先播放后添加的动作</span> : null}
                    </TimingPopover>
                )}
                {activeSelectedClip && (
                    <button
                        type="button"
                        className="previs-sequencer-tool"
                        title={activeSelectedClip.kind === "model" ? "停止播放并保留源动画" : "删除所选" + clipNames[activeSelectedClip.kind] + "（Delete）"}
                        onClick={() => deleteClip(activeSelectedClip)}
                    >
                        <Trash2 className="size-3.5" />
                        <span>{activeSelectedClip.kind === "model" ? "停止模型动画" : "删除" + clipNames[activeSelectedClip.kind]}</span>
                    </button>
                )}
                <span className="ml-auto flex items-center gap-1">
                    <button type="button" className="previs-sequencer-icon" title="缩小时间轴" aria-label="缩小时间轴" onClick={() => setTimelineScale((value) => Math.max(0.75, value - 0.25))}>
                        <ZoomOut className="size-3.5" />
                    </button>
                    <button type="button" className="previs-sequencer-icon" title="放大时间轴" aria-label="放大时间轴" onClick={() => setTimelineScale((value) => Math.min(2.5, value + 0.25))}>
                        <ZoomIn className="size-3.5" />
                    </button>
                    <button type="button" className={`previs-sequencer-icon ${showDetails ? "is-active" : ""}`} title="显示子轨道" aria-label="显示子轨道" aria-pressed={showDetails} onClick={() => setShowDetails((value) => !value)}>
                        <Rows3 className="size-3.5" />
                    </button>
                    <button type="button" className="previs-sequencer-icon" title="新增镜头" aria-label="新增镜头" onClick={onAddShot}>
                        <Plus className="size-3.5" />
                    </button>
                    <button type="button" className="previs-sequencer-icon" title="隐藏时间轴" aria-label="隐藏时间轴" onClick={() => onVisibilityChange(false)}>
                        <ChevronDown className="size-3.5" />
                    </button>
                </span>
            </header>

            <div className="previs-sequencer-body thin-scrollbar overflow-auto">
                <div className="previs-sequencer-grid" style={{ "--previs-sequencer-duration": duration, "--previs-sequencer-track-scale": timelineScale } as CSSProperties}>
                    <span className="previs-sequencer-global-playhead">
                        <i style={{ left: `${(playhead / duration) * 100}%` }} />
                    </span>
                    <div className="previs-sequencer-label previs-sequencer-ruler-label">轨道</div>
                    <div className="previs-sequencer-ruler" onPointerDown={setTimeFromPointer}>
                        {ticks.map((tick) => (
                            <span key={tick} className="previs-sequencer-tick" style={{ left: `${(tick / duration) * 100}%` }}>
                                {tick}s
                            </span>
                        ))}
                        <span className="previs-sequencer-playhead" style={{ left: `${(playhead / duration) * 100}%` }} />
                    </div>

                    <SequencerRow label="镜头总轨" icon="◈" selected={false} onClick={() => undefined}>
                        <TrackBar duration={duration} color="#7da2ff" label={`${shot.name} · ${formatTime(duration)}`} />
                    </SequencerRow>
                    <SequencerRow label="Camera Cut" icon="▣" selected={false} onClick={() => undefined}>
                        <TrackKeys duration={duration} keys={cameraKeys} />
                    </SequencerRow>
                    {camera ? (
                        <SequencerRow
                            label={camera.name}
                            icon="⌾"
                            selected={!selectedObjectId}
                            onClick={() => {
                                onSelectObject(null);
                                onSelectBone(null);
                            }}
                        >
                            {/* 有路径段时让出这一行，否则两段文字叠在一起，路径段也不好点。 */}
                            {camera.motionPath ? null : <TrackBar duration={duration} color="#78a9ff" label="位置与朝向" />}
                            <TrackKeys duration={duration} keys={cameraKeys} selectedTarget={activeSelectedKey?.target} onSelectKey={selectTrackKey} onDeleteKey={deleteTrackKey} />
                            <PathClip
                                owner={camera}
                                ownerKind="camera"
                                duration={duration}
                                selected={activeSelectedClip}
                                onSelect={(target, time) => {
                                    onSelectObject(null);
                                    onSelectBone(null);
                                    selectClip(target, time);
                                }}
                                onDelete={deleteClip}
                            />
                        </SequencerRow>
                    ) : null}
                    {camera && camera.lensKeys?.length ? (
                        <SequencerRow label="焦距 · 光圈 · 焦点" icon="◎" indent selected={timed?.kind === "lens"} onClick={() => selectOwner(null)}>
                            {camera.lensKeys.map((key) => {
                                const label = key.time.toFixed(2) + " 秒 · " + key.focalLength + "mm · f/" + key.aperture + " · " + key.focusDistance + " 米";
                                const target: PrevisTimedTarget = { kind: "lens", cameraId: camera.id, time: key.time };
                                const selected = timed?.kind === "lens" && timed.time === key.time;
                                return (
                                    <button
                                        type="button"
                                        key={key.time}
                                        className={"previs-sequencer-key is-actionable" + (selected ? " is-selected" : "")}
                                        title={label}
                                        aria-label={"选择光学帧 " + label}
                                        aria-pressed={selected}
                                        style={{ left: (key.time / duration) * 100 + "%", background: "var(--pd-a0)" }}
                                        onClick={() => {
                                            selectOwner(null);
                                            selectClip(target, key.time);
                                        }}
                                        onKeyDown={(e) => {
                                            if (["Delete", "Backspace"].includes(e.key)) {
                                                e.stopPropagation();
                                                e.preventDefault();
                                                deleteClip(target);
                                            }
                                        }}
                                    />
                                );
                            })}
                        </SequencerRow>
                    ) : null}
                    {camera?.moves?.length ? (
                        <SequencerRow
                            label="运镜"
                            icon="➚"
                            indent
                            selected={false}
                            onClick={() => {
                                onSelectObject(null);
                                onSelectBone(null);
                            }}
                        >
                            <TrackClips
                                duration={duration}
                                clips={camera.moves.map((move) => {
                                    const info = resolvePrevisCameraTechnique(move.technique);
                                    const subject = move.subjectId ? scene.objects.find((item) => item.id === move.subjectId)?.name : undefined;
                                    return { id: move.id, start: move.start, duration: move.duration, layer: Boolean(info?.layer), label: `${info?.label ?? move.technique}${subject ? ` · ${subject}` : ""}`, title: describePrevisCameraMove(move, scene) };
                                })}
                                selectedId={activeSelectedClip?.kind === "move" ? activeSelectedClip.moveId : undefined}
                                onSelect={(clip) => {
                                    onSelectObject(null);
                                    onSelectBone(null);
                                    selectClip({ kind: "move", cameraId: camera.id, moveId: clip.id }, clip.start);
                                }}
                                onDelete={(clip) => deleteClip({ kind: "move", cameraId: camera.id, moveId: clip.id })}
                                limitToShot
                                onMove={(clip, start) => {
                                    selectOwner(null);
                                    retimeClip({ kind: "move", cameraId: camera.id, moveId: clip.id }, { start });
                                }}
                            />
                        </SequencerRow>
                    ) : null}
                    {actorObjects.map((object) => {
                        const isExpanded = expanded[object.id] ?? object.id === selectedObjectId;
                        // 骨骼帧 id 在不同轨道间可能重复，React key 用「骨骼-帧」组合；删除目标仍指向原始帧 id。
                        const boneTrackKeys: TrackKey[] =
                            object.boneTracks?.flatMap((track) =>
                                track.keyframes.map((key) => ({
                                    id: `bone-${track.bone}-${key.id}`,
                                    time: key.time,
                                    color: "#f0b36a",
                                    label: `${object.name} ${previsBoneLabel(track.bone)}`,
                                    easing: key.easing,
                                    target: { track: "object-bone" as const, objectId: object.id, bone: track.bone, keyframeId: key.id },
                                })),
                            ) || [];
                        const transformKeys: TrackKey[] = object.keyframes
                            .filter((key) => !object.motionPath || !isPrevisPathKeyframe(key, object.id))
                            .map((key) => ({ id: `transform-${key.id}`, time: key.time, color: "#61d2ad", label: `${object.name} Transform`, easing: key.easing, target: { track: "object-transform" as const, objectId: object.id, keyframeId: key.id } }));
                        return (
                            <div key={object.id} className="contents">
                                <SequencerRow
                                    label={object.name}
                                    icon={isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                                    selected={selectedObjectId === object.id && !selectedBone}
                                    onClick={() => {
                                        onSelectObject(object.id);
                                        onSelectBone(null);
                                        setExpanded((current) => ({ ...current, [object.id]: !isExpanded }));
                                    }}
                                >
                                    {/* 折叠时这是唯一的关键帧入口，必须可删除。 */}
                                    <TrackKeys duration={duration} keys={[...transformKeys, ...boneTrackKeys]} selectedTarget={activeSelectedKey?.target} onSelectKey={selectTrackKey} onDeleteKey={deleteTrackKey} />
                                    <PathClip
                                        owner={object}
                                        ownerKind="object"
                                        duration={duration}
                                        selected={activeSelectedClip}
                                        onSelect={(target, time) => {
                                            onSelectObject(object.id);
                                            onSelectBone(null);
                                            selectClip(target, time);
                                        }}
                                        onDelete={deleteClip}
                                    />
                                </SequencerRow>
                                {isExpanded && showDetails ? (
                                    <>
                                        <ObjectClipTracks object={object} duration={duration} selected={timed} onSelectOwner={selectOwner} onSelect={selectClip} onDelete={deleteClip} onMove={retimeClip} />
                                        <SequencerRow
                                            label="Transform"
                                            icon="◇"
                                            indent
                                            selected={selectedObjectId === object.id && !selectedBone}
                                            onClick={() => {
                                                onSelectObject(object.id);
                                                onSelectBone(null);
                                            }}
                                        >
                                            <TrackKeys duration={duration} keys={transformKeys} selectedTarget={activeSelectedKey?.target} onSelectKey={selectTrackKey} onDeleteKey={deleteTrackKey} />
                                        </SequencerRow>
                                        {object.boneTracks?.map((track) => {
                                            const keys: TrackKey[] = track.keyframes.map((key) => ({
                                                id: key.id,
                                                time: key.time,
                                                color: "#f0b36a",
                                                label: `${object.name} ${previsBoneLabel(track.bone)}`,
                                                easing: key.easing,
                                                target: { track: "object-bone", objectId: object.id, bone: track.bone, keyframeId: key.id },
                                            }));
                                            return (
                                                <SequencerRow
                                                    key={track.bone}
                                                    label={previsBoneLabel(track.bone)}
                                                    icon="◌"
                                                    indent
                                                    selected={selectedObjectId === object.id && selectedBone === track.bone}
                                                    onClick={() => {
                                                        onSelectObject(object.id);
                                                        onSelectBone(track.bone);
                                                    }}
                                                >
                                                    <TrackKeys duration={duration} keys={keys} selectedTarget={activeSelectedKey?.target} onSelectKey={selectTrackKey} onDeleteKey={deleteTrackKey} />
                                                </SequencerRow>
                                            );
                                        })}
                                    </>
                                ) : null}
                            </div>
                        );
                    })}
                    {otherObjects.map((object) => {
                        const keys: TrackKey[] = object.keyframes
                            .filter((key) => !object.motionPath || !isPrevisPathKeyframe(key, object.id))
                            .map((key) => ({ id: key.id, time: key.time, color: "#b8c0ca", label: `${object.name} Transform`, easing: key.easing, target: { track: "object-transform", objectId: object.id, keyframeId: key.id } }));
                        return (
                            <div className="contents" key={object.id}>
                                <SequencerRow
                                    label={object.name}
                                    icon="□"
                                    selected={selectedObjectId === object.id}
                                    onClick={() => {
                                        onSelectObject(object.id);
                                        onSelectBone(null);
                                    }}
                                >
                                    <TrackKeys duration={duration} keys={keys} selectedTarget={activeSelectedKey?.target} onSelectKey={selectTrackKey} onDeleteKey={deleteTrackKey} />
                                    <PathClip
                                        owner={object}
                                        ownerKind="object"
                                        duration={duration}
                                        selected={activeSelectedClip}
                                        onSelect={(target, time) => {
                                            onSelectObject(object.id);
                                            onSelectBone(null);
                                            selectClip(target, time);
                                        }}
                                        onDelete={deleteClip}
                                    />
                                </SequencerRow>
                                {showDetails && object.activeMotionClipId && <ObjectClipTracks object={object} duration={duration} selected={timed} onSelectOwner={selectOwner} onSelect={selectClip} onDelete={deleteClip} onMove={retimeClip} />}
                            </div>
                        );
                    })}
                </div>
            </div>
        </section>
    );
}

/**
 * 轨道行。标签按钮是选择控件，点完必须释放焦点：
 *「点选轨道 -> 按 Delete」与场景列表同源，焦点留在按钮上会让守卫吃掉 Delete。
 * 注意 children 里的 TrackKeys 不走这条规则 —— 关键帧按钮自己拥有那些键。
 */
function SequencerRow({ label, icon, selected, indent, children, onClick }: { label: string; icon: ReactNode; selected: boolean; indent?: boolean; children: ReactNode; onClick: () => void }) {
    return (
        <div className={`previs-sequencer-row ${selected ? "is-selected" : ""}`}>
            <button
                type="button"
                className={`previs-sequencer-label ${indent ? "is-indent" : ""}`}
                onClick={(event) => {
                    onClick();
                    releasePrevisFocusAfterPointer(event);
                }}
            >
                <span className="previs-sequencer-row-icon">{icon}</span>
                <span className="min-w-0 truncate">{label}</span>
            </button>
            <div className="previs-sequencer-track">{children}</div>
        </div>
    );
}

/**
 * 关键帧渲染为真实 button：可 Tab 聚焦、可 Enter/Space/Delete 触发、也可点击。
 * 之前是惰性 span，关键帧一旦记录就无法删除。
 *
 * 只有同时具备 onDeleteKey 和 key.target 才可交互；
 * 概览轨（Camera Cut）保持只读 span，避免同一帧出现两个语义相同的删除入口。
 */
function TrackKeys({
    duration,
    keys,
    selectedTarget,
    onSelectKey,
    onDeleteKey,
}: {
    duration: number;
    keys: TrackKey[];
    selectedTarget?: PrevisKeyframeDeleteTarget;
    onSelectKey?: (key: TrackKey) => void;
    onDeleteKey?: (target: PrevisKeyframeDeleteTarget) => void;
}) {
    return (
        <div className="previs-sequencer-track-content">
            {keys.map((key) => {
                const target = onDeleteKey && key.target;
                if (!target) {
                    return <span key={key.id} className="previs-sequencer-key" style={{ left: `${(key.time / duration) * 100}%`, background: key.color || "#d7dee8" }} title={`${key.time.toFixed(2)}s`} />;
                }
                return (
                    <button
                        key={key.id}
                        type="button"
                        className={`previs-sequencer-key is-actionable z-[1] ${selectedTarget && previsKeyframeTargetId(selectedTarget) === previsKeyframeTargetId(target) ? "is-selected" : ""}`}
                        style={{ left: `${(key.time / duration) * 100}%`, background: key.color || "#d7dee8" }}
                        aria-label={`选择 ${key.label ?? "关键帧"} ${key.time.toFixed(2)}s 的关键帧`}
                        aria-pressed={Boolean(selectedTarget && previsKeyframeTargetId(selectedTarget) === previsKeyframeTargetId(target))}
                        title={`${key.time.toFixed(2)}s · 点击定位，按 Delete 删除`}
                        onClick={(event) => {
                            event.stopPropagation();
                            onSelectKey?.(key);
                        }}
                        onKeyDown={(event) => {
                            if (!["Enter", " ", "Delete", "Backspace"].includes(event.key)) return;
                            event.preventDefault();
                            event.stopPropagation();
                            if (event.key === "Delete" || event.key === "Backspace") onDeleteKey(target);
                            else onSelectKey?.(key);
                        }}
                    />
                );
            })}
        </div>
    );
}

function previsKeyframeTargetExists(target: PrevisKeyframeDeleteTarget, camera: PrevisCamera | null, objects: PrevisObject[]) {
    if (target.track === "camera") return camera?.id === target.cameraId && camera.keyframes.some((keyframe) => keyframe.id === target.keyframeId);
    const object = objects.find((item) => item.id === target.objectId);
    if (!object) return false;
    if (target.track === "object-transform") return object.keyframes.some((keyframe) => keyframe.id === target.keyframeId);
    return object.boneTracks?.some((track) => track.bone === target.bone && track.keyframes.some((keyframe) => keyframe.id === target.keyframeId)) ?? false;
}

function previsKeyframeTargetId(target: PrevisKeyframeDeleteTarget) {
    if (target.track === "camera") return `camera:${target.cameraId}:${target.keyframeId}`;
    if (target.track === "object-transform") return `object:${target.objectId}:transform:${target.keyframeId}`;
    return `object:${target.objectId}:bone:${target.bone}:${target.keyframeId}`;
}

function previsClipTargetExists(target: ClipTarget, camera: PrevisCamera | null, objects: PrevisObject[]) {
    if (target.kind !== "path") return Boolean(readPrevisClipTiming(target, camera, objects));
    if (target.owner === "camera") return camera?.id === target.ownerId && Boolean(camera.motionPath);
    return objects.some((object) => object.id === target.ownerId && object.motionPath);
}

/** 路径展开的关键帧收成一段：从出发到结束，点击选中并定位到出发时间，按 Delete 删除；逐点调整在属性面板。 */
function PathClip({
    owner,
    ownerKind,
    duration,
    selected,
    onSelect,
    onDelete,
}: {
    owner: { id: string; keyframes: PrevisCamera["keyframes"]; motionPath?: PrevisCamera["motionPath"] };
    ownerKind: "object" | "camera";
    duration: number;
    selected: ClipTarget | null;
    onSelect: (target: ClipTarget, time: number) => void;
    onDelete: (target: ClipTarget) => void;
}) {
    const range = useMemo(() => {
        if (!owner.motionPath) return null;
        try {
            const { start, end } = planPrevisMotionPath(owner.motionPath, duration);
            return { start, end };
        } catch {
            const frames = owner.keyframes.filter((key) => isPrevisPathKeyframe(key, owner.id) && !key.id.endsWith("-path-hold"));
            if (frames.length < 2) return null;
            return { start: Math.min(...frames.map((key) => key.time)), end: Math.max(...frames.map((key) => key.time)) };
        }
    }, [owner.motionPath, owner.id, owner.keyframes, duration]);
    if (!owner.motionPath || !range) return null;
    const { start, end } = range;
    const label = `路径 ${start.toFixed(1)}–${end.toFixed(1)}s · ${owner.motionPath.points.length} 点`;
    const target: ClipTarget = { kind: "path", owner: ownerKind, ownerId: owner.id };
    const isSelected = selected?.kind === "path" && selected.owner === ownerKind && selected.ownerId === owner.id;
    return (
        <TrackClips
            duration={duration}
            clips={[{ id: `${owner.id}-path`, start, duration: Math.max(0.05, end - start), layer: false, label, title: `${label}（在属性面板调速率、运动规律与高度）` }]}
            selectedId={isSelected ? `${owner.id}-path` : undefined}
            onSelect={() => onSelect(target, start)}
            onDelete={() => onDelete(target)}
        />
    );
}

type SequencerClip = { id: string; start: number; duration: number; layer: boolean; label: string; title: string };

/**
 * 运镜段与路径段：主运镜占满行高，手持 / 震动等叠加层画成底部细条。
 * 点击选中并把播放头移到段开始；选中后按 Delete / Backspace 或点顶栏「删除」移除这一段。
 * 与关键帧按钮相同：自己拥有这些按键，不释放焦点。
 */
function TrackClips({
    duration,
    clips,
    selectedId,
    onSelect,
    onDelete,
    onMove,
    name = "运镜",
    limitToShot = false,
}: {
    duration: number;
    clips: SequencerClip[];
    selectedId?: string;
    onSelect: (clip: SequencerClip) => void;
    onDelete: (clip: SequencerClip) => void;
    onMove?: (clip: SequencerClip, start: number) => void;
    name?: string;
    limitToShot?: boolean;
}) {
    const [drag, setDrag] = useState<{ id: string; pointerId: number; x: number; start: number; width: number } | null>(null);
    const moved = useRef(false);
    return (
        <div className="previs-sequencer-track-content">
            {clips.map((clip) => {
                const color = clip.layer ? "#f0b36a" : "#78a9ff";
                const start = drag?.id === clip.id ? drag.start : clip.start;
                const width = Math.max(0, Math.min(clip.duration, duration - start));
                const selected = clip.id === selectedId;
                return (
                    <button
                        key={clip.id}
                        type="button"
                        className={`previs-sequencer-clip previs-sequencer-clip--move ${clip.layer ? "is-layer" : ""} ${selected ? "is-selected" : ""}`}
                        style={{
                            left: (start / duration) * 100 + "%",
                            width: (width / duration) * 100 + "%",
                            minWidth: "var(--space-1)",
                            background: color + (selected ? "66" : "33"),
                            borderColor: selected ? color : color + "88",
                            color,
                            touchAction: onMove ? "pan-y" : undefined,
                            cursor: onMove ? (drag?.id === clip.id ? "grabbing" : "grab") : undefined,
                        }}
                        title={clip.title + " · 点击定位" + (onMove ? "，左右拖动改时" : "") + "，按 Delete 移除"}
                        aria-label={"选择" + name + " " + clip.title}
                        aria-pressed={selected}
                        onPointerDown={(event) => {
                            moved.current = false;
                            if (!onMove || !event.isPrimary || event.button !== 0) return;
                            const width = event.currentTarget.parentElement?.getBoundingClientRect().width;
                            if (!width) return;
                            event.currentTarget.setPointerCapture(event.pointerId);
                            setDrag({ id: clip.id, pointerId: event.pointerId, x: event.clientX, start: clip.start, width });
                        }}
                        onPointerMove={(event) => {
                            if (!drag || drag.id !== clip.id || drag.pointerId !== event.pointerId) return;
                            const delta = event.clientX - drag.x;
                            if (!moved.current && Math.abs(delta) < 4) return;
                            moved.current = true;
                            const max = limitToShot ? duration - clip.duration : duration - 0.01;
                            setDrag({ ...drag, start: Math.max(0, Math.min(max, clip.start + (delta / drag.width) * duration)) });
                        }}
                        onPointerUp={(event) => {
                            if (drag?.pointerId !== event.pointerId || drag.id !== clip.id) return;
                            if (moved.current) onMove?.(clip, drag.start);
                            setDrag(null);
                        }}
                        onPointerCancel={() => setDrag(null)}
                        onLostPointerCapture={() => setDrag(null)}
                        onClick={(event) => {
                            event.stopPropagation();
                            if (!moved.current || event.detail === 0) onSelect(clip);
                            moved.current = false;
                        }}
                        onKeyDown={(event) => {
                            if (event.key !== "Delete" && event.key !== "Backspace") return;
                            event.preventDefault();
                            event.stopPropagation();
                            onDelete(clip);
                        }}
                    >
                        <span className="truncate">{drag?.id === clip.id && moved.current ? formatTime(start) : clip.label}</span>
                    </button>
                );
            })}
        </div>
    );
}

function TrackBar({ duration, color, label, start = 0, clipDuration }: { duration: number; color: string; label: string; start?: number; clipDuration?: number }) {
    return (
        <div className="previs-sequencer-track-content">
            <span className="previs-sequencer-clip" style={{ left: `${(start / duration) * 100}%`, width: `${((clipDuration ?? duration) / duration) * 100}%`, background: `${color}33`, borderColor: `${color}88`, color }}>
                <span className="truncate">{label}</span>
            </span>
        </div>
    );
}

function formatTime(time: number) {
    return `${time.toFixed(2)}s`;
}

function TimingPopover({ label, children }: { label: string; children: ReactNode }) {
    return (
        <Popover
            placement="top"
            trigger="click"
            destroyOnHidden
            getPopupContainer={(node) => node.closest<HTMLElement>("[data-canvas-previs-workbench]") ?? node.ownerDocument.body}
            content={
                <div className="grid w-72 max-w-[85vw] gap-2 text-[var(--fs-caption)]" data-canvas-no-zoom data-canvas-wheel-scroll>
                    {children}
                </div>
            }
        >
            <button type="button" className="previs-sequencer-tool" aria-label={label}>
                {label}
            </button>
        </Popover>
    );
}

function MomentInput({ label, value, min = 0, max, onCommit }: { label: string; value: number; min?: number; max: number; onCommit: (next: number) => void }) {
    const display = Number(value.toFixed(4));
    return (
        <label className="flex items-center justify-between gap-2">
            {label}
            <input
                key={value}
                type="number"
                className="w-28 rounded-[var(--r-sm)] border border-[var(--pd-b1)] px-2 py-1 tabular-nums"
                min={min}
                max={max}
                step="any"
                defaultValue={display}
                onBlur={(event) => {
                    const input = event.currentTarget;
                    const next = input.valueAsNumber;
                    input.value = String(display);
                    if (Number.isFinite(next) && next !== display) onCommit(Math.min(max, Math.max(min, next)));
                }}
                onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Escape") event.currentTarget.value = String(display);
                    event.currentTarget.blur();
                }}
            />
        </label>
    );
}

function readKeyframe(target: PrevisKeyframeDeleteTarget, camera: PrevisCamera | null, objects: PrevisObject[]) {
    if (target.track === "camera") return camera?.keyframes.find((item) => item.id === target.keyframeId);
    const owner = objects.find((item) => item.id === target.objectId);
    const keys = target.track === "object-bone" ? owner?.boneTracks?.find((t) => t.bone === target.bone)?.keyframes : owner?.keyframes;
    return keys?.find((item) => item.id === target.keyframeId);
}

function hasMotionConflict(target: Extract<PrevisTimedTarget, { kind: "motion" }>, objects: PrevisObject[]) {
    const motions = objects.find((item) => item.id === target.objectId)?.motions;
    const current = motions?.find((item) => item.id === target.motionId);
    return motions && current && previsMotionsOverlap(motions, current, current.id);
}

function ObjectClipTracks({
    object,
    duration,
    selected,
    onSelectOwner,
    onSelect,
    onDelete,
    onMove,
}: {
    object: PrevisObject;
    duration: number;
    selected: PrevisTimedTarget | null;
    onSelectOwner: (objectId: string) => void;
    onSelect: (target: PrevisTimedTarget, time: number) => void;
    onDelete: (target: PrevisTimedTarget) => void;
    onMove: (target: PrevisTimedTarget, timing: PrevisClipTiming) => void;
}) {
    const model = object.motionClips?.find((item) => item.id === object.activeMotionClipId);
    const motionSelected = selected?.kind === "motion" && selected.objectId === object.id ? selected.motionId : undefined;
    const modelSelected = selected?.kind === "model" && selected.objectId === object.id ? selected.clipId : undefined;
    const select = () => onSelectOwner(object.id);
    const track = (label: string, clips: SequencerClip[], selectedId: string | undefined, target: (clip: SequencerClip) => PrevisTimedTarget) => (
        <SequencerRow label={label} icon="▶" indent selected={clips.some((clip) => clip.id === selectedId)} onClick={select}>
            <TrackClips
                duration={duration}
                name={label}
                clips={clips}
                selectedId={selectedId}
                onSelect={(clip) => {
                    select();
                    onSelect(target(clip), clip.start);
                }}
                onDelete={(clip) => onDelete(target(clip))}
                onMove={(clip, start) => {
                    select();
                    onMove(target(clip), { start });
                }}
            />
        </SequencerRow>
    );
    const full: SequencerClip[] = [],
        upper: SequencerClip[] = [];
    for (const item of object.motions ?? []) {
        const label = previsMotionLabel(item.motion);
        const clips = PREVIS_MOTIONS[item.motion]?.layer === "upper" ? upper : full;
        clips.push({ id: item.id, start: item.start, duration: item.duration, layer: false, label, title: label + " · " + formatTime(item.start) + " 起 · " + formatTime(item.duration) });
    }
    const motionTarget = (clip: SequencerClip): PrevisTimedTarget => ({ kind: "motion", objectId: object.id, motionId: clip.id });
    return (
        <>
            {full.length > 0 && track("全身动作", full, motionSelected, motionTarget)}
            {upper.length > 0 && track("上身动作", upper, motionSelected, motionTarget)}
            {model &&
                (model.frozenTime != null ? (
                    <SequencerRow label="动画定格" icon="▶" indent selected={false} onClick={select}>
                        <TrackBar duration={duration} color="#61d2ad" label={model.name + " · " + formatTime(model.frozenTime)} />
                    </SequencerRow>
                ) : (
                    track(
                        "模型动画",
                        [
                            {
                                id: model.id,
                                start: model.start,
                                duration: model.loop ? duration : model.duration / Math.max(model.playbackRate, 0.1),
                                layer: false,
                                label: model.name + (model.loop ? " · 循环" : ""),
                                title: model.name + " · " + model.playbackRate + "× · " + formatTime(model.start) + " 起",
                            },
                        ],
                        modelSelected,
                        (clip) => ({ kind: "model", objectId: object.id, clipId: clip.id }),
                    )
                ))}
        </>
    );
}
