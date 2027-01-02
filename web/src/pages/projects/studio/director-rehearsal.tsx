import { productionLabel } from "@/lib/drama/production-labels";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Checkbox, Select } from "antd";
import { Box, ChevronLeft, ChevronRight, Clapperboard, Pause, Play, RotateCcw } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { buildRehearsal, cueAt, staticCameraSides, type RehearsalCue } from "@/lib/drama/director-rehearsal";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { getDramaCanvas, type DramaEpisodeDetail, type DramaSegment, type DramaShot, type DramaStoryboardSettings } from "@/services/api/drama";
import { secondsLabel } from "./segment-parts";
import { StoryboardThumbnail } from "./storyboard-thumbnail";
import "./director-rehearsal.css";

type RehearsalProps = {
    detail: DramaEpisodeDetail;
    storyboard: DramaStoryboardSettings;
    current: DramaShot;
    aspectRatio: string;
    onSelect: (shot: DramaShot) => void;
    onPrevis: (segment: DramaSegment) => void;
    canvasOpening: boolean;
};

function shotNumber(shot: DramaShot) {
    return shot.sourceNumber || String(shot.position + 1).padStart(2, "0");
}

function clock(ms: number) {
    return [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60].map((x) => String(x).padStart(2, "0")).join(":");
}

/** 按需检查服务端最近一张已同步的画布。只保留来源与当前段一致的静态机位结果。 */
async function checkAxes(detail: DramaEpisodeDetail, aspectRatio: string, signal: AbortSignal) {
    const session = captureUserSession();
    const projectId = detail.episode.projectId;
    const { canvasId } = await getDramaCanvas(projectId, signal);
    if (!canvasId) throw new Error("还没有关联画布，请先在 3D 预演中布置演员和机位。");
    const [{ getRemoteCanvasProject }, { findDramaPrevisDraft, buildDramaPrevisScene }] = await Promise.all([import("@/services/api/user-data"), import("@/lib/canvas/drama-previs")]);
    assertCurrentUserSession(session);
    signal.throwIfAborted();
    const { project } = await getRemoteCanvasProject(canvasId);
    assertCurrentUserSession(session);
    signal.throwIfAborted();
    if (project.id !== canvasId || project.projectId !== projectId) throw new Error("画布的短剧关联已变化，请刷新后重试。");
    const sides = new Map<string, number>();
    let stale = 0;
    for (const segment of detail.segments) {
        const saved = findDramaPrevisDraft(project.nodes, project.previsScenes ?? [], projectId, segment.id);
        if (!saved?.scene.dramaSource) continue;
        const fresh = buildDramaPrevisScene({ episode: detail.episode, segment, shots: detail.shots, aspectRatio, sourceNodeId: saved.node.id });
        if (fresh.dramaSource?.signature !== saved.scene.dramaSource.signature) {
            stale++;
            continue;
        }
        for (const [key, value] of staticCameraSides(saved.scene)) if (segment.shotIds.includes(key)) sides.set(key, value);
    }
    return { sides, stale };
}

const CueList = memo(function CueList({ cues, index, onSeek }: { cues: RehearsalCue[]; index: number; onSeek: (ms: number) => void }) {
    const [onlyNotes, setOnlyNotes] = useState(false);
    const track = useRef<HTMLDivElement>(null);
    const flagged = cues.filter((cue) => cue.notes.length);
    useEffect(() => {
        const container = track.current;
        const selected = container?.querySelector<HTMLButtonElement>("button[aria-current='true']");
        if (!selected || !container) return;
        if (selected.offsetTop < container.scrollTop || selected.offsetTop + selected.offsetHeight > container.scrollTop + container.clientHeight) container.scrollTop = Math.max(0, selected.offsetTop - container.clientHeight / 3);
    }, [index, onlyNotes]);
    return (
        <div className="drama-rehearsal-list">
            <header>
                <strong>{cues.length} 镜</strong>
                <Checkbox checked={onlyNotes} onChange={(event) => setOnlyNotes(event.target.checked)}>
                    只看建议（{flagged.length} 镜）
                </Checkbox>
            </header>
            <div ref={track} className="thin-scrollbar">
                {onlyNotes && !flagged.length && <p>当前规则没有命中提醒。</p>}
                {(onlyNotes ? flagged : cues).map((item) => (
                    <button type="button" key={item.shot.id} aria-current={item === cues[index]} onClick={() => onSeek(item.start)}>
                        <time>{clock(item.start)}</time>
                        <span>
                            <strong>
                                镜 {shotNumber(item.shot)} · {item.shot.shotSize || "景别未填"}
                            </strong>
                            <small>{item.shot.action || item.shot.dialogue || item.shot.scene || "空镜头"}</small>
                        </span>
                        {item.notes.length > 0 ? <b>{item.notes.length} 条</b> : <time>{secondsLabel(item.end - item.start)}</time>}
                    </button>
                ))}
            </div>
        </div>
    );
});

// 占位朗读只使用浏览器声明的本机中文语音，不提交模型，也不保存为配音成果。
function useLocalReadout(dialogue: string, shotId: string, playing: boolean, speed: number) {
    const [voice, setVoice] = useState<SpeechSynthesisVoice>();
    const [enabled, setEnabled] = useState(false);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        const synth = window.speechSynthesis;
        if (!synth || !window.SpeechSynthesisUtterance) return;
        const refresh = () => setVoice(synth.getVoices().find((v) => v.localService && /^zh([-_]|$)/i.test(v.lang)));
        refresh();
        synth.addEventListener("voiceschanged", refresh);
        return () => synth.removeEventListener("voiceschanged", refresh);
    }, []);
    useEffect(() => {
        if (!voice || !playing || !enabled || !dialogue.trim()) return;
        const synth = window.speechSynthesis;
        const line = new SpeechSynthesisUtterance(dialogue);
        line.voice = voice;
        line.lang = voice.lang;
        line.rate = speed;
        line.onerror = () => {
            setFailed(true);
            setEnabled(false);
        };
        synth.speak(line);
        return () => {
            line.onerror = null;
            synth.cancel();
        };
    }, [dialogue, shotId, voice, playing, enabled, speed]);
    return (
        <Checkbox
            checked={enabled && !!voice}
            disabled={!voice}
            onChange={(e) => {
                setFailed(false);
                setEnabled(e.target.checked);
            }}
        >
            {failed ? "朗读失败，可重试" : voice ? "本机占位朗读" : "无本机中文语音"}
        </Checkbox>
    );
}

function RehearsalPlayer({ detail, current, storyboard, aspectRatio, onSelect, onPrevis, canvasOpening, close }: RehearsalProps & { close: () => void }) {
    const { episode, shots, segments } = detail;
    const axis = useQuery({
        queryKey: [
            "drama",
            getActiveUserScope(),
            episode.projectId,
            "rehearsal",
            episode.id,
            episode.revision,
            aspectRatio,
            segments.map((s) => [s.id, s.revision, s.request.firstFrameResourceId, s.request.references.filter((r) => r.sent).map((r) => r.resourceId)]),
        ],
        queryFn: ({ signal }) => checkAxes(detail, aspectRatio, signal),
        enabled: false,
        gcTime: 0,
        retry: false,
    });
    const plan = useMemo(() => buildRehearsal(shots, segments, storyboard, axis.isError || axis.isFetching ? undefined : axis.data?.sides), [shots, segments, storyboard, axis.isError, axis.isFetching, axis.data]);
    const { cues, durationMs } = plan;
    const [time, setTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [speed, setSpeed] = useState(1);
    const index = cueAt(cues, time);
    const cue = cues[index];
    const shot = cue.shot;
    const readout = useLocalReadout(shot.dialogue, shot.id, playing, speed);
    const seek = useCallback((ms: number) => {
        setPlaying(false);
        setTime(ms);
    }, []);
    useEffect(() => {
        if (!playing) return;
        let tick = performance.now();
        const timer = window.setInterval(() => {
            const now = performance.now();
            const delta = (now - tick) * speed;
            tick = now;
            setTime((old) => Math.min(durationMs, old + delta));
        }, 80);
        const hide = () => {
            if (document.hidden) setPlaying(false);
        };
        document.addEventListener("visibilitychange", hide);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", hide);
        };
    }, [playing, speed, durationMs]);
    useEffect(() => {
        if (time >= durationMs) setPlaying(false);
    }, [time, durationMs]);

    return (
        <div className="drama-rehearsal">
            <div className="drama-rehearsal-summary">
                <strong>
                    {clock(durationMs)} · 平均镜长 {secondsLabel(durationMs / cues.length)} · 目标 {secondsLabel(plan.targetMs)}
                </strong>
                <span>{Array.from(plan.sizes, ([name, count]) => name + " " + count).join("　") || "未填写景别"}</span>
            </div>
            <div className="drama-rehearsal-main">
                <div className="drama-rehearsal-player">
                    <div className="drama-rehearsal-screen">
                        {cue.frame && <StoryboardThumbnail resourceId={cue.frame} alt="本段参考" visible />}
                        <header>
                            <span>
                                镜 {shotNumber(shot)} · {cue.frame ? "段参考图" : "分镜脚本"}
                            </span>
                            <span>{[shot.shotSize, shot.camera, aspectRatio].filter(Boolean).join(" · ")}</span>
                        </header>
                        <section className="thin-scrollbar">
                            <strong>{shot.scene || cue.segment?.title || shot.segmentTitle}</strong>
                            <p>{shot.action || shot.imagePrompt || shot.sourceQuote}</p>
                        </section>
                        <footer className="thin-scrollbar">
                            {shot.dialogue && (
                                <span>
                                    {shot.speaker && <b>{shot.speaker}　</b>}
                                    {shot.dialogue}
                                </span>
                            )}
                        </footer>
                    </div>
                    <div className="drama-rehearsal-transport">
                        <input type="range" min={0} max={durationMs} step={1} aria-label="整集预演进度" aria-valuetext={secondsLabel(time)} value={Math.round(time)} onChange={(e) => seek(Number(e.target.value))} />
                        <div>
                            <Button size="small" aria-label="上一镜" icon={<ChevronLeft size={15} />} disabled={!index} onClick={() => seek(cues[index - 1].start)} />
                            <Button
                                size="small"
                                type="primary"
                                icon={playing ? <Pause size={14} /> : time >= durationMs ? <RotateCcw size={14} /> : <Play size={14} />}
                                onClick={() => {
                                    if (time >= durationMs) setTime(0);
                                    setPlaying(!playing);
                                }}
                            >
                                {playing ? "暂停" : time >= durationMs ? "重播" : "播放"}
                            </Button>
                            <Button size="small" aria-label="下一镜" icon={<ChevronRight size={15} />} disabled={index === cues.length - 1} onClick={() => seek(cues[index + 1].start)} />
                            <time>
                                {clock(time)} / {clock(durationMs)}
                            </time>
                            <Select size="small" aria-label="预演倍速" value={speed} onChange={setSpeed} options={[0.5, 1, 1.5, 2].map((value) => ({ value, label: value + "×" }))} />
                            {readout}
                        </div>
                    </div>
                    <div className="drama-rehearsal-notes thin-scrollbar">
                        <header>
                            <strong>
                                镜 {shotNumber(shot)} · {cue.estimated ? "估计镜长" : "镜长"} {secondsLabel(cue.end - cue.start)}
                            </strong>
                            {cue.lineMs > 0 && (
                                <span>
                                    台词含气口约 {secondsLabel(cue.lineMs)} · {plan.rule.speechRate} 字/秒
                                </span>
                            )}
                            <Button
                                size="small"
                                onClick={() => {
                                    onSelect(shot);
                                    close();
                                }}
                            >
                                定位分镜
                            </Button>
                        </header>
                        {cue.prior && (
                            <p>
                                承接镜 {shotNumber(cue.prior)}　{cue.prior.action || cue.prior.dialogue || cue.prior.scene}
                            </p>
                        )}
                        {cue.tail && (
                            <div className="drama-rehearsal-tail">
                                <StoryboardThumbnail resourceId={cue.tail} alt="上段尾帧" visible />
                                <span>{cue.usedTail ? "本段请求已引用上段尾帧" : "同场上一段尾帧，仅供比对"}</span>
                            </div>
                        )}
                        {cue.notes.map((note) => (
                            <p key={note} className="drama-rehearsal-advice">
                                {note}
                            </p>
                        ))}
                        {!cue.notes.length && <p>本镜暂无脚本提醒。画面与表演请结合成片核对。</p>}
                    </div>
                </div>
                <CueList cues={cues} index={index} onSeek={seek} />
            </div>
            <footer className="drama-rehearsal-tools">
                <Button
                    size="small"
                    loading={axis.isFetching}
                    onClick={() => {
                        setPlaying(false);
                        void axis.refetch();
                    }}
                >
                    检查越轴
                </Button>
                <Button
                    size="small"
                    loading={canvasOpening}
                    disabled={!cue.segment}
                    icon={<Box size={14} />}
                    onClick={() => {
                        if (cue.segment) {
                            close();
                            onPrevis(cue.segment);
                        }
                    }}
                >
                    本段 3D 预演
                </Button>
                <Button size="small" type="text" onClick={() => seek(cues.find((c) => c.shot.id === current.id)?.start ?? 0)}>
                    回到所选镜头
                </Button>
                <small role="status">
                    {axis.isFetching
                        ? "正在读取最近同步的精修画布…"
                        : axis.isError
                          ? axis.error.message
                          : axis.data
                            ? (plan.axisPairs ? "已核对 " + plan.axisPairs + " 组相邻机位。" : "缺少同段双人静态站位与有效相邻机位，无法判断越轴。") + (axis.data.stale ? " 已跳过 " + axis.data.stale + " 段过期预演。" : "")
                            : "按脚本时长预演，参考图仅供示意。越轴检查按需读取最近同步的精修画布，仅核对同段双人静态机位。"}
                </small>
            </footer>
        </div>
    );
}

export function DirectorRehearsal(props: RehearsalProps) {
    const [open, setOpen] = useState(false);
    const close = () => setOpen(false);
    return (
        <>
            <Button
                size="small"
                type="text"
                icon={<Clapperboard size={14} />}
                disabled={!props.detail.shots.length}
                onClick={(event) => {
                    event.currentTarget
                        .closest(".drama-director")
                        ?.querySelectorAll("video")
                        .forEach((media) => media.pause());
                    setOpen(true);
                }}
            >
                {productionLabel("rehearse")}
            </Button>
            {open && props.detail.shots.length > 0 && (
                <AppModal open centered rootClassName="drama-root" width="min(1080px, calc(100vw - 24px))" title={"第 " + props.detail.episode.number + " 集 · 导演预演"} footer={null} onCancel={close}>
                    <RehearsalPlayer key={props.detail.episode.id + ":" + props.detail.episode.revision} {...props} close={close} />
                </AppModal>
            )}
        </>
    );
}
