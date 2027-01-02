import { productionLabel } from "@/lib/drama/production-labels";
import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Segmented, Select } from "antd";
import localforage from "localforage";
import { AppModal } from "@/components/ui/product/app-modal";
import { checkDramaContinuity, shotLabel, type ContinuityShot } from "@/lib/drama/continuity";
import { getActiveUserScope } from "@/lib/user-scope";
import { getDramaEpisode, type DramaCast, type DramaEpisodeDetail, type DramaEpisodeRow, type DramaShot } from "@/services/api/drama";
import { MediaThumb } from "../drama-shared";
import { ContinuityFrames } from "./continuity-frames";
import { StoryFacts } from "./story-facts";
import "./continuity-desk.css";

const marks = localforage.createInstance({ name: "yingce", storeName: "continuity_marks" });
type Board = Pick<DramaEpisodeDetail, "episode" | "shots" | "segments">;
type Props = {
    projectId: string;
    timelineFactIds?: string[];
    episodes: DramaEpisodeRow[];
    current: DramaEpisodeDetail;
    cast: DramaCast[];
    castLoading: boolean;
    castError: boolean;
    onRetryCast: () => void;
    onClose: () => void;
    onLocate: (shot: DramaShot, arrange?: boolean) => void;
};
const names = { character: "人物", scene: "场景", prop: "道具" };

function ShotProof({ item, onLocate }: { item: ContinuityShot; onLocate: Props["onLocate"] }) {
    return (
        <section>
            <strong>{shotLabel(item)}</strong>
            <p>
                {item.shot.scene || "未标场景"} · {item.shot.shotSize || "未标景别"}
            </p>
            <p>{item.shot.action || item.shot.dialogue || "暂无动作描述"}</p>
            {item.assets.map((asset) => (
                <div className="continuity-asset" key={asset.key}>
                    <MediaThumb resourceId={asset.resourceId} alt={asset.name} fallback={<span>无图</span>} />
                    <div>
                        {item.requestedLooks[asset.key] ? (
                            <>
                                本镜设定 · {asset.name}
                                {item.requestedLooks[asset.key].length ? (
                                    item.requestedLooks[asset.key].map((ref) => (
                                        <small key={ref.castId}>
                                            段请求 · {ref.label} {ref.name}
                                        </small>
                                    ))
                                ) : (
                                    <small>段请求 · 未带入该人物参考图</small>
                                )}
                            </>
                        ) : (
                            <>
                                {asset.name}
                                <small>{asset.reference?.sent ? asset.reference.label : asset.resourceId ? "未带入" : "无参考图"}</small>
                            </>
                        )}
                    </div>
                </div>
            ))}
            <Button size="small" onClick={() => onLocate(item.shot)}>
                定位到分镜
            </Button>
        </section>
    );
}

export function ContinuityDesk({ projectId, timelineFactIds, episodes, current, cast, castLoading, castError, onRetryCast, onClose, onLocate }: Props) {
    const { message } = App.useApp();
    const [attempt, setAttempt] = useState(0);
    const [others, setOthers] = useState<Record<string, Board | null>>({});
    const [tab, setTab] = useState(timelineFactIds ? "剧情事实" : "待核对");
    const [filter, setFilter] = useState("");
    const [cell, setCell] = useState<{ id: string; episodeId: string }>();
    const [focus, setFocus] = useState("");
    const [pair, setPair] = useState<string[]>([]);
    const [reviewed, setReviewed] = useState<string[]>([]);
    const [saving, setSaving] = useState(true);
    const [frames, setFrames] = useState(false);
    const scope = getActiveUserScope() + ":" + projectId;
    const rows = episodes.filter((row) => row.id === current.episode.id || row.shotCount > 0);
    const cache = useRef(new Map<string, { stamp: string; board: Board }>());
    const targets = JSON.stringify(rows.filter((row) => row.id !== current.episode.id).map((row) => [row.id, JSON.stringify([scope, row.revision, row.updatedAt, row.shotCount, row.stats, row.finalResourceId])]));
    useEffect(() => {
        let mounted = true;
        setSaving(true);
        setReviewed([]);
        marks
            .getItem<string[]>(scope)
            .then((value) => {
                if (mounted) setReviewed(value || []);
            })
            .catch(() => {
                if (mounted) void message.warning("无法读取本机核对标记");
            })
            .finally(() => {
                if (mounted) setSaving(false);
            });
        return () => {
            mounted = false;
        };
    }, [scope, message]);
    useEffect(() => {
        const controller = new AbortController();
        const candidates: [string, string][] = JSON.parse(targets);
        const currentBoards: Record<string, Board> = {};
        const reusable = new Map<string, { stamp: string; board: Board }>();
        const queue = candidates.filter(([id, stamp]) => {
            const cached = cache.current.get(id);
            if (cached?.stamp !== stamp) return true;
            currentBoards[id] = cached.board;
            reusable.set(id, cached);
            return false;
        });
        cache.current = reusable;
        async function load() {
            while (queue.length && !controller.signal.aborted) {
                const [id, stamp] = queue.shift()!;
                try {
                    const { episode, shots, segments } = await getDramaEpisode(projectId, id, controller.signal);
                    if (!controller.signal.aborted) {
                        const board = { episode, shots, segments };
                        cache.current.set(id, { stamp, board });
                        setOthers((prev) => ({ ...prev, [id]: board }));
                    }
                } catch {
                    if (!controller.signal.aborted) setOthers((prev) => ({ ...prev, [id]: null }));
                }
            }
        }
        setOthers(currentBoards);
        for (let i = 0; i < 3; i++) void load();
        return () => controller.abort();
    }, [targets, projectId, attempt]);
    // 分集响应依次到达，同一份分镜在资产未改变时只核对一次。
    const episodeCheck = useMemo(() => {
        const seen = new WeakMap<Board, ReturnType<typeof checkDramaContinuity>>();
        return (data: Board) => {
            const result = seen.get(data) ?? checkDramaContinuity(data, cast);
            seen.set(data, result);
            return result;
        };
    }, [cast]);
    const results = useMemo(() => {
        const index = new Map<string, ReturnType<typeof checkDramaContinuity>>();
        if (castError || castLoading) return index;
        for (const row of episodes) {
            const data = row.id === current.episode.id ? current : others[row.id];
            if (data) index.set(row.id, episodeCheck(data));
        }
        return index;
    }, [current, episodeCheck, episodes, others, castError, castLoading]);
    const all = Array.from(results.values());
    const shots = all.flatMap((r) => r.shots);
    const flags = all.flatMap((r) => r.flags);
    const warnings = all.flatMap((r) => r.warnings);
    const failed = rows.filter((row) => others[row.id] === null);
    const pending = flags.filter((f) => !reviewed.includes(f.key));
    const list = tab === "已核对" ? flags.filter((f) => reviewed.includes(f.key)) : pending;
    const matrix = tab === "出场表";
    const selected = matrix ? undefined : list.find((f) => f.key === focus) || list[0];
    const first = shots.find((s) => s.shot.id === pair[0]) || selected?.first || results.get(current.episode.id)?.shots[0] || shots[0];
    const second = shots.find((s) => s.shot.id === pair[1]) || selected?.second || shots.find((s) => s !== first && s.shot.episodeId === first?.shot.episodeId && s.shot.position > first.shot.position) || shots.find((s) => s !== first);
    const options = shots.map((s) => ({ value: s.shot.id, label: shotLabel(s) + " · " + (s.shot.scene || s.shot.action || s.shot.dialogue).slice(0, 18) }));
    const visibleCast = cast.filter((a) => !a.parentId && a.name.includes(filter.trim()) && all.some((r) => r.appearances.has(a.id)));
    const appearances = cell ? results.get(cell.episodeId)?.appearances.get(cell.id) || [] : [];
    function selectShots(a?: ContinuityShot, b?: ContinuityShot) {
        setPair(a || b ? [a?.shot.id || "", b?.shot.id || ""] : []);
        setFrames(false);
    }
    async function mark(key: string) {
        const next = reviewed.includes(key) ? reviewed.filter((k) => k !== key) : [...reviewed, key];
        setSaving(true);
        try {
            await marks.setItem(scope, next);
            setReviewed(next);
            selectShots();
        } catch {
            void message.error("未能保存本机核对标记，请重试");
        } finally {
            setSaving(false);
        }
    }
    const done = results.size === rows.length;
    const navigation = (
        <Segmented
            className="story-facts-navigation"
            options={["待核对", "出场表", { label: productionLabel("story"), value: "剧情事实" }, "已核对"]}
            value={tab}
            onChange={(value) => {
                setTab(value);
                selectShots();
                setFocus("");
            }}
        />
    );
    return (
        <AppModal open centered rootClassName="drama-root" title="全剧连戏表" width="min(1180px, calc(100vw - 24px))" footer={null} onCancel={onClose}>
            {castError ? (
                <Button onClick={onRetryCast}>资产读取失败，点此重试</Button>
            ) : castLoading ? (
                "正在读取资产…"
            ) : tab === "剧情事实" ? (
                <StoryFacts key={scope} projectId={projectId} timelineFactIds={timelineFactIds} episodes={episodes} current={current} cast={cast} others={others} navigation={navigation} onLocate={onLocate} />
            ) : (
                <div className="continuity-desk">
                    <div className="continuity-register">
                        {navigation}
                        <p role="status">
                            已读 {results.size}/{rows.length} 集 · {pending.length} 处待核对 · 标记仅保存在本机
                        </p>
                        {failed.length > 0 && (
                            <Button size="small" onClick={() => setAttempt((n) => n + 1)}>
                                第 {failed.map((r) => r.number).join("、")} 集读取失败，重新检查
                            </Button>
                        )}
                        {warnings.map((w) => (
                            <p key={w}>{w}</p>
                        ))}
                        {matrix ? (
                            <>
                                <Input placeholder="查找人物、场景或道具" allowClear value={filter} onChange={(e) => setFilter(e.target.value)} />
                                <div className="continuity-table">
                                    <table>
                                        <thead>
                                            <tr>
                                                <th>出场镜数</th>
                                                {rows.map((r) => (
                                                    <th key={r.id}>第 {r.number} 集</th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {visibleCast.map((a) => (
                                                <tr key={a.id}>
                                                    <th>
                                                        <small>{names[a.kind]}</small> {a.name}
                                                    </th>
                                                    {rows.map((r) => {
                                                        const result = results.get(r.id);
                                                        const hits = result?.appearances.get(a.id);
                                                        return (
                                                            <td key={r.id}>
                                                                {hits ? (
                                                                    <button
                                                                        type="button"
                                                                        aria-label={a.name + " 第 " + r.number + " 集 " + hits.length + " 镜"}
                                                                        aria-pressed={cell?.id === a.id && cell.episodeId === r.id}
                                                                        onClick={() => {
                                                                            setCell({ id: a.id, episodeId: r.id });
                                                                            selectShots(hits[0], hits[1]);
                                                                        }}
                                                                    >
                                                                        {hits.length}
                                                                    </button>
                                                                ) : result ? (
                                                                    "—"
                                                                ) : (
                                                                    "…"
                                                                )}
                                                            </td>
                                                        );
                                                    })}
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                                {!visibleCast.length && <p>没有匹配的出场记录</p>}
                                <div className="flex flex-wrap gap-1">
                                    {appearances.map((item) => (
                                        <Button
                                            key={item.shot.id}
                                            size="small"
                                            onClick={() =>
                                                selectShots(
                                                    item,
                                                    appearances.find((s) => s !== item),
                                                )
                                            }
                                        >
                                            镜 {item.shot.position + 1} ·{" "}
                                            {item.assets
                                                .filter((a) => a.castId === cell?.id || cast.some((c) => c.id === a.castId && c.parentId === cell?.id))
                                                .map((a) => a.name)
                                                .join("、")}
                                        </Button>
                                    ))}
                                </div>
                            </>
                        ) : (
                            <>
                                {!list.length && <p>{tab === "已核对" ? "暂无已核对记录" : done ? "当前绑定和参考未发现需核对的差异。可继续对照实际画面。" : "已读部分暂无待核对项。"}</p>}
                                {list.map((flag) => (
                                    <button
                                        key={flag.key}
                                        type="button"
                                        className="continuity-ticket"
                                        aria-pressed={selected === flag}
                                        onClick={() => {
                                            setFocus(flag.key);
                                            selectShots();
                                        }}
                                    >
                                        <small>
                                            {shotLabel(flag.first)}
                                            {flag.second ? " → 镜 " + (flag.second.shot.position + 1) : ""}
                                        </small>
                                        <strong>{flag.title}</strong>
                                        {flag.note}
                                    </button>
                                ))}
                            </>
                        )}
                    </div>
                    <div className="continuity-inspect">
                        {selected &&
                            (pair.length ? (
                                <Button size="small" onClick={() => selectShots()}>
                                    返回当前待核对镜头
                                </Button>
                            ) : (
                                <div className="flex items-center flex-wrap gap-2">
                                    <strong className="mr-auto">{selected.title}</strong>
                                    {selected.split && (
                                        <Button size="small" onClick={() => onLocate(selected.second!.shot, true)}>
                                            去拆段
                                        </Button>
                                    )}
                                    <Button disabled={saving} size="small" onClick={() => void mark(selected.key)}>
                                        {tab === "已核对" ? "重新核对" : "已核对，保留现状"}
                                    </Button>
                                </div>
                            ))}
                        {first ? (
                            <>
                                <div className="continuity-pair">
                                    {[first, second].map((item, i) => (
                                        <Select
                                            key={i}
                                            aria-label={i ? "后镜" : "前镜"}
                                            showSearch={{ optionFilterProp: "label" }}
                                            options={options}
                                            value={item?.shot.id}
                                            placeholder="选择另一镜"
                                            onChange={(value) => {
                                                const next = shots.find((s) => s.shot.id === value);
                                                selectShots(i ? first : next, i ? next : second);
                                            }}
                                        />
                                    ))}
                                </div>
                                <div className="flex flex-wrap gap-2 items-center">
                                    <Segmented
                                        value={frames ? "实际画面" : "分镜绑定"}
                                        options={["分镜绑定", { label: "实际画面", value: "实际画面", disabled: !first.segment?.videoResourceId || !second?.segment?.videoResourceId }]}
                                        onChange={(v) => setFrames(v === "实际画面")}
                                    />
                                    <small>有段视频后可选帧对照</small>
                                </div>
                                {frames && first.segment?.videoResourceId && second?.segment?.videoResourceId ? (
                                    <ContinuityFrames key={[projectId, first.shot.id, first.segment.videoResourceId, second.shot.id, second.segment.videoResourceId].join("/")} projectId={projectId} first={first} second={second} />
                                ) : (
                                    <>
                                        <p>下方为当前分镜和参考配置，已生成的视频需另行核对。</p>
                                        <div className="continuity-pair">
                                            <ShotProof item={first} onLocate={onLocate} />
                                            {second && <ShotProof item={second} onLocate={onLocate} />}
                                        </div>
                                    </>
                                )}
                            </>
                        ) : (
                            <p>{done ? "暂无分镜，拆分后可检查出场和造型。" : "正在读取各集分镜…"}</p>
                        )}
                    </div>
                </div>
            )}
        </AppModal>
    );
}
