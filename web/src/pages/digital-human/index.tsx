import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { App, Button, ConfigProvider, Select, Spin } from "antd";
import { ChevronRight, CircleUserRound, Copy, History, Pause, Plus, Save, Trash2, UserRound } from "lucide-react";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { AppModal } from "@/components/ui/product/app-modal";
import { usePersonas } from "@/components/digital-human/picker";
import { VideoSeriesEntry } from "@/components/video-series";
import { manualSyncRows, useCreativeRecord } from "@/hooks/use-creative-record";
import { type DigitalHumanProfile, type PersonaData, emptyPersona, personaFromRecord, personaIssue } from "@/lib/digital-human/profile";
import { captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { deleteCreativeRecord, listCreativeRecords, saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import { modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { Composer, draftFromPerformance, draftFromVoice, freshDraft, type Draft } from "./composer";
import { addOutfit, ProfileEditor } from "./profile-editor";
import { checkPrice, formats, medium, models, prepareBatch, runBatch, type PerformanceData, type Production } from "./production";
import { Results } from "./results";
import "./studio.css";

type Offer = Awaited<ReturnType<typeof prepareBatch>> & { data: PerformanceData; current?: Production; createdAt: number };
type Activity = "保存档案" | "删除档案" | "删除作品" | "核对素材和报价" | "生成中" | "同步任务";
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
        data.segments.every((segment) => typeof segment?.text === "string" && ["ready", "pending", "done", "failed"].includes(segment.state))
    );
}

function clearVoiceContext(draft: Draft): Draft {
    if (!draft.videoSetup && !draft.tracks && !draft.audioId) return draft;
    return { ...freshDraft(draft.format), text: draft.text };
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
    const [offer, setOffer] = useState<Offer>();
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
    const blocked = busy || !!offer || !!requested;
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
    async function work(label: Activity, run: (signal: AbortSignal) => Promise<void>) {
        if (operation.current) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([captureUserSession().signal, controller.signal]);
        operation.current = controller;
        pauseNext.current = false;
        setPause(false);
        setActivity(label);
        try {
            signal.throwIfAborted();
            await run(signal);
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
    function quote(data: PerformanceData, indices: number[], current?: Production) {
        if (offer) return;
        void work("核对素材和报价", async (signal) => {
            const estimate = await prepareBatch(config, data, indices, signal);
            signal.throwIfAborted();
            setOffer({ ...estimate, data, current, createdAt: Date.now() });
        });
    }
    async function submit(target: Production, items: Offer["items"], signal: AbortSignal) {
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
    function generate() {
        if (!offer || operation.current) return;
        const { data, current, items } = offer;
        setOffer(undefined);
        if (!models(config, medium(data.format)).includes(data.model)) {
            message.warning("原模型在网页中不可用，请重新选择并核价");
            return;
        }
        if (current && latest.data?.id === current.id && latest.data.version > current.version) {
            message.warning("制作进度已更新，请重新核价");
            return;
        }
        if (Date.now() - offer.createdAt > 60_000) {
            message.info("报价已过期，已重新核价，请再次确认");
            void work("核对素材和报价", async (signal) => {
                const updated = await prepareBatch(
                    config,
                    data,
                    items.map((item) => item.index),
                    signal,
                );
                signal.throwIfAborted();
                setOffer({ ...updated, data, current, createdAt: Date.now() });
            });
            return;
        }
        void work("生成中", async (signal) => {
            const name = data.person.name.trim() + " · " + formats[data.format] + " · " + new Date().toLocaleString();
            const target = current ?? (await saveCreativeRecord({ kind: "performance", name, data }));
            signal.throwIfAborted();
            await submit(target, items, signal);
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
    const options = (people.data ?? []).map((row) => {
        const shown = row.id === person.id ? person : row;
        return { value: row.id, label: shown.name + " · v" + shown.version };
    });
    if (person.id && !options.some((v) => v.value === person.id)) options.unshift({ value: person.id, label: person.name + " · v" + person.version });
    return (
        <main className="app-workspace-page dh-page">
            <div className="app-workspace-scroll dh-scroll" ref={top}>
                <div className="dh-studio">
                    <header className="dh-header">
                        <h1>数字人</h1>
                        <div className="dh-line">
                            <Button icon={<History size={16} />} onClick={() => setHistoryOpen(true)} disabled={blocked}>
                                制作记录
                            </Button>
                            <Button icon={<Plus size={16} />} onClick={() => activate(newPerson())} disabled={blocked}>
                                新建档案
                            </Button>
                        </div>
                    </header>
                    <div className="dh-grid">
                        <section className="dh-panel dh-identity" aria-label="人物档案">
                            <div className="dh-line">
                                <CircleUserRound size={19} />
                                <h2 className="dh-grow">人物档案</h2>
                                <span className="dh-subtle">{changed ? "本次修改" : person.id ? "已保存" : "新档案"}</span>
                            </div>
                            {people.isError && (
                                <div className="dh-line">
                                    <span className="dh-error">档案读取失败</span>
                                    <Button size="small" onClick={() => void people.refetch()}>
                                        重试
                                    </Button>
                                </div>
                            )}
                            {newer && changed && (
                                <div className="dh-line">
                                    <span className="dh-subtle dh-grow">档案已更新到 v{newer.version}，可另存本次修改。</span>
                                    <Button size="small" disabled={blocked} onClick={() => activate(newer)}>
                                        载入新版
                                    </Button>
                                </div>
                            )}
                            <Select<string>
                                aria-label="选择已保存档案"
                                value={person.id || undefined}
                                loading={people.isFetching}
                                placeholder={options.length ? "选择已保存档案" : "还没有档案，可直接填写"}
                                disabled={blocked || !options.length}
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
                            <div inert={blocked}>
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
                            <div className="dh-stack dh-person-save">
                                <p>直接创作时，修改只对本次生效。保存后可在其他创作中选用。</p>
                                <div className="dh-line">
                                    <Button icon={<Save size={15} />} disabled={blocked || !!newer || (!changed && !!person.id)} onClick={() => save()}>
                                        保存档案
                                    </Button>
                                    {person.id && (
                                        <>
                                            <Button icon={<Copy size={14} />} disabled={blocked} onClick={() => save(true)}>
                                                另存
                                            </Button>
                                            <Button type="text" aria-label="删除数字人档案" icon={<Trash2 size={15} />} disabled={blocked || !!newer} onClick={() => remove(person)} />
                                        </>
                                    )}
                                </div>
                            </div>
                        </section>
                        <section className="dh-panel dh-main" aria-label="创作与作品">
                            {requested && <Spin />}
                            {record && latest.isError && (
                                <div className="dh-line">
                                    <span className="dh-error">暂时无法读取最新进度，已保留当前记录。</span>
                                    <Button size="small" onClick={() => void latest.refetch()}>
                                        重试
                                    </Button>
                                </div>
                            )}
                            {activity && (
                                <div className="dh-summary" role="status">
                                    <Spin size="small" />
                                    <span className="dh-grow">
                                        {activity}
                                        {pause ? " · 当前片段结束后暂停" : ""}
                                    </span>
                                    {running && activity === "生成中" && (
                                        <Button
                                            size="small"
                                            disabled={pause}
                                            icon={<Pause size={13} />}
                                            onClick={() => {
                                                pauseNext.current = true;
                                                setPause(true);
                                            }}
                                        >
                                            暂停后续
                                        </Button>
                                    )}
                                    {(activity === "核对素材和报价" || activity === "同步任务") && (
                                        <Button size="small" onClick={() => operation.current?.abort()}>
                                            停止等待
                                        </Button>
                                    )}
                                </div>
                            )}
                            {record ? (
                                <Results
                                    key={record.id}
                                    record={record}
                                    busy={blocked}
                                    onQuote={quote}
                                    onClose={() => start()}
                                    onReuse={() => reuse(record, draftFromPerformance(record.data))}
                                    onSync={() => void work("同步任务", (signal) => sync(record, signal))}
                                    onAdopt={(id) => {
                                        edit(addOutfit(person, id));
                                        start();
                                        setDraft(freshDraft());
                                        message.success("已选为本次造型，可保存至档案");
                                    }}
                                    onVoice={(indices) => reuse(record, draftFromVoice(record.data, indices))}
                                />
                            ) : (
                                <>
                                    <div className="dh-line">
                                        <h2 className="dh-grow">开始创作</h2>
                                        {person.name && (
                                            <span className="dh-subtle dh-line">
                                                <UserRound size={14} />
                                                {person.name}
                                            </span>
                                        )}
                                    </div>
                                    <Composer
                                        person={person}
                                        draft={draft}
                                        onChange={setDraft}
                                        disabled={blocked}
                                        onKeep={(next) => {
                                            edit(next);
                                            message.info("已填入当前档案，保存后下次生效");
                                        }}
                                        onQuote={quote}
                                    />
                                </>
                            )}
                        </section>
                    </div>
                </div>
            </div>
            <AppDrawer open={historyOpen} title="制作记录" size="min(460px, 100vw)" onClose={() => setHistoryOpen(false)}>
                <div className="dh-stack">
                    <VideoSeriesEntry source="digital-human" historyOnly label="长视频记录" disabled={blocked} />
                    {history.isFetching && <Spin />}
                    {history.isError && <Button onClick={() => void history.refetch()}>加载失败，重新读取</Button>}
                    {history.data?.length === 0 && <p>确认生成后，可以在这里查看结果或继续制作。</p>}
                    {history.data?.map((row) =>
                        isProduction(row) ? (
                            <div className="dh-line dh-log" key={row.id}>
                                <button className="dh-grow" type="button" disabled={blocked} onClick={() => start(row)}>
                                    <strong>{row.name}</strong>
                                    <p>
                                        完成 {row.data.segments.filter((s) => s.state === "done").length} / {row.data.segments.length} 段 · {new Date(row.updatedAt).toLocaleString()}
                                    </p>
                                    <ChevronRight size={16} />
                                </button>
                                <Button aria-label={"删除" + row.name} icon={<Trash2 size={15} />} type="text" disabled={blocked || row.data.segments.some((s) => s.state === "pending")} onClick={() => remove(row)} />
                            </div>
                        ) : (
                            <p className="dh-error" key={row.id}>
                                「{row.name}」记录格式异常，请刷新后再试。
                            </p>
                        ),
                    )}
                </div>
            </AppDrawer>
            <AppModal open={!!offer} centered title="确认生成" okText="确认并生成" cancelText="返回修改" onCancel={() => setOffer(undefined)} onOk={generate} confirmLoading={busy}>
                {offer && (
                    <div className="dh-stack dh-quote">
                        <strong>
                            {offer.data.person.name} · {formats[offer.data.format]} · {modelSelectionLabel(config, offer.data.model)}
                        </strong>
                        <div className="dh-track-list">
                            {offer.items.map(({ index, task, price, durationLabel }) => (
                                <details key={index}>
                                    <summary>
                                        第 {index + 1} 段 · {durationLabel ? durationLabel + " · " : ""}
                                        {price} · 查看内容
                                    </summary>
                                    <div className="dh-text">{task.prompt}</div>
                                </details>
                            ))}
                        </div>
                        <strong>
                            {offer.items.length} 段 · {offer.price}
                        </strong>
                        <p>确认后逐段提交，遇到失败暂停。页面关闭后已提交的任务继续执行，其他片段可在制作记录中接着做。</p>
                    </div>
                )}
            </AppModal>
        </main>
    );
}
