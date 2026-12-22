import { useEffect, useRef, useState, type RefObject } from "react";
import { App, Button, Checkbox, Segmented, Select } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { AppModal } from "@/components/ui/product/app-modal";
import { previsReferencePlan, previsSamplePoints } from "@/lib/canvas/drama-previs";
import { createDramaCoverage } from "@/lib/canvas/previs/previs-shot-tools";
import { compilePrevisPrompt, cameraMoveLabels, shotSizeLabels } from "@/lib/canvas/previs/previs-prompt-compiler";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { getDramaEpisode, updateDramaSegmentReferences, type DramaSegment } from "@/services/api/drama";
import { uploadResourceFile } from "@/services/api/resources";
import type { CanvasDramaRef } from "@/types/canvas";
import type { PrevisCanvasExport, PrevisScene, PrevisShot } from "@/types/previs";
import type { PrevisViewportHandle } from "./previs-viewport";
import "./previs-contact-sheet.css";

type Frame = { key: string; name: string; shot: PrevisShot; point: string; time: number; description: string; sourceDramaShotId?: string };
type Preview = { image: Blob; url: string; resourceId?: string };
const angles = { pair: "双人全景", reverse: "正反打", over: "过肩", close: "主角特写", reaction: "听者反应", wide: "环境交代", group: "多人全景" };
const reason = (e: unknown) => (e instanceof Error ? e.message : "操作未完成，请重试");

async function downloadPage(title: string, items: (Frame & Preview)[], page: number) {
    const canvas = document.createElement("canvas");
    const cols = Math.min(3, items.length);
    canvas.width = cols * 532 + 32;
    canvas.height = 94 + Math.ceil(items.length / cols) * 386;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建联络表");
    ctx.fillStyle = "#171c22";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "white";
    ctx.font = "600 24px sans-serif";
    ctx.fillText(title + "   /   " + String(page + 1).padStart(2, "0"), 32, 47, canvas.width - 64);
    for (const [i, frame] of items.entries()) {
        const image = await createImageBitmap(frame.image);
        const left = 32 + (i % cols) * 532,
            top = 72 + Math.floor(i / cols) * 386;
        const scale = Math.min(512 / image.width, 294 / image.height);
        ctx.fillStyle = "#0c1015";
        ctx.fillRect(left, top, 512, 294);
        ctx.drawImage(image, left + (512 - image.width * scale) / 2, top + (294 - image.height * scale) / 2, image.width * scale, image.height * scale);
        image.close();
        ctx.fillStyle = "white";
        ctx.font = "600 19px sans-serif";
        ctx.fillText(frame.name, left, top + 322, 508);
        ctx.fillStyle = "#b7c6ce";
        ctx.font = "16px sans-serif";
        ctx.fillText(frame.description + " · " + frame.time.toFixed(2) + "s", left, top + 350, 508);
    }
    const link = document.createElement("a");
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("无法导出联络表"))), "image/png"));
    link.href = URL.createObjectURL(blob);
    link.download = title + "-联络表-" + (page + 1) + ".png";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

type Props = {
    scene: PrevisScene;
    dramaRef?: CanvasDramaRef;
    viewport: RefObject<PrevisViewportHandle | null>;
    actorId?: string;
    playhead: number;
    aspect?: number;
    onCoverage: (scene: PrevisScene) => void;
    onSend: (output: PrevisCanvasExport) => Promise<void>;
    onClose: () => void;
};
export function PrevisContactSheet({ scene, dramaRef, viewport, actorId, playhead, aspect, onCoverage, onSend, onClose }: Props) {
    const { message } = App.useApp();
    const client = useQueryClient();
    const actors = scene.objects.filter((a) => a.visible && (a.kind === "actor" || a.primitive === "character")).map((a) => ({ label: a.name, value: a.id }));
    const [first, setFirst] = useState(actorId || actors[0]?.value);
    const [second, setSecond] = useState(actors.find((a) => a.value !== first)?.value);
    const [selected, setSelected] = useState(scene.shots.map((s) => s.id));
    const [mode, setMode] = useState<"start" | "ends" | "all">("start");
    const [previews, setPreviews] = useState<Record<string, Preview>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [omit, setOmit] = useState<string[]>([]);
    const [status, setStatus] = useState("");
    const [error, setError] = useState("");
    const [prepared, setPrepared] = useState<{ segment: DramaSegment; number: number }>();
    const [sent, setSent] = useState<string[]>([]);
    const running = useRef<AbortController | null>(null);
    const urls = useRef(new Set<string>());
    const busy = !!status;
    const locked = busy || !!prepared;
    const frames = scene.shots
        .filter((s) => selected.includes(s.id))
        .flatMap((shot) => {
            const camera = scene.cameras.find((c) => c.id === shot.cameraId);
            const movement = camera?.moves?.length ? "组合运镜" : cameraMoveLabels[shot.cameraMove];
            const description = [camera?.name, shotSizeLabels[shot.shotSize], movement, shot.duration.toFixed(2) + "s"].filter(Boolean).join(" · ");
            return previsSamplePoints(shot, mode).map((p) => ({ key: shot.id + ":" + p.time, shot, name: shot.name + " · " + p.name, sourceDramaShotId: shot.sourceDramaShotId, description, time: p.time, point: p.name }));
        });
    const picked = frames.filter((f) => previews[f.key] && !omit.includes(f.key)).map((f) => ({ ...f, ...previews[f.key] }));
    const missing = frames.filter((f) => !previews[f.key]);
    const source = dramaRef?.kind === "segment" && dramaRef.projectId && dramaRef.episodeId && dramaRef.id ? dramaRef : null;
    useEffect(() => {
        const cache = urls.current;
        return () => {
            running.current?.abort();
            cache.forEach((url) => URL.revokeObjectURL(url));
        };
    }, []);
    function coverage(preset: keyof typeof angles) {
        try {
            const next = createDramaCoverage(scene, preset, first || "", second || "", playhead, aspect);
            onCoverage(next);
            setSelected(next.shots.slice(scene.shots.length).map((s) => s.id));
            setError("");
        } catch (e) {
            setError(reason(e));
        }
    }
    async function perform(label: string, work: (signal: AbortSignal) => Promise<void>) {
        if (running.current) return;
        const controller = new AbortController();
        running.current = controller;
        setStatus(label);
        setError("");
        try {
            await work(controller.signal);
        } catch (e) {
            if (!controller.signal.aborted) setError(reason(e));
        } finally {
            running.current = null;
            setStatus("");
        }
    }
    async function render(signal: AbortSignal) {
        for (const [i, f] of missing.entries()) {
            signal.throwIfAborted();
            setStatus("出图 " + (i + 1) + " / " + missing.length);
            try {
                if (!viewport.current) throw new Error("视口未就绪");
                const image = await viewport.current.capture("beauty", { shotId: f.shot.id, time: f.time, longEdge: 1280, signal });
                signal.throwIfAborted();
                const url = URL.createObjectURL(image);
                urls.current.add(url);
                setPreviews((prev) => ({ ...prev, [f.key]: { image, url } }));
                setErrors((prev) => ({ ...prev, [f.key]: "" }));
            } catch (e) {
                if (signal.aborted) return;
                setErrors((prev) => ({ ...prev, [f.key]: reason(e) }));
            }
            await new Promise((resolve) => window.requestAnimationFrame(resolve));
        }
    }
    async function checkTarget(signal: AbortSignal) {
        if (!source?.episodeId) return;
        const data = await getDramaEpisode(source.projectId, source.episodeId, signal);
        const segment = data.segments.find((s) => s.id === source.id);
        if (!segment || data.episode.projectId !== source.projectId || data.episode.id !== source.episodeId) throw new Error("来源段已变动，请重新从制作台进入");
        previsReferencePlan(segment, picked);
        setPrepared({ segment, number: data.episode.number });
    }
    async function save() {
        if (!source?.episodeId || !prepared) return;
        const session = captureUserSession();
        const { segment } = prepared;
        const images = previsReferencePlan(segment, picked);
        for (const [i, f] of picked.entries()) {
            setStatus("上传 " + (i + 1) + " / " + picked.length);
            assertCurrentUserSession(session);
            let resourceId = f.resourceId;
            if (!resourceId) {
                const uploaded = await uploadResourceFile(f.image, "image", { fileName: f.name + ".png", expectedUserId: session.userId, signal: session.signal });
                if (!uploaded.id || uploaded.status !== "ready") throw new Error("图片未就绪，请重试");
                resourceId = uploaded.id;
                setPreviews((prev) => ({ ...prev, [f.key]: { ...prev[f.key], resourceId } }));
            }
            images.push({ resourceId, name: f.name });
        }
        assertCurrentUserSession(session);
        setStatus("写入参考图");
        const fresh = await getDramaEpisode(source.projectId, source.episodeId, session.signal);
        const target = fresh.segments.find((s) => s.index === segment.index);
        if (!target || target.id !== segment.id || target.revision !== segment.revision) {
            setPrepared(undefined);
            throw new Error("上传期间剧情段有变化，请重新核对后回填");
        }
        previsReferencePlan(target, picked);
        assertCurrentUserSession(session);
        const result = await updateDramaSegmentReferences(source.projectId, source.episodeId, segment.index, { referenceImages: images, expectedRevision: segment.revision });
        if (!result.saved) throw new Error("参考图未保存，请重新核对");
        void client.invalidateQueries({ queryKey: ["drama", source.projectId] });
        void message.success("已追加 " + picked.length + " 张剧情段参考图");
        setOmit((old) => [...old, ...picked.map((f) => f.key)]);
        setPrepared(undefined);
    }
    function send(shot: PrevisShot) {
        const a = picked.find((f) => f.shot.id === shot.id && f.point === "首帧");
        const b = picked.find((f) => f.shot.id === shot.id && f.point === "尾帧");
        if (!a) return;
        void perform("加入画布", async () => {
            await onSend({ kind: "screenshot", sceneId: scene.id, shotId: shot.id, title: shot.name, timecode: "首帧", prompt: compilePrevisPrompt(scene, shot), renderMode: "beauty", duration: shot.duration, image: a.image, endImage: b?.image });
            setSent((prev) => [...prev, shot.id + (b ? "ends" : "start")]);
            void message.success("已创建画布视频节点，选择支持对应帧的模型后可生成");
        });
    }
    return (
        <AppModal
            open
            centered
            getContainer={false}
            title="分镜联络表"
            width="min(1200px, calc(100vw - 20px))"
            footer={null}
            closable={!busy}
            onCancel={() => {
                if (!busy) onClose();
            }}
        >
            <div className="pv-contacts" data-canvas-no-zoom data-canvas-wheel-scroll>
                <aside>
                    <strong>按站位加机位</strong>
                    <span>当前 {playhead.toFixed(2)} 秒 · 只新增镜头</span>
                    <Select
                        getPopupContainer={(el) => el.parentElement!}
                        aria-label="主角"
                        value={first}
                        placeholder="主角"
                        options={actors}
                        disabled={locked}
                        onChange={(v) => {
                            setFirst(v);
                            if (v === second) setSecond(first);
                        }}
                    />
                    <Select getPopupContainer={(el) => el.parentElement!} aria-label="听者" value={second} placeholder="听者" options={actors.filter((a) => a.value !== first)} disabled={locked} onChange={setSecond} />
                    <div className="pv-angles">
                        {(Object.keys(angles) as (keyof typeof angles)[]).map((key) => (
                            <Button key={key} size="small" disabled={locked || (key === "group" ? actors.length < 3 : key === "wide" ? false : key === "close" ? !first : !first || !second)} onClick={() => coverage(key)}>
                                {angles[key]}
                            </Button>
                        ))}
                    </div>
                    <span>{actors.length === 0 ? "场内暂无可见演员，可先拍环境。添加演员后可使用人物机位。" : "特写选主角，反应选听者。多人全景需至少三位可见演员。"}</span>
                    <Checkbox
                        checked={selected.length === scene.shots.length}
                        indeterminate={selected.length > 0 && selected.length < scene.shots.length}
                        disabled={locked}
                        onChange={(e) => setSelected(e.target.checked ? scene.shots.map((s) => s.id) : [])}
                    >
                        全部镜头 · {scene.shots.length}
                    </Checkbox>
                    {scene.shots.map((s) => (
                        <Checkbox key={s.id} checked={selected.includes(s.id)} disabled={locked} onChange={(e) => setSelected(e.target.checked ? [...selected, s.id] : selected.filter((id) => id !== s.id))}>
                            {s.name}
                        </Checkbox>
                    ))}
                </aside>
                <main>
                    <div className="pv-contact-bar">
                        <Segmented
                            disabled={locked}
                            options={[
                                { label: "首帧", value: "start" },
                                { label: "首尾帧", value: "ends" },
                                { label: "首中尾", value: "all" },
                            ]}
                            value={mode}
                            onChange={setMode}
                        />
                        <Button type="primary" disabled={locked || !missing.length} onClick={() => void perform("出图", render)}>
                            {missing.length ? (missing.some((f) => errors[f.key]) ? "重试未完成 " : "渲染 ") + missing.length + " 帧" : frames.length ? "渲染完成" : "请选择镜头"}
                        </Button>
                        {status.startsWith("出图") && <Button onClick={() => running.current?.abort()}>停止</Button>}
                        <span role="status">{status || "选中 " + picked.length + " / " + frames.length + " 帧"}</span>
                    </div>
                    {error && <p role="alert">{error}</p>}
                    {prepared ? (
                        <div className="pv-contact-confirm">
                            <strong>
                                第 {prepared.number} 集 · 第 {prepared.segment.index + 1} 段 · {prepared.segment.title}
                            </strong>
                            <p>
                                保留原有 {prepared.segment.request.references.length} 张参考，追加下方勾选的 {picked.length} 张。模型容量 {prepared.segment.request.referenceCapacity} 张。提示词和受影响的视频可能标记为过期。不会直接生成视频。
                            </p>
                            <Button
                                disabled={busy}
                                onClick={() => {
                                    setPrepared(undefined);
                                    setError("");
                                }}
                            >
                                返回选图
                            </Button>
                            <Button type="primary" disabled={busy} onClick={() => void perform("上传", save)}>
                                确认追加
                            </Button>
                        </div>
                    ) : (
                        <div className="pv-contact-bar">
                            {source && (
                                <Button disabled={busy || !picked.length} onClick={() => void perform("核对来源段", checkTarget)}>
                                    回填剧情段参考图
                                </Button>
                            )}
                            {Array.from({ length: Math.ceil(picked.length / 12) }, (_, i) => (
                                <Button key={i} disabled={busy} onClick={() => void perform("导出中", () => downloadPage(scene.title, picked.slice(i * 12, i * 12 + 12), i))}>
                                    导出联络表 {picked.length > 12 ? i + 1 : ""} PNG
                                </Button>
                            ))}
                            <span>勾选首尾帧可在画布新建视频节点</span>
                        </div>
                    )}
                    <div className="pv-contact-grid">
                        {frames.map((frame) => {
                            const preview = previews[frame.key];
                            const start = frame.point === "首帧" && preview && !omit.includes(frame.key);
                            const end = picked.some((f) => f.shot === frame.shot && f.point === "尾帧");
                            const added = sent.includes(frame.shot.id + (end ? "ends" : "start"));
                            return (
                                <section key={frame.key}>
                                    <button
                                        type="button"
                                        disabled={locked || !preview}
                                        aria-label={frame.name}
                                        aria-pressed={!!preview && !omit.includes(frame.key)}
                                        onClick={() => setOmit((prev) => (prev.includes(frame.key) ? prev.filter((id) => id !== frame.key) : [...prev, frame.key]))}
                                    >
                                        {preview ? <img src={preview.url} alt={frame.name} /> : <span>{errors[frame.key] || "待渲染"}</span>}
                                        <strong>{frame.name}</strong>
                                        <small>
                                            {frame.description} · {frame.time.toFixed(2)}s
                                        </small>
                                    </button>
                                    {start && (
                                        <Button size="small" disabled={locked || added} onClick={() => send(frame.shot)}>
                                            {added ? "已加入画布" : end ? "首尾帧转视频节点" : "首帧转视频节点"}
                                        </Button>
                                    )}
                                </section>
                            );
                        })}
                    </div>
                </main>
            </div>
        </AppModal>
    );
}
