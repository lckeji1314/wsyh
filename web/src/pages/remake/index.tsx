import { App, Alert, Button, Dropdown, Input, Popconfirm, Spin } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, BookmarkPlus, Check, ChevronDown, Clock3, FileText, Film, History, ImageIcon, LayoutGrid, PanelsTopLeft, Pencil, Plus, Save, Trash2 } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { CollectionGrid, PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { CollectionToolbar } from "@/components/layout/collection-toolbar";
import { WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { EmptyState } from "@/components/ui/product/empty-state";
import { StatusBadge } from "@/components/ui/base/badges";
import { AssetLibraryCard, AssetLibraryCardMedia } from "@/components/assets/asset-library-card";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { formatAbsoluteDateTime, formatRelativeTime } from "@/lib/relative-time";
import { useCreativeRecord } from "@/hooks/use-creative-record";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import type { RemakeDraft, RemakeSource } from "@/lib/remake/types";
import type { ProductBatch, ProductionData } from "@/lib/remake/production";
import { deleteCreativeRecord, listCreativeRecords, saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import { resourceStorageKey } from "@/services/api/resources";
import type { LinkSession, LinkResult } from "../workbench/media-parse-page";
import { AnalysisPanel, sourceLabel } from "./analysis-panel";
import "./remake.css";

const PlanEditor = lazy(() => import("./plan-editor").then((m) => ({ default: m.PlanEditor })));
const AdaptPanel = lazy(() => import("./adapt").then((m) => ({ default: m.AdaptPanel })));
const ExportMenu = lazy(() => import("./export-menu").then((m) => ({ default: m.ExportMenu })));
const TemplateLibrary = lazy(() => import("./templates").then((m) => ({ default: m.TemplateLibrary })));
const Production = lazy(() => import("./production").then((m) => ({ default: m.RemakeProduction })));

type Screen = "analyze" | "edit" | "generate" | "templates" | "records";
type DraftData = { type: "draft"; draft: RemakeDraft; pendingAnalysis?: { workId: string; version: number } };
type RecordItem = CreativeRecord<DraftData | ProductionData>;
type Launch = { shotId?: string; batch?: ProductBatch; resumeId?: string; originalModel?: string };
const historyKey = (scope: string) => ["remake-library", scope];
const errors = (e: unknown) => (e instanceof Error ? e.message : "操作失败，请稍后重试");
function waitingForResult(row: RecordItem) {
    if (row.kind !== "remake") return false;
    if (row.data?.type === "draft") return row.data.pendingAnalysis?.version === row.version;
    return row.data?.type === "production" && Array.isArray(row.data.rows) && row.data.rows.some((item) => item?.state === "pending");
}
function validRecord(record: RecordItem) {
    const data = record.data;
    const { source, original, plan } = data?.draft ?? {};
    return (
        record.kind === "remake" &&
        (data?.type === "draft" || data?.type === "production") &&
        source &&
        Object.hasOwn(sourceLabel, source.kind) &&
        [original, plan].every(
            (v) =>
                v &&
                Object.hasOwn(sourceLabel, v.kind) &&
                typeof v.prompt === "string" &&
                Array.isArray(v.shots) &&
                v.shots.every((item) => item && typeof item.prompt === "string" && typeof item.title === "string" && typeof item.id === "string" && Number.isFinite(item.startMs) && Number.isFinite(item.endMs)),
        )
    );
}

function Records({ scope, onOpen, onDeleted }: { scope: string; onOpen: (r: RecordItem) => void; onDeleted: (id: string) => void }) {
    const { message } = App.useApp();
    const query = useQuery({
        queryKey: historyKey(scope),
        queryFn: ({ signal }) => listCreativeRecords<DraftData | ProductionData>("remake", signal),
        staleTime: 0,
        refetchOnWindowFocus: true,
        refetchInterval: ({ state }) => (state.status === "success" && state.data?.some(waitingForResult) ? 10_000 : false),
    });
    const [filter, setFilter] = useState("");
    const [removing, setRemoving] = useState("");
    async function remove(row: RecordItem) {
        if (removing) return;
        setRemoving(row.id);
        try {
            await deleteCreativeRecord(row.id, row.version);
            onDeleted(row.id);
            message.success("记录已删除，已入库的素材仍然保留");
            await query.refetch();
        } catch (e) {
            message.error(errors(e));
        } finally {
            setRemoving("");
        }
    }
    const term = filter.trim().toLowerCase();
    const rows = query.data?.filter((row) => row.name.toLowerCase().includes(term)) ?? [];
    return (
        <section className="rm-history" aria-label="创作记录">
            <CollectionToolbar label="浏览创作记录" trailing={query.data?.length ? <span className="app-page-header-meta">{rows.length} 条</span> : undefined}>
                <ListSearchInput placeholder="搜索记录名称" aria-label="搜索记录" value={filter} onValueChange={setFilter} />
            </CollectionToolbar>
            {query.isPending ? (
                <WorkspaceLoadingState label="正在加载创作记录" variant="assets" rows={5} />
            ) : query.isError ? (
                <Alert type="error" title="记录加载失败" action={<Button onClick={() => void query.refetch()}>重试</Button>} />
            ) : !rows.length ? (
                <EmptyState icon={History} title={term ? "没有匹配的记录" : "暂无创作记录"} className="rm-history-empty" />
            ) : (
                <CollectionGrid>
                    {rows.map((row) => {
                        const draft = validRecord(row) ? row.data.draft : undefined;
                        const data = row.data;
                        const production = data?.type === "production";
                        const kind = production ? draft?.plan.kind : draft?.source.kind;
                        const pending = waitingForResult(row);
                        const outputs = production && Array.isArray(data.rows) ? data.rows : [];
                        const failed = outputs.some((v) => v?.state === "failed");
                        const complete = outputs.length > 0 && outputs.every((v) => v?.state === "done");
                        const status = !draft ? "记录异常" : pending ? (production ? "待同步" : "分析中") : failed ? "有失败项" : complete ? "已生成" : production ? "生成记录" : "分析方案";
                        const Icon = kind === "video" ? Film : kind === "image" ? ImageIcon : FileText;
                        const first = draft?.original.shots[0];
                        const image = outputs.find((v) => v?.state === "done" && v.job?.kind === "image" && v.resourceId)?.resourceId;
                        const thumb = image || (draft?.source.kind === "image" ? draft.source.resourceId : first?.middleResourceId || first?.firstResourceId);
                        const excerpt = kind === "text" ? outputs.find((v) => v?.state === "done" && v.job?.kind === "text" && v.text)?.text || draft?.source.text || draft?.plan.prompt : undefined;
                        const placeholder = (
                            <span className="rm-record-placeholder">
                                <Icon size={24} aria-hidden />
                                {typeof excerpt === "string" && excerpt && <span>{excerpt.slice(0, 180)}</span>}
                            </span>
                        );
                        return (
                            <AssetLibraryCard className="rm-record" key={row.id}>
                                <AssetLibraryCardMedia className="rm-record-preview">
                                    {thumb ? <CachedResourceImage storageKey={resourceStorageKey(thumb)} variant="thumbnail" alt="" loading="lazy" fallback={placeholder} loadingFallback={placeholder} /> : placeholder}
                                </AssetLibraryCardMedia>
                                <div className="rm-record-body">
                                    <div className="rm-record-heading">
                                        <button className="rm-record-open" type="button" title={row.name} disabled={!draft || !!removing} onClick={() => onOpen(row)}>
                                            {row.name}
                                        </button>
                                        <Popconfirm title="删除这条记录？" description="删除后不能恢复，已提交的生成任务不会停止。" okText="删除" cancelText="保留" onConfirm={() => remove(row)}>
                                            <Button type="text" size="small" aria-label={"删除" + row.name} title={pending ? "请先核对已提交任务" : "删除记录"} disabled={!!removing || pending} loading={removing === row.id} icon={<Trash2 size={15} />} />
                                        </Popconfirm>
                                    </div>
                                    <div className="rm-record-meta">
                                        {kind && <span>{sourceLabel[kind]}</span>}
                                        <StatusBadge size="sm" tone={!draft ? "error" : pending ? "loading" : failed ? "warning" : complete ? "success" : "neutral"} label={status} />
                                        <time dateTime={row.updatedAt} title={formatAbsoluteDateTime(row.updatedAt)}>
                                            {formatRelativeTime(row.updatedAt)}
                                        </time>
                                    </div>
                                </div>
                            </AssetLibraryCard>
                        );
                    })}
                </CollectionGrid>
            )}
        </section>
    );
}

function Studio({ scope, linkResult, onLinkResult }: LinkSession & { scope: string }) {
    const { t } = useTranslation();
    const { message, modal } = App.useApp();
    const navigate = useNavigate();
    const client = useQueryClient();
    const { search, state } = useLocation();
    const params = useMemo(() => new URLSearchParams(search), [search]);
    const canvasId = params.get("canvasId") || undefined;
    const incoming = useMemo<RemakeSource | undefined>(() => {
        const kind = params.get("kind");
        const resourceId = params.get("resourceId");
        if (!resourceId || !["video", "image"].includes(kind ?? "") || !/^[\w-]+$/.test(resourceId)) return;
        return { kind: kind === "video" ? "video" : "image", resourceId, name: (canvasId ? "画布" : "参考") + (kind === "video" ? "视频" : "图片") };
    }, [params, canvasId]);
    const initial = useMemo(() => {
        const id = params.get("templateId");
        if (!id) return;
        const request = state?.commerceBatch;
        if (request?.scope === scope && Array.isArray(request.templateIds) && request.templateIds.includes(id) && Array.isArray(request.products)) {
            const ids: string[] = request.templateIds.filter((v: unknown) => typeof v === "string");
            const products: { resourceId: string; name: string }[] = request.products.filter((p: { resourceId: string; name: string }) => typeof p?.resourceId === "string" && typeof p.name === "string");
            return { templateIds: ids, products };
        }
        const product = params.get("productResourceId");
        return { templateIds: [id], products: product && !request ? [{ resourceId: product, name: "" }] : [] };
    }, [state, params, scope]);
    const [tab, setTab] = useState<Screen>(initial ? "templates" : "analyze");
    const [requested, setRequested] = useState(() => params.get("recordId") || undefined);
    const [source, setSource] = useState(incoming);
    const [draft, setDraft] = useState<RemakeDraft>();
    const [record, setRecord] = useState<CreativeRecord<DraftData>>();
    const [name, setName] = useState("");
    const [naming, setNaming] = useState(false);
    const [editing, setEditing] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [launch, setLaunch] = useState<Launch>({});
    const [savingTemplate, setSavingTemplate] = useState(false);
    const [locked, setLocked] = useState(false);
    const [pending, setPending] = useState("");
    const [failure, setFailure] = useState("");
    const active = useRef(false);
    const host = useRef<HTMLDivElement>(null);
    const disabled = locked || !!pending || !!requested;
    const latest = useCreativeRecord<DraftData | ProductionData>(requested ?? (tab === "edit" ? record?.id : undefined), waitingForResult);
    const update = record && latest.data?.id === record.id && latest.data.version > record.version && latest.data.data?.type === "draft" && validRecord(latest.data) ? latest.data : undefined;
    const analyzing = !!record && waitingForResult(update ?? record);
    const saveCopy = dirty && (analyzing || !!update);
    const home: Screen = draft ? "edit" : "analyze";
    const step = tab === "generate" ? 2 : tab === "edit" ? 1 : 0;
    useEffect(() => {
        host.current?.closest("main")?.scrollTo(0, 0);
    }, [tab]);
    useEffect(() => {
        if (!dirty) return;
        const guard = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = true;
        };
        window.addEventListener("beforeunload", guard);
        return () => window.removeEventListener("beforeunload", guard);
    }, [dirty]);
    const refresh = () => {
        void client.invalidateQueries({ queryKey: historyKey(scope) });
    };
    function replaceCurrent(apply: () => void) {
        if (!dirty) {
            apply();
            return;
        }
        modal.confirm({ title: "当前方案有未保存的修改", content: "继续将放弃本次修改。你也可以先返回方案保存。", okText: "放弃修改", cancelText: "返回", onOk: apply });
    }
    function reset() {
        replaceCurrent(() => {
            setRecord(undefined);
            setDraft(undefined);
            setSource(undefined);
            setName("");
            setDirty(false);
            setFailure("");
            setLaunch({});
            setTab("analyze");
            setEditing(false);
            if (search) navigate("/remake", { replace: true });
        });
    }
    async function save(next: RemakeDraft, title: string, current?: CreativeRecord<DraftData>) {
        if (active.current) return;
        if (!title.trim()) {
            setNaming(true);
            message.warning("请先填写方案名称");
            return;
        }
        active.current = true;
        setPending("save");
        setFailure("");
        try {
            const result = await saveCreativeRecord<DraftData>({ id: current?.id, version: current?.version, kind: "remake", name: title.trim(), data: { type: "draft", draft: next } });
            setRecord(result);
            setName(result.name);
            setNaming(false);
            setDirty(false);
            refresh();
            if (current) message.success("方案已保存");
        } catch (e) {
            setFailure("方案尚未保存到服务器。" + errors(e));
            setDirty(true);
        } finally {
            active.current = false;
            setPending("");
        }
    }
    const open = useCallback((next: RemakeDraft, row?: RecordItem) => {
        const title = (row?.name || next.source.name || sourceLabel[next.source.kind] + "复刻").slice(0, 100);
        setDraft(next);
        setName(title);
        setNaming(false);
        setFailure("");
        setEditing(false);
        setSavingTemplate(false);
        setRecord(row?.data.type === "draft" ? (row as CreativeRecord<DraftData>) : undefined);
        setDirty(!row);
        const resumeId = row?.data.type === "production" ? row.id : undefined;
        setLaunch({ resumeId, originalModel: row?.data.type === "production" ? row.data.settings?.model : undefined });
        setTab(resumeId ? "generate" : "edit");
    }, []);
    useEffect(() => {
        if (requested) {
            if (latest.isPending) return;
            setRequested(undefined);
            if (latest.data && validRecord(latest.data)) open(latest.data.data.draft, latest.data);
            else {
                setTab("records");
                message.error(latest.error ? errors(latest.error) : "无法打开这份复刻记录，请重新选择");
            }
            return;
        }
        // 改编面板里尚未应用的替换词和素材也属于本地编辑。
        if (update && !dirty && !editing && !naming && !disabled) open(update.data.draft, update);
    }, [requested, latest.data, latest.isPending, latest.error, update, dirty, editing, naming, disabled, message, open]);
    function fromAnalysis(next: RemakeDraft) {
        open(next);
        void save(next, (next.source.name || sourceLabel[next.source.kind] + "复刻").slice(0, 100));
    }
    function change(next: RemakeDraft) {
        setDraft(next);
        setDirty(true);
        setLaunch({ originalModel: launch.originalModel });
    }
    function generate(shotId?: string) {
        setLaunch({ shotId, originalModel: launch.originalModel });
        setTab("generate");
    }
    function templates(saving: boolean) {
        setSavingTemplate(saving);
        setTab("templates");
    }
    function batch(input: ProductBatch) {
        if (!input.templates.length || !input.products.length) return;
        replaceCurrent(() => {
            const first = input.templates[0];
            open({ source: { kind: first.data.kind, name: first.name }, original: first.data.plan, plan: structuredClone(first.data.plan), persona: draft?.persona });
            setLaunch({ batch: input });
            setDirty(false);
            setTab("generate");
        });
    }
    async function transfer(target?: string) {
        if (!draft || active.current) return;
        active.current = true;
        setPending("transfer");
        try {
            const session = captureUserSession();
            const [{ sendRemakeToCanvas }, { sharedPrompt }, { digitalHumanPrompt }] = await Promise.all([import("@/lib/remake/canvas-transfer"), import("@/lib/remake/production"), import("@/lib/digital-human/profile")]);
            assertCurrentUserSession(session);
            const { plan, replacements, persona } = draft;
            const references: { title: string; kind: "image" | "video"; resourceId: string }[] = [];
            const reference = (title: string, resourceId?: string, kind: "image" | "video" = "image") => {
                if (resourceId && plan.kind !== "text") references.push({ title, resourceId, kind });
            };
            reference("数字人 · " + persona?.name, persona?.imageResourceId);
            reference("替换主体", replacements?.subjectResourceId);
            reference("目标商品", replacements?.productResourceId);
            reference("场景参考", replacements?.sceneResourceId);
            reference("风格参考", replacements?.styleResourceId);
            if (plan.kind === "video") reference("动作参考", persona?.motionResourceId, "video");
            const constraints = [sharedPrompt(plan), plan.style, plan.continuity, persona && digitalHumanPrompt(persona), references.length ? "优先使用指定的替换素材，保留参考作品的构图与节奏。" : ""].filter(Boolean);
            if (draft.source.kind === "image") reference("参考构图与光影", draft.source.resourceId);
            const combine = (...parts: (string | undefined)[]) => [...new Set([...constraints, ...parts].filter(Boolean))].join("\n");
            const items = plan.shots.map((shot) => ({
                title: shot.title,
                prompt: combine(shot.prompt || shot.facts, shot.copy),
                shot: plan.kind === "video" ? shot : undefined,
                resourceId: plan.kind === "text" ? undefined : shot.middleResourceId || shot.firstResourceId,
                kind: plan.kind === "text" ? undefined : ("image" as const),
                durationMs: plan.kind === "video" ? (shot.durationMs ?? shot.endMs - shot.startMs) : undefined,
            }));
            const destination = await sendRemakeToCanvas({ canvasId: target, name, references, items: items.length ? items : [{ title: name, prompt: combine(plan.prompt, plan.copy), kind: plan.kind === "text" ? undefined : plan.kind }] });
            assertCurrentUserSession(session);
            navigate(destination.path, { state: destination.state });
        } catch (e) {
            message.error(errors(e));
        } finally {
            active.current = false;
            setPending("");
        }
    }

    return (
        <WorkspacePage className="studio-collection-page rm-workspace">
            <div className="rm-studio" ref={host}>
                <PageHeader
                    title={t("nav.sidebar.remake")}
                    actions={
                        <nav className="collection-header-actions rm-tools" aria-label="复刻工具">
                            {(tab === "templates" || tab === "records") && (
                                <Button type="text" disabled={disabled} icon={<ArrowLeft size={16} />} onClick={() => setTab(home)}>
                                    回到创作
                                </Button>
                            )}
                            <Button disabled={disabled} aria-pressed={tab === "templates"} icon={<LayoutGrid size={16} />} onClick={() => templates(false)}>
                                模板库
                            </Button>
                            <Button disabled={disabled} aria-pressed={tab === "records"} icon={<History size={16} />} onClick={() => setTab("records")}>
                                创作记录
                            </Button>
                            {draft && (
                                <Button disabled={disabled} onClick={reset} icon={linkResult ? <ArrowLeft size={16} /> : <Plus size={16} />}>
                                    {linkResult ? "返回解析结果" : "新建复刻"}
                                </Button>
                            )}
                        </nav>
                    }
                />
                {tab !== "templates" && tab !== "records" && (
                    <ol className="rm-steps" aria-label="创作进度">
                        {["参考分析", "查看与改编", "生成同款"].map((item, index) => (
                            <li key={item} aria-current={step === index ? "step" : undefined} data-past={step > index}>
                                <span>{step > index ? <Check size={14} /> : index + 1}</span>
                                {item}
                            </li>
                        ))}
                    </ol>
                )}
                <Suspense
                    fallback={
                        <div className="rm-quiet">
                            <Spin />
                        </div>
                    }
                >
                    {requested && <Spin />}
                    {!draft && !requested && (
                        <div hidden={tab !== "analyze"}>
                            <AnalysisPanel linkResult={linkResult} onLinkResult={onLinkResult} active={tab === "analyze"} initial={source} onLock={setLocked} onResult={fromAnalysis} />
                        </div>
                    )}
                    {tab === "templates" && <TemplateLibrary draft={draft} startSaving={savingTemplate} initial={savingTemplate ? undefined : initial} onUse={(next) => replaceCurrent(() => open(next))} onBatch={batch} />}
                    {tab === "records" && (
                        <Records
                            scope={scope}
                            onOpen={(r) => replaceCurrent(() => open(r.data.draft, r))}
                            onDeleted={(id) => {
                                if (record?.id === id) {
                                    setRecord(undefined);
                                    setDirty(true);
                                }
                                void client.invalidateQueries({ queryKey: ["remake-productions", scope] });
                            }}
                        />
                    )}
                    {tab === "edit" && draft && (
                        <>
                            <div className="rm-toolbar">
                                <div className="rm-name">
                                    {naming ? (
                                        <Input
                                            value={name}
                                            autoFocus
                                            aria-label="方案名称"
                                            maxLength={100}
                                            onChange={(e) => {
                                                setName(e.target.value);
                                                setDirty(true);
                                            }}
                                            onPressEnter={() => setNaming(false)}
                                            onBlur={() => setNaming(false)}
                                        />
                                    ) : (
                                        <button type="button" title="重命名" onClick={() => setNaming(true)} disabled={disabled}>
                                            <strong>{name || "未命名方案"}</strong>
                                            <Pencil size={14} />
                                        </button>
                                    )}
                                    <small>{pending === "save" ? "保存中…" : dirty ? "有未保存修改" : record ? "已保存" : ""}</small>
                                </div>
                                <div className="rm-actions">
                                    <Button icon={<Save size={15} />} loading={pending === "save"} disabled={disabled || (!dirty && !!record)} onClick={() => void save(draft, name, saveCopy ? undefined : record)}>
                                        {saveCopy ? "另存为新方案" : "保存方案"}
                                    </Button>
                                    <Button disabled={disabled} icon={<BookmarkPlus size={15} />} onClick={() => templates(true)}>
                                        存为模板
                                    </Button>
                                    <ExportMenu draft={draft} />
                                    {canvasId ? (
                                        <Dropdown
                                            disabled={disabled}
                                            menu={{
                                                items: [
                                                    { key: "same", label: "回到来源画布" },
                                                    { key: "new", label: "新建画布" },
                                                ],
                                                onClick: ({ key }) => void transfer(key === "same" ? canvasId : undefined),
                                            }}
                                        >
                                            <Button icon={<PanelsTopLeft size={16} />}>
                                                送入画布
                                                <ChevronDown size={14} />
                                            </Button>
                                        </Dropdown>
                                    ) : (
                                        <Button disabled={disabled} loading={pending === "transfer"} icon={<PanelsTopLeft size={16} />} onClick={() => void transfer()}>
                                            送入画布
                                        </Button>
                                    )}
                                    <Button type="primary" disabled={disabled} onClick={() => generate()}>
                                        生成同款 <ArrowRight size={15} />
                                    </Button>
                                </div>
                            </div>
                            {latest.isError ? (
                                <Alert type="warning" title="暂时无法同步方案，当前内容已保留" action={<Button onClick={() => void latest.refetch()}>重试</Button>} />
                            ) : update && (dirty || editing) ? (
                                <Alert
                                    type="info"
                                    title={editing ? "服务器已有新版本，当前改编已保留。请先应用改编或返回分析与分镜。" : "服务器已有新版本，可将本地修改另存为新方案。"}
                                    action={!editing && <Button onClick={() => replaceCurrent(() => open(update.data.draft, update))}>载入新版本</Button>}
                                />
                            ) : analyzing ? (
                                <Alert type="info" title="正在分析，结果会自动同步。期间的修改可以另存为新方案。" />
                            ) : null}
                            {failure && (
                                <Alert
                                    type="warning"
                                    showIcon
                                    title={failure}
                                    action={
                                        <Button onClick={() => void save(draft, name, undefined)} disabled={disabled}>
                                            另存为新方案
                                        </Button>
                                    }
                                />
                            )}
                            <div className="rm-choice">
                                <button type="button" aria-pressed={!editing} onClick={() => setEditing(false)}>
                                    分析与分镜
                                </button>
                                <button type="button" aria-pressed={editing} onClick={() => setEditing(true)}>
                                    替换与改编
                                </button>
                            </div>
                            <div hidden={editing}>
                                <PlanEditor draft={draft} disabled={disabled} onChange={(plan) => change({ ...draft, plan, ...(plan === draft.original ? { persona: undefined, replacements: undefined } : {}) })} onGenerateShot={generate} />
                            </div>
                            {editing && (
                                <AdaptPanel
                                    draft={draft}
                                    disabled={disabled}
                                    onChange={(next) => {
                                        change(next);
                                        setEditing(false);
                                    }}
                                />
                            )}
                        </>
                    )}
                    {tab === "generate" && draft && (
                        <>
                            <div className="rm-heading">
                                <Button type="text" icon={<ArrowLeft size={15} />} onClick={() => setTab(launch.batch ? "templates" : "edit")}>
                                    {launch.batch ? "返回模板库" : "返回方案"}
                                </Button>
                                <span className="rm-hint">
                                    <Clock3 size={14} />
                                    离开生成页会暂停后续提交
                                </span>
                            </div>
                            <Production draft={draft} {...launch} onHistoryChange={refresh} />
                        </>
                    )}
                </Suspense>
            </div>
        </WorkspacePage>
    );
}

export default function RemakePage() {
    const scope = getActiveUserScope();
    const location = useLocation();
    const [result, setResult] = useState<LinkResult>();
    useEffect(() => {
        const unsubscribe = subscribeUserSessionInvalidation(() => setResult(undefined));
        return () => {
            unsubscribe();
        };
    }, []);
    const linkResult = result?.userID === scope ? result : undefined;
    return <Studio key={scope + ":" + location.key} scope={scope} linkResult={linkResult} onLinkResult={setResult} />;
}
