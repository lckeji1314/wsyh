import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Select } from "antd";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { Box, ChevronLeft, ChevronRight, Clapperboard, Columns2, Expand, Film, MessageCircle, RotateCcw, Search } from "lucide-react";

import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { searchDramaShots, type DramaCast, type DramaEpisodeDetail, type DramaSegment, type DramaShot, type DramaShotPatch, type DramaTake, type DramaStoryboardSettings } from "@/services/api/drama";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { MediaThumb, parseList } from "../drama-shared";
import { SegmentPrompt, SegmentToolbar, ShotEditor, type SegmentWorkspaceProps } from "./segment-dialog";
import { useStudioSegmentFocus } from "./segment-focus";
import { secondsLabel, segmentState, SegmentStatus, SegmentVideo } from "./segment-parts";
import { ReferenceBoard } from "./segment-references";
import { StoryboardThumbnail, useStoryboardThumbnailVisibility, type ObserveStoryboardCard } from "./storyboard-thumbnail";
import { DramaTakeList } from "./take-list";
import { DirectorRehearsal } from "./director-rehearsal";
import "./director-board.css";

type Panel = "shot" | "prompt" | "assets" | "takes";
type Props = {
    detail: DramaEpisodeDetail;
    storyboard: DramaStoryboardSettings;
    workspace: SegmentWorkspaceProps;
    viewControl: ReactNode;
    shotId?: string;
    onSelect: (shot: DramaShot) => void;
    onOpen: (index: number, shotId?: string) => void;
};

function numberOf(shot: Pick<DramaShot, "sourceNumber" | "position">) {
    return shot.sourceNumber || String(shot.position + 1).padStart(2, "0");
}

function ShotSearch({ detail, onSelect }: { detail: DramaEpisodeDetail; onSelect: (shot: DramaShot) => void }) {
    const navigate = useNavigate();
    const [text, setText] = useState("");
    const term = text.trim();
    const query = useDebouncedValue(term, 260);
    const { projectId } = detail.episode;
    const results = useQuery({
        queryKey: ["drama", projectId, "shot-search", query],
        queryFn: ({ signal }) => searchDramaShots(projectId, query, signal),
        enabled: !!query && term === query,
        gcTime: 0,
        retry: false,
    });
    const loading = term !== query || results.isFetching;
    const hits = term ? (loading ? [] : results.data?.matches || []) : detail.shots.map((shot) => ({ ...shot, episodeNumber: detail.episode.number }));
    return (
        <Select<string>
            size="small"
            className="director-find"
            showSearch={{ searchValue: text, onSearch: setText, filterOption: false }}
            suffixIcon={<Search size={14} />}
            aria-label="查找全剧镜头"
            placeholder="搜全剧 · 角色、场景、台词"
            value={null}
            loading={loading}
            notFoundContent={loading ? "正在查找…" : results.isError ? "读取失败，请重新搜索" : "没有匹配的镜头"}
            options={hits.map((shot) => {
                const excerpt = [shot.dialogue, shot.action, shot.sourceQuote].find((value) => value && value.toLowerCase().includes(term.toLowerCase())) || shot.dialogue || shot.action;
                return { value: shot.id, label: [`第 ${shot.episodeNumber} 集 · 镜 ${numberOf(shot)}`, shot.scene, shot.speaker, excerpt].filter(Boolean).join(" · ") };
            })}
            onChange={(id) => {
                const local = detail.shots.find((shot) => shot.id === id);
                const hit = hits.find((shot) => shot.id === id);
                setText("");
                if (local) onSelect(local);
                else if (hit) navigate({ pathname: `/projects/${projectId}/e/${hit.episodeId}`, search: new URLSearchParams({ shot: hit.id }).toString() });
            }}
            popupRender={(menu) => (
                <>
                    {menu}
                    {term && hits.length === 60 ? <small>显示前 60 个结果，可输入更多内容缩小范围。</small> : null}
                </>
            )}
            popupMatchSelectWidth={false}
            styles={{ popup: { root: { maxWidth: "min(480px, 90vw)" } } }}
        />
    );
}

function stillOf(segment: DramaSegment) {
    return segment.request.firstFrameResourceId || segment.request.references.find((ref) => ref.kind === "scene" && ref.resourceId)?.resourceId || segment.request.references.find((ref) => ref.resourceId)?.resourceId;
}

function StripFrame({ segment, active, onSelect, observe }: { segment: DramaSegment; active: boolean; onSelect: () => void; observe: ObserveStoryboardCard }) {
    const button = useRef<HTMLButtonElement>(null);
    const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
    useEffect(() => {
        if (button.current) return observe(button.current, setVisible);
    }, [observe]);
    useEffect(() => {
        if (active) button.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [active]);
    const state = segmentState(segment);
    const resourceId = segment.videoResourceId || stillOf(segment);
    return (
        <button type="button" className="director-frame" ref={button} aria-pressed={active} aria-label={`第 ${segment.index + 1} 段，${segment.title}，${state.label}`} title={`${segment.title} · ${state.label}`} onClick={onSelect}>
            <span className="director-negative">
                {resourceId ? <StoryboardThumbnail resourceId={resourceId} alt="" visible={visible} /> : <span>{segment.title || state.label}</span>}
                <b>{String(segment.index + 1).padStart(2, "0")}</b>
                <small>{secondsLabel(segment.durationMs)}</small>
            </span>
            <span className="director-caption">
                <i data-tone={state.tone} />
                {segment.videoResourceId ? state.label : segment.shotIds.length + " 镜 · " + state.label}
            </span>
        </button>
    );
}

function ShotAssets({ shot, castById, busy, onPatch }: { shot: DramaShot; castById: Map<string, DramaCast>; busy: boolean; onPatch: (patch: DramaShotPatch) => void }) {
    const cast = [...castById.values()];
    if (!cast.length) return null;
    const ids = parseList(shot.castIdsJson);
    const looks = parseList(shot.lookCastIdsJson);
    const options = (kind: DramaCast["kind"]) => cast.filter((item) => item.kind === kind && !item.parentId).map((item) => ({ value: item.id, label: item.name }));
    const common = { size: "small", className: "w-full", disabled: busy, showSearch: { optionFilterProp: "label" } } as const;
    return (
        <div className="director-bindings">
            <strong>出镜设定</strong>
            <small>说话人可在画外，无需加入出镜角色。</small>
            {ids.some((id) => cast.some((item) => item.parentId === id)) && <small>同段内同一角色有多套造型时，自动参考图采用首次指定的造型。</small>}
            <label>
                出镜角色
                <Select
                    {...common}
                    mode="multiple"
                    aria-label="出镜角色"
                    placeholder="选择角色"
                    value={ids}
                    options={options("character")}
                    onChange={(castIds: string[]) => onPatch({ castIds, lookCastIds: looks.filter((id) => castIds.includes(castById.get(id)?.parentId || "")) })}
                />
            </label>
            {ids.map((id) => {
                const choices = cast.filter((item) => item.parentId === id);
                if (!choices.length) return null;
                const label = `${castById.get(id)?.name}造型`;
                return (
                    <label key={id}>
                        {label}
                        <Select
                            {...common}
                            aria-label={label}
                            allowClear
                            placeholder="角色默认造型"
                            value={looks.find((look) => castById.get(look)?.parentId === id)}
                            options={choices.map((look) => ({ value: look.id, label: look.lookName || look.name }))}
                            onChange={(value?: string) => onPatch({ lookCastIds: [...looks.filter((look) => castById.get(look)?.parentId !== id), ...(value ? [value] : [])] })}
                        />
                    </label>
                );
            })}
            <label>
                场景
                <Select {...common} aria-label="关联场景" allowClear placeholder={shot.scene || "选择场景"} value={shot.sceneCastId || undefined} options={options("scene")} onChange={(value?: string) => onPatch({ sceneCastId: value || "" })} />
            </label>
            <label>
                道具
                <Select {...common} aria-label="出镜道具" mode="multiple" placeholder="选择道具" value={parseList(shot.propIdsJson)} options={options("prop")} onChange={(propIds: string[]) => onPatch({ propIds })} />
            </label>
        </div>
    );
}

/** 一个视频段可以有多个镜头。切镜只定位脚本和预览，生成、版本和参考始终归属整段。 */
export function DirectorBoard({ detail, storyboard, workspace: w, viewControl, shotId, onSelect, onOpen }: Props) {
    const { episode, segments, shots } = detail;
    const { focused, setFocused } = useStudioSegmentFocus();
    const [panel, setPanel] = useState<Panel>("shot");
    const [preview, setPreview] = useState<DramaTake>();
    const strip = useRef<HTMLDivElement>(null);
    const { attachGrid, observeCard } = useStoryboardThumbnailVisibility(strip);
    const groups = useMemo(() => {
        const map = new Map<number, DramaShot[]>();
        for (const shot of shots) {
            const group = map.get(shot.segmentIndex);
            if (group) group.push(shot);
            else map.set(shot.segmentIndex, [shot]);
        }
        return map;
    }, [shots]);
    const current = shots.find((shot) => shot.id === shotId) || groups.get(focused ?? -1)?.[0] || shots[0];
    const segment = segments.find((s) => s.index === current?.segmentIndex);
    if (!segment) return <div className="drama-board-layout">{viewControl} 正在同步本集分镜</div>;
    const group = groups.get(segment.index)!;
    const position = shots.indexOf(current);
    const cueMs = group.slice(0, group.indexOf(current)).reduce((sum, shot) => sum + shot.durationMs, 0);
    const reference = stillOf(segment);
    const other = panel === "takes" && preview?.ownerId === segment.id && !preview.current && preview.resourceId !== segment.videoResourceId ? preview : undefined;
    const select = (shot?: DramaShot) => {
        if (!shot) return;
        if (shot.segmentIndex !== current.segmentIndex) setPreview(undefined);
        setFocused(shot.segmentIndex);
        onSelect(shot);
    };
    return (
        <div className="drama-director">
            <div className="director-bar">
                {viewControl}
                <ShotSearch detail={detail} onSelect={select} />
                <DirectorRehearsal detail={detail} storyboard={storyboard} current={current} aspectRatio={w.aspectRatio} onSelect={select} onPrevis={(item) => w.onOpenCanvas(item, "previs")} canvasOpening={w.canvasOpening} />
                <Button size="small" type="text" icon={<Box size={15} />} loading={w.canvasOpening} onClick={() => w.onOpenCanvas(segment, "previs")}>
                    3D 预演
                </Button>
                <Button
                    size="small"
                    type="text"
                    icon={<Expand size={14} />}
                    onClick={(event) => {
                        event.currentTarget
                            .closest(".drama-director")
                            ?.querySelectorAll("video")
                            .forEach((video) => video.pause());
                        onOpen(segment.index, current.id);
                    }}
                >
                    段详情
                </Button>
            </div>
            <div className="director-desk">
                <section className="director-monitor" aria-label="分镜监看">
                    <header>
                        <span>
                            <Clapperboard size={15} /> 第 {segment.index + 1} 段
                        </span>
                        <strong>{segment.title || current.scene}</strong>
                        <SegmentStatus segment={segment} />
                    </header>
                    <div className="director-screen" data-compare={Boolean(other && segment.videoResourceId)}>
                        {segment.videoResourceId ? (
                            <figure>
                                {other && <figcaption>当前版本</figcaption>}
                                <SegmentVideo key={segment.videoResourceId} segment={segment} aspectRatio={w.aspectRatio} previewResourceId={segment.videoResourceId} cueMs={cueMs} />
                            </figure>
                        ) : !other ? (
                            <div className="director-slate">
                                {reference && <MediaThumb resourceId={reference} className="director-still" alt="" />}
                                <span>
                                    {reference ? "参考画面" : "分镜脚本"}　/　{w.aspectRatio}
                                </span>
                                <strong>{current.scene || current.segmentTitle || segment.title || `镜 ${numberOf(current)}`}</strong>
                                <p>{current.action || current.imagePrompt || current.sourceQuote}</p>
                                <small>{[current.shotSize, current.camera, secondsLabel(current.durationMs)].filter(Boolean).join("　·　")}</small>
                            </div>
                        ) : null}
                        {other && (
                            <figure>
                                <figcaption>对比版本 V{other.version}</figcaption>
                                <SegmentVideo key={other.resourceId} segment={segment} aspectRatio={w.aspectRatio} previewResourceId={other.resourceId} cueMs={cueMs} />
                            </figure>
                        )}
                    </div>
                    <div className="director-transport">
                        <button type="button" aria-label="上一镜" disabled={position <= 0} onClick={() => select(shots[position - 1])}>
                            <ChevronLeft size={17} />
                        </button>
                        <b>镜 {numberOf(current)}</b>
                        <button type="button" aria-label="下一镜" disabled={position >= shots.length - 1} onClick={() => select(shots[position + 1])}>
                            <ChevronRight size={17} />
                        </button>
                        <span title={current.dialogue || current.action}>{current.dialogue ? [current.speaker, current.dialogue].filter(Boolean).join("　") : current.action || current.scene}</span>
                        <time>
                            {secondsLabel(cueMs)} / {secondsLabel(segment.durationMs)}
                        </time>
                    </div>
                    <nav className="director-cues thin-scrollbar" aria-label="段内镜头，按脚本时长定位">
                        {group.map((shot) => (
                            <button key={shot.id} type="button" style={{ flexGrow: shot.durationMs }} aria-pressed={shot.id === current.id} title={`镜 ${numberOf(shot)} · ${shot.shotSize} · ${secondsLabel(shot.durationMs)}`} onClick={() => select(shot)}>
                                {numberOf(shot)} {shot.shotSize}
                            </button>
                        ))}
                    </nav>
                    <div className="director-reel">
                        <div className="director-reel-head">
                            <Film size={14} /> 本集分镜{" "}
                            <span>
                                {shots.length} 镜 · {segments.length} 段
                            </span>
                            <button type="button" aria-label="向前翻页" onClick={() => strip.current?.scrollBy({ left: -strip.current.clientWidth })}>
                                <ChevronLeft size={15} />
                            </button>
                            <button type="button" aria-label="向后翻页" onClick={() => strip.current?.scrollBy({ left: strip.current.clientWidth })}>
                                <ChevronRight size={15} />
                            </button>
                        </div>
                        <div
                            ref={attachGrid}
                            className="director-strip thin-scrollbar"
                            onKeyDown={(event) => {
                                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                                const button = (event.target as HTMLElement).closest("button");
                                const next = event.key === "ArrowRight" ? button?.nextElementSibling : button?.previousElementSibling;
                                if (next instanceof HTMLButtonElement) {
                                    event.preventDefault();
                                    next.focus();
                                    next.click();
                                }
                            }}
                        >
                            {segments.map((item) => (
                                <StripFrame key={item.id} segment={item} active={segment.id === item.id} observe={observeCard} onSelect={() => select(groups.get(item.index)?.[0])} />
                            ))}
                        </div>
                    </div>
                </section>
                <aside className="director-inspector" aria-label="导演工具">
                    <SegmentedControl<Panel>
                        block
                        ariaLabel="镜头工具"
                        value={panel}
                        onChange={setPanel}
                        options={[
                            { value: "shot", label: "分镜" },
                            { value: "prompt", label: "提示词" },
                            { value: "assets", label: "参考" },
                            { value: "takes", label: "版本" },
                        ]}
                    />
                    <div className="director-panel thin-scrollbar" key={segment.id + panel}>
                        {panel === "shot" && (
                            <>
                                <div className="director-heading">
                                    <strong>
                                        镜 {numberOf(current)}　{current.scene}
                                    </strong>
                                    {w.onDiscussShot && (
                                        <Button type="text" size="small" icon={<MessageCircle size={14} />} onClick={() => w.onDiscussShot?.(current)}>
                                            讨论
                                        </Button>
                                    )}
                                </div>
                                <ShotEditor key={current.id} shot={current} locked={w.boardLocked} onPatch={(patch) => w.onPatchShot(current, patch)} />
                                <ShotAssets shot={current} castById={w.castById} busy={w.busy} onPatch={(patch) => w.onPatchShot(current, patch)} />
                                {segment.referenceMode === "custom" && <p>本段使用手选参考图，修改出镜设定后请在「参考」中核对。</p>}
                            </>
                        )}
                        {panel === "prompt" && (
                            <SegmentPrompt
                                segment={segment}
                                projectId={episode.projectId}
                                episodeId={episode.id}
                                promptModel={w.promptModel}
                                castById={w.castById}
                                disabled={w.busy}
                                writing={w.writing}
                                onSave={(text) => w.onSavePrompt(segment, text)}
                                onWrite={() => w.onWritePrompt(segment)}
                            />
                        )}
                        {panel === "assets" && (
                            <ReferenceBoard
                                projectId={episode.projectId}
                                segment={segment}
                                shots={group}
                                castById={w.castById}
                                busy={w.busy}
                                onSave={(patch) => w.onSaveReferences(segment, { ...patch, expectedRevision: segment.revision })}
                                onOpenCast={w.onOpenCast}
                                onOpenAssets={w.onOpenAssets}
                            />
                        )}
                        {panel === "takes" && (
                            <>
                                <div className="director-heading">
                                    <Columns2 size={16} />
                                    <strong>版本对比</strong>
                                    {other && (
                                        <Button size="small" onClick={() => setPreview(undefined)}>
                                            结束对比
                                        </Button>
                                    )}
                                </div>
                                <p>{other ? `正在预览 V${other.version}，当前版本未改变。` : segment.videoResourceId ? "选择历史版本，与当前视频并排查看。" : "本段还没有当前视频。生成后可以在这里比较版本。"}</p>
                                <DramaTakeList
                                    projectId={episode.projectId}
                                    ownerId={segment.id}
                                    kind="video"
                                    limit={Infinity}
                                    onPreview={setPreview}
                                    previewTakeId={other?.id}
                                    switchCurrent={{ episodeId: episode.id, segmentIndex: segment.index, expectedRevision: segment.revision }}
                                />
                                {other?.prompt && (
                                    <details open>
                                        <summary>V{other.version} 提示词摘录</summary>
                                        <p>{other.prompt}</p>
                                    </details>
                                )}
                            </>
                        )}
                    </div>
                    <footer key={segment.id}>
                        {segment.videoStatus === "failed" && (
                            <div className="director-failure" role="alert">
                                {segment.videoError || "视频生成失败"}
                                {segment.videoReprocessable && (
                                    <Button size="small" icon={<RotateCcw size={13} />} loading={w.reprocessing} disabled={w.busy} onClick={() => w.onReprocess(segment)}>
                                        重新处理已有视频
                                    </Button>
                                )}
                            </div>
                        )}
                        <div className="director-heading">
                            <strong>
                                第 {segment.index + 1} 段 · 共 {group.length} 镜
                            </strong>
                            <button type="button" className="drama-text-action" onClick={() => setPanel("prompt")}>
                                {segment.custom ? "核对手写稿" : "查看提示词"}
                            </button>
                        </div>
                        <SegmentToolbar
                            segment={segment}
                            aspectRatio={w.aspectRatio}
                            busy={w.busy}
                            videoBlockedReason={w.videoBlockedReason}
                            writing={w.writing}
                            defaultVideoModel={w.defaultVideoModel}
                            videoResolution={w.videoResolution}
                            onGenerate={(model) => w.onGenerate(segment, model)}
                            onWritePrompt={() => w.onWritePrompt(segment)}
                            onViewEpisode={() => document.querySelector(".drama-banners")?.scrollIntoView({ block: "nearest" })}
                        />
                    </footer>
                </aside>
            </div>
        </div>
    );
}
