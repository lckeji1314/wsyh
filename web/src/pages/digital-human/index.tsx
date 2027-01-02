import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { App, Button, ConfigProvider, Select, Spin } from "antd";
import { Film, Plus, Trash2 } from "lucide-react";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { EmptyState } from "@/components/ui/product/empty-state";
import { usePersonas } from "@/components/digital-human/picker";
import { VideoSeriesEntry } from "@/components/video-series";
import { manualSyncRows, useCreativeRecord } from "@/hooks/use-creative-record";
import { type DigitalHumanProfile, type PersonaData, emptyPersona, personaFromRecord, personaIssue } from "@/lib/digital-human/profile";
import { captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { deleteCreativeRecord, getCreativeRecord, listCreativeRecords, saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { Composer, draftFromPerformance, draftFromVoice, freshDraft, type Draft } from "./composer";
import { addOutfit, ProfileEditor } from "./profile-editor";
import { checkPrice, formats, medium, models, prepareBatch, runBatch, type PerformanceData, type Production, type Submission } from "./production";
import { Results } from "./results";
import type { ShotReview } from "./revision";
import type { PriceDisplay } from "./use-batch-price";
import "./studio.css";

type Activity = "保存档案" | "删除档案" | "删除作品" | "生成中" | "同步任务" | "保存复核";

function newPerson(): DigitalHumanProfile {
    return { ...emptyPersona(), id: "", version: 0, name: "" };
}
const empty = newPerson();

type StudioRecord = CreativeRecord<PerformanceData | PersonaData>;
function isProduction(record: StudioRecord): record is Production & { kind: "performance" } {
    const { data } = record;
    return (
        record.kind === "performance" &&
        data &&
        typeof data === "object" &&
        "format" in data &&
        Object.hasOwn(formats, data.format) &&
        typeof data.model === "string" &&
        typeof data.person?.name === "string" &&
        Array.isArray(data.person.outfits) &&
        data.person.outfits.every((o) => typeof o?.name === "string" && typeof o.imageResourceId === "string") &&
        Array.isArray(data.segments) &&
        data.segments.length > 0 &&
        data.segments.every(
            (segment) =>
                typeof segment?.text === "string" &&
                ["ready", "pending", "done", "failed"].includes(segment.state) &&
                (!segment.person || (typeof segment.person.name === "string" && Array.isArray(segment.person.outfits) && segment.person.outfits.every((o) => typeof o?.name === "string" && typeof o.imageResourceId === "string"))),
        )
    );
}

function clearVoiceContext(draft: Draft): Draft {
    if (!draft.videoSetup && !draft.tracks && !draft.audioId) return draft;
    // 编排的角色按段固定。切换左侧档案时不把既有台词全部改派给新角色。
    return { ...freshDraft(draft.format), text: draft.text, rows: draft.rows };
}

function waitingForResult(row: StudioRecord) {
    return isProduction(row) && row.data.segments.some((segment) => segment.state === "pending");
}

export default function DigitalHumanPage() {
    const userId = useUserStore((s) => s.user?.id);
    return <Studio key={userId} />;
}

function Studio() {
    const { message, modal } = App.useApp();
    const { search } = useLocation();
    const [requested, setRequested] = useState(() => new URLSearchParams(search).get("recordId") || undefined);
    const people = usePersonas();
    const config = useEffectiveConfig();
    const [edited, setEdited] = useState<DigitalHumanProfile>();
    const [changed, setChanged] = useState(false);
    const [draft, setDraft] = useState<Draft>(() => freshDraft());
    const [historyOpen, setHistoryOpen] = useState(false);
    const [record, setRecord] = useState<Production>();
    const [activity, setActivity] = useState<Activity>();
    const [pause, setPause] = useState(false);
    const operation = useRef<AbortController | null>(null);
    const pauseNext = useRef(false);
    const top = useRef<HTMLDivElement>(null);

    const history = useQuery({
        queryKey: ["creative-library", getActiveUserScope(), "performance"],
        queryFn: ({ signal }) => listCreativeRecords<PerformanceData>("performance", signal),
        enabled: historyOpen,
        staleTime: 0,
        refetchOnWindowFocus: true,
        refetchInterval: ({ state }) => (state.status === "success" && state.data?.some(waitingForResult) ? 10_000 : false),
    });
    const latest = useCreativeRecord<PerformanceData | PersonaData>(requested ?? record?.id, waitingForResult);
    const person = edited ?? people.data?.[0] ?? empty;
    const newer = people.data?.find((row) => row.id === person.id && row.version > person.version);
    const busy = !!activity;
    const blocked = busy || !!requested;
    const running = activity === "生成中" || activity === "同步任务";

    useEffect(() => () => operation.current?.abort(), []);
    const refreshPeople = people.refetch;
    useEffect(() => {
        const refresh = () => void refreshPeople({ cancelRefetch: false });
        refresh();
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
    }, [refreshPeople]);

    useEffect(() => {
        const row = latest.data;
        if (requested) {
            if (latest.isPending) return;
            setRequested(undefined);
            if (row && isProduction(row)) {
                setRecord(row);
                setEdited(people.data?.find((p) => p.id === row.data.person.id));
            } else if (row?.kind === "persona" && row.data && typeof row.data === "object" && "outfits" in row.data) {
                setEdited(personaFromRecord({ ...row, data: row.data }));
            } else message.error(latest.error instanceof Error ? latest.error.message : "无法打开这份数字人记录，请重新选择");
            return;
        }
        if (blocked) return;
        if (row && record && row.id === record.id && row.version > record.version && isProduction(row)) setRecord(row);
        // 固定当前档案，避免新版排序将编辑中的人物切换为另一人。
        if (!changed && newer) {
            setEdited(newer);
            setDraft(clearVoiceContext);
        } else if (!edited && people.data?.length) setEdited(people.data.find((p) => p.id === record?.data.person.id) ?? people.data[0]);
    }, [requested, latest.data, latest.isPending, latest.error, blocked, record, people.data, changed, newer, edited, message]);

    function edit(next: DigitalHumanProfile) {
        if (draft.consent && (person.imageResourceId !== next.imageResourceId || person.motionResourceId !== next.motionResourceId || person.consent !== next.consent || person.outfits !== next.outfits)) {
            setDraft((prev) => ({ ...prev, consent: false }));
        }
        setEdited(next);
        setChanged(true);
    }
    function select(next: DigitalHumanProfile) {
        setEdited(next);
        setChanged(false);
        setRecord(undefined);
        setDraft((prev) => ({ ...clearVoiceContext(prev), model: undefined, resolution: undefined, ratio: undefined, seconds: undefined, motion: false, consent: false }));
    }
    function ifClean(action: () => void) {
        if (!changed) return action();
        modal.confirm({ title: "放弃当前档案的临时修改？", content: "已保存的版本和生成记录会保留。", okText: "放弃并切换", cancelText: "继续编辑", onOk: action });
    }
    function start(next?: Production) {
        setHistoryOpen(false);
        setRecord(next);
        top.current?.scrollTo({ top: 0 });
    }
    async function work<T>(label: Activity, run: (signal: AbortSignal) => Promise<T>) {
        if (operation.current) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([captureUserSession().signal, controller.signal]);
        operation.current = controller;
        pauseNext.current = false;
        setPause(false);
        setActivity(label);
        try {
            signal.throwIfAborted();
            return await run(signal);
        } catch (error) {
            if (!signal.aborted) message.error(error instanceof Error ? error.message : label + "失败，请稍后重试");
        } finally {
            if (operation.current === controller) operation.current = null;
            setActivity(undefined);
        }
    }
    function save(duplicate = false) {
        const issue = personaIssue(person);
        if (issue) return message.warning(issue);
        void work("保存档案", async (signal) => {
            const { id, version, name, ...data } = person;
            const result = await saveCreativeRecord({ kind: "persona", name: name.trim() + (duplicate ? " 副本" : ""), data, ...(id && !duplicate ? { id, version } : {}) });
            signal.throwIfAborted();
            setEdited(personaFromRecord(result));
            setChanged(false);
            message.success("已保存到档案 · v" + result.version);
            await people.refetch();
        });
    }
    function remove(target: Production | DigitalHumanProfile) {
        const isWork = "data" in target;
        modal.confirm({
            title: "删除「" + target.name + "」？",
            content: isWork ? "删除本次制作记录，不会取消任务或删除素材。" : "删除这份档案和所有历史版本，已生成的作品保留当时的设定。",
            okText: "删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: () =>
                work(isWork ? "删除作品" : "删除档案", async (signal) => {
                    await deleteCreativeRecord(target.id, target.version);
                    signal.throwIfAborted();
                    if (isWork) {
                        if (record?.id === target.id) setRecord(undefined);
                        await history.refetch();
                    } else {
                        select(newPerson());
                        await people.refetch();
                    }
                    message.success("已删除");
                }),
        });
    }
    async function submit(target: Production, items: Submission[], signal: AbortSignal) {
        start(target);
        let latest = target;
        const update = (next: Production) => {
            latest = next;
            setRecord(next);
        };
        try {
            if (!items.length) await runBatch(target, [], signal, update);
            for (const item of items) {
                if (pauseNext.current) break;
                signal.throwIfAborted();
                await checkPrice(item, signal);
                if (pauseNext.current) break;
                await runBatch(latest, [item], signal, update);
                if (latest.data.segments[item.index].state !== "done") break;
            }
            if (latest.data.segments.some((s) => s.state === "failed")) message.warning("有片段未完成，已暂停后续提交。可单独重试。");
            else if (pauseNext.current) message.info("后续片段已暂停");
            else message.success(items.length ? "本次片段已完成" : "同步完成");
        } catch (error) {
            // 回执或保存响应丢失时只读最新状态，保留用户已授权的操作号，绝不自动发起新任务。
            if (!signal.aborted) {
                const response = await history.refetch();
                const saved = response.data?.find((row) => row.id === target.id);
                if (saved && saved.version >= latest.version && isProduction(saved)) setRecord(saved);
            }
            throw error;
        }
    }
    async function sync(target: Production, signal: AbortSignal) {
        const segments = await manualSyncRows(target, target.data.segments, latest.refetch, signal);
        if (!segments) {
            message.info("已刷新工作单和制作进度");
            return;
        }
        await submit({ ...target, data: { ...target.data, segments } }, [], signal);
    }
    function saveReview(target: Production, index: number, review?: ShotReview) {
        return work("保存复核", async (signal) => {
            const shot = target.data.segments[index];
            if (!shot?.resourceId || shot.state !== "done" || (review && review.videoResourceId !== shot.resourceId) || target.data.segments.some((s) => s.state === "pending")) {
                throw new Error("镜头状态已变化，请同步后重新复核");
            }
            const segments = target.data.segments.map((item, i) => (i === index ? { ...item, review } : item));
            const updated = await saveCreativeRecord({ ...target, data: { ...target.data, segments } });
            signal.throwIfAborted();
            setRecord(updated);
            message.success(review ? "已保存本镜复核" : "已清除本镜复核");
            return updated.version;
        });
    }
    function generate(data: PerformanceData, indices: number[], displayed: PriceDisplay, current?: Production) {
        if (operation.current) return;
        const issue = personaIssue(data.person);
        if (issue) {
            message.warning(issue);
            return;
        }
        if (data.format === "drive" && !data.audioConsent) {
            message.warning("请先勾选确认有权使用所选参考音频");
            return;
        }
        const available = models(config, medium(data.format));
        if (
            indices.some((index) => {
                const role = data.segments[index]?.person;
                const model = data.format === "audio" && role ? role.voiceModel : data.model;
                return !model || !available.includes(model);
            })
        ) {
            message.warning("所选片段使用的模型不可用，请重新选择系统模型");
            return;
        }
        if (current && latest.data?.id === current.id && latest.data.version > current.version) {
            message.warning("制作进度已更新，请先确认最新状态");
            return;
        }
        void work("生成中", async (signal) => {
            try {
                const prepared = await prepareBatch(config, data, indices, signal, displayed.price);
                signal.throwIfAborted();
                const revision = !current && data.revision;
                if (revision) {
                    const source = await getCreativeRecord<PerformanceData>(revision.sourceId, signal);
                    signal.throwIfAborted();
                    if (source.kind !== "performance" || source.version !== revision.sourceVersion || source.data.segments[revision.index]?.resourceId !== revision.previousResourceId || indices.length !== 1 || indices[0] !== revision.index) {
                        throw new Error("原作品或片段已变化，请重新打开后核对。");
                    }
                }
                const label = revision ? (revision.mode === "voice" ? "重配第" : "返工第") + (revision.index + 1) + "段" : formats[data.format];
                const name = data.person.name.trim() + " · " + label + " · " + new Date().toLocaleString();
                const target = current ?? (await saveCreativeRecord({ kind: "performance", name, data }));
                signal.throwIfAborted();
                await submit(target, prepared.items, signal);
            } catch (error) {
                if (!signal.aborted) displayed.refresh();
                throw error;
            }
        });
    }
    function reuse(target: Production, next: Draft) {
        // 历史快照只能另存或临时沿用，不能用旧版本覆盖已更新的默认档案。
        const person = target.data.format === "audio" && next.format === "audio" ? { ...target.data.person, voiceModel: target.data.model } : target.data.person;
        const latest = people.data?.find((row) => row.id === person.id);
        const selected = latest && latest.version === person.version ? person : { ...person, id: "", version: 0 };
        const replace = () => {
            edit(selected);
            setDraft(next);
            start();
        };
        if (edited === person || JSON.stringify(person) === JSON.stringify(edited)) replace();
        else ifClean(replace);
    }

    const activate = (selection: DigitalHumanProfile) => ifClean(() => select(selection));
    const roster = people.data ?? [];
    const options = roster.map((row) => {
        const shown = row.id === person.id ? person : row;
        return { value: row.id, label: (shown.name || "未命名角色") + " · v" + shown.version };
    });
    if (person.id && !options.some((v) => v.value === person.id)) {
        options.unshift({ value: person.id, label: (person.name || "未命名角色") + " · v" + person.version });
    }
    const statusTone = changed ? "is-dirty" : person.id ? "is-saved" : "is-new";

    return (
        <main className="app-workspace-page dh-page">
            <div className="app-workspace-scroll dh-scroll" ref={top}>
                <div className="dh-studio">
                    <header className="dh-header">
                        <h1 className="sr-only">数字人</h1>
                        <div className="dh-header-left">
                            {options.length > 0 ? (
                                <Select<string>
                                    className="dh-persona-select"
                                    aria-label="选择已保存档案"
                                    value={person.id || undefined}
                                    loading={people.isFetching}
                                    placeholder={`切换已存角色 (${roster.length})`}
                                    disabled={blocked}
                                    showSearch={{ optionFilterProp: "label" }}
                                    options={options}
                                    onOpenChange={(open) => {
                                        if (open) void people.refetch();
                                    }}
                                    onChange={(id) => {
                                        const selected = people.data?.find((row) => row.id === id);
                                        if (selected) activate(selected);
                                    }}
                                />
                            ) : (
                                <span className="dh-header-note">新角色选角档案</span>
                            )}
                            <span className={`dh-state-tag ${statusTone}`}>
                                <i aria-hidden="true" />
                                {changed ? "未保存修改" : person.id ? `已保存 · v${person.version}` : "未保存新档案"}
                            </span>
                            <Button size="small" icon={<Plus size={14} />} onClick={() => activate(newPerson())} disabled={blocked || (!person.id && !changed)}>
                                新建档案
                            </Button>
                        </div>
                        <div className="dh-header-right">
                            <VideoSeriesEntry source="digital-human" historyOnly label="长视频记录" disabled={blocked} />
                            <Button onClick={() => setHistoryOpen(true)} disabled={blocked}>
                                制作记录
                            </Button>
                        </div>
                    </header>

                    {activity && (
                        <div className="dh-activity-banner" role="status">
                            <Spin size="small" />
                            <span className="dh-grow">
                                <strong>{activity}</strong>
                                {running && (pause ? " · 当前片段完成后暂停后续提交" : " · 关闭页面不影响已提交任务，稍后可在制作记录继续")}
                            </span>
                            {running && activity === "生成中" && (
                                <Button
                                    size="small"
                                    disabled={pause}
                                    onClick={() => {
                                        pauseNext.current = true;
                                        setPause(true);
                                    }}
                                >
                                    暂停后续
                                </Button>
                            )}
                            {activity === "同步任务" && (
                                <Button size="small" onClick={() => operation.current?.abort()}>
                                    停止等待
                                </Button>
                            )}
                        </div>
                    )}

                    <div className="dh-workspace">
                        <section className="dh-sheet dh-dossier" aria-label="人物档案">
                            <div className="dh-sheet-head">
                                <h2>选角档案</h2>
                                <span className="dh-hint">{person.source === "authorized" ? "真人授权" : "原创 / 虚拟"}</span>
                            </div>

                            {people.isError && (
                                <div className="dh-inline-alert" role="alert">
                                    <span className="dh-error">档案列表读取失败</span>
                                    <Button size="small" onClick={() => void people.refetch()}>
                                        重试
                                    </Button>
                                </div>
                            )}
                            {newer && changed && (
                                <div className="dh-inline-alert is-warning">
                                    <span className="dh-grow">远端档案已更新至 v{newer.version}，可载入新版或另存副本。</span>
                                    <Button size="small" disabled={blocked} onClick={() => activate(newer)}>
                                        载入新版
                                    </Button>
                                </div>
                            )}

                            <div className="dh-dossier-body" inert={blocked}>
                                <ConfigProvider componentDisabled={blocked}>
                                    <ProfileEditor
                                        key={person.id || "new"}
                                        person={person}
                                        onChange={edit}
                                        onReplace={(next) =>
                                            ifClean(() => {
                                                edit(next);
                                                setDraft(clearVoiceContext);
                                            })
                                        }
                                    />
                                </ConfigProvider>
                            </div>

                            <footer className="dh-dossier-foot">
                                <p>临时改动仅作用于当次生成；保存后可在画布、复刻与电商影棚调用。</p>
                                <div className="dh-save-row">
                                    <Button type={changed || !person.id ? "primary" : "default"} className="dh-grow" disabled={blocked || !!newer || (!changed && !!person.id)} onClick={() => save()}>
                                        保存档案
                                    </Button>
                                    {person.id && (
                                        <>
                                            <Button disabled={blocked} onClick={() => save(true)}>
                                                另存副本
                                            </Button>
                                            <Button type="text" danger aria-label="删除数字人档案" icon={<Trash2 size={15} />} disabled={blocked || !!newer} onClick={() => remove(person)} />
                                        </>
                                    )}
                                </div>
                            </footer>
                        </section>

                        <section className="dh-sheet dh-desk" aria-label="创作与作品">
                            {requested && (
                                <div className="dh-loading-box">
                                    <Spin size="small" />
                                    <span>正在读取数字人记录…</span>
                                </div>
                            )}
                            {record && latest.isError && (
                                <div className="dh-inline-alert" role="alert">
                                    <span className="dh-error">暂时无法读取最新进度，已保留本地记录。</span>
                                    <Button size="small" onClick={() => void latest.refetch()}>
                                        重试
                                    </Button>
                                </div>
                            )}
                            {record ? (
                                <Results
                                    key={record.id}
                                    record={record}
                                    busy={blocked}
                                    onGenerate={generate}
                                    onSaveReview={(index, review) => saveReview(record, index, review)}
                                    onClose={() => start()}
                                    onReuse={() => reuse(record, draftFromPerformance(record.data))}
                                    onSync={() => void work("同步任务", (signal) => sync(record, signal))}
                                    onAdopt={(id) => {
                                        edit(addOutfit(person, id));
                                        start();
                                        setDraft(freshDraft());
                                        message.success(person.identityLocked ? "已收入造型列表，已锁定的主图保持不变" : "已收入当前造型，可保存至档案");
                                    }}
                                    onVoice={(indices) => reuse(record, draftFromVoice(record.data, indices))}
                                />
                            ) : (
                                <Composer
                                    person={person}
                                    draft={draft}
                                    onChange={setDraft}
                                    disabled={blocked}
                                    onKeep={(next) => {
                                        edit(next);
                                        message.info("已写入当前档案草稿，保存后长期生效");
                                    }}
                                    onGenerate={generate}
                                />
                            )}
                        </section>
                    </div>
                </div>
            </div>

            <AppDrawer open={historyOpen} title="制作记录" size="min(480px, 100vw)" onClose={() => setHistoryOpen(false)}>
                <div className="dh-drawer-body">
                    <div className="dh-drawer-toolbar">
                        <span className="dh-hint">按最近更新时间排列</span>
                        <VideoSeriesEntry source="digital-human" historyOnly label="长视频记录" disabled={blocked} />
                    </div>
                    {history.isFetching && (
                        <div className="dh-loading-box">
                            <Spin size="small" />
                            <span>正在同步记录…</span>
                        </div>
                    )}
                    {history.isError && (
                        <div className="dh-inline-alert" role="alert">
                            <span className="dh-error">制作记录读取失败</span>
                            <Button size="small" onClick={() => void history.refetch()}>
                                重试
                            </Button>
                        </div>
                    )}
                    {!history.isFetching && history.data?.length === 0 && <EmptyState icon={Film} size="compact" title="暂无制作记录" description="提交生成后，可在此查看分段成片、同步回执或继续续拍。" />}
                    <div className="dh-log-list">
                        {history.data?.map((row) => {
                            if (!isProduction(row)) {
                                return (
                                    <p className="dh-error" key={row.id}>
                                        「{row.name}」记录格式异常，请刷新后再试。
                                    </p>
                                );
                            }
                            const doneCount = row.data.segments.filter((s) => s.state === "done").length;
                            const totalCount = row.data.segments.length;
                            const hasPending = row.data.segments.some((s) => s.state === "pending");
                            const hasFailed = row.data.segments.some((s) => s.state === "failed");
                            const progressPct = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;
                            return (
                                <div className="dh-log-card" key={row.id}>
                                    <button className="dh-log-open" type="button" disabled={blocked} onClick={() => start(row)}>
                                        <div className="dh-log-top">
                                            <span className="dh-meta-tag">{formats[row.data.format]}</span>
                                            <span className={`dh-state-tag ${hasPending ? "is-dirty" : hasFailed ? "is-failed" : doneCount === totalCount ? "is-saved" : "is-new"}`}>
                                                <i aria-hidden="true" />
                                                {hasPending ? "进行中" : hasFailed ? "部分失败" : `${doneCount}/${totalCount} 已完成`}
                                            </span>
                                        </div>
                                        <strong>{row.name}</strong>
                                        <div className="dh-meter" aria-hidden="true">
                                            <span style={{ width: `${progressPct}%` }} />
                                        </div>
                                        <p>
                                            完成 {doneCount} / {totalCount} 段 · {new Date(row.updatedAt).toLocaleString()}
                                        </p>
                                    </button>
                                    <Button className="dh-log-delete" aria-label={"删除" + row.name} icon={<Trash2 size={15} />} type="text" danger disabled={blocked || hasPending} onClick={() => remove(row)} />
                                </div>
                            );
                        })}
                    </div>
                </div>
            </AppDrawer>
        </main>
    );
}
