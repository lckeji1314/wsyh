import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Input, Radio, Select } from "antd";
import { ArrowLeftRight, BookmarkPlus, History, RefreshCw, Undo2, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import type { DramaCast, DramaEpisodeDetail, DramaSettings, DramaShot } from "@/services/api/drama";
import { getDramaHistory, getDramaRevision, restoreDramaRevision, saveDramaRevision, type DramaRevision, type HistoryContent, type HistoryScope, type HistorySegment } from "@/services/api/drama-history";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { useDramaModelCatalog } from "../drama-model-picker";
import { formatCredits, formatDuration, mediaBusy, MediaThumb, useResourceMediaUrl } from "../drama-shared";
import { promptReady } from "./segment-parts";
import { historyMediaPlan, historyMediaQuote } from "./segment-quote";

type Props = { projectId: string; detail: DramaEpisodeDetail; onClose: () => void; onRestored: () => void };
type Selection = { version: DramaRevision; content: HistoryContent; shot?: DramaShot; targetId?: string; hash: string; revision: number };
const origins = { manual: "手动留稿", automatic: "自动留稿", restored: "恢复" };
const currentId = "current";
const label = (v: DramaRevision) => `V${v.number} · ${v.label}`;
const shotNumber = (shot: DramaShot) => `镜 ${String(shot.position + 1).padStart(2, "0")}`;

function useVersion(scope: HistoryScope, id: string) {
    return useQuery({ queryKey: ["drama", scope.projectId, "history", scope.episodeId, scope.chapterId, id], queryFn: ({ signal }) => getDramaRevision(scope, id, signal), enabled: !!id && id !== currentId, staleTime: Infinity, gcTime: 0 });
}

function list(raw?: string): unknown[] {
    if (!raw) return [];
    try {
        const values: unknown = JSON.parse(raw);
        return Array.isArray(values) ? values : [];
    } catch {
        return [];
    }
}

function castRefs(content: HistoryContent, shot: DramaShot) {
    const ids = [shot.sceneCastId, ...list(shot.castIdsJson), ...list(shot.propIdsJson), ...list(shot.lookCastIdsJson)].filter(Boolean);
    return ids.map((id) => content.casts?.find((c) => c.id === id)?.name || "已移除设定").join("、");
}

function segmentRefs(seg: HistorySegment) {
    return list(seg.referenceImagesJson).length + list(seg.referenceCastIdsJson).length + list(seg.audioCastIdsJson).length;
}

function titleForShot(shot: DramaShot) {
    return [shotNumber(shot), shot.scene, shot.dialogue || shot.action].filter(Boolean).join(" · ").slice(0, 65);
}

type ComparisonRow = { label: string; value: string; shot?: DramaShot; extra?: string; identity?: string; segment?: HistorySegment };

function historyVideoModel(raw: string) {
    if (!raw) return "沿用作品设置";
    try {
        const model = JSON.parse(raw) as { label?: string; modelKey?: string; logicalModelId?: string };
        return model.label || model.modelKey || model.logicalModelId || "沿用作品设置";
    } catch {
        return "模型信息不可用";
    }
}

// 按需读取历史版本的媒体，打开对照时不批量请求整集视频。
function ArchivedMedia({ segment, content }: { segment: HistorySegment; content: HistoryContent }) {
    const [open, setOpen] = useState(false);
    const url = useResourceMediaUrl(open ? segment.videoResourceId : undefined, "playback");
    const references = list(segment.referenceImagesJson) as { resourceId?: string; name?: string }[];
    const ids = new Set(list(segment.referenceCastIdsJson));
    const shots = content.shots?.filter((s) => s.segmentIndex === segment.segmentIndex) || [];
    if (!segment.referenceCastIdsJson) {
        for (const shot of shots) for (const id of [shot.sceneCastId, ...list(shot.castIdsJson), ...list(shot.lookCastIdsJson), ...list(shot.propIdsJson)]) if (id) ids.add(id);
    }
    const images = [...(content.casts || []).filter((c) => ids.has(c.id) && c.imageResourceId).map((c) => ({ name: c.name, resourceId: c.imageResourceId })), ...references];
    if (!segment.videoResourceId && !images.length) return null;
    return (
        <details className="mt-2 text-xs text-muted-foreground" onToggle={(event) => setOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer">查看{[segment.videoResourceId && "段视频", images.length > 0 && `${images.length} 张参考图`].filter(Boolean).join("与")}</summary>
            {open && (
                <div className="mt-2 space-y-2">
                    {segment.videoResourceId && (url ? <video className="max-h-52 w-full rounded-[var(--radius-md)] bg-surface-active" src={url} controls preload="metadata" playsInline /> : "正在读取视频…")}
                    <div className="flex flex-wrap gap-2">
                        {images.map((image, i) => (
                            <figure className="w-16" key={i}>
                                <MediaThumb className="size-16 rounded-[var(--radius-md)] object-cover" resourceId={image.resourceId} alt={image.name || "参考图"} fallback={<span>暂无预览</span>} />
                                <figcaption className="truncate">{image.name || "附图"}</figcaption>
                            </figure>
                        ))}
                    </div>
                </div>
            )}
        </details>
    );
}

function rows(content: HistoryContent, source: boolean): ComparisonRow[] {
    if (source) {
        const text = content.sourceText || "";
        return [{ label: "章节标题", value: content.title || "" }, ...text.split(/\r?\n/).map((value, i) => ({ label: `行 ${i + 1}`, value }))];
    }
    const result: ComparisonRow[] = [];
    const segments = new Map(content.segments?.map((s) => [s.segmentIndex, s]));
    const shots = content.shots || [];
    for (const [i, shot] of shots.entries()) {
        const seg = segments.get(shot.segmentIndex);
        const refs = castRefs(content, shot);
        const body = [shot.action, shot.dialogue && [shot.speaker, shot.dialogue].filter(Boolean).join("　"), refs && `设定 · ${refs}`].filter(Boolean).join("\n");
        const extra = [shot.sourceQuote && `出处 · ${shot.sourceQuote}`, shot.imagePrompt && `起幅 · ${shot.imagePrompt}`, shot.videoPrompt && `运镜 · ${shot.videoPrompt}`].filter(Boolean).join("\n");
        result.push({
            shot,
            label: [shotNumber(shot), shot.scene, shot.shotSize, shot.camera, shot.transition, `${shot.durationMs / 1000} 秒`].filter(Boolean).join(" · "),
            value: body,
            extra,
            identity: [shot.segmentIndex, shot.segmentTitle, shot.sceneCastId, shot.castIdsJson, shot.propIdsJson, shot.lookCastIdsJson].join("|"),
        });
        if (seg && shots[i + 1]?.segmentIndex !== shot.segmentIndex) {
            const video = seg.videoResourceId ? "已有视频" : "无视频";
            const extra = [seg.videoPromptOverride && seg.videoPrompt && `模型初稿 · ${seg.videoPrompt}`, `段模型 · ${historyVideoModel(seg.videoModelJson)}`, ...list(seg.referenceImagesJson).map((img) => (img as { name?: string } | null)?.name)]
                .filter(Boolean)
                .join("\n");
            result.push({
                label: `段 ${seg.segmentIndex + 1} · ${shot.segmentTitle || "视频提示词"} · ${seg.videoPromptOverride ? "手写" : "模型"} · ${segmentRefs(seg)} 项手动参考 · ${video}`,
                value: seg.videoPromptOverride || seg.videoPrompt || "尚未撰写",
                segment: seg,
                extra,
                identity: [seg.videoModelJson, seg.referenceCastIdsJson, seg.audioCastIdsJson, seg.referenceOrderJson, seg.referenceImagesJson, seg.videoResourceId, seg.tailFrameResourceId].join("|"),
            });
        }
    }
    return result;
}

// 先按稳定镜头标识、原文内容寻找相邻锚点，插入一行后其余未改动内容仍能对齐。
function compare(left: ComparisonRow[], right: ComparisonRow[], source: boolean) {
    const pairs: { left?: ComparisonRow; right?: ComparisonRow; changed: boolean }[] = [];
    function push(a?: ComparisonRow, b?: ComparisonRow) {
        const changed = !a || !b || a.value !== b.value || a.extra !== b.extra || a.identity !== b.identity || (!source && a.label !== b.label);
        pairs.push({ left: a, right: b, changed });
    }
    const key = (row: ComparisonRow) => (source ? row.value : row.shot?.id);
    const locate = (values: ComparisonRow[], start: number, expected?: string) => {
        if (!expected) return -1;
        for (let k = start + 1; k < Math.min(start + 32, values.length); k++) if (key(values[k]) === expected) return k;
        return -1;
    };
    let i = 0,
        j = 0;
    while (i < left.length || j < right.length) {
        const a = left[i],
            b = right[j];
        if (a && b && i >= (source ? 1 : 0) && j >= (source ? 1 : 0) && key(a) !== key(b)) {
            const nextA = locate(left, i, key(b)),
                nextB = locate(right, j, key(a));
            if (nextA !== -1 && (nextB === -1 || nextA - i <= nextB - j)) {
                while (i < nextA) push(left[i++]);
                continue;
            }
            if (nextB !== -1) {
                while (j < nextB) push(undefined, right[j++]);
                continue;
            }
        }
        push(a, b);
        i++;
        j++;
    }
    return pairs;
}

function DiffText({ text, other, side }: { text: string; other?: string; side: "left" | "right" }) {
    if (!other || text === other) return <>{text}</>;
    const a = Array.from(text),
        b = Array.from(other);
    let start = 0,
        end = 0;
    while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
    while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
    return (
        <>
            {a.slice(0, start).join("")}
            <mark className={side === "left" ? "bg-status-warning/25 text-foreground" : "bg-status-success/25 text-foreground"}>{a.slice(start, a.length - end).join("")}</mark>
            {a.slice(a.length - end).join("")}
        </>
    );
}

function CompareBody({
    source,
    left,
    right,
    versions,
    choose,
    onlyChanged,
}: {
    source: boolean;
    left: HistoryContent;
    right: HistoryContent;
    versions: { left?: DramaRevision; right?: DramaRevision };
    choose: (v: DramaRevision, c: HistoryContent, shot: DramaShot) => void;
    onlyChanged: boolean;
}) {
    const data = useMemo(() => compare(rows(left, source), rows(right, source), source), [left, right, source]);
    const [limit, setLimit] = useState(160);
    const visible = onlyChanged ? data.filter((r) => r.changed) : data;
    if (!visible.length) return <p className="p-8 text-center text-sm text-muted-foreground">{onlyChanged ? "两侧没有差异" : "本集还没有分镜"}</p>;
    return (
        <div className="divide-y divide-border">
            {visible.slice(0, limit).map((pair, i) => (
                <div className="grid divide-y divide-border sm:grid-cols-2 sm:divide-x sm:divide-y-0" key={`${i}-${pair.left?.shot?.id || pair.left?.segment?.id || pair.right?.shot?.id || pair.right?.segment?.id || ""}`}>
                    {(["left", "right"] as const).map((side) => {
                        const row = pair[side],
                            other = side === "left" ? pair.right : pair.left,
                            v = versions[side],
                            doc = side === "left" ? left : right;
                        return (
                            <div key={side} className={`min-w-0 px-4 py-3 ${pair.changed ? (side === "left" ? "bg-status-warning/5" : "bg-status-success/5") : ""}`}>
                                <div className="flex flex-wrap items-start justify-between gap-2 text-xs leading-5 text-muted-foreground">
                                    <span className="min-w-0 break-words">
                                        <span className="sm:hidden">{v ? `V${v.number}` : "当前稿"} · </span>
                                        {row?.label || "此处为空"}
                                    </span>
                                    {v && row?.shot && (
                                        <Button size="small" type="text" onClick={() => choose(v, doc, row.shot!)}>
                                            恢复此镜
                                        </Button>
                                    )}
                                </div>
                                {row && (
                                    <p className="whitespace-pre-wrap break-words text-sm leading-6">
                                        <DiffText text={row.value} other={other?.value} side={side} />
                                    </p>
                                )}
                                {row?.extra && (
                                    <details className="mt-1 text-xs leading-5 text-muted-foreground">
                                        <summary className="cursor-pointer">{row.extra !== other?.extra ? "查看提示词与参考差异" : "更多细节"}</summary>
                                        <div className="whitespace-pre-wrap break-all">
                                            <DiffText text={row.extra} other={other?.extra} side={side} />
                                        </div>
                                    </details>
                                )}
                                {row?.segment && <ArchivedMedia segment={row.segment} content={doc} />}
                            </div>
                        );
                    })}
                </div>
            ))}
            {visible.length > limit && (
                <div className="p-3 text-center">
                    <Button onClick={() => setLimit((n) => n + 160)}>继续查看 · 还剩 {visible.length - limit} 行</Button>
                </div>
            )}
        </div>
    );
}

function RestorePreview({ selected, current, episodes, source, onSelect }: { selected: Selection; current: HistoryContent; episodes: number[]; source: boolean; onSelect: (value: Selection) => void }) {
    const target = current.shots?.find((s) => s.id === selected.targetId);
    const affected = (current.segments || []).filter((seg) => !selected.shot || target?.segmentIndex === seg.segmentIndex);
    const videos = (current.segments || []).filter((s) => s.videoResourceId && (!selected.shot || (target && s.segmentIndex >= target.segmentIndex))).length;
    const references = new Set(
        (current.shots || [])
            .filter((s) => !selected.shot || s.segmentIndex === target?.segmentIndex)
            .flatMap((s) => [s.sceneCastId, ...list(s.castIdsJson), ...list(s.lookCastIdsJson), ...list(s.propIdsJson)])
            .filter(Boolean),
    );
    return (
        <section className="thin-scrollbar max-h-[40dvh] space-y-2 overflow-y-auto border-t border-border bg-surface-secondary px-5 py-3 text-sm leading-6">
            <strong>
                恢复前核对　{label(selected.version)}
                {selected.shot && ` · ${shotNumber(selected.shot)}`}
            </strong>
            {source ? (
                <p>将恢复整章标题和原文，涉及第 {episodes.join("、")} 集。保留现有分镜、提示词、参考和视频。</p>
            ) : (
                <>
                    {selected.shot ? (
                        <div className="flex flex-wrap items-center gap-2">
                            <span>替换当前镜头</span>
                            <Select
                                className="min-w-0 flex-1"
                                aria-label="替换当前镜头"
                                placeholder="请选择目标镜头"
                                value={selected.targetId}
                                options={current.shots?.map((s) => ({ value: s.id, label: titleForShot(s) }))}
                                onChange={(id) => onSelect({ ...selected, targetId: id })}
                            />
                        </div>
                    ) : (
                        <p>
                            当前 {current.shots?.length || 0} 镜将恢复为 {selected.content.shots?.length || 0} 镜。保留原文，按历史段恢复手写提示词、附图及段视频，角色使用当前设定。
                        </p>
                    )}
                    {(!selected.shot || target) && (
                        <p>
                            需核对 {affected.filter((s) => s.videoPromptOverride || s.videoPrompt).length} 段提示词（手写 {affected.filter((s) => s.videoPromptOverride).length} 段）、{references.size} 个镜头设定、
                            {affected.reduce((n, s) => n + segmentRefs(s), 0)} 项手动参考。{videos} 段已有视频{selected.shot ? "可能受剪接影响。自动参考会按人物和素材身份换号，无法对应时会提示并停止恢复。" : "将随当前稿留存。"}
                            恢复后需重新确认，成片需复核。
                        </p>
                    )}
                </>
            )}
            <p className="text-xs text-muted-foreground">系统会先保存当前稿。此次恢复不发起生成任务。{!source && "核对提示词后可仅确认恢复稿、重做选中段或重做整集。"}</p>
        </section>
    );
}

function HistoryWorkspace({ scope, detail, onRestored }: { scope: HistoryScope; detail: DramaEpisodeDetail; onRestored: () => void }) {
    const { message } = App.useApp();
    const client = useQueryClient();
    const source = !!scope.chapterId;
    const [leftChoice, setLeft] = useState(""),
        [rightId, setRight] = useState(currentId);
    const [name, setName] = useState("");
    const [selection, setSelection] = useState<Selection>();
    const [onlyChanged, setChanges] = useState(false);
    const query = useQuery({ queryKey: ["drama", scope.projectId, "history", scope.episodeId, scope.chapterId], queryFn: ({ signal }) => getDramaHistory(scope, signal), refetchOnWindowFocus: false, gcTime: 0 });
    const data = query.data;
    const versions = data?.versions || [];
    const leftId = leftChoice || versions.find((v) => v.fingerprint !== data?.baseHash)?.id || versions[0]?.id || currentId;
    const leftVersion = versions.find((v) => v.id === leftId),
        rightVersion = versions.find((v) => v.id === rightId);
    const a = useVersion(scope, leftId),
        b = useVersion(scope, rightId);
    const left = leftId === currentId ? data?.current : a.data,
        right = rightId === currentId ? data?.current : b.data;
    const write = useMutation({
        mutationFn: async (selected: Selection | undefined) => {
            if (!data) throw new Error("请刷新历史版本");
            if (selected) return restoreDramaRevision(scope, selected.version.id, { baseHash: selected.hash, revision: selected.revision, sourceShotId: selected.shot?.id, targetShotId: selected.targetId });
            return saveDramaRevision(scope, { baseHash: data.baseHash, revision: data.revision, label: name.trim() });
        },
        onSuccess: async (row, selected) => {
            if (selected) {
                void client.invalidateQueries({ queryKey: ["drama", scope.projectId] });
                message.success("已恢复并保留恢复前版本");
                onRestored();
                return;
            }
            await query.refetch();
            setName("");
            setLeft(row.id);
            setRight(currentId);
            message.success("已保存 " + label(row));
        },
        onError: (error) => {
            message.error(error.message);
            setSelection(undefined);
            void query.refetch();
        },
    });
    const choose = (version: DramaRevision, content: HistoryContent, shot?: DramaShot) => {
        if (!data) return;
        setSelection({ version, content, shot, targetId: shot && data.current.shots?.find((s) => s.id === shot.id)?.id, hash: data.baseHash, revision: data.revision });
    };
    const options = [{ value: currentId, label: "当前稿" }, ...versions.map((v) => ({ value: v.id, label: label(v) }))];
    const blocked = detail.episode.rewriteReviewRequired && detail.episode.stage === "script" && detail.scriptJob?.status !== "failed";
    const error = query.error || a.error || b.error;
    if (!data)
        return (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm">
                {query.error ? (
                    <>
                        {query.error.message}
                        <Button onClick={() => void query.refetch()}>重试</Button>
                    </>
                ) : (
                    "正在读取版本…"
                )}
            </div>
        );
    return (
        <>
            <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[15rem_minmax(0,1fr)] md:grid-rows-1" inert={!!selection || write.isPending}>
                <aside className="flex min-h-0 flex-col gap-2 border-b border-border bg-surface-secondary p-3 md:border-r md:border-b-0">
                    <div className="flex gap-1">
                        <Input
                            placeholder="给当前稿命名"
                            aria-label="版本名称"
                            maxLength={120}
                            value={name}
                            onChange={(ev) => setName(ev.target.value)}
                            onPressEnter={() => {
                                if (name.trim() && !write.isPending) write.mutate(undefined);
                            }}
                        />
                        <Button icon={<BookmarkPlus className="size-4" />} disabled={!name.trim() || (!source && !data.current.shots?.length)} loading={write.isPending} onClick={() => write.mutate(undefined)}>
                            留稿
                        </Button>
                    </div>
                    <div className="hidden items-center justify-between text-xs text-muted-foreground md:flex">
                        <span>{versions.length} 份留稿 · 相同内容合并</span>
                        <Button type="text" size="small" aria-label="刷新历史" icon={<RefreshCw className="size-3.5" />} onClick={() => void query.refetch()} />
                    </div>
                    <div className="thin-scrollbar flex gap-1 overflow-auto overscroll-contain md:flex-col">
                        {versions.length === 0 && <p className="py-2 text-xs leading-5 text-muted-foreground">暂无留稿。{source ? "覆盖原文" : "采纳新分镜或调整编排"}前会自动保存。</p>}
                        {versions.map((v) => (
                            <button
                                key={v.id}
                                type="button"
                                aria-pressed={leftId === v.id}
                                className="min-w-44 shrink-0 rounded-[var(--radius-md)] p-2 text-left text-xs leading-5 hover:bg-surface-active aria-pressed:bg-surface-active md:min-w-0"
                                onClick={() => setLeft(v.id)}
                            >
                                <span className="flex items-center justify-between gap-2">
                                    <strong className="truncate">{label(v)}</strong>
                                    <span className="shrink-0 text-muted-foreground">{origins[v.origin]}</span>
                                </span>
                                <span className="block text-muted-foreground">{source ? `${v.wordCount} 字` : `${v.shotCount} 镜 · ${v.segmentCount} 段 · ${formatDuration(v.durationMs)}`}</span>
                                <time className="text-muted-foreground" dateTime={v.createdAt}>
                                    {new Date(v.createdAt).toLocaleString("zh-CN", { hour12: false })}
                                </time>
                            </button>
                        ))}
                    </div>
                </aside>
                <main className="flex min-h-0 min-w-0 flex-col">
                    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 border-b border-border p-3">
                        <Select className="min-w-0" aria-label="左侧版本" options={options} value={leftId} onChange={setLeft} />
                        <Button
                            type="text"
                            aria-label="交换对比版本"
                            icon={<ArrowLeftRight className="size-4" />}
                            onClick={() => {
                                setRight(leftId);
                                setLeft(rightId);
                            }}
                        />
                        <Select className="min-w-0" aria-label="右侧版本" options={options} value={rightId} onChange={setRight} />
                    </div>
                    <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain" tabIndex={0} role="region" aria-label="历史稿对比">
                        {error ? (
                            <p className="p-4 text-sm text-destructive">{error.message}</p>
                        ) : left && right ? (
                            <CompareBody key={leftId + rightId} left={left} right={right} source={source} versions={{ left: leftVersion, right: rightVersion }} choose={choose} onlyChanged={onlyChanged} />
                        ) : (
                            <p className="p-4 text-sm text-muted-foreground">正在读取正文…</p>
                        )}
                    </div>
                </main>
            </div>
            {selection && <RestorePreview selected={selection} current={data.current} episodes={data.affectedEpisodes} source={source} onSelect={setSelection} />}
            <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
                {selection ? (
                    <>
                        <Button disabled={write.isPending} onClick={() => setSelection(undefined)}>
                            取消
                        </Button>
                        <Button type="primary" loading={write.isPending} disabled={blocked || (!!selection.shot && !selection.targetId)} onClick={() => write.mutate(selection)}>
                            确认恢复{source ? "原文" : selection.shot ? "此镜" : "整集分镜"}
                        </Button>
                    </>
                ) : (
                    <>
                        <Button type="text" className="mr-auto" aria-pressed={onlyChanged} onClick={() => setChanges(!onlyChanged)}>
                            {onlyChanged ? "显示全部" : "只看差异"}
                        </Button>
                        {blocked ? (
                            <span className="text-xs text-muted-foreground">请先处理待选稿再恢复</span>
                        ) : (
                            ([leftVersion, rightVersion] as const).map((version, index) => {
                                const content = index ? right : left;
                                if (!version || !content || version.fingerprint === data.baseHash || (index && leftId === rightId)) return null;
                                return (
                                    <Button key={version.id} icon={<Undo2 className="size-4" />} onClick={() => choose(version, content)}>
                                        恢复 V{version.number} {source ? "原文" : "分镜"}
                                    </Button>
                                );
                            })
                        )}
                    </>
                )}
            </footer>
        </>
    );
}

export function EpisodeHistory({ projectId, detail, onClose, onRestored }: Props) {
    const [chapterId, setChapter] = useState(detail.shots.length ? "" : detail.chapters[0]?.id || "");
    return (
        <AppModal open centered flush title={null} footer={null} closable={false} onCancel={onClose} rootClassName="drama-root" aria-label="剧本历史" width="min(1280px, calc(100vw - 28px))">
            <div className="flex h-[min(88dvh,900px)] min-w-0 flex-col overflow-hidden text-foreground">
                <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
                    <History className="size-4" />
                    <strong className="mr-auto text-base">第 {detail.episode.number} 集 · 剧本历史</strong>
                    <Select aria-label="版本类型" className="w-44 max-w-[50%]" options={[{ value: "", label: "分镜与提示词" }, ...detail.chapters.map((ch) => ({ value: ch.id, label: "原文 · " + ch.title }))]} value={chapterId} onChange={setChapter} />
                    <Button type="text" icon={<X className="size-4" />} aria-label="关闭历史" onClick={onClose} />
                </header>
                <HistoryWorkspace key={detail.episode.id + chapterId} scope={{ projectId, episodeId: detail.episode.id, chapterId: chapterId || undefined }} detail={detail} onRestored={onRestored} />
            </div>
        </AppModal>
    );
}

type HistoryMediaProps = {
    detail: DramaEpisodeDetail;
    settings: DramaSettings;
    cast: DramaCast[];
    sampleWaiting: boolean;
    busy: boolean;
    onClose: () => void;
    onConfirm: (indexes: number[]) => Promise<void>;
};

export function HistoryMediaModal({ detail, settings, cast, sampleWaiting, busy, onClose, onConfirm }: HistoryMediaProps) {
    const { episode, segments } = detail;
    const reviewing = episode.rewriteReviewRequired || (settings.reviewMode === "every" && !episode.approved && episode.stage === "review");
    const [scope, setScope] = useState<"keep" | "selected" | "all">(reviewing ? "keep" : "selected");
    const affected = segments.filter((s) => (s.videoStatus === "stale" || !s.videoResourceId) && !mediaBusy(s.videoStatus) && promptReady(s)).map((s) => s.index);
    const [selected, setSelected] = useState(affected);
    const chosen = segments.filter((s) => scope === "all" || (scope === "selected" && selected.includes(s.index)));
    const config = useEffectiveConfig();
    const credits = useUserStore((state) => state.features.creditsEnabled);
    const catalog = useDramaModelCatalog();
    const plan = historyMediaPlan(config, settings, catalog.data, cast, chosen);
    const quote = useQuery({
        queryKey: ["drama", episode.projectId, "history-media-quote", plan.requests],
        queryFn: ({ signal }) => historyMediaQuote(plan.requests, signal),
        enabled: credits && chosen.length > 0,
        staleTime: 30000,
        gcTime: 0,
        retry: false,
    });
    const submit = useMutation({ mutationFn: onConfirm, retry: false });
    const pending = busy || submit.isPending;
    const invalid = chosen.find((s) => !promptReady(s) || mediaBusy(s.videoStatus) || s.request.unknownReferences?.length);
    const missingTail = chosen.find((s) => s.request.firstFramePending && !chosen.some((other) => other.index === s.index - 1) && !segments.some((other) => other.index === s.index - 1 && mediaBusy(other.videoStatus)));
    const problem =
        !episode.historyMediaHeld || episode.stage === "script"
            ? "恢复稿状态已变化，请关闭后重新查看。"
            : scope === "keep"
              ? ""
              : sampleWaiting
                ? "请先通过第 1 集样片审阅，再重做本集视频。"
                : !chosen.length
                  ? "请选择要重做的剧情段。"
                  : invalid
                    ? `第 ${invalid.index + 1} 段${mediaBusy(invalid.videoStatus) ? "正在生成" : invalid.request.unknownReferences?.length ? "存在无效引用 " + invalid.request.unknownReferences.join("、") : "提示词尚未确认"}，请先处理或取消选中。`
                    : missingTail
                      ? `第 ${missingTail.index + 1} 段需要上一段尾帧，请一并勾选第 ${missingTail.index} 段，或先补齐它的视频。`
                      : "";
    const quoted = quote.data;
    const costing = credits && chosen.length > 0 && quote.isPending;
    const label = scope === "keep" ? "仅确认恢复稿" : scope === "all" ? `确认重做整集 · ${chosen.length} 段` : `确认重做 ${chosen.length} 段`;
    return (
        <AppModal open centered flush footer={null} title={null} closable={false} onCancel={pending ? undefined : onClose} rootClassName="drama-root" width={620} aria-label="恢复稿与视频生成">
            <div className="flex max-h-[86dvh] flex-col overflow-hidden text-foreground">
                <header className="flex items-center gap-2 border-b border-border px-5 py-3">
                    <History className="size-4" />
                    <strong className="mr-auto">
                        第 {episode.number} 集 · {reviewing ? "确认恢复稿" : "选择重做范围"}
                    </strong>
                    <Button type="text" icon={<X className="size-4" />} aria-label="关闭" disabled={pending} onClick={onClose} />
                </header>
                <div className="thin-scrollbar min-h-0 space-y-4 overflow-y-auto p-5 text-sm leading-6">
                    <Radio.Group value={scope} disabled={pending} onChange={(e) => setScope(e.target.value)} className="flex flex-wrap gap-2">
                        {reviewing && <Radio value="keep">仅确认恢复稿</Radio>}
                        <Radio value="selected">重做选中段</Radio>
                        <Radio value="all">重做整集</Radio>
                    </Radio.Group>
                    {scope === "keep" ? (
                        <p>保留已有视频和参考图，不提交生成任务。之后仍可按段或整集重做。</p>
                    ) : (
                        <>
                            {scope === "selected" && (
                                <section>
                                    <Button type="link" size="small" disabled={pending} onClick={() => setSelected(affected)}>
                                        选中待更新和缺视频的段 · {affected.length}
                                    </Button>
                                    <div className="thin-scrollbar mt-1 max-h-[30dvh] divide-y divide-border overflow-y-auto">
                                        {segments.map((s) => (
                                            <div key={s.id} className="py-1.5">
                                                <Checkbox checked={selected.includes(s.index)} disabled={pending} onChange={(e) => setSelected((prior) => (e.target.checked ? [...prior, s.index] : prior.filter((i) => i !== s.index)))}>
                                                    第 {s.index + 1} 段 · {s.title}　
                                                    <span className="text-xs text-muted-foreground">
                                                        {mediaBusy(s.videoStatus) ? "正在生成" : !promptReady(s) ? "提示词待确认" : !s.videoResourceId ? "暂无视频" : s.videoStatus === "stale" ? "待更新" : "已有视频"}
                                                    </span>
                                                </Checkbox>
                                            </div>
                                        ))}
                                    </div>
                                </section>
                            )}
                            <section className="rounded-[var(--radius-md)] bg-surface-secondary p-3">
                                <strong>
                                    {chosen.length} 段视频 · 引用参考图 {plan.references} 次 · 需补 {plan.newImages} 张设定图
                                </strong>
                                {credits && chosen.length > 0 && (
                                    <p aria-live="polite">
                                        {costing ? "正在估算费用…" : quoted && quoted.missing < plan.requests.length ? `预计 ${formatCredits(quoted.total)} 积分${quoted.missing ? `，另有 ${quoted.missing} 项未取得报价` : ""}` : "未取得报价，费用暂时未知"}
                                    </p>
                                )}
                                <p className="text-xs text-muted-foreground">
                                    {reviewing && "先确认恢复稿，再提交所选任务。"}按当前模型与参考图估算，实际费用以提交时的规格和用量为准。{settings.mediaMode === "manual" && "作品仍为手动生成。"}
                                </p>
                            </section>
                        </>
                    )}
                    {problem && (
                        <p role="alert" className="text-destructive">
                            {problem}
                        </p>
                    )}
                </div>
                <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
                    <Button disabled={pending} onClick={onClose}>
                        取消
                    </Button>
                    <Button type="primary" loading={pending} disabled={Boolean(problem) || costing} onClick={() => submit.mutate(chosen.map((s) => s.index))}>
                        {label}
                    </Button>
                </footer>
            </div>
        </AppModal>
    );
}
