import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, Select } from "antd";
import { ArrowLeft } from "lucide-react";

import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Callout } from "@/components/ui/product/callout";
import "./novel-candidate-comparison.css";

export interface NovelComparisonEntry {
    id: string;
    label: string;
    metadata?: ReactNode;
    sources?: ReactNode;
    notice?: ReactNode;
    dirty?: boolean;
    fields: { key: string; label: string; content: string; covered?: boolean }[];
    onEdit?: () => void;
    editLabel?: string;
}

interface NovelCandidateComparisonProps {
    entries: NovelComparisonEntry[];
    selection: [string, string];
    onSelect: (side: 0 | 1, id: string) => void;
    onClose: () => void;
    notice?: ReactNode;
}

export function NovelCandidateComparison({ entries, selection, onSelect, onClose, notice }: NovelCandidateComparisonProps) {
    const id = useId();
    const headingRef = useRef<HTMLHeadingElement>(null);
    const [visibleSide, setVisibleSide] = useState<"left" | "right">("left");
    const selected = selection.map((value) => entries.find((entry) => entry.id === value));
    const fieldKeys = [...new Set(selected.flatMap((entry) => entry?.fields.map((field) => field.key) ?? []))];
    const rows = fieldKeys.map((key) => {
        const fields = selected.map((entry) => entry?.fields.find((field) => field.key === key));
        const comparable = Boolean(selected[0] && selected[1] && fields.every((field) => field && field.covered !== false));
        return { key, fields, comparable, same: comparable && fields[0]?.content === fields[1]?.content };
    });
    const comparableCount = rows.filter((row) => row.comparable).length;
    const sameCount = rows.filter((row) => row.same).length;

    useEffect(() => {
        headingRef.current?.focus({ preventScroll: true });
    }, []);

    return (
        <section className="novel-comparison" aria-labelledby={`${id}-heading`} data-side={visibleSide}>
            <div className="novel-comparison-toolbar">
                <h2 ref={headingRef} id={`${id}-heading`} tabIndex={-1}>
                    候选对比
                </h2>
                <Button icon={<ArrowLeft size={15} />} onClick={onClose}>
                    返回编辑
                </Button>
            </div>
            {notice && <Callout>{notice}</Callout>}
            <div className="novel-comparison-summary" role="status">
                {selected.every(Boolean)
                    ? comparableCount
                        ? `${sameCount} 项相同 · ${comparableCount - sameCount} 项不同${rows.length > comparableCount ? ` · ${rows.length - comparableCount} 项未共同覆盖` : ""}`
                        : "两侧没有共同覆盖的内容"
                    : "请选择两侧对比内容"}
            </div>
            <div className="novel-comparison-switch">
                <SegmentedControl
                    ariaLabel="查看对比侧"
                    value={visibleSide}
                    onChange={setVisibleSide}
                    options={[
                        { value: "left", label: "左侧" },
                        { value: "right", label: "右侧" },
                    ]}
                    block
                />
            </div>
            <div className="novel-comparison-row novel-comparison-heads">
                {([0, 1] as const).map((side) => {
                    const entry = selected[side];
                    const sideLabel = side === 0 ? "左侧" : "右侧";
                    return (
                        <div key={side} className="novel-comparison-cell novel-comparison-head" data-side={side === 0 ? "left" : "right"}>
                            <label htmlFor={`${id}-select-${side}`}>{sideLabel}内容</label>
                            <Select
                                id={`${id}-select-${side}`}
                                aria-label={`${sideLabel}对比内容`}
                                value={entry ? entry.id : undefined}
                                placeholder={selection[side] ? "请重新选择" : "选择对比内容"}
                                options={entries.map((item) => ({ value: item.id, label: item.label, disabled: item.id === selection[side === 0 ? 1 : 0] }))}
                                onChange={(value) => onSelect(side, value)}
                            />
                            {entry ? (
                                <>
                                    {entry.metadata && <div className="novel-comparison-meta">{entry.metadata}</div>}
                                    {entry.dirty && <span className="novel-comparison-unsaved">含未保存修改</span>}
                                    {entry.sources && <div className="novel-comparison-sources">{entry.sources}</div>}
                                    {entry.notice && <div className="novel-comparison-notice">{entry.notice}</div>}
                                    {entry.onEdit && <Button onClick={entry.onEdit}>{entry.editLabel ?? "继续编辑"}</Button>}
                                </>
                            ) : (
                                <Callout tone={selection[side] ? "warning" : "info"}>{selection[side] ? "这份内容已不可用，请重新选择。" : "选择一份候选或当前稿开始对比。"}</Callout>
                            )}
                        </div>
                    );
                })}
            </div>
            {rows.map(({ key, fields, comparable, same }) => (
                <div key={key} className="novel-comparison-row novel-comparison-field-row">
                    {([0, 1] as const).map((side) => {
                        const field = fields[side];
                        const covered = field && field.covered !== false;
                        const label = field?.label ?? fields[side === 0 ? 1 : 0]?.label;
                        return (
                            <section key={side} className="novel-comparison-cell novel-comparison-field" data-side={side === 0 ? "left" : "right"}>
                                <div className="novel-comparison-field-heading">
                                    <h3>{label}</h3>
                                    <span>{!selected[side] ? "未选择" : !covered ? "未覆盖" : comparable ? (same ? "相同" : "不同") : selected[side === 0 ? 1 : 0] ? "对侧未覆盖" : "待选择对照"}</span>
                                </div>
                                <div className="novel-comparison-text" data-empty={!covered || !field.content}>
                                    {!selected[side] ? "请选择对比内容" : covered ? field.content || "内容为空" : "未覆盖"}
                                </div>
                            </section>
                        );
                    })}
                </div>
            ))}
        </section>
    );
}
