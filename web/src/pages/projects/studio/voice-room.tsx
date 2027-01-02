import { productionLabel } from "@/lib/drama/production-labels";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { App, Button, Checkbox, Input, InputNumber, Popconfirm, Select, Slider } from "antd";
import { AudioLines, Headphones, Mic, Pause, Play, RotateCcw, Volume2 } from "lucide-react";
import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { audioVoiceOptionsForConfig } from "@/lib/audio-generation";
import { canvasThemes } from "@/lib/canvas-theme";
import { cutDubTrack, cutLayout, cutTimecode, type CutDub } from "@/lib/drama/episode-cut";
import { voiceAnchor, type VoiceSettings, type VoiceVersion } from "@/lib/drama/voice-room";
import { isActiveVoice } from "@/lib/drama/voice-batch";
import { workspaceTeamId } from "@/lib/workspace-routes";
import type { DramaCast, DramaEpisodeDetail } from "@/services/api/drama";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { modelOptionName } from "@/stores/use-config-store";
import { CutAudioMonitor, useCutUrl } from "@/components/cut/cut-preview";
import { CutTimedBlock, CutWaveform } from "@/components/cut/cut-track-block";
import { useVoiceRoom } from "./use-voice-room";
import { VoiceBatches } from "./voice-batches";
import "@/components/cut/episode-cut.css";
import "./voice-room.css";

type VoiceRoomProps = { projectId: string; detail: DramaEpisodeDetail; cast: DramaCast[]; onOpenFinal: () => void };
type Room = ReturnType<typeof useVoiceRoom>;
type Row = Room["rows"][number];
const clock = (ms: number) => (ms / 1000).toFixed(2) + " 秒";
const palette = ["audio", "video", "image", "script", "character", "text"];
const accent = (index: number) => ({ "--track-ink": "var(--cn-type-" + palette[index % palette.length] + ")" }) as CSSProperties;

export function VoiceRoom(props: VoiceRoomProps) {
    return <VoiceDesk key={props.projectId + ":" + props.detail.episode.id} {...props} />;
}

function VoiceDesk({ projectId, detail, cast, onOpenFinal }: VoiceRoomProps) {
    const { modal } = App.useApp();
    const room = useVoiceRoom(projectId, detail, cast);
    const { editor, rows, batch, progress, running } = room;
    const [actor, setActor] = useState("");
    const [id, select] = useState("");
    const [take, pick] = useState("");
    const [listen, setListen] = useState("");
    const [captions, setCaptions] = useState(true);
    const [playing, setPlaying] = useState(false);
    const [review, setReview] = useState(false);
    const [background, setBackground] = useState(false);
    const [chosen, setChosen] = useState<string[]>([]);
    const actors = useMemo(() => [...new Map(rows.map((row) => [row.actor, row])).values()], [rows]);
    const filtered = rows.filter((row) => !actor || row.actor === actor);
    const current = filtered.find((row) => row.id === id) ?? filtered[0] ?? rows[0];
    const version = current?.versions.find((v) => v.taskId === take) ?? current?.versions[0];
    const src = useCutUrl(version?.asset, editor.key);
    const player = useRef<HTMLAudioElement>(null);
    const [audioError, setAudioError] = useState("");
    useEffect(() => {
        if (!version || listen !== version.taskId || !src.url || !player.current) return;
        void player.current.play().catch((error) => {
            if (error.name !== "AbortError") setAudioError("试听失败，请使用播放器重试");
        });
    }, [listen, version, src.url]);
    useEffect(() => {
        if (playing) player.current?.pause();
    }, [playing]);
    function focus(row: Row, play?: VoiceVersion) {
        if (actor && row.actor !== actor) setActor("");
        if (play || id !== row.id) {
            pick(play?.taskId ?? "");
            setListen(play?.taskId ?? "");
            setAudioError("");
        }
        if (play) {
            setPlaying(false);
            if (version?.taskId === play.taskId && player.current) {
                player.current.currentTime = 0;
                void player.current.play().catch(() => setAudioError("请使用播放器重试"));
            }
        }
        select(row.id);
    }

    const clipDuration = cutLayout(editor.cut.clips).at(-1)?.end ?? 0;
    const duration = Math.max(1, clipDuration || room.duration);
    const editable = editor.ready && !playing;
    const busy = !!running || !!batch || background;
    const sendable = rows.filter((r) => !r.state.pending && !r.queued);
    const missing = sendable.filter((r) => !r.versions.length && !r.produced);
    const changed = sendable.filter((r) => r.changed && !r.matching && !r.produced);
    const selected = sendable.filter((r) => chosen.includes(r.id));
    const count = rows.filter((row) => row.adopted).length;
    const unresolved = useMemo(() => {
        const known = new Set(rows.map((row) => row.id));
        const tracks = cutDubTrack(editor.cut.clips).filter(({ dub }) => !known.has(dub.lineId));
        const ids = new Set(tracks.map(({ dub }) => dub.lineId));
        for (const [id, state] of Object.entries(room.draft.lines)) {
            if (!known.has(id) && (state.versions?.length || state.pending || state.edit)) ids.add(id);
        }
        return { tracks, ids: [...ids] };
    }, [rows, editor.cut.clips, room.draft.lines]);
    const placements = sendable.flatMap((row) => {
        const version = row.versions[0];
        if (row.adopted || !row.anchor || version?.signature !== row.plan.signature || version.asset.durationMs > row.availableMs) return [];
        return [{ clipId: row.anchor.clipId, dub: { lineId: row.id, versionId: version.taskId, sourceMs: row.anchor.sourceMs, asset: version.asset, volume: 1, caption: captions ? version.text : undefined } }];
    });
    const picker = { config: room.config, capability: "audio" as const, disabled: busy, showSelectedPrice: false, fullWidth: true };
    function place(row: Row, dub: CutDub, anchor = row.anchor) {
        if (!anchor || !editable) return;
        const apply = () => editor.change({ type: "dub", placements: [{ clipId: anchor.clipId, dub: { ...dub, sourceMs: anchor.sourceMs, offsetMs: undefined, endOffsetMs: undefined } }] });
        if (!row.adopted && unresolved.tracks.some((track) => track.startMs < row.startMs + dub.asset.durationMs && track.startMs + track.playMs > row.startMs)) {
            modal.confirm({ title: "这段时间已有待核对的配音", content: "继续采用会同时播放两条录音。可先在待核对配音中移出旧轨。", okText: "保留两条", cancelText: "取消", onOk: apply });
        } else apply();
    }
    function move(row: Row, time: number) {
        const ms = Math.round(Math.min(duration - 1, Math.max(0, time)));
        const anchor = voiceAnchor(editor.cut.clips, ms);
        if (row.adopted && anchor) place(row, row.adopted.dub, anchor);
        void room.update(row.id, { anchor, time: anchor ? undefined : ms });
    }
    const storageIssue = room.storage && room.storage !== "正在保存…";
    const serverCount = room.server.data?.lines?.filter(isActiveVoice).length ?? 0;
    const backgroundControls = !workspaceTeamId && (
        <>
            <Button
                disabled={busy || !!storageIssue}
                onClick={() => {
                    player.current?.pause();
                    setPlaying(false);
                    setBackground(true);
                }}
            >
                {productionLabel("voiceBatch")}
                {serverCount ? " · " + serverCount + " 句进行中" : ""}
            </Button>
            {background && (
                <VoiceBatches
                    room={room}
                    projectId={projectId}
                    episode={detail.episode}
                    chosen={chosen}
                    close={() => setBackground(false)}
                    onImport={(row, version) => {
                        setBackground(false);
                        focus(row, version);
                    }}
                />
            )}
        </>
    );
    const reviewTools = unresolved.ids.length > 0 && (
        <>
            <Button
                size="small"
                disabled={busy || !editor.ready}
                onClick={() => {
                    player.current?.pause();
                    setPlaying(false);
                    setReview(true);
                }}
            >
                待核对配音 {unresolved.ids.length}
            </Button>
            {review && <ReviewVoices room={room} ids={unresolved.ids} current={current} close={() => setReview(false)} />}
        </>
    );
    if (!room.ready)
        return (
            <div className="voice-blank">
                {room.storage || "正在读取本机配音…"}
                {storageIssue && <Button onClick={room.retry}>重试</Button>}
            </div>
        );
    if (!current)
        return (
            <div className="voice-blank">
                <Mic size={28} />
                <strong>这集还没有台词</strong>在分镜里填写对白、旁白或画外音后，配音间会自动分句。
                {reviewTools}
                {backgroundControls}
            </div>
        );
    return (
        <div className="voice-desk">
            <div className="voice-tools">
                <strong>
                    <AudioLines size={19} /> 配音间
                </strong>
                <span>
                    已采用 {count} / {rows.length}
                </span>
                <div className="voice-model">
                    <ModelPicker {...picker} value={room.model} placeholder="本集默认模型" onChange={(model) => void room.save({ model })} />
                </div>
                <div className="voice-actions">
                    {backgroundControls}
                    {running ? (
                        <Button onClick={room.stop}>本句结束后停止</Button>
                    ) : (
                        <>
                            {!!selected.length && (
                                <Button
                                    onClick={() =>
                                        void room.request(
                                            "生成所选台词",
                                            selected.map((r) => r.plan),
                                        )
                                    }
                                >
                                    生成所选 {selected.length}
                                </Button>
                            )}
                            <Button
                                disabled={!changed.length}
                                onClick={() =>
                                    void room.request(
                                        "重做已变更的台词",
                                        changed.map((r) => r.plan),
                                    )
                                }
                            >
                                仅变更 {changed.length}
                            </Button>
                            <Button
                                disabled={!sendable.length}
                                onClick={() =>
                                    void room.request(
                                        "整集重新生成",
                                        sendable.map((r) => r.plan),
                                    )
                                }
                            >
                                生成整集
                            </Button>
                            <Button
                                type="primary"
                                disabled={!missing.length}
                                onClick={() =>
                                    void room.request(
                                        "补齐缺失的配音",
                                        missing.map((r) => r.plan),
                                    )
                                }
                            >
                                补齐缺失 {missing.length}
                            </Button>
                        </>
                    )}
                    {placements.length > 0 && (
                        <Popconfirm
                            title={"批量采用 " + placements.length + " 句？"}
                            description={"仅放入已对齐且未超时的最新版，保留已采用的录音。" + (captions ? "同步生成无冲突的字幕。" : "本次不生成字幕。") + (unresolved.tracks.length ? "待核对的旧轨也会一起播放，请注意重叠。" : "")}
                            okText="放入剪辑"
                            cancelText="取消"
                            onConfirm={() => editor.change({ type: "dub", placements })}
                        >
                            <Button disabled={busy || !editable}>批量采用 {placements.length}</Button>
                        </Popconfirm>
                    )}
                    <Button disabled={busy || !!editor.storageError || !!storageIssue} onClick={onOpenFinal}>
                        去剪辑
                    </Button>
                </div>
            </div>
            <div className="voice-notices" aria-live="polite">
                {reviewTools}
                <span>{progress || "改词保存在本机。可选择后台配音，关页后继续生成。试听后分别采用到本机剪辑或后台成片。"}</span>
                <span>
                    {room.storage || editor.storageStatus || "本机草稿"}
                    {storageIssue && (
                        <Button size="small" onClick={room.retry}>
                            重试保存
                        </Button>
                    )}
                </span>
                {room.problem && <span role="alert">{room.problem}</span>}
                {editor.storageError && (
                    <span role="alert">
                        {editor.storageError}{" "}
                        <Button size="small" onClick={editor.draftReadFailed ? editor.retryRead : editor.retrySave}>
                            重试
                        </Button>
                    </span>
                )}
                {editor.sourceErrors.length > 0 && (
                    <span role="alert">
                        {editor.sourceErrors[0]}{" "}
                        <Button size="small" onClick={editor.retrySources}>
                            重读视频
                        </Button>
                    </span>
                )}
            </div>
            <div className="voice-split">
                <nav className="voice-actors" aria-label="按声音筛选">
                    <button type="button" aria-pressed={!actor} onClick={() => setActor("")}>
                        <Headphones size={16} />
                        全部声音 <span>{rows.length}</span>
                    </button>
                    {actors.map((item, index) => {
                        const group = rows.filter((r) => r.actor === item.actor);
                        return (
                            <button
                                type="button"
                                key={item.actor}
                                style={accent(index)}
                                aria-pressed={item.actor === actor}
                                onClick={() => {
                                    focus(group[0]);
                                    setActor(item.actor);
                                }}
                            >
                                <i />
                                <b>{item.name}</b>
                                <span>
                                    {group.filter((r) => r.versions.length).length}/{group.length}
                                </span>
                            </button>
                        );
                    })}
                </nav>
                <div className="voice-script">
                    <div className="voice-list-head">
                        <Checkbox
                            disabled={busy}
                            checked={filtered.every((r) => chosen.includes(r.id))}
                            onChange={(e) => setChosen(e.target.checked ? Array.from(new Set([...chosen, ...filtered.map((r) => r.id)])) : chosen.filter((id) => !filtered.some((r) => r.id === id)))}
                        >
                            选择当前列表
                        </Checkbox>
                        <span>{filtered.length} 句 · 按分镜顺序</span>
                    </div>
                    {filtered.map((row) => {
                        const isCurrent = row.id === current.id;
                        const latest = isCurrent ? version : row.versions[0];
                        const elapsed = latest?.asset.durationMs ?? 0;
                        const state =
                            running === row.id
                                ? "处理中"
                                : row.state.pending
                                  ? "待取回"
                                  : row.queued
                                    ? "后台生成中"
                                    : row.changed
                                      ? row.adopted
                                          ? "已采用旧版"
                                          : "已变更"
                                      : row.adopted
                                        ? "已采用"
                                        : latest
                                          ? "待试听"
                                          : row.produced
                                            ? "后台已完成"
                                            : "缺配音";
                        return (
                            <section className="voice-line" key={row.id} data-active={isCurrent} style={accent(actors.findIndex((a) => a.actor === row.actor))}>
                                <Checkbox aria-label={"选择 " + row.name + " " + row.text} disabled={busy} checked={chosen.includes(row.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, row.id] : chosen.filter((id) => id !== row.id))} />
                                <div className="voice-content">
                                    <button type="button" className="voice-line-head" onClick={() => focus(row)}>
                                        <i />
                                        <strong>{row.name}</strong>
                                        {row.kind !== "对白" && <span>{row.kind}</span>}
                                        <span>镜头 {row.number}</span>
                                        <time>{cutTimecode(row.startMs)}</time>
                                        <span>{state}</span>
                                    </button>
                                    {isCurrent ? (
                                        <Input.TextArea
                                            aria-label="本句配音文本"
                                            disabled={busy || !!row.state.pending}
                                            value={row.text}
                                            autoSize={{ minRows: 1, maxRows: 6 }}
                                            onChange={(e) => void room.update(row.id, { edit: { text: e.target.value, original: row.original } })}
                                        />
                                    ) : (
                                        <button type="button" className="voice-copy" onClick={() => focus(row)}>
                                            {row.text || "填写台词"}
                                        </button>
                                    )}
                                    <div className="voice-line-meta">
                                        <span>
                                            {latest ? clock(elapsed) + " / " : ""}可用 {clock(row.availableMs)}
                                        </span>
                                        {elapsed > row.availableMs && <em>超出 {clock(elapsed - row.availableMs)}</em>}
                                        {row.changed && row.adopted && <em>剪辑仍在使用旧录音{row.matching ? "，请选择匹配版本更新剪辑" : ""}</em>}
                                        {isCurrent && row.original !== row.text && (
                                            <Button size="small" type="text" disabled={busy || !!row.state.pending} onClick={() => void room.update(row.id, { edit: undefined })}>
                                                恢复原文
                                            </Button>
                                        )}
                                        {row.state.error && <em>{row.state.error}</em>}
                                    </div>
                                </div>
                                <div className="voice-row-actions">
                                    {latest && <Button size="small" type="text" aria-label={"试听 " + row.name} onClick={() => focus(row, latest)} icon={<Play size={14} />} />}
                                    {row.state.pending ? (
                                        <Button size="small" disabled={busy} onClick={() => void room.run(row.plan)}>
                                            取回结果
                                        </Button>
                                    ) : row.queued || (row.produced && !row.matching) ? (
                                        <Button
                                            size="small"
                                            disabled={busy}
                                            onClick={() => {
                                                focus(row);
                                                player.current?.pause();
                                                setPlaying(false);
                                                setBackground(true);
                                            }}
                                        >
                                            查看后台
                                        </Button>
                                    ) : (
                                        <Button
                                            size="small"
                                            disabled={busy}
                                            onClick={() => {
                                                focus(row);
                                                pick("");
                                                void room.request("生成单句", [row.plan]);
                                            }}
                                        >
                                            {latest ? "重做" : "生成"}
                                        </Button>
                                    )}
                                </div>
                            </section>
                        );
                    })}
                </div>

                <aside className="voice-controls" style={accent(actors.findIndex((a) => a.actor === current.actor))}>
                    <div className="voice-monitor-head">
                        <strong>
                            <Volume2 size={16} />
                            {current.name} · 监听
                        </strong>
                        <span>镜头 {current.number}</span>
                    </div>
                    {version ? (
                        <div className="voice-monitor">
                            <Select
                                aria-label="选择试听版本"
                                value={version.taskId}
                                options={current.versions.map((v, i) => ({
                                    value: v.taskId,
                                    label: "V" + (current.versions.length - i) + " · " + clock(v.asset.durationMs) + " · " + modelOptionName(v.model) + (current.adopted?.dub.versionId === v.taskId ? " · 已采用" : ""),
                                }))}
                                onChange={(value) => {
                                    pick(value);
                                    setListen("");
                                    setAudioError("");
                                }}
                            />
                            {src.url && <audio ref={player} key={src.url} controls src={src.url} onPlay={() => setPlaying(false)} onError={() => setAudioError("无法播放这版配音")} />}
                            {(src.error || audioError) && <em>{src.error || audioError}</em>}
                            {version.signature !== current.plan.signature && <em>此版本使用了之前的台词或参数。录音原文为「{version.text}」</em>}
                            <Checkbox checked={captions} onChange={(e) => setCaptions(e.target.checked)}>
                                同步字幕，保留已有手工字幕
                            </Checkbox>
                            <Button
                                block
                                disabled={!current.anchor || !editable}
                                onClick={() => place(current, { lineId: current.id, versionId: version.taskId, asset: version.asset, volume: current.adopted?.volume ?? 1, caption: captions ? version.text : undefined, sourceMs: current.anchor!.sourceMs })}
                            >
                                {current.adopted ? "用此版更新剪辑" : "采用到剪辑"}
                            </Button>
                        </div>
                    ) : (
                        <div className="voice-no-take">
                            <Mic size={17} />
                            生成后在这里试听、切换版本
                        </div>
                    )}
                    <div className="voice-field">
                        <span>入点（秒）</span>
                        <InputNumber
                            aria-label="台词入点秒数"
                            min={0}
                            max={(duration - 1) / 1000}
                            precision={3}
                            step={0.1}
                            disabled={!editable}
                            value={current.startMs / 1000}
                            onChange={(v) => {
                                if (v !== null) move(current, v * 1000);
                            }}
                        />
                        {editor.canUndo && (
                            <Button size="small" icon={<RotateCcw size={13} />} disabled={playing} onClick={editor.undo}>
                                撤销
                            </Button>
                        )}
                    </div>
                    {!current.anchor && <small>{clipDuration ? "未匹配剪辑片段，调整入点手动定位后再采用。" : "当前为分镜估时，添加剪辑视频后可以采用。"}</small>}
                    {current.state.pending && !running && (
                        <Popconfirm
                            title="已在任务中心核对结果？"
                            description="解除后可以重新生成，已提交的任务不会取消。再次生成可能重复计费。"
                            okText="已核实，解除"
                            cancelText="取消"
                            onConfirm={() => void room.update(current.id, { pending: undefined, error: undefined })}
                        >
                            <Button size="small">解除待取回状态</Button>
                        </Popconfirm>
                    )}
                    <ActorControls key={current.actor} room={room} row={current} disabled={busy} />
                </aside>
            </div>
            <VoiceTimeline room={room} current={current} actors={actors} duration={duration} playing={playing} setPlaying={setPlaying} focus={focus} move={move} />
            <AppModal open={!!batch} title={batch?.title} centered okText="确认生成" cancelText="取消" okButtonProps={{ disabled: !batch?.quote }} onCancel={room.close} onOk={() => void room.run()}>
                {batch && (
                    <div className="voice-confirm">
                        <strong>
                            {batch.plans.length} 句 · {batch.plans.reduce((n, p) => n + Array.from(p.text).length, 0)} 字符
                        </strong>
                        <div>{[...new Set(batch.plans.map((p) => modelOptionName(p.config.audioModel)))].join("、")}</div>
                        {batch.plans.some((p) => p.sample) && <p>{batch.plans.filter((p) => p.sample).length} 句会向模型发送角色样音。请确认有权使用这些声音。</p>}
                        {batch.plans.length === 1 && <blockquote>{batch.plans[0].text}</blockquote>}
                        <strong>{batch.quote || "正在获取渠道报价…"}</strong>
                        <p>按实际用量结算。逐句提交，遇到失败会暂停。离开配音间后停止提交剩余台词，已提交的任务可回来取回结果。</p>
                    </div>
                )}
            </AppModal>
        </div>
    );
}

function ReviewVoices({ room, ids, current, close }: { room: Room; ids: string[]; current?: Row; close: () => void }) {
    const { editor, draft } = room;
    const [selection, setSelection] = useState(ids[0]);
    const [take, pick] = useState("");
    const [saving, setSaving] = useState(false);
    const id = ids.includes(selection) ? selection : ids[0];
    const state = draft.lines[id];
    const tracks = cutDubTrack(editor.cut.clips);
    const track = tracks.find((item) => item.dub.lineId === id);
    const versions = state?.versions ?? [];
    const version = versions.find((v) => v.taskId === (take || track?.dub.versionId)) ?? versions[0];
    const src = useCutUrl(version?.asset ?? track?.asset, editor.key);
    const conflict = !!track && editor.cut.clips.some((clip) => clip.dubs?.some((dub) => dub.lineId === current?.id));
    async function link(row: Row) {
        setSaving(true);
        try {
            if (state) {
                const lines = { ...draft.lines };
                delete lines[id];
                lines[row.id] = {
                    ...state,
                    ...row.state,
                    pending: row.state.pending ?? state.pending,
                    versions: [...row.versions, ...versions.filter((v) => !row.versions.some((existing) => existing.taskId === v.taskId))],
                };
                if (!(await room.save({ lines }))) return;
            }
            if (track) editor.change({ type: "relinkDub", lineId: id, target: row.id });
            close();
        } finally {
            setSaving(false);
        }
    }
    return (
        <AppModal open title="待核对配音" centered footer={null} onCancel={close}>
            <div className="voice-confirm">
                <p>以下录音未能对应当前台词。已放入剪辑的旧轨仍会联听和导出。</p>
                <Select
                    aria-label="选择待核对配音"
                    value={id}
                    disabled={saving}
                    onChange={(value) => {
                        setSelection(value);
                        pick("");
                    }}
                    options={ids.map((key, index) => {
                        const old = draft.lines[key];
                        const part = tracks.find((item) => item.dub.lineId === key);
                        return { value: key, label: `${index + 1} · ${part ? cutTimecode(part.startMs) : "未采用"} · ${old?.versions?.[0]?.text || old?.pending?.text || old?.edit?.text || part?.dub.caption || part?.asset.name || "旧录音"}` };
                    })}
                />
                {versions.length > 1 && (
                    <Select aria-label="选择旧录音版本" value={version?.taskId} onChange={pick} options={versions.map((v, i) => ({ value: v.taskId, label: `V${versions.length - i} · ${v.text}${track?.dub.versionId === v.taskId ? " · 已采用" : ""}` }))} />
                )}
                {src.url && <audio key={src.url} src={src.url} controls />}
                {src.error && <span role="alert">{src.error}</span>}
                {state?.pending && <span>有已提交的配音任务，关联后可在对应台词取回结果。</span>}
                {track && (
                    <Popconfirm title="从剪辑移出这句旧配音及其自动字幕？" description="已保存的录音版本会保留。" okText="移出" cancelText="取消" onConfirm={() => editor.change({ type: "removeDub", lineId: id })}>
                        <Button disabled={saving}>移出旧音轨</Button>
                    </Popconfirm>
                )}
                {current && (
                    <>
                        <blockquote>
                            当前选择 · {current.name} · {current.text}
                        </blockquote>
                        {conflict && <span>当前句已有音轨。请先移出旧轨，再关联录音版本。</span>}
                        <Button type="primary" loading={saving} disabled={conflict || !!(state?.pending && current.state.pending)} onClick={() => void link(current)}>
                            关联到当前句{track ? "并保留音轨位置" : ""}
                        </Button>
                    </>
                )}
            </div>
        </AppModal>
    );
}

function ActorControls({ room, row, disabled }: { room: Room; row: Row; disabled: boolean }) {
    const theme = useActiveTheme();
    const { config, canDirect, supportsSample, sample, capability, issue } = row.plan;
    const { people } = room.draft;
    const settings = people[row.actor] ?? {};
    function update(change: VoiceSettings, reset = false) {
        if (!disabled) void room.save({ people: { ...people, [row.actor]: reset ? change : { audioModel: config.audioModel, ...settings, ...change } } });
    }
    const options = audioVoiceOptionsForConfig(config);
    return (
        <fieldset className="voice-params" disabled={disabled}>
            <div className="voice-monitor-head">
                <strong>角色参数</strong>
                {settings.audioModel ? (
                    <Button size="small" type="text" onClick={() => update({}, true)}>
                        恢复本集默认
                    </Button>
                ) : (
                    <span>跟随本集模型</span>
                )}
            </div>
            <ModelPicker disabled={disabled} config={room.config} capability="audio" value={config.audioModel} fullWidth showSelectedPrice={false} onChange={(audioModel) => update({ audioModel }, true)} />
            {row.sample && supportsSample && (
                <Checkbox checked={!!sample} disabled={disabled} onChange={(e) => update({ useSample: e.target.checked })}>
                    使用角色库样音作为参考
                </Checkbox>
            )}
            {row.sample && !supportsSample && <small>当前模型不支持样音参考。</small>}
            {capability ? (
                <AudioSettingsPanel
                    config={config}
                    onConfigChange={(key, value) => {
                        if (key === "audioParameters") update({ audioParameters: value });
                    }}
                    theme={canvasThemes[theme as keyof typeof canvasThemes] ?? canvasThemes.dark}
                    showTitle={false}
                    className="space-y-3"
                />
            ) : (
                <>
                    {!sample && options.length > 0 && (
                        <label>
                            音色
                            <Select aria-label="音色" showSearch optionFilterProp="label" disabled={disabled} value={config.audioVoice} options={[...options]} onChange={(audioVoice) => update({ audioVoice })} />
                            <Input
                                aria-label="自定义音色 ID"
                                disabled={disabled}
                                placeholder="或填写自定义音色 ID"
                                value={settings.audioVoice && !options.some((option) => option.value === settings.audioVoice) ? settings.audioVoice : ""}
                                onChange={(e) => update({ audioVoice: e.target.value || undefined })}
                            />
                        </label>
                    )}
                    <div className="voice-field">
                        <span>{sample ? "语速提示" : "语速"}</span>
                        <Slider disabled={disabled} min={0.5} max={2} step={0.05} value={Number(config.audioSpeed)} onChange={(v) => update({ audioSpeed: String(v) })} />
                        <b>{config.audioSpeed}×</b>
                    </div>
                    {canDirect && (
                        <label>
                            情绪与演绎
                            <Input.TextArea
                                disabled={disabled}
                                aria-label="情绪与演绎"
                                autoSize={{ minRows: 2, maxRows: 4 }}
                                value={settings.audioInstructions ?? row.instructions ?? ""}
                                placeholder="例如，压低声音，克制地说"
                                onChange={(e) => update({ audioInstructions: e.target.value })}
                            />
                        </label>
                    )}
                </>
            )}
            {issue && <em>{issue}</em>}
        </fieldset>
    );
}

function VoiceTimeline({
    room,
    current,
    actors,
    duration,
    playing,
    setPlaying,
    focus,
    move,
}: {
    room: Room;
    current: Row;
    actors: Row[];
    duration: number;
    playing: boolean;
    setPlaying: (value: boolean) => void;
    focus: (r: Row) => void;
    move: (r: Row, t: number) => void;
}) {
    const { editor, rows } = room;
    const [position, seek] = useState(0);
    const [error, setError] = useState("");
    const cursor = useRef(0);
    const scroller = useRef<HTMLDivElement>(null);
    const [scale, setScale] = useState(1);
    const layout = useMemo(() => cutLayout(editor.cut.clips), [editor.cut.clips]);
    const dubbed = useMemo(() => cutDubTrack(editor.cut.clips), [editor.cut.clips]);
    const tracks = useMemo(() => {
        return rows.flatMap((row) => {
            const linked = dubbed.filter((d) => d.dub.lineId === row.id).map((d) => ({ row, id: d.id, startMs: d.startMs, asset: d.asset, volume: d.volume, offsetMs: d.offsetMs, playMs: d.playMs }));
            if (linked.length) return linked;
            const asset = row.versions[0]?.asset;
            return [{ row, id: row.id, startMs: Math.min(duration - 1, row.startMs), asset, volume: 1, offsetMs: 0, playMs: asset?.durationMs ?? row.availableMs }];
        });
    }, [rows, dubbed, duration]);
    const playback = dubbed.length ? dubbed : tracks;
    function jump(ms: number) {
        cursor.current = Math.min(ms, duration);
        seek(cursor.current);
    }
    useEffect(() => {
        if (!playing) return;
        const start = performance.now() - cursor.current;
        const timer = window.setInterval(() => {
            const ms = Math.round(performance.now() - start);
            if (ms >= duration) {
                setPlaying(false);
                cursor.current = 0;
                seek(0);
            } else {
                cursor.current = ms;
                seek(ms);
            }
        }, 35);
        return () => window.clearInterval(timer);
    }, [playing, setPlaying, duration]);
    const ticks = Math.min(120, Math.max(4, Math.round(duration / 5000)));
    return (
        <div className="voice-timeline">
            <div className="voice-transport">
                <Button
                    size="small"
                    disabled={!playback.some((t) => t.asset)}
                    icon={playing ? <Pause size={13} /> : <Play size={13} />}
                    onClick={() => {
                        setError("");
                        if (position >= duration) jump(0);
                        setPlaying(!playing);
                    }}
                >
                    {playing ? "暂停" : "对白联听"}
                </Button>
                <time>
                    {cutTimecode(position)} / {cutTimecode(duration)}
                </time>
                <span>{dubbed.length ? "联听剪辑内全部配音，含待核对旧轨" : "尚未采用，联听最新草稿"} · 虚线未采用 · 拖动调入点</span>
                <div className="flex items-center gap-2">
                    <Button
                        size="small"
                        disabled={playing}
                        onClick={() => {
                            jump(current.startMs);
                            const box = scroller.current;
                            if (box) box.scrollLeft = Math.max(0, (box.scrollWidth * current.startMs) / duration - box.clientWidth * 0.35);
                            box?.querySelector(".voice-block.is-selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
                        }}
                    >
                        定位本句
                    </Button>
                    <Select className="voice-timeline-zoom" size="small" aria-label="时间轴缩放" value={scale} popupMatchSelectWidth={false} options={[1, 2, 4, 8].map((value) => ({ value, label: value + "×" }))} onChange={setScale} />
                </div>
            </div>
            {error && <em role="alert">{error}</em>}
            {playback
                .filter((t) => t.asset && t.startMs <= position + 1500 && t.startMs + t.playMs > position)
                .map((t) => (
                    <CutAudioMonitor
                        key={t.id}
                        storageKey={editor.key}
                        track={{ asset: t.asset!, startMs: t.startMs, volume: t.volume }}
                        duration={t.playMs}
                        sourceOffset={t.offsetMs}
                        offset={position - t.startMs}
                        volume={t.volume}
                        playing={playing}
                        onError={(text) => {
                            setError(text);
                            setPlaying(false);
                        }}
                    />
                ))}
            <div ref={scroller} className="cut-track-scroll">
                <div className="voice-grid" style={{ minWidth: Math.max(760, Math.min(10000, duration / 50)) * scale }}>
                    <div className="voice-lane-label">时间</div>
                    <div className="voice-ruler">
                        {Array.from({ length: ticks }, (_, i) => (
                            <span key={i} style={{ left: (100 * i) / ticks + "%" }}>
                                {((duration * i) / ticks / 1000).toFixed(1)}
                            </span>
                        ))}
                        <input disabled={playing} aria-label="对白播放位置" type="range" min={0} max={duration} step={1} value={position} onChange={(e) => jump(Number(e.target.value))} />
                    </div>
                    {actors.map((actor, index) => (
                        <div key={actor.actor} className="voice-lane" style={accent(index)}>
                            <div className="voice-lane-label">
                                <i />
                                {actor.name}
                            </div>
                            <div className="voice-time">
                                {layout.map(({ clip, start }) => (
                                    <span key={clip.id} style={{ left: (100 * start) / duration + "%" }} />
                                ))}
                                {tracks
                                    .filter((t) => t.row.actor === actor.actor)
                                    .map(({ row, id, startMs, asset, offsetMs, playMs }) => (
                                        <CutTimedBlock
                                            key={id}
                                            start={startMs}
                                            length={Math.max(playMs, 1)}
                                            duration={duration}
                                            maxStart={duration - 1}
                                            anchors={layout.map((item) => item.start)}
                                            label={row.name + " · " + row.text}
                                            className={"voice-block" + (row.adopted ? "" : " is-preview") + (row.id === current.id ? " is-selected" : "")}
                                            disabled={!editor.ready || playing}
                                            onMove={(t) => {
                                                focus(row);
                                                move(row, t);
                                                jump(t);
                                            }}
                                            onOpen={() => {
                                                focus(row);
                                                jump(startMs);
                                            }}
                                        >
                                            {asset ? <CutWaveform asset={asset} storageKey={editor.key} from={offsetMs} to={offsetMs + playMs} /> : row.text}
                                        </CutTimedBlock>
                                    ))}
                                <b style={{ left: (100 * position) / duration + "%" }} />
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
