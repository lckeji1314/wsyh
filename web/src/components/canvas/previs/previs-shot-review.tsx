import { Button, Select } from "antd";
import { useEffect, useRef, useState } from "react";
import type { Scene } from "three";

import { createPrevisCollisionQuery } from "@/lib/canvas/previs/previs-camera-collision";
import { applyPrevisSuggestion, suggestPrevisCameras, type PrevisCameraSuggestion } from "@/lib/canvas/previs/previs-camera-suggestions";
import { PREVIS_CAMERA_FOLLOW_SHOT_SIZES } from "@/lib/canvas/previs/previs-camera-techniques";
import { inspectPrevisShot, type PrevisRisk } from "@/lib/canvas/previs/previs-continuity";
import { resolvePrevisActiveShot } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisScene, PrevisShotSize } from "@/types/previs";

type Props = {
    scene: PrevisScene;
    playhead: number;
    readScene: () => Scene | null;
    onApply: (next: PrevisScene) => void;
    onSeek: (time: number) => void;
    viewportAspect?: number;
};

type Review = {
    scene: PrevisScene;
    time: number;
    notes: string[];
    risks?: PrevisRisk[];
    choices?: PrevisCameraSuggestion[];
};

/** 使用被检镜头的投影点示意头部与双肩，只在检查器显示，不占用第二个 WebGL 上下文。 */
function Framing({ item }: { item: PrevisCameraSuggestion }) {
    const width = 100 * item.aspect;
    const points = item.points.map((p) => ({ x: ((1 + p.x) * width) / 2, y: (1 - p.y) * 50 }));
    const face = points[0];
    const r = Math.abs(points[3].y - face.y);
    if (!points.every((p) => Number.isFinite(p.x + p.y))) return null;
    return (
        <svg width="58" height="58" viewBox={"0 0 " + width + " 100"} aria-hidden="true" className="shrink-0">
            <rect width={width} height="100" fill="var(--pd-s3)" stroke="currentColor" />
            <path d={`M${width / 3} 0v100 M${(width * 2) / 3} 0v100 M0 33h${width} M0 66h${width}`} stroke="currentColor" opacity=".25" fill="none" />
            <ellipse cx={face.x} cy={face.y} rx={Math.max(1, r * 0.72)} ry={Math.max(1, r)} fill="currentColor" />
            <path d={`M${points[4].x} ${points[4].y} L${points[5].x} ${points[5].y} L${points[5].x} 100 H${points[4].x} Z`} fill="currentColor" opacity=".56" />
        </svg>
    );
}

export function PrevisShotReview({ scene, playhead, readScene, onApply, onSeek, viewportAspect }: Props) {
    const shot = resolvePrevisActiveShot(scene);
    const actors = scene.objects.filter((o) => o.visible && (o.kind === "actor" || o.primitive === "character"));
    const [subjectId, setSubject] = useState<string>();
    const [partnerId, setPartner] = useState<string>();
    const [size, setSize] = useState<PrevisShotSize>();
    const camera = scene.cameras.find((c) => c.id === shot?.cameraId);
    const subject = actors.find((o) => o.id === subjectId) ?? actors.find((o) => o.id === camera?.focusSubjectId) ?? actors[0];
    const partners = actors.filter((o) => o !== subject);
    const partner = partnerId === "" ? undefined : (partners.find((o) => o.id === partnerId) ?? partners[0]);
    const targetSize = size ?? shot?.shotSize ?? "medium";
    const [review, setReview] = useState<Review>();
    const [message, setMessage] = useState("");
    const [progress, setProgress] = useState<number>();
    const job = useRef(0);
    const busy = progress !== undefined;
    useEffect(() => {
        setProgress(undefined);
        setMessage("");
        setReview(undefined);
        return () => {
            job.current++;
        };
    }, [scene, subject?.id, partner?.id, targetSize, viewportAspect]);

    const run = async (suggest: boolean) => {
        const ticket = ++job.current;
        setProgress(0);
        setReview(undefined);
        setMessage("");
        const time = playhead;
        try {
            await new Promise<void>((r) => window.setTimeout(r, 0));
            if (ticket !== job.current) return;
            const query = createPrevisCollisionQuery(scene, readScene());
            const input = { scene, subject, partner, query, viewportAspect };
            const notes: string[] = [];
            if (query.pending.size) notes.push("网格待加载或待核实 · " + [...query.pending].slice(0, 3).join("、") + "。请在加载完成后重查。");
            if (query.approximated.size) notes.push("内部动画按当前姿态估算 · " + [...query.approximated].slice(0, 3).join("、"));
            const task = suggest ? suggestPrevisCameras(input, time, targetSize) : inspectPrevisShot(input);
            let start = performance.now();
            while (ticket === job.current) {
                const next = task.next();
                if (next.done) {
                    const result = { scene, time, notes };
                    if (suggest) setReview({ ...result, choices: next.value as PrevisCameraSuggestion[] });
                    else setReview({ ...result, risks: next.value as PrevisRisk[] });
                    break;
                }
                if (performance.now() - start > 10) {
                    setProgress(Math.floor(next.value * 100));
                    await new Promise<void>((r) => window.setTimeout(r, 0));
                    start = performance.now();
                }
            }
        } catch (error) {
            if (ticket === job.current) setMessage(error instanceof Error ? error.message : "无法复核此镜头");
        } finally {
            if (ticket === job.current) setProgress(undefined);
        }
    };
    const result = review?.scene === scene ? review : undefined;
    return (
        <details className="previs-inspector-advanced">
            <summary>机位推荐与连戏检查</summary>
            <div className="previs-inspector-advanced__body" data-canvas-no-zoom data-canvas-wheel-scroll>
                <div className="previs-inspector-note">按成片机位检查整段路径。人物按体型、站位和朝向估算。</div>
                {subject ? (
                    <>
                        <Select size="small" aria-label="复核主体" value={subject.id} options={actors.map((o) => ({ value: o.id, label: "主体 · " + o.name }))} onChange={setSubject} />
                        {partners.length > 0 ? (
                            <Select size="small" aria-label="对话轴线对象" value={partner?.id ?? ""} options={[{ label: "不检查对话轴线", value: "" }, ...partners.map((o) => ({ value: o.id, label: "对话 · " + o.name }))]} onChange={setPartner} />
                        ) : null}
                        <Select size="small" aria-label="推荐机位景别" value={targetSize} options={PREVIS_CAMERA_FOLLOW_SHOT_SIZES.map(({ value, label }) => ({ value, label }))} onChange={setSize} />
                    </>
                ) : (
                    <div className="previs-inspector-note">添加可见演员后可以推荐机位。</div>
                )}
                <div className="grid grid-cols-2 gap-2">
                    <Button size="small" disabled={busy || !camera} onClick={() => void run(false)}>
                        检查全镜
                    </Button>
                    <Button size="small" disabled={busy || !camera || !subject} onClick={() => void run(true)}>
                        推荐机位
                    </Button>
                </div>
                {busy ? (
                    <Button
                        size="small"
                        onClick={() => {
                            job.current++;
                            setProgress(undefined);
                        }}
                    >
                        取消检查 · {progress}%
                    </Button>
                ) : null}
                <div aria-live="polite" className="previs-inspector-note">
                    {message}
                    {result?.notes.map((note) => (
                        <div key={note}>{note}</div>
                    ))}
                    {result?.risks && (result.risks.length ? "发现 " + result.risks.length + " 段提示，点击时间定位" : "已检范围内未见明显风险")}
                    {result?.choices && (result.choices.length ? "按 " + result.time.toFixed(2) + " 秒的站位估算，采纳后新增静态镜头。" : "没有找到清晰的机位，可调整景别或站位后重试。")}
                </div>
                {result?.risks?.map(({ message: startLabel, start, end }) => (
                    <button key={startLabel + ":" + start} type="button" className="pv-path__link text-left" onClick={() => onSeek(start)}>
                        {start.toFixed(2)}
                        {end > start ? "–" + end.toFixed(2) : ""}s · {startLabel}
                    </button>
                ))}
                {result?.choices?.map((item) => (
                    <div key={item.angle} className="flex items-center gap-2">
                        <Framing item={item} />
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <strong>
                                {item.name} · {item.focalLength} mm · {item.score} 分
                            </strong>
                            <span className="previs-inspector-note">{item.reason}</span>
                            <Button size="small" aria-label={"采纳" + item.name + "机位"} onClick={() => onApply(applyPrevisSuggestion(scene, item))}>
                                新增镜头
                            </Button>
                        </div>
                    </div>
                ))}
            </div>
        </details>
    );
}
