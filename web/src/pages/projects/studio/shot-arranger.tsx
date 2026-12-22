import { useEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { App, Button, InputNumber, Select } from "antd";
import { ArrowDown, ArrowUp, Check, Film, GripVertical, Redo2, Scissors, Undo2, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { remapDubClips } from "@/lib/drama/episode-cut";
import { arrangedVoiceIds, remapVoiceDraft } from "@/lib/drama/voice-room";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { groupShots, initialArrangement, mergeShots, moveSection, moveShots, splitShot, suggestShotCut, type ArrangementDraft, type ShotCut } from "@/lib/drama/shot-arrange";
import { arrangeDramaShots, type DramaArrangement } from "@/services/api/drama-arrange";
import type { DramaCast, DramaEpisodeDetail, DramaSegment, DramaShot } from "@/services/api/drama";
import { secondsLabel } from "./segment-parts";
import { StoryboardThumbnail, useStoryboardThumbnailVisibility, type ObserveStoryboardCard } from "./storyboard-thumbnail";
import "./shot-arranger.css";

type Props = { projectId: string; detail: DramaEpisodeDetail; cast: DramaCast[]; shotId?: string; onClose: () => void; onApplied: () => void };
type Drag = { section: number } | { ids: string[] };

function StripThumb({ source, observe }: { source: DramaSegment; observe: ObserveStoryboardCard }) {
    const holder = useRef<HTMLSpanElement>(null);
    const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
    useEffect(() => {
        if (holder.current) return observe(holder.current, setVisible);
    }, [observe]);
    const resource = source.videoResourceId || source.request.firstFrameResourceId || source.request.references.find((item) => item.resourceId)?.resourceId;
    return (
        <span className="arrange-thumb" ref={holder}>
            {resource ? <StoryboardThumbnail resourceId={resource} alt="" visible={visible} /> : <Film size={19} />}
        </span>
    );
}

function CutEditor({ shot, onSplit }: { shot: DramaShot; onSplit: (cut: ShotCut) => void }) {
    const [cut, setCut] = useState(() => suggestShotCut(shot, Math.round(shot.durationMs / 2), true));
    if (shot.durationMs < 2000) return <p>此镜不足 2 秒。每个镜头至少需要 1 秒。</p>;
    const at = (value: number) => setCut(suggestShotCut(shot, Math.round(value)));
    const field = (label: string, text: string, key: "dialogueAt" | "actionAt") => {
        if (!text) return null;
        const chars = Array.from(text);
        const place = (point: number) => {
            const offset = Array.from(text.slice(0, point)).length;
            const next = key === "dialogueAt" || !shot.dialogue ? suggestShotCut(shot, Math.round((shot.durationMs * offset) / chars.length)) : cut;
            setCut({ ...next, [key]: offset });
        };
        return (
            <label className="arrange-field">
                {label}
                <textarea aria-label={label + "切点"} readOnly rows={3} value={text} onSelect={(event) => place(event.currentTarget.selectionEnd)} />
                <span className="arrange-part">
                    <b>前</b>
                    {chars.slice(0, cut[key]).join("") || "—"}
                </span>
                <span className="arrange-part">
                    <b>后</b>
                    {chars.slice(cut[key]).join("") || "—"}
                </span>
            </label>
        );
    };
    return (
        <>
            <div className="arrange-line">
                <strong>拆镜位置</strong>
                <InputNumber size="small" aria-label="切点秒数" min={1} max={(shot.durationMs - 1000) / 1000} step={0.1} precision={3} value={cut.atMs / 1000} onChange={(n) => n != null && at(n * 1000)} /> 秒
            </div>
            <input type="range" aria-label="镜内时间点" min={1000} max={shot.durationMs - 1000} step={1} value={cut.atMs} onChange={(e) => at(e.target.valueAsNumber)} />
            <div className="arrange-line">
                <span>前 {secondsLabel(cut.atMs)}</span>
                <span>后 {secondsLabel(shot.durationMs - cut.atMs)}</span>
                <Button size="small" onClick={() => setCut(suggestShotCut(shot, cut.atMs, true))}>
                    按完整语句建议
                </Button>
            </div>
            {(shot.dialogue || shot.action) && <p>点击文字放置切点，选中文字时从选区末尾拆分。可单独微调动作切点。</p>}
            {field("台词", shot.dialogue, "dialogueAt")}
            {field("动作", shot.action, "actionAt")}
            <Button icon={<Scissors size={14} />} block onClick={() => onSplit(cut)}>
                拆成两镜
            </Button>
            <p>保留原文出处、素材与总时长，两镜仍属同一段。</p>
        </>
    );
}

function Review({ result, original }: { result: DramaArrangement; original: DramaEpisodeDetail }) {
    const affected = result.segments.filter((s) => s.changed || s.tailChanged);
    return (
        <section className="arrange-review" aria-label="编排影响预览">
            <h3>确认本次编排</h3>
            <p>
                第 {original.episode.number} 集 · {original.shots.length} 镜 → {result.shotCount} 镜 · {original.segments.length} 段 → {result.segments.length} 段
            </p>
            <p>
                {affected.filter((item) => item.changed).length} 段镜头有变，{affected.filter((item) => item.hasVideo).length} 段原视频标为待重做。未影响的视频与版本继续使用。
            </p>
            {result.retired > 0 && <p>{result.retired} 个原段将不再单独保留。合段沿用首段的模型与手选参考。</p>}
            {result.warnings.map((warning, i) => (
                <p className="arrange-warning" key={i}>
                    {warning}
                </p>
            ))}
            {affected.map((item) => (
                <div className="arrange-impact" key={item.index}>
                    <strong>
                        第 {item.index + 1} 段 · {secondsLabel(item.durationMs)} / {item.maxSeconds}s
                    </strong>
                    <span>
                        参考图 {item.references} 张 · 可附 {item.capacity} 张
                    </span>
                    <span>{[item.changed && "镜头有变", item.tailChanged && "上一段尾帧续接有变", item.manual && "保留手写稿", item.hasVideo && "旧视频可对照"].filter(Boolean).join(" · ")}</span>
                </div>
            ))}
            <p>保存前自动留存原稿，不会发起模型生成。</p>
        </section>
    );
}

export function ShotArranger({ projectId, detail, cast, shotId, onClose, onApplied }: Props) {
    const { message, modal } = App.useApp();
    const [original] = useState(detail);
    const [session] = useState(() => captureUserSession(true));
    const [draft, setDraft] = useState(() => initialArrangement(detail));
    const [undo, setUndo] = useState<ArrangementDraft[]>([]);
    const [redo, setRedo] = useState<ArrangementDraft[]>([]);
    const [selected, setSelected] = useState<string[]>(() => (shotId && draft.shots.has(shotId) ? [shotId] : detail.shots.slice(0, 1).map((s) => s.id)));
    const [preview, setPreview] = useState<DramaArrangement>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const drag = useRef<Drag | null>(null);
    const [indicator, setIndicator] = useState("");
    const rail = useRef<HTMLDivElement>(null);
    const { attachGrid, observeCard } = useStoryboardThumbnailVisibility(rail);
    const bySource = new Map(original.segments.map((s) => [s.id, s]));
    const order = draft.segments.flatMap((group) => group.shotIds);
    const ids = order.filter((key) => selected.includes(key));
    const first = ids[0];
    const shot = draft.shots.get(first);
    const contiguous = ids.length > 0 && order.indexOf(ids.at(-1)!) - order.indexOf(first) + 1 === ids.length;
    const stale = original.episode.revision !== detail.episode.revision || original.episode.id !== detail.episode.id;
    const frozen = !!preview || busy;
    const dirty =
        draft.edits.length > 0 ||
        draft.segments.length !== original.segments.length ||
        draft.segments.some((group, i) => {
            const source = original.segments[i];
            return group.sourceId !== source.id || group.shotIds.length !== source.shotIds.length || group.shotIds.some((key, j) => key !== source.shotIds[j]);
        });

    function revise(next: ArrangementDraft, selection = ids) {
        if (frozen || next === draft || (draft.edits === next.edits && JSON.stringify(draft.segments) === JSON.stringify(next.segments))) return;
        setUndo([...undo.slice(-79), draft]);
        setRedo([]);
        setSelected(selection);
        setDraft(next);
        setError("");
    }
    function travel(back: boolean) {
        const target = (back ? undo : redo).at(-1);
        if (!target || frozen) return;
        setUndo(back ? undo.slice(0, -1) : [...undo, draft]);
        setRedo(back ? [...redo, draft] : redo.slice(0, -1));
        setDraft(target);
        setSelected(ids.some((id) => target.shots.has(id)) ? ids.filter((id) => target.shots.has(id)) : target.segments[0].shotIds.slice(0, 1));
        setError("");
    }
    function close() {
        if (busy) return;
        if (!dirty) return onClose();
        modal.confirm({ title: "放弃本次未保存的编排？", content: "当前生效的分镜不会改变。", okText: "放弃修改", cancelText: "继续编排", onOk: onClose });
    }
    async function updateVoices(shotIds: string[]) {
        const mapping = arrangedVoiceIds(original, draft, shotIds, cast);
        const key = JSON.stringify([session.scope, projectId, original.episode.id]);
        const [{ readVoices, saveVoices }, { readCutDraft, writeCutDraft }] = await Promise.all([import("@/services/drama-voice"), import("@/services/drama-cut-media")]);
        assertCurrentUserSession(session);
        const [voices, cut] = await Promise.all([readVoices(key), readCutDraft(key)]);
        assertCurrentUserSession(session);
        const next = remapVoiceDraft(voices, mapping);
        const clips = cut?.clips && remapDubClips(cut.clips, mapping);
        await Promise.all([next !== voices && saveVoices(key, next), cut?.clips && clips && clips !== cut.clips && writeCutDraft(key, { ...cut, clips })]);
        if (Object.keys(next.lines).some((id) => id.startsWith("review:")) || clips?.some((clip) => clip.dubs?.some((dub) => dub.lineId.startsWith("review:")))) message.warning("有旧录音未能匹配到完整台词，请到配音间核对。已采用的音轨仍保留在剪辑中。");
    }
    async function submit() {
        setBusy(true);
        setError("");
        try {
            const { revision, edits, segments } = draft;
            assertCurrentUserSession(session);
            const result = await arrangeDramaShots(projectId, original.episode.id, { revision, edits, segments, confirmation: preview?.confirmation });
            if (result.applied) {
                if (edits.length) {
                    try {
                        await updateVoices(result.shotIds ?? []);
                    } catch (error) {
                        message.warning("分镜已保存，本机配音未能完整同步。请在配音间核对录音和剪辑音轨。" + (error instanceof Error ? error.message : ""));
                    }
                }
                message.success("编排已保存，原稿已留在分镜历史中");
                onApplied();
            } else setPreview(result);
        } catch (err) {
            setPreview(undefined);
            setError(err instanceof Error ? err.message : "编排未保存，请重试");
        } finally {
            setBusy(false);
        }
    }
    function pick(event: MouseEvent, id: string) {
        if (event.shiftKey && selected.length) {
            const a = order.indexOf(selected[0]),
                b = order.indexOf(id);
            setSelected(order.slice(Math.min(a, b), Math.max(a, b) + 1));
        } else if (event.ctrlKey || event.metaKey) toggle(id);
        else setSelected([id]);
    }
    function toggle(id: string) {
        setSelected(selected.includes(id) ? selected.filter((key) => key !== id) : [...selected, id]);
    }
    function start(event: DragEvent, payload: Drag) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", "分镜编排");
        drag.current = payload;
        if ("ids" in payload) setSelected(payload.ids);
    }
    function drop(event: DragEvent, section: number, position: number, final: boolean) {
        const source = drag.current;
        if (!source || frozen) return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const target = position + Number(event.clientX > rect.left + rect.width / 2 && position < draft.segments[section].shotIds.length);
        if (!final) {
            setIndicator("section" in source ? "row" + section : section + "-" + target);
            return;
        }
        drag.current = null;
        setIndicator("");
        if ("section" in source) revise(moveSection(draft, source.section, section));
        else revise(moveShots(draft, source.ids, section, target), source.ids);
    }
    function nudge(direction: number) {
        const key = order[order.indexOf(direction < 0 ? first : ids.at(-1)!) + direction];
        const group = draft.segments.findIndex((s) => s.shotIds.includes(key));
        if (group >= 0) revise(moveShots(draft, ids, group, draft.segments[group].shotIds.indexOf(key) + Number(direction > 0)));
    }
    return (
        <AppModal
            open
            flush
            centered
            closable={false}
            footer={null}
            rootClassName="drama-root"
            width="min(1500px, 97vw)"
            onCancel={close}
            afterOpenChange={(open) => {
                if (open && shotId) rail.current?.querySelector<HTMLElement>('.arrange-frame[data-active="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            }}
        >
            <section className="shot-arranger" aria-label="分镜编排台">
                <header className="arrange-line">
                    <Film size={20} />
                    <strong>分镜编排</strong>
                    <span>
                        第 {original.episode.number} 集 · {draft.segments.length} 段 · {order.length} 镜 · {secondsLabel(original.shots.reduce((n, item) => n + item.durationMs, 0))}
                    </span>
                    <Button size="small" disabled={frozen || !undo.length} icon={<Undo2 size={14} />} onClick={() => travel(true)}>
                        撤销
                    </Button>
                    <Button size="small" disabled={frozen || !redo.length} icon={<Redo2 size={14} />} onClick={() => travel(false)}>
                        重做
                    </Button>
                    <Button type="text" aria-label="关闭编排台" icon={<X size={18} />} disabled={busy} onClick={close} />
                </header>
                <div className="arrange-tools arrange-line">
                    <strong>已选 {ids.length} 镜</strong>
                    <Button size="small" disabled={frozen || !contiguous || order[0] === first} onClick={() => nudge(-1)}>
                        前移
                    </Button>
                    <Button size="small" disabled={frozen || !contiguous || order.at(-1) === ids.at(-1)} onClick={() => nudge(1)}>
                        后移
                    </Button>
                    <Button
                        size="small"
                        disabled={frozen || !contiguous || ids.length < 2}
                        onClick={() => {
                            const next = mergeShots(draft, ids);
                            if (next === draft) return setError("两镜的说话人不同，请合为一段以保留各自的配音");
                            revise(next, [first]);
                        }}
                    >
                        合为一镜
                    </Button>
                    <Button size="small" disabled={frozen || !contiguous} onClick={() => revise(groupShots(draft, ids))}>
                        {ids.length === 1 ? "独立成段" : "合为一段"}
                    </Button>
                    <Button size="small" disabled={frozen || !contiguous || ids.length < 2} onClick={() => revise(groupShots(draft, ids, true))}>
                        每镜一段
                    </Button>
                    <Select
                        size="small"
                        aria-label="移动到段尾"
                        placeholder="移动到段尾"
                        value={null}
                        disabled={frozen || !ids.length}
                        options={draft.segments.map((_, i) => ({ value: i, label: "第 " + (i + 1) + " 段末尾" }))}
                        onChange={(i: number) => revise(moveShots(draft, ids, i, draft.segments[i].shotIds.length), ids)}
                    />
                </div>
                <div className="arrange-body">
                    <div
                        className="arrange-roll thin-scrollbar"
                        ref={attachGrid}
                        onDragEnd={() => {
                            drag.current = null;
                            setIndicator("");
                        }}
                    >
                        {draft.segments.map((group, i) => {
                            const source = bySource.get(group.sourceId)!;
                            const duration = group.shotIds.reduce((time, id) => time + draft.shots.get(id)!.durationMs, 0);
                            return (
                                <section className="arrange-lane" key={group.shotIds[0]} data-target={indicator === "row" + i} onDragOver={(e) => drop(e, i, group.shotIds.length, false)} onDrop={(e) => drop(e, i, group.shotIds.length, true)}>
                                    <div className="arrange-leader" draggable={!frozen} onDragStart={(event) => start(event, { section: i })}>
                                        <button type="button" disabled={frozen} onClick={() => setSelected(group.shotIds)} title="选择整段或拖动段号调整顺序">
                                            <GripVertical size={15} />第 {i + 1} 段
                                        </button>
                                        <span data-over={!!source.request.maxVideoSeconds && duration > source.request.maxVideoSeconds * 1000}>
                                            {secondsLabel(duration)}
                                            {source.request.maxVideoSeconds ? " / " + source.request.maxVideoSeconds + "s" : ""}
                                        </span>
                                        <span>
                                            {source.custom ? "手写稿 · " : ""}
                                            {source.referenceMode === "custom" ? "手选参考" : "自动参考"}
                                        </span>
                                        <div>
                                            <Button size="small" type="text" aria-label={"上移第 " + (i + 1) + " 段"} icon={<ArrowUp size={14} />} disabled={frozen || !i} onClick={() => revise(moveSection(draft, i, i - 1))} />
                                            <Button
                                                size="small"
                                                type="text"
                                                aria-label={"下移第 " + (i + 1) + " 段"}
                                                icon={<ArrowDown size={14} />}
                                                disabled={frozen || i === draft.segments.length - 1}
                                                onClick={() => revise(moveSection(draft, i, i + 1))}
                                            />
                                        </div>
                                    </div>
                                    <div className="arrange-strip thin-scrollbar">
                                        {group.shotIds.map((id, j) => {
                                            const item = draft.shots.get(id)!;
                                            const n = order.indexOf(id) + 1;
                                            const active = ids.includes(id);
                                            return (
                                                <div
                                                    className="arrange-frame"
                                                    key={id}
                                                    data-active={active}
                                                    data-insert={indicator === i + "-" + j ? "before" : j === group.shotIds.length - 1 && indicator === i + "-" + (j + 1) ? "after" : undefined}
                                                    draggable={!frozen}
                                                    onDragStart={(e) => start(e, { ids: active ? ids : [id] })}
                                                    onDragOver={(e) => drop(e, i, j, false)}
                                                    onDrop={(e) => drop(e, i, j, true)}
                                                >
                                                    <button type="button" disabled={frozen} aria-pressed={active} aria-label={"第 " + n + " 镜"} onClick={(e) => pick(e, id)}>
                                                        <StripThumb source={original.segments[item.segmentIndex] || source} observe={observeCard} />
                                                        <span className="arrange-caption">
                                                            <b>{String(n).padStart(2, "0")}</b>
                                                            <span>{item.scene || item.speaker || "镜头"}</span>
                                                            {secondsLabel(item.durationMs)}
                                                        </span>
                                                        <span className="arrange-excerpt">{item.dialogue || item.action || item.sourceQuote || "空镜头"}</span>
                                                    </button>
                                                    <input aria-label={"多选第 " + n + " 镜"} type="checkbox" disabled={frozen} checked={active} onChange={() => toggle(id)} />
                                                </div>
                                            );
                                        })}
                                    </div>
                                </section>
                            );
                        })}
                    </div>
                    <aside className="arrange-inspector thin-scrollbar" key={preview?.confirmation || first}>
                        {preview ? (
                            <Review result={preview} original={original} />
                        ) : ids.length === 1 && shot ? (
                            <>
                                <h3>
                                    镜 {order.indexOf(first) + 1} · {shot.scene || shot.speaker || "镜头"}
                                </h3>
                                <p>
                                    原第 {shot.segmentIndex + 1} 段 {shot.sourceNumber && " · 原镜号 " + shot.sourceNumber}
                                </p>
                                <CutEditor key={JSON.stringify([shot.id, shot.durationMs, shot.action, shot.dialogue])} shot={shot} onSplit={(cut) => revise(splitShot(draft, first, cut), [first, "split-" + draft.edits.length])} />
                            </>
                        ) : (
                            <>
                                <h3>{ids.length ? "多镜编排" : "选择镜头"}</h3>
                                <p>勾选镜头或按住 Shift 连选。拖动已选镜头可跨段调整，拖动段号可整段移动。</p>
                                {ids.length > 0 && !contiguous && <p className="arrange-warning">合镜和分段需要连续选择。</p>}
                                {ids.map((id) => (
                                    <p className="arrange-part" key={id}>
                                        <b>{order.indexOf(id) + 1}</b>
                                        {draft.shots.get(id)?.dialogue || draft.shots.get(id)?.action || "空镜头"}
                                    </p>
                                ))}
                            </>
                        )}
                    </aside>
                </div>
                <footer className="arrange-line">
                    {stale || error ? (
                        <span className="arrange-warning" role="alert">
                            {stale ? "本集已更新，请重新打开编排台。" : error}
                        </span>
                    ) : (
                        <span>{preview ? "确认后保存并保留原稿，受影响段需手动核对。" : "拖动镜头或段号调整顺序 · Shift 连选 · 缩略图来自原段"}</span>
                    )}
                    {preview && (
                        <Button disabled={busy} onClick={() => setPreview(undefined)}>
                            继续调整
                        </Button>
                    )}
                    <Button type="primary" loading={busy} disabled={stale || !dirty} icon={preview ? <Check size={15} /> : undefined} onClick={submit}>
                        {preview ? "确认保存编排" : "预览影响"}
                    </Button>
                </footer>
            </section>
        </AppModal>
    );
}
