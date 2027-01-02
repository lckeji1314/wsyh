import { App, Button, Input, InputNumber, Select } from "antd";
import { useRef, useState } from "react";
import { PREVIS_CAMERA_TECHNIQUES, resolvePrevisCameraTechnique } from "@/lib/canvas/previs/previs-camera-techniques";
import { appendPrevisReferenceMotion, parsePrevisReferenceMotion, PREVIS_REFERENCE_MAX_SIZE, suggestPrevisTechnique, type PrevisReference, type ReferenceSettings } from "@/lib/canvas/previs/previs-reference-motion";
import type { PrevisScene } from "@/types/previs";

const techniques = [{ value: "static", label: "固定机位" }, ...PREVIS_CAMERA_TECHNIQUES.map((t) => ({ value: t.id, label: t.label }))];

export function PrevisReferenceMotion({ scene, onApply }: { scene: PrevisScene; onApply: (next: PrevisScene) => void }) {
    const { message } = App.useApp();
    const fileRef = useRef<HTMLInputElement>(null);
    const readId = useRef(0);
    const [text, setText] = useState("");
    const [shots, setShots] = useState<PrevisReference[]>([]);
    const [index, setIndex] = useState(0);
    const [error, setError] = useState("");
    const [settings, setSettings] = useState<ReferenceSettings>({ duration: 5, strength: 1, translate: false, dolly: false, minConfidence: 0.4 });
    const selected = shots[index];
    const source = scene.shots.find((s) => s.id === scene.activeShotId);
    const update = (values: Partial<ReferenceSettings>) => {
        setSettings((s) => ({ ...s, ...values }));
        setError("");
    };
    const reset = (raw: string) => {
        ++readId.current;
        setText(raw);
        setShots([]);
        setError("");
    };
    const select = (items: PrevisReference[], next: number) => {
        const item = items[next];
        const d = item.duration;
        setIndex(next);
        setSettings({ duration: d !== undefined && d >= 0.1 && d <= 60 ? d : (source?.duration ?? 5), technique: suggestPrevisTechnique(item.motion), strength: 1, translate: false, dolly: false, minConfidence: 0.4 });
        setError("");
    };
    const load = (raw: string) => {
        try {
            const parsed = parsePrevisReferenceMotion(raw);
            setShots(parsed);
            select(parsed, 0);
            setText("");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "读取参考数据失败");
        }
    };
    const readFile = async (file: File) => {
        reset("");
        if (file.size > PREVIS_REFERENCE_MAX_SIZE) {
            setError("请分镜导入不超过 4 MB 的 JSON 文件");
            return;
        }
        const id = readId.current;
        try {
            const raw = await file.text();
            if (readId.current === id) load(raw);
        } catch {
            if (readId.current === id) setError("文件读取失败，请重新选择");
        }
    };
    const apply = () => {
        if (!selected) return;
        try {
            onApply(appendPrevisReferenceMotion(scene, selected, settings));
            setError("");
            message.success("已新增独立机位和参考镜头，可在动画时间轴调整");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "请检查镜头参数");
        }
    };
    const track = selected?.samples;
    const kept = track?.filter((s) => s.confidence === undefined || s.confidence >= settings.minConfidence).length ?? 0;
    const known = track?.filter((s) => s.confidence !== undefined) ?? [];
    const hasScale = track?.some((s) => s.zoom !== track[0].zoom);
    const requiresTarget = settings.technique && settings.technique !== "static" && resolvePrevisCameraTechnique(settings.technique)?.subject === "required";
    const subjects = scene.objects.filter((item) => item.visible && item.kind !== "layout").map((item) => ({ value: item.id, label: item.name }));
    const invalid = track ? kept < 2 : !settings.technique || (requiresTarget && !subjects.some((item) => item.value === settings.subjectId));
    return (
        <details className="previs-inspector-advanced" data-canvas-no-zoom data-canvas-wheel-scroll>
            <summary>参考运镜</summary>
            <div className="previs-inspector-advanced__body">
                {!selected ? (
                    <>
                        <div className="previs-inspector-note">粘贴运镜描述、视频复刻稿，或导入 Motion Previs Studio 的运镜或姿态 JSON。仅在本机读取。</div>
                        <Input.TextArea aria-label="参考运镜描述或 JSON" aria-invalid={!!error} placeholder="例如，镜头缓慢向右摇" autoSize={{ minRows: 2, maxRows: 4 }} value={text} onChange={(event) => reset(event.target.value)} />
                        <div className="flex gap-2">
                            <input
                                hidden
                                type="file"
                                accept=".json,application/json"
                                ref={fileRef}
                                onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    event.target.value = "";
                                    if (file) void readFile(file);
                                }}
                            />
                            <Button size="small" onClick={() => fileRef.current?.click()}>
                                导入 JSON
                            </Button>
                            <Button size="small" disabled={!text.trim()} onClick={() => load(text)}>
                                查看建议
                            </Button>
                        </div>
                    </>
                ) : (
                    <>
                        <div className="pv-travel__row">
                            {shots.length > 1 ? (
                                <Select aria-label="参考分镜" className="pv-travel__select" size="small" options={shots.map((s, i) => ({ value: i, label: i + 1 + " · " + s.name }))} value={index} onChange={(value) => select(shots, value)} />
                            ) : (
                                <span className="truncate pv-travel__hint">{selected.name}</span>
                            )}
                            <Button type="text" size="small" onClick={() => reset("")}>
                                更换参考
                            </Button>
                        </div>
                        {track ? (
                            <>
                                <div className="previs-inspector-note">{selected.pose ? "根据主角双肩的移动建议跟摇，演员动作不变。" : "位移和缩放可有多种解释，请选择一种。"}二维估算无法确定真实三维位置。</div>
                                <div className="previs-inspector-note" role="status">
                                    {known.length ? "平均置信度 " + Math.round((100 * known.reduce((total, p) => total + p.confidence!, 0)) / known.length) + "%" : "未提供置信度"}
                                    {" · 采用 " + kept + " / " + (track.length + (selected.skipped ?? 0)) + " 帧"}
                                    {kept < 2 ? "，有效帧不足" : kept < track.length + (selected.skipped ?? 0) ? "，跳过缺失或低置信度帧" : ""}
                                </div>
                                <div className="pv-travel__row">
                                    <span className="pv-travel__hint">位移</span>
                                    <Select
                                        size="small"
                                        className="pv-travel__select"
                                        aria-label="位移解释"
                                        value={settings.translate ? "truck" : "pan"}
                                        options={[
                                            { value: "pan", label: "摇镜与俯仰" },
                                            { value: "truck", label: "横移与升降" },
                                        ]}
                                        onChange={(value) => update({ translate: value === "truck" })}
                                    />
                                </div>
                                {hasScale ? (
                                    <div className="pv-travel__row">
                                        <span className="pv-travel__hint">缩放</span>
                                        <Select
                                            size="small"
                                            className="pv-travel__select"
                                            aria-label="缩放解释"
                                            value={settings.dolly ? "dolly" : "zoom"}
                                            options={[
                                                { value: "zoom", label: "光学变焦" },
                                                { value: "dolly", label: "机位推拉" },
                                            ]}
                                            onChange={(value) => update({ dolly: value === "dolly" })}
                                        />
                                    </div>
                                ) : null}
                                <div className="pv-travel__row">
                                    <span className="pv-travel__hint">幅度</span>
                                    <InputNumber size="small" aria-label="运镜幅度倍数" value={settings.strength} min={0.1} max={2} step={0.1} onChange={(value) => value !== null && update({ strength: value })} />
                                    {known.length ? (
                                        <>
                                            <span className="pv-travel__hint">门槛</span>
                                            <InputNumber size="small" aria-label="最低置信度" value={settings.minConfidence} min={0} max={1} step={0.05} onChange={(value) => value !== null && update({ minConfidence: value })} />
                                        </>
                                    ) : null}
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="previs-inspector-note break-words">
                                    {selected.motion || "仅导入镜头时间，请手选运镜。"}
                                    {selected.uncertainty ? " · 待核实 " + selected.uncertainty : ""}
                                </div>
                                <Select size="small" aria-label="建议运镜" placeholder="选择运镜手法" options={techniques} value={settings.technique} onChange={(value) => update({ technique: value })} />
                                {requiresTarget ? <Select size="small" aria-label="参考跟拍主体" placeholder="选择跟拍主体" options={subjects} value={settings.subjectId} onChange={(value) => update({ subjectId: value })} /> : null}
                                {selected.motion ? <div className="previs-inspector-note">手法由文字推测，方向与时长可调整。</div> : null}
                            </>
                        )}
                        <div className="pv-travel__row">
                            <span className="pv-travel__hint">时长（秒）</span>
                            <InputNumber size="small" aria-label="参考镜头时长" value={settings.duration} min={0.1} max={60} step={0.1} onChange={(value) => value !== null && update({ duration: value })} />
                            {selected.duration ? <span className="pv-travel__hint">原 {Number(selected.duration.toFixed(3))} 秒</span> : null}
                        </div>
                        <div className="previs-inspector-note">从「{source?.name}」首帧取景，原机位保持不变。</div>
                        <Button size="small" type="primary" disabled={!source || !!invalid} onClick={apply}>
                            新增镜头与独立机位
                        </Button>
                    </>
                )}
                {error ? (
                    <div className="previs-inspector-note" role="alert">
                        {error}
                    </div>
                ) : null}
            </div>
        </details>
    );
}
