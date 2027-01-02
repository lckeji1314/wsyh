// 复刻分析结果与方案共用同一套预览控件，明暗状态跟随工作台色板及控件选中态。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { App, Button, Image, Input, InputNumber, Popconfirm, Popover } from "antd";
import { ArrowLeft, ArrowRight, Copy, ImageIcon, Merge, Pencil, Play, Plus, RotateCcw, Scissors, Trash2 } from "lucide-react";

import { IconButton, ToolButton } from "@/components/ui/base/buttons";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { useCopyText } from "@/hooks/use-copy-text";
import { formatVideoFrameTime as timecode } from "@/lib/canvas/canvas-video-frame";
import { createClientUUID } from "@/lib/client-id";
import { bindShotFrames, canMergeShots, hasSourceRange, mergeShots, nearestFrame, sourceCutAt, sourceFrames, splitShot, targetDuration, targetOffsetAt, type FrameRole } from "@/lib/remake/shot-edit";
import { imageFields, shotFields } from "@/lib/remake/shot-reanalysis";
import type { RemakeDraft, RemakePlan, RemakeShot } from "@/lib/remake/types";
import { extractRemakeFrames, type RemakeFrameRequest, type RemakeFrameResult, type RemakeMediaFrame, type RemakeMediaShot } from "@/services/api/remake-media";
import { resourceFileUrl, resourceStorageKey, resolveResourceVariantUrl } from "@/services/api/resources";
import { ShotReanalysis } from "./shot-reanalysis";
import "./plan-editor.css";

type EditorProps = {
    draft: RemakeDraft;
    onChange: (plan: RemakePlan) => void;
    disabled: boolean;
    onGenerateShot: (id: string) => void;
};
type View = "facts" | "edit";
type PlayerRef = RefObject<HTMLVideoElement | null>;

const planFields = { style: "视觉风格", continuity: "人物与动作连续性", hook: "开场与结构", copy: "整体文案" };
type FrameAction = FrameRole | "split" | "step";

function useFrameRead(draft: RemakeDraft, shot: RemakeShot | undefined, enabled: boolean) {
    const { message } = App.useApp();
    const [pending, setPending] = useState<FrameAction>();
    const active = useRef<AbortController | null>(null);
    // 切到别的镜头、还原原稿或修改任意字段后，旧回调都不能写回旧方案。
    useLayoutEffect(() => {
        setPending(undefined);
        return () => {
            active.current?.abort();
            active.current = null;
        };
    }, [draft, shot, enabled]);

    const resourceId = draft.source.kind === "video" && shot && hasSourceRange(shot) ? draft.source.resourceId : undefined;
    async function read(action: FrameAction, options: Pick<RemakeFrameRequest, "cutMs" | "step" | "previewOnly">, apply: (result: RemakeFrameResult) => void) {
        if (!resourceId || !shot || !enabled || active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setPending(action);
        try {
            const result = await extractRemakeFrames({ resourceId, startMs: shot.startMs, endMs: shot.endMs, ...options }, controller.signal);
            if (!controller.signal.aborted) apply(result);
        } catch (error) {
            if (!controller.signal.aborted) message.error(error instanceof Error ? error.message : "提帧失败，请重试");
        } finally {
            if (active.current === controller) {
                active.current = null;
                setPending(undefined);
            }
        }
    }
    return { resourceId, pending, read, cancel: () => active.current?.abort() };
}

function TextField({ label, value, edit, disabled }: { label: string; value?: string; edit?: (value: string) => void; disabled?: boolean }) {
    const copy = useCopyText();
    if (!edit && !value) return null;
    return (
        <div className="rm-plan-field">
            <div className="rm-plan-row">
                <strong>{label}</strong>
                {value && <IconButton size="xs" icon={Copy} title={"复制" + label} aria-label={"复制" + label} onClick={() => void copy(value, label + "已复制")} />}
            </div>
            {edit ? <Input.TextArea aria-label={label} value={value || ""} disabled={disabled} autoSize={{ minRows: 2, maxRows: 8 }} onChange={(event) => edit(event.target.value)} /> : <p>{value}</p>}
        </div>
    );
}

function Timeline({ plan, index, select }: { plan: RemakePlan; index: number; select: (index: number) => void }) {
    const rail = useRef<HTMLDivElement>(null);
    const activeId = plan.shots[index]?.id;
    useEffect(() => {
        const strip = rail.current;
        const tile = strip?.children[index];
        if (!strip || !tile) return;
        // 仅横向移动胶片带，避免切镜时整个页面跳动。
        const view = strip.getBoundingClientRect();
        const item = tile.getBoundingClientRect();
        if (item.left < view.left || item.right > view.right) strip.scrollLeft += item.left - view.left - (view.width - item.width) / 2;
    }, [index, activeId]);
    const video = plan.kind === "video";
    const noun = video ? "镜头" : plan.kind === "text" ? "段落" : "画面";
    return (
        <nav className="rm-plan-timeline" aria-label={noun + "列表"}>
            <IconButton icon={ArrowLeft} aria-label={"上一个" + noun} disabled={!index} onClick={() => select(index - 1)} />
            <div className="rm-plan-rail" ref={rail}>
                {plan.shots.map((shot, i) => {
                    const cover = shot.middleResourceId || shot.firstResourceId || shot.lastResourceId;
                    return (
                        <button type="button" key={shot.id} aria-pressed={index === i} data-active={index === i} onClick={() => select(i)} title={shot.title}>
                            {cover ? <img loading="lazy" alt="" src={resourceFileUrl(cover)} /> : <span className="rm-plan-counter">{String(i + 1).padStart(2, "0")}</span>}
                            <span>
                                <strong>{shot.title || noun + " " + (i + 1)}</strong>
                                <small>
                                    {video && hasSourceRange(shot) ? timecode(shot.startMs) : noun + " " + (i + 1)}
                                    {video && " · " + targetDuration(shot) / 1000 + "s"}
                                </small>
                            </span>
                        </button>
                    );
                })}
            </div>
            <IconButton icon={ArrowRight} aria-label={"下一个" + noun} disabled={index >= plan.shots.length - 1} onClick={() => select(index + 1)} />
        </nav>
    );
}

function SourcePreview({ draft, shot, frames, player, pending, onRefresh }: { draft: RemakeDraft; shot?: RemakeShot; frames: RemakeMediaFrame[]; player: PlayerRef; pending?: FrameAction; onRefresh?: (role: FrameRole) => void }) {
    const { source } = draft;
    const { message } = App.useApp();
    const [failed, setFailed] = useState(false);
    const resourceId = source.resourceId;
    const ranged = !!shot && hasSourceRange(shot);
    const start = ranged ? shot.startMs / 1000 : 0;
    const end = ranged ? shot.endMs / 1000 : Infinity;
    useEffect(() => {
        if (!player.current) return;
        player.current.pause();
        player.current.currentTime = start;
    }, [player, resourceId, start, shot?.id]);

    if (source.kind === "text")
        return source.text ? (
            <div className="rm-plan-original">
                <TextField label="参考原文" value={source.text} />
            </div>
        ) : null;
    if (!resourceId) return null;
    if (source.kind === "image")
        return (
            <div className="rm-plan-still">
                <Image src={resourceFileUrl(resourceId)} alt={source.name || "参考图片"} />
            </div>
        );
    if (shot && !ranged)
        return (
            <div className="rm-plan-designed">
                <ImageIcon aria-hidden size={24} />
                新增镜头 · 无原片区间
            </div>
        );

    const seek = (ms: number) => {
        if (!player.current) return;
        player.current.pause();
        player.current.currentTime = ms / 1000;
    };
    return (
        <div className="rm-plan-source">
            {failed ? (
                <p role="status">当前浏览器无法播放原片，可查看下方采样帧。</p>
            ) : (
                <video
                    aria-label="参考原片"
                    ref={player}
                    src={resolveResourceVariantUrl(resourceStorageKey(resourceId), "playback")}
                    preload="metadata"
                    controls
                    playsInline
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
                    onError={() => setFailed(true)}
                />
            )}
            {shot && (
                <>
                    <div className="rm-plan-row">
                        <span className="rm-plan-time">
                            {timecode(shot.startMs)} – {timecode(shot.endMs)}
                        </span>
                        <ToolButton
                            size="sm"
                            label="回看本镜"
                            icon={<Play />}
                            disabled={failed}
                            onClick={() => {
                                seek(shot.startMs);
                                void player.current?.play().catch(() => message.warning("无法自动播放，请使用原片播放按钮"));
                            }}
                        />
                    </div>
                    <div className="rm-plan-stills">
                        {(
                            [
                                ["first", "首帧", shot.firstResourceId, shot.startMs],
                                ["middle", "中间采样", shot.middleResourceId, (shot.startMs + shot.endMs) / 2],
                                ["last", "尾帧", shot.lastResourceId, shot.endMs],
                            ] as const
                        ).map(([role, label, id, at]) => {
                            const frame =
                                id &&
                                nearestFrame(
                                    frames.filter((f) => f.resourceId === id),
                                    shot.startMs,
                                    shot.endMs,
                                    at,
                                );
                            return (
                                <div key={label}>
                                    {id ? <Image src={resourceFileUrl(id)} alt={label + "预览"} /> : <div className="rm-plan-missing">未抽取</div>}
                                    {frame && !failed ? (
                                        <button type="button" className="rm-plan-frame-position" onClick={() => seek(frame.timeMs)} title={"定位到 " + timecode(frame.timeMs)}>
                                            {label}
                                            <span>{timecode(frame.timeMs)}</span>
                                        </button>
                                    ) : (
                                        <span>{label}</span>
                                    )}
                                    {onRefresh && (
                                        <Button size="small" type="text" loading={pending === role} disabled={!!pending} aria-label={"重新提取" + label} onClick={() => onRefresh(role)}>
                                            {id ? "重提" : "补取"}
                                        </Button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </>
            )}
        </div>
    );
}

function SplitControl({
    shot,
    frames,
    player,
    disabled,
    onSplit,
    request,
    evidence,
}: {
    shot: RemakeShot;
    frames: RemakeMediaFrame[];
    player: PlayerRef;
    disabled: boolean;
    onSplit: (shots: RemakeShot[]) => void;
    request: ReturnType<typeof useFrameRead>;
    evidence?: RemakeDraft["evidence"];
}) {
    const duration = targetDuration(shot);
    const [offset, setOffset] = useState<number | null>(null);
    const [exactCut, setExactCut] = useState<number>();
    const [open, setOpen] = useState(false);
    const { message } = App.useApp();
    const busy = !!request.pending;
    const cut = offset && offset < duration ? (exactCut ?? sourceCutAt(shot, offset)) : undefined;
    const position = (ms?: number) => {
        const at = ms == null ? null : targetOffsetAt(shot, ms);
        if (at == null) return false;
        setOffset(at);
        setExactCut(ms);
        return true;
    };
    function move(step: -1 | 1) {
        if (cut == null) return;
        void request.read("step", { cutMs: cut, step, previewOnly: true }, ({ cutMs }) => {
            if (!position(cutMs) || cutMs == null) {
                message.info("切点两侧都要保留画面");
                return;
            }
            if (player.current) {
                player.current.pause();
                player.current.currentTime = cutMs / 1000;
            }
        });
    }
    function finish(samples?: RemakeMediaShot[]) {
        const pair = splitShot(shot, offset ?? 0, frames, samples);
        if (!pair) {
            message.error("请把切点放在镜头中间");
            return;
        }
        setOpen(false);
        onSplit(pair);
    }
    function confirm() {
        if (!request.resourceId || cut == null) return finish();
        const source = evidence?.resourceId === request.resourceId ? evidence.shots : [];
        const left = source.find((sample) => sample.startMs === shot.startMs && sample.endMs === cut);
        const right = source.find((sample) => sample.startMs === cut && sample.endMs === shot.endMs);
        if (left && right) return finish([left, right]);
        void request.read("split", { cutMs: cut }, ({ shots }) => finish(shots));
    }
    return (
        <Popover
            open={open && !disabled}
            trigger="click"
            onOpenChange={(visible) => {
                if (visible) {
                    player.current?.pause();
                    if (!position(player.current ? Math.round(player.current.currentTime * 1000) : undefined)) {
                        setOffset(Math.round(duration / 2));
                        setExactCut(undefined);
                    }
                } else if (request.pending === "split" || request.pending === "step") request.cancel();
                setOpen(visible);
            }}
            title="拆为两个镜头"
            content={
                <div className="rm-plan-cut">
                    <div className="rm-plan-row">
                        <span>前一镜时长</span>
                        <InputNumber
                            aria-label="前一镜时长（秒）"
                            precision={3}
                            min={0.001}
                            max={(duration - 1) / 1000}
                            step={0.1}
                            value={offset === null ? null : offset / 1000}
                            disabled={busy}
                            onChange={(value) => {
                                setOffset(value === null ? null : Math.round(value * 1000));
                                setExactCut(undefined);
                            }}
                            suffix="秒"
                        />
                    </div>
                    {request.resourceId && (
                        <>
                            <div className="rm-plan-row">
                                <Button size="small" disabled={busy || !cut} onClick={() => move(-1)}>
                                    前一帧
                                </Button>
                                <span className="rm-plan-time" role="status">
                                    {request.pending === "step" ? "定位中…" : cut ? timecode(cut) : "选择切点"}
                                </span>
                                <Button size="small" disabled={busy || !cut} onClick={() => move(1)}>
                                    后一帧
                                </Button>
                            </div>
                            <span className="rm-plan-tip">切点按原片实际帧对齐，拆分后自动补齐两镜首、中、尾帧。</span>
                        </>
                    )}
                    <span>两镜沿用原提示词，台词暂留在前一镜。请按画面重新分配。</span>
                    <div className="rm-plan-row">
                        {hasSourceRange(shot) && (
                            <Button
                                size="small"
                                disabled={busy}
                                onClick={() => {
                                    if (!position(player.current ? Math.round(player.current.currentTime * 1000) : undefined)) message.info("请先将原片暂停在镜头内");
                                }}
                            >
                                按播放位置
                            </Button>
                        )}
                        <Button type="primary" size="small" loading={request.pending === "split"} disabled={disabled || busy || !offset || offset >= duration} onClick={confirm}>
                            {request.pending === "split" ? "正在补帧" : "确认拆分"}
                        </Button>
                    </div>
                </div>
            }
        >
            <Button size="small" icon={<Scissors size={14} />} disabled={disabled || (busy && !open) || duration < 2 || shot.endMs - shot.startMs === 1}>
                拆分
            </Button>
        </Popover>
    );
}

function DetailFields({ fields, values, disabled, edit }: { fields: Record<string, string>; values: RemakePlan | RemakeShot; disabled: boolean; edit?: (key: string, value: string) => void }) {
    const rows = Object.entries(fields)
        .map(([key, label]) => ({ key, label, value: values[key as keyof typeof values] as string | undefined }))
        .filter((row) => edit || row.value);
    if (!rows.length) return null;
    return (
        <details className="rm-plan-detail">
            <summary>
                {"shots" in values ? "风格与文案" : "详细拆解"} · {rows.length} 项
            </summary>
            <div className="rm-plan-fields">
                {rows.map(({ key, label, value }) => (
                    <TextField key={key} label={label} value={value} disabled={disabled} edit={edit ? (text) => edit(key, text) : undefined} />
                ))}
            </div>
        </details>
    );
}

export function PlanEditor({ draft, onChange, disabled, onGenerateShot }: EditorProps) {
    const { original } = draft;
    const [selection, setSelection] = useState<{ plan: RemakePlan; view: View }>();
    const [shotId, setShotId] = useState("");
    const changed = useMemo(() => original !== draft.plan && JSON.stringify(original) !== JSON.stringify(draft.plan), [original, draft.plan]);
    const view = selection?.plan === draft.plan ? selection.view : changed ? "edit" : "facts";
    const editing = view === "edit";
    const plan = editing ? draft.plan : original;
    const video = plan.kind === "video";
    const { shots } = plan;
    const index = Math.max(
        0,
        shots.findIndex((s) => s.id === shotId),
    );
    const shot = shots[index];
    const next = shots[index + 1];
    const player = useRef<HTMLVideoElement>(null);
    const frames = useMemo(() => sourceFrames(draft.evidence, shots), [draft.evidence, shots]);
    const request = useFrameRead(draft, shot, editing && !disabled);
    const canMerge = shot && canMergeShots(shot, next);
    const showPreview = draft.source.kind === "text" ? !!draft.source.text : !!draft.source.resourceId;

    function switchView(target: View) {
        const dest = target === "edit" ? draft.plan : original;
        const counterpart = shots.length && (dest.shots.find((item) => item.id === shot.id) || (hasSourceRange(shot) && dest.shots.find((item) => item.startMs < shot.endMs && item.endMs > shot.startMs)) || dest.shots[index]);
        setShotId(counterpart ? counterpart.id : "");
        setSelection({ plan: draft.plan, view: target });
    }
    function change(updated: RemakePlan) {
        if (disabled || !editing) return;
        setSelection({ plan: updated, view: "edit" });
        onChange(updated);
    }
    function updateShot(update: Partial<RemakeShot>) {
        change({ ...plan, shots: shots.map((s, i) => (i === index ? { ...s, ...update } : s)) });
    }
    function refreshFrame(role: FrameRole) {
        const originalSample = draft.evidence?.shots.find((sample) => sample.startMs === shot.startMs && sample.endMs === shot.endMs);
        void request.read(role, {}, ({ shots: [sample] }) => updateShot(bindShotFrames(shot, sample, role, originalSample)));
    }
    function replace(at: number, count: number, items: RemakeShot[]) {
        if (disabled || !editing) return;
        const updated = [...shots];
        updated.splice(at, count, ...items);
        setShotId((updated[at] ?? updated[at - 1])?.id ?? "");
        change({ ...plan, shots: updated });
    }
    function addShot() {
        const item = { id: createClientUUID(), title: "新增镜头", prompt: "", startMs: 0, endMs: 0, durationMs: 3000 };
        replace(shot ? index + 1 : 0, 0, [item]);
    }
    const overall = (
        <div className="rm-plan-overall">
            <TextField label={plan.kind === "text" ? "文案提示词" : "全局提示词"} value={plan.prompt} edit={editing ? (prompt) => change({ ...plan, prompt }) : undefined} disabled={disabled} />
            <TextField label="全局待核实" value={plan.uncertainty} />
            <DetailFields
                values={plan}
                fields={editing && plan.kind === "text" ? { style: "表达风格", hook: planFields.hook, copy: planFields.copy } : planFields}
                disabled={disabled}
                edit={editing ? (key, text) => change({ ...plan, [key]: text }) : undefined}
            />
        </div>
    );

    return (
        <section aria-label="拆解与改编" className="rm-plan">
            <div className="rm-plan-bar">
                <div className="rm-plan-bar-left">
                    <SegmentedControl<View>
                        size="sm"
                        ariaLabel="查看分析或编辑"
                        options={[
                            { value: "facts", label: "原始拆解" },
                            { value: "edit", label: "编辑分镜", icon: <Pencil size={13} /> },
                        ]}
                        value={view}
                        onChange={switchView}
                    />
                    {(shots.length > 0 || (video && editing)) && (
                        <span className="rm-plan-stat">
                            {video ? "分镜" : plan.kind === "image" ? "画面" : "段落"} {shots.length}
                            {video && " · 共 " + shots.reduce((sum, item) => sum + targetDuration(item), 0) / 1000 + " 秒"}
                        </span>
                    )}
                </div>
                <div className="rm-plan-bar-right">
                    {video && editing && <ToolButton size="sm" icon={<Plus />} label="新增镜头" disabled={disabled} onClick={addShot} />}
                    {editing ? (
                        <Popconfirm
                            title="还原分析稿？"
                            description="将覆盖本次编辑的分镜、时长和文案，保留其他创作设置。"
                            okText="还原"
                            cancelText="取消"
                            disabled={disabled || !changed}
                            onConfirm={() => {
                                if (!disabled) {
                                    setShotId("");
                                    change(original);
                                }
                            }}
                        >
                            <Button disabled={disabled || !changed} icon={<RotateCcw size={14} />} size="small">
                                还原原稿
                            </Button>
                        </Popconfirm>
                    ) : (
                        <span className="rm-plan-tip">{changed ? "已保留编辑稿" : "可复制提示词，或切到编辑分镜微调"}</span>
                    )}
                </div>
            </div>
            {shots.length > 1 && <Timeline plan={plan} index={index} select={(i) => setShotId(shots[i].id)} />}
            <div className="rm-plan-stage">
                {(editing || plan.summary) && (
                    <div className="rm-plan-summary-band">{editing ? <TextField label="方案摘要" value={plan.summary} edit={(summary) => change({ ...plan, summary })} disabled={disabled} /> : <p className="rm-plan-summary">{plan.summary}</p>}</div>
                )}
                <div className="rm-plan-layout" data-preview={showPreview}>
                    {showPreview && (
                        <SourcePreview
                            key={draft.source.resourceId || draft.source.name}
                            draft={draft}
                            shot={shot}
                            frames={frames}
                            player={player}
                            pending={request.pending}
                            onRefresh={editing && !disabled && request.resourceId ? refreshFrame : undefined}
                        />
                    )}
                    {shot ? (
                        <div className="rm-plan-inspector">
                            <div className="rm-plan-row">
                                {editing ? (
                                    <Input className="rm-plan-title" aria-label="当前标题" placeholder="输入标题" value={shot.title} onChange={(event) => updateShot({ title: event.target.value })} disabled={disabled} />
                                ) : (
                                    <h3>{shot.title || "第 " + (index + 1) + " 项"}</h3>
                                )}
                                {video &&
                                    (editing ? (
                                        <label className="rm-plan-duration">
                                            目标时长{" "}
                                            <InputNumber
                                                aria-label="目标时长（秒）"
                                                precision={3}
                                                min={0.001}
                                                step={0.5}
                                                suffix="秒"
                                                value={targetDuration(shot) / 1000}
                                                disabled={disabled}
                                                onChange={(value) => {
                                                    if (value != null && value > 0) updateShot({ durationMs: Math.round(value * 1000) });
                                                }}
                                            />
                                        </label>
                                    ) : (
                                        <span className="rm-plan-time">{targetDuration(shot) / 1000} 秒</span>
                                    ))}
                            </div>
                            {editing && video && (
                                <div className="rm-plan-commands">
                                    <SplitControl key={shot.id} shot={shot} frames={frames} player={player} disabled={disabled} onSplit={(pair) => replace(index, 1, pair)} request={request} evidence={draft.evidence} />
                                    <Button
                                        size="small"
                                        icon={<Merge size={14} />}
                                        title={next && !canMerge ? "只可合并原片区间相接的镜头，或两个新增镜头" : undefined}
                                        disabled={disabled || !canMerge}
                                        onClick={() => {
                                            const merged = mergeShots(shot, next, frames);
                                            if (merged) replace(index, 2, [merged]);
                                        }}
                                    >
                                        合并下一镜
                                    </Button>
                                    <Popconfirm title={"移除第 " + (index + 1) + " 镜？"} description="只从编辑稿移除，原片和分析结果会保留。" okText="移除" cancelText="取消" disabled={disabled} onConfirm={() => replace(index, 1, [])}>
                                        <IconButton icon={Trash2} size="sm" title="移除当前镜头" aria-label="移除当前镜头" disabled={disabled} />
                                    </Popconfirm>
                                </div>
                            )}
                            {!editing && <TextField label="观察事实" value={shot.facts} />}
                            <TextField label={video ? "镜头提示词" : "提示词"} value={shot.prompt} disabled={disabled} edit={editing ? (prompt) => updateShot({ prompt }) : undefined} />
                            <TextField label="待核实" value={shot.uncertainty} />
                            <DetailFields
                                values={shot}
                                fields={!editing || video ? shotFields : plan.kind === "text" ? { copy: "分段文案", rhythm: "节奏" } : imageFields}
                                disabled={disabled}
                                edit={editing ? (key, text) => updateShot({ [key]: text }) : undefined}
                            />
                            {editing && plan.kind !== "text" && (
                                <div className="rm-plan-commands">
                                    <Button disabled={disabled || !!request.pending || !shot.prompt.trim()} onClick={() => onGenerateShot(shot.id)}>
                                        {video ? "试做这一镜" : "试做这一张"}
                                    </Button>
                                    {video && <ShotReanalysis draft={draft} shot={shot} disabled={disabled || !!request.pending} onChange={change} />}
                                </div>
                            )}
                        </div>
                    ) : (
                        overall
                    )}
                </div>
                {!!shot && overall}
            </div>
        </section>
    );
}
