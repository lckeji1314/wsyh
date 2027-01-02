import { useEffect, useRef, useState } from "react";
import { Button, InputNumber, Select } from "antd";
import { Play, RotateCcw } from "lucide-react";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { formatVideoFrameTime as timecode } from "@/lib/canvas/canvas-video-frame";
import type { ProductionSettings } from "@/lib/remake/production";
import { prepareShotClip, shotReferenceRange, shotReferenceSettings, type VideoReferenceSettings } from "@/lib/remake/shot-reference";
import type { RemakeDraft } from "@/lib/remake/types";
import { resourceFileUrl } from "@/services/api/resources";
import "./shot-reference.css";

type Props = { draft: RemakeDraft; shotId?: string; settings: ProductionSettings; disabled: boolean; onChange: (patch: Partial<ProductionSettings>) => void };

function ReferencePlayer({ resourceId }: { resourceId: string }) {
    const [failed, setFailed] = useState(false);
    return failed ? <span role="alert">无法播放参考视频，请检查素材。</span> : <video className="rm-ref-clip-video" aria-label="实际参考视频" controls playsInline preload="metadata" src={resourceFileUrl(resourceId)} onError={() => setFailed(true)} />;
}

export function QuotedVideoReference({ resourceId }: { resourceId: string }) {
    const [open, setOpen] = useState(false);
    return (
        <span className="rm-ref-clip-quote">
            <Button size="small" type="link" aria-expanded={open} onClick={() => setOpen(!open)}>
                {open ? "收起参考视频" : "预览实际参考视频"}
            </Button>
            {open && <ReferencePlayer key={resourceId} resourceId={resourceId} />}
        </span>
    );
}

function ClipPreview({ resourceId, startMs, endMs, durationMs, disabled }: { resourceId: string; startMs: number; endMs: number; durationMs?: number; disabled: boolean }) {
    const [preview, setPreview] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const pending = useRef<AbortController | null>(null);
    useEffect(() => () => pending.current?.abort(), []);

    async function load() {
        if (pending.current) {
            pending.current.abort();
            pending.current = null;
            setBusy(false);
            return;
        }
        if (preview) {
            setPreview("");
            return;
        }
        const ctrl = (pending.current = new AbortController());
        setBusy(true);
        setError("");
        try {
            const clip = await prepareShotClip(resourceId, { startMs, endMs }, ctrl.signal, durationMs);
            if (!ctrl.signal.aborted) setPreview(clip.id);
        } catch (cause) {
            if (!ctrl.signal.aborted) setError(cause instanceof Error ? cause.message : "截取失败，请调整片段范围");
        } finally {
            if (pending.current === ctrl && !ctrl.signal.aborted) {
                pending.current = null;
                setBusy(false);
            }
        }
    }

    return (
        <>
            <Button size="small" icon={busy || preview ? undefined : <Play size={13} />} disabled={disabled} aria-expanded={!!preview} onClick={() => void load()}>
                {busy ? "停止准备" : preview ? "收起预览" : "预览参考片段"}
            </Button>
            {busy && <span role="status">正在准备片段…</span>}
            {error && (
                <span className="rm-produce-warning" role="alert">
                    {error}
                </span>
            )}
            {preview && <ReferencePlayer resourceId={preview} />}
        </>
    );
}

export function ShotReferenceControls({ draft, shotId, settings, disabled, onChange }: Props) {
    const [selected, setSelected] = useState("");
    const shots = draft.plan.shots;
    const sourceId = draft.source.resourceId;
    if (!sourceId) return null;
    if ((!shotId && settings.range === "full") || !shots.length) return <p className="rm-produce-hint">整段制作将参考完整原片。</p>;
    const shot = shots.find((item) => item.id === (shotId || selected)) || shots[0];
    const reference = shotReferenceSettings(draft, settings.videoReference);
    const { scope, beforeMs, afterMs, sourceDurationMs } = reference;
    const change = (patch: Partial<VideoReferenceSettings>) => onChange({ videoReference: { ...reference, ...patch } });
    const extension = (field: "beforeMs" | "afterMs", label: string) => (
        <label>
            {label}
            <InputNumber
                size="small"
                aria-label={label}
                value={reference[field] / 1000}
                min={0}
                max={sourceDurationMs ? sourceDurationMs / 1000 : undefined}
                precision={3}
                step={0.1}
                disabled={disabled}
                onChange={(seconds) => change({ [field]: Math.round((seconds ?? 0) * 1000) })}
            />
        </label>
    );
    let range;
    let error = "";
    if (scope === "shot") {
        try {
            range = shotReferenceRange(shot, reference);
        } catch (cause) {
            error = cause instanceof Error ? cause.message : "请核对当前镜头的原片区间";
        }
    }
    return (
        <div className="rm-ref-clip">
            <div className="rm-produce-actions">
                <span>参考范围</span>
                <SegmentedControl<"shot" | "full">
                    size="sm"
                    ariaLabel="参考范围"
                    disabled={disabled}
                    value={scope}
                    options={[
                        { value: "shot", label: "当前镜头" },
                        { value: "full", label: "完整原片" },
                    ]}
                    onChange={(next) => change({ scope: next })}
                />
                {scope === "shot" && (
                    <>
                        {extension("beforeMs", "向前延伸（秒）")}
                        {extension("afterMs", "向后延伸（秒）")}
                        <Button size="small" type="text" icon={<RotateCcw size={13} />} disabled={disabled || (!beforeMs && !afterMs)} onClick={() => change({ beforeMs: 0, afterMs: 0 })}>
                            恢复原始范围
                        </Button>
                    </>
                )}
            </div>
            {scope === "full" ? (
                <p className="rm-produce-hint">每一项都会发送完整原片，提示词指定取材区间。</p>
            ) : (
                <>
                    <p className="rm-produce-hint">延伸量适用于本轮各镜，超出原片的部分自动截断。预览或核价时保存片段，重复使用相同区间。</p>
                    <div className="rm-produce-actions">
                        {!shotId && shots.length > 1 && (
                            <Select
                                aria-label="预览镜头"
                                className="rm-ref-clip-select"
                                size="small"
                                disabled={disabled}
                                value={shot.id}
                                onChange={setSelected}
                                options={shots.map((item, i) => ({ value: item.id, label: i + 1 + " · " + (item.title || "未命名镜头") }))}
                            />
                        )}
                        {range ? (
                            <>
                                <span>
                                    {timecode(range.startMs)} – {timecode(range.endMs)} · {(range.endMs - range.startMs) / 1000} 秒
                                </span>
                                <ClipPreview key={JSON.stringify([sourceId, range.startMs, range.endMs])} resourceId={sourceId} {...range} durationMs={sourceDurationMs} disabled={disabled} />
                            </>
                        ) : (
                            <span role="status">{error}</span>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
