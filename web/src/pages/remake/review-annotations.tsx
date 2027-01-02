import { useRef, type KeyboardEvent, type PointerEvent } from "react";
import { Button, Checkbox, Input, Select } from "antd";
import { Check, MessageSquarePlus, Pencil, RotateCcw, Scan } from "lucide-react";
import { formatVideoFrameTime } from "@/lib/canvas/canvas-video-frame";
import type { ReviewAnnotation, ReviewBox } from "@/lib/remake/results";

const limit = (n: number, max = 1) => Math.min(max, Math.max(0, n));
const centered: ReviewBox = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };

// 覆盖层跟随实际视频画幅，按成片归一化坐标存储，缩放或改变窗口大小后仍能定位。
export function AnnotationRegion({ box, onChange }: { box?: ReviewBox; onChange?: (value?: ReviewBox) => void }) {
    const anchor = useRef<{ id: number; x: number; y: number; before?: ReviewBox } | undefined>(undefined);
    function point(e: PointerEvent<HTMLDivElement>) {
        const bounds = e.currentTarget.getBoundingClientRect();
        return { x: limit((e.clientX - bounds.left) / bounds.width), y: limit((e.clientY - bounds.top) / bounds.height) };
    }
    function drag(e: PointerEvent<HTMLDivElement>, finish = false) {
        const from = anchor.current;
        if (!onChange || !from || from.id !== e.pointerId) return;
        const to = point(e);
        const width = Math.abs(from.x - to.x);
        const height = Math.abs(from.y - to.y);
        if (finish) anchor.current = undefined;
        onChange(width && height ? { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width, height } : from.before);
    }
    function move(e: KeyboardEvent<HTMLDivElement>) {
        if (!onChange) return;
        const dx = e.key === "ArrowRight" ? 0.02 : e.key === "ArrowLeft" ? -0.02 : 0;
        const dy = e.key === "ArrowDown" ? 0.02 : e.key === "ArrowUp" ? -0.02 : 0;
        if (!dx && !dy && !["Enter", " ", "Escape"].includes(e.key)) return;
        e.preventDefault();
        const b = box ?? centered;
        if (e.key === "Escape") onChange();
        else if (e.shiftKey) onChange({ ...b, width: limit(Math.max(0.01, b.width + dx), 1 - b.x), height: limit(Math.max(0.01, b.height + dy), 1 - b.y) });
        else onChange({ ...b, x: limit(b.x + dx, 1 - b.width), y: limit(b.y + dy, 1 - b.height) });
    }
    return (
        <div
            className="rm-annotation-region"
            data-editable={!!onChange}
            tabIndex={onChange ? 0 : undefined}
            role={onChange ? "group" : undefined}
            aria-label={onChange ? "批注范围，回车创建，方向键移动，按住 Shift 缩放，Esc 清除" : undefined}
            onPointerDown={(e) => {
                if (!onChange || !e.isPrimary || e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                anchor.current = { id: e.pointerId, ...point(e), before: box };
            }}
            onPointerMove={(e) => drag(e)}
            onPointerUp={(e) => drag(e, true)}
            onLostPointerCapture={() => {
                if (anchor.current) onChange?.(anchor.current.before);
                anchor.current = undefined;
            }}
            onKeyDown={move}
        >
            {box && <i style={{ left: box.x * 100 + "%", top: box.y * 100 + "%", width: box.width * 100 + "%", height: box.height * 100 + "%" }} />}
        </div>
    );
}

type Props = {
    marks: ReviewAnnotation[];
    selected: ReadonlySet<string>;
    onSelect: (ids: Set<string>) => void;
    onChange: (marks: ReviewAnnotation[]) => void;
    disabled?: boolean;
    ready: boolean;
    focused?: string;
    options: string[];
    draft?: ReviewAnnotation;
    onDraft: (draft?: ReviewAnnotation) => void;
    onBegin: () => void;
    onLocate: (mark: ReviewAnnotation) => void;
};

export function ReviewAnnotations({ marks, selected, onSelect, onChange, disabled, ready, focused, options, draft, onDraft, onBegin, onLocate }: Props) {
    function select(id: string, checked: boolean) {
        const next = new Set(selected);
        if (checked) next.add(id);
        else next.delete(id);
        onSelect(next);
    }
    function store(mark: ReviewAnnotation) {
        const next = marks.filter((a) => a.id !== mark.id);
        next.push({ ...mark, note: mark.note.trim() });
        onChange(next.sort((a, b) => a.timeMs - b.timeMs));
        if (mark.resolved) select(mark.id, false);
        onDraft();
    }
    return (
        <section className="rm-annotations" aria-label="视频时间点批注">
            {draft ? (
                <>
                    <div className="rm-result-line">
                        <strong>{formatVideoFrameTime(draft.timeMs)}</strong>
                        <span>可在本轮画面上拖动框选，或用方向键移动、Shift 加方向键缩放。</span>
                        {draft.box && (
                            <Button size="small" onClick={() => onDraft({ ...draft, box: undefined })}>
                                清除框选
                            </Button>
                        )}
                    </div>
                    <div className="rm-result-line">
                        <Select
                            size="small"
                            aria-label="批注类型"
                            className="rm-annotation-type"
                            value={draft.concern}
                            onChange={(concern) => onDraft({ ...draft, concern })}
                            options={[{ value: "", label: "自定义问题" }, ...options.map((label) => ({ value: label, label }))]}
                        />
                        <Input aria-label="画面问题" size="small" placeholder="说明要调整的细节" maxLength={500} value={draft.note} onChange={(e) => onDraft({ ...draft, note: e.target.value })} />
                        <Button size="small" disabled={disabled || (!draft.concern && !draft.note.trim())} onClick={() => store(draft)}>
                            保存批注
                        </Button>
                        <Button size="small" type="text" onClick={() => onDraft()}>
                            取消
                        </Button>
                    </div>
                </>
            ) : (
                <div className="rm-result-line">
                    <Button size="small" icon={<MessageSquarePlus size={14} />} disabled={disabled || !ready} onClick={onBegin}>
                        添加当前画面问题
                    </Button>
                    {marks.some((a) => !a.resolved) && <span>勾选要带入返修的问题</span>}
                </div>
            )}
            {!!marks.length && (
                <ol className="rm-annotation-list thin-scrollbar">
                    {marks.map((mark) => (
                        <li key={mark.id} data-active={mark.id === focused} data-resolved={mark.resolved}>
                            <Checkbox aria-label={`返修 ${formatVideoFrameTime(mark.timeMs)} 的问题`} checked={!mark.resolved && selected.has(mark.id)} disabled={disabled || !!draft || mark.resolved} onChange={(e) => select(mark.id, e.target.checked)} />
                            <button type="button" className="rm-annotation-jump" aria-pressed={mark.id === focused} disabled={!ready || !!draft} onClick={() => onLocate(mark)}>
                                <time>{formatVideoFrameTime(mark.timeMs)}</time>
                                {mark.box && <Scan size={14} aria-label="有框选" />}
                                <span>{[mark.concern, mark.note].filter(Boolean).join(" · ")}</span>
                            </button>
                            <small>{mark.resolved ? "已处理" : "待返修"}</small>
                            <Button
                                type="text"
                                size="small"
                                disabled={disabled || !ready || !!draft}
                                icon={<Pencil size={13} />}
                                aria-label="编辑批注"
                                title="编辑批注"
                                onClick={() => {
                                    onLocate(mark);
                                    onDraft({ ...mark });
                                }}
                            />
                            <Button
                                size="small"
                                type="text"
                                disabled={disabled || !!draft}
                                title={mark.resolved ? "重新打开" : "标记为已处理"}
                                aria-label={mark.resolved ? "重新打开" : "标记为已处理"}
                                icon={mark.resolved ? <RotateCcw size={14} /> : <Check size={14} />}
                                onClick={() => store({ ...mark, resolved: !mark.resolved })}
                            />
                        </li>
                    ))}
                </ol>
            )}
        </section>
    );
}
