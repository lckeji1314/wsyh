import { useRef, useState } from "react";
import { Button, Input, InputNumber, Popconfirm, Select } from "antd";
import { captureUserSession } from "@/lib/user-scope";
import {
    checkedNarrationCues,
    estimateNarrationCues,
    groupNarrationCues,
    importNarrationCaptions,
    markerKinds,
    narrationSources,
    narrationSrt,
    type NarrationCaptionTrack,
    type NarrationCue,
    type NarrationMarker,
} from "@/lib/digital-human/narration-cues";
import "./narration-cues.css";

type CaptionProps = {
    sampleRate: number;
    totalSamples: number;
    ratio?: string;
    track: NarrationCaptionTrack;
    onCuesChange: (track: NarrationCaptionTrack) => void;
    selectedSample: number;
    disabled?: boolean;
};

type CueProps = CaptionProps & {
    markers: NarrationMarker[];
    onMarkersChange: (markers: NarrationMarker[]) => void;
};

function seconds(value: number, rate: number) {
    return (value / rate).toFixed(3);
}

function sampleInput(value: number | null, rate: number, total: number) {
    if (value === null) return -1;
    return value === Number(seconds(total, rate)) ? total : Math.round(value * rate);
}

function downloadCues(content: string) {
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "数字人字幕.srt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function NarrationCaptionEditor({ sampleRate: rate, totalSamples: total, ratio, track, onCuesChange, selectedSample, disabled }: CaptionProps) {
    const { cues, units } = track;
    const [index, setIndex] = useState(0);
    const [draft, setDraft] = useState<NarrationCue>();
    const [text, setText] = useState("");
    const [issue, setIssue] = useState("");
    const [reading, setReading] = useState(false);
    const input = useRef<HTMLInputElement>(null);
    const active = cues[index];
    const current = draft ?? active;
    const estimated = cues.filter((c) => c.source === "estimated").length;
    const busy = disabled || reading;
    function select(i: number) {
        setIndex(i);
        setDraft(undefined);
        setIssue("");
    }
    function change(patch: Partial<NarrationCue>) {
        if (current) setDraft({ ...current, ...patch, source: patch.startSample != null || patch.endSample != null ? "manual" : current.source });
    }
    function attempt(work: () => void) {
        setIssue("");
        try {
            work();
        } catch (error) {
            setIssue(error instanceof Error ? error.message : "请检查字幕内容与时间范围");
        }
    }
    function applyTrack(next: NarrationCaptionTrack, position = 0) {
        onCuesChange(next);
        select(Math.max(0, Math.min(next.cues.length - 1, position)));
    }
    function replace(next: NarrationCue[], position: number) {
        applyTrack({ ...track, cues: next }, position);
    }
    function regroup() {
        attempt(() => {
            const next = groupNarrationCues(cues, rate, ratio);
            if (!next.units) return setIssue("根据当前时长、角色与停顿，没有可合并的相邻字幕。");
            applyTrack(
                next,
                next.cues.findIndex((c) => c.endSample > (active?.startSample ?? 0)),
            );
        });
    }
    function commit() {
        if (!draft) return;
        attempt(() => {
            const edited = { ...draft, text: draft.text.trim(), speaker: draft.speaker?.trim() || undefined };
            const next = checkedNarrationCues([...cues.filter((_, i) => i !== index), edited], total);
            replace(next, next.indexOf(edited));
        });
    }
    function add() {
        const start = Math.max(0, Math.min(total - 1, selectedSample));
        const next = cues.find((row) => row.startSample > start);
        setIndex(cues.length);
        setIssue("");
        setDraft({ startSample: start, endSample: Math.min(next?.startSample ?? total, start + 2 * rate), text: "", source: "manual" });
    }
    function merge() {
        const next = cues[index + 1];
        if (!active || !next) return;
        if (active.speaker !== next.speaker) return setIssue("两个角色不同，请分别保留或先校正角色");
        attempt(() => {
            const space = /[a-zA-Z0-9]$/.test(active.text) && /^[a-zA-Z0-9]/.test(next.text);
            const merged: NarrationCue = { ...active, text: active.text + (space ? " " : "") + next.text, endSample: next.endSample, source: active.source === "estimated" || next.source === "estimated" ? "estimated" : "manual" };
            replace(checkedNarrationCues([...cues.slice(0, index), merged, ...cues.slice(index + 2)], total), index);
        });
    }
    async function read(file: File) {
        if (file.size > 2 * 1024 * 1024) return setIssue("请选择不超过 2 MiB 的字幕文件");
        const session = captureUserSession();
        setReading(true);
        setIssue("");
        try {
            const content = await file.text();
            if (!session.signal.aborted) setText(content);
        } catch {
            if (!session.signal.aborted) setIssue("文件读取失败，请使用 UTF-8 文本文件");
        } finally {
            setReading(false);
        }
    }
    return (
        <details className="dh-fold dh-nc">
            <summary>
                字幕与台词时间 · {cues.length} 条{estimated ? " · " + estimated + " 条估算" : ""}
            </summary>
            <div className="dh-form-stack">
                <p className="dh-hint">导入 Qwen 词句或 ElevenLabs 字符时间戳时，按角色、标点和停顿智能断句。SRT 保留原分段，纯文稿按字数估算。修改字幕不会重新配音。</p>
                <Input.TextArea value={text} onChange={(e) => setText(e.target.value)} disabled={busy} aria-label="字幕、时间戳或原稿" autoSize={{ minRows: 2, maxRows: 5 }} placeholder="粘贴 SRT、JSON 或用于估算的纯台词" />
                <input
                    ref={input}
                    hidden
                    type="file"
                    accept=".json,.srt,.txt"
                    onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        e.currentTarget.value = "";
                        if (file) void read(file);
                    }}
                />
                <div className="dh-line">
                    <Button size="small" loading={reading} disabled={busy} onClick={() => input.current?.click()}>
                        读取文件
                    </Button>
                    <Button size="small" disabled={busy || !text.trim() || !!draft} onClick={() => attempt(() => applyTrack(importNarrationCaptions(text, rate, total, ratio)))}>
                        {cues.length ? "按时间戳替换" : "导入时间戳"}
                    </Button>
                    <Button
                        size="small"
                        disabled={busy || !text.trim() || !!draft}
                        onClick={() =>
                            attempt(() => {
                                if (/^(?:\{|\[)/.test(text.trim()) || text.includes("-->")) throw new Error("检测到时间信息，请用导入时间戳");
                                const estimatedCues = estimateNarrationCues(text, total, rate);
                                if (!estimatedCues.length) throw new Error("请先填写台词");
                                applyTrack({ cues: estimatedCues });
                            })
                        }
                    >
                        {cues.length ? "估算并替换" : "估算句界"}
                    </Button>
                    <Button size="small" disabled={busy || !cues.length || !!draft} onClick={() => attempt(() => downloadCues(narrationSrt(cues, rate, total)))}>
                        导出 SRT
                    </Button>
                </div>
                <div className="dh-line">
                    {units ? (
                        <>
                            <span role="status" className="dh-hint">
                                智能断句 · 原始 {units.length} 条，当前 {cues.length} 条
                            </span>
                            <Popconfirm
                                title="恢复断句前的字幕？"
                                description="断句后的字幕校正将一并撤销。"
                                okText="恢复"
                                cancelText="取消"
                                disabled={busy || !!draft}
                                onConfirm={() => {
                                    if (!busy && !draft) applyTrack({ cues: units });
                                }}
                            >
                                <Button size="small" disabled={busy || !!draft}>
                                    恢复原始分段
                                </Button>
                            </Popconfirm>
                        </>
                    ) : (
                        cues.length > 1 && (
                            <Button size="small" disabled={busy || !!draft} onClick={regroup}>
                                智能断句
                            </Button>
                        )
                    )}
                    <Button
                        size="small"
                        disabled={busy || !cues.length || !!draft}
                        onClick={() => {
                            const i = cues.findIndex((c) => c.endSample > selectedSample);
                            select(i < 0 ? cues.length - 1 : i);
                        }}
                    >
                        定位本段
                    </Button>
                    <Button size="small" disabled={busy || !!draft || cues.length >= 5000} onClick={add}>
                        新增字幕
                    </Button>
                    <Button size="small" disabled={busy || !active || !!draft || !cues[index + 1]} onClick={merge}>
                        合并下一条
                    </Button>
                    <Button
                        size="small"
                        disabled={busy || !active || !!draft}
                        onClick={() =>
                            replace(
                                cues.filter((_, i) => i !== index),
                                index,
                            )
                        }
                    >
                        删除当前条
                    </Button>
                </div>
                {!!cues.length && (
                    <Select<number>
                        aria-label="选择要校正的字幕"
                        showSearch={{ optionFilterProp: "label" }}
                        value={active ? index : undefined}
                        disabled={busy || !!draft}
                        options={cues.map((row, i) => ({ value: i, label: [i + 1, seconds(row.startSample, rate) + "s", narrationSources[row.source], row.speaker, row.text].filter(Boolean).join(" · ") }))}
                        onChange={select}
                    />
                )}
                {current && (
                    <>
                        <div className="dh-nc-fields">
                            <label>
                                开始（秒）
                                <InputNumber disabled={busy} precision={3} step={0.01} min={0} value={current.startSample < 0 ? null : Number(seconds(current.startSample, rate))} onChange={(v) => change({ startSample: sampleInput(v, rate, total) })} />
                            </label>
                            <label>
                                结束（秒）
                                <InputNumber disabled={busy} precision={3} step={0.01} min={0} value={current.endSample < 0 ? null : Number(seconds(current.endSample, rate))} onChange={(v) => change({ endSample: sampleInput(v, rate, total) })} />
                            </label>
                            <label>
                                发言角色
                                <Input disabled={busy} value={current.speaker ?? ""} maxLength={64} onChange={(e) => change({ speaker: e.target.value })} />
                            </label>
                        </div>
                        <Input.TextArea aria-label="本条字幕" disabled={busy} value={current.text} maxLength={500} autoSize={{ minRows: 1, maxRows: 4 }} onChange={(e) => change({ text: e.target.value })} />
                        {draft && (
                            <div className="dh-line">
                                <Button size="small" disabled={busy} onClick={commit}>
                                    应用校正
                                </Button>
                                <Button size="small" disabled={busy} onClick={() => select(Math.min(index, Math.max(0, cues.length - 1)))}>
                                    放弃修改
                                </Button>
                                <span className="dh-hint">待应用，制作仍使用已保存字幕</span>
                            </div>
                        )}
                    </>
                )}
                {issue && (
                    <p role="alert" className="dh-inline-alert is-warning">
                        {issue}
                    </p>
                )}
            </div>
        </details>
    );
}

export function NarrationCues(props: CueProps) {
    const { markers, onMarkersChange, selectedSample, sampleRate: rate, totalSamples: total, disabled } = props;
    const [editing, setEditing] = useState<number>();
    const [draft, setDraft] = useState<NarrationMarker>();
    const [issue, setIssue] = useState("");
    function edit(row?: NarrationMarker, index?: number) {
        setEditing(index);
        setDraft(row);
        setIssue("");
    }
    function save() {
        if (!draft || !draft.label.trim()) return setIssue("请填写表演要求");
        if (!Number.isSafeInteger(draft.sample) || draft.sample < 0 || draft.sample >= total) return setIssue("标记时间须在配音结束前");
        const next = markers.filter((_, i) => i !== editing);
        if (next.length >= 300) return setIssue("最多 300 个表演标记");
        next.push({ ...draft, label: draft.label.trim() });
        onMarkersChange(next.sort((a, b) => a.sample - b.sample));
        edit();
    }
    return (
        <>
            <NarrationCaptionEditor {...props} />
            <details className="dh-fold dh-nc">
                <summary>镜头与表演标记 · {markers.length} 处</summary>
                <div className="dh-form-stack">
                    <p className="dh-hint">标记随所在片段送入提示词，具体动作时机由模型决定。停顿标记仅指导表演，不改变原音。</p>
                    <div className="dh-nc-list">
                        {markers.map((m, i) => (
                            <div key={i} className="dh-line">
                                <span className="dh-grow">
                                    {seconds(m.sample, rate)} s · {m.kind} · {m.label}
                                </span>
                                <Button size="small" disabled={disabled || !!draft} onClick={() => edit(m, i)}>
                                    编辑
                                </Button>
                                <Button size="small" disabled={disabled || !!draft} onClick={() => onMarkersChange(markers.filter((_, j) => i !== j))}>
                                    删除
                                </Button>
                            </div>
                        ))}
                    </div>
                    {!draft ? (
                        <Button disabled={disabled || markers.length >= 300} size="small" onClick={() => edit({ sample: selectedSample, kind: markerKinds[0], label: "" })}>
                            在本段添加标记
                        </Button>
                    ) : (
                        <>
                            <div className="dh-nc-fields">
                                <label>
                                    时间（秒）
                                    <InputNumber min={0} disabled={disabled} precision={3} step={0.01} value={draft.sample < 0 ? null : Number(seconds(draft.sample, rate))} onChange={(v) => setDraft({ ...draft, sample: sampleInput(v, rate, total) })} />
                                </label>
                                <label>
                                    类别
                                    <Select disabled={disabled} value={draft.kind} options={markerKinds.map((k) => ({ value: k, label: k }))} onChange={(kind) => setDraft({ ...draft, kind })} />
                                </label>
                            </div>
                            <Input aria-label="表演标记内容" disabled={disabled} maxLength={160} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} placeholder="如，轻抬右手展示商品" />
                            <div className="dh-line">
                                <Button size="small" disabled={disabled} onClick={save}>
                                    保存标记
                                </Button>
                                <Button size="small" disabled={disabled} onClick={() => edit()}>
                                    取消
                                </Button>
                            </div>
                        </>
                    )}
                    {issue && (
                        <p role="alert" className="dh-inline-alert is-warning">
                            {issue}
                        </p>
                    )}
                </div>
            </details>
        </>
    );
}
