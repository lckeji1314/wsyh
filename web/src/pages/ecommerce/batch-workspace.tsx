import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Input, Select, Spin } from "antd";
import { Calculator, FolderOpen, History, Layers, Plus, RefreshCw, X } from "lucide-react";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { createClientUUID } from "@/lib/client-id";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { getEcommerceProject, listEcommerceProjectPage, projectDraft, projectPlan, type EcommerceDraft, type EcommerceProject } from "@/services/api/ecommerce";
import { controlCommerceBatch, getCommerceBatch, listCommerceBatches, quoteCommerceBatch, type CommerceBatch, type CommerceBatchAction, type CommerceBatchQuote } from "@/services/api/ecommerce-batch";
import { ApiError } from "@/services/api/request";
import { resourceStorageKey } from "@/services/api/resources";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { labelOf, languages } from "./catalog";
import { CommerceBatchImport } from "./batch-import";
import { CommerceBatchPlanning } from "./batch-planning";
import { CommerceQueueHistory } from "./queue-monitor";
import { batchLabels, CommerceBatchProgress } from "./batch-progress";
import { prepareBatchItems } from "./batch-requests";
import "./batch-workspace.css";

type Props = {
    draft: EcommerceDraft;
    projectId?: string;
    onOpenProject: (id: string) => void;
    onBusyChange?: (busy: boolean) => void;
};
const maxProjects = 100;
const CommerceTranslation = lazy(() => import("./translation-workspace").then((module) => ({ default: module.CommerceTranslation })));
type BatchView = "new" | "translate" | "history" | "queue";
const errorText = (error: unknown) => (error instanceof Error ? error.message : "批次操作失败，请核对批次记录");

function pendingSummary(project: EcommerceProject) {
    const draft = projectDraft(project, "preview");
    const plan = projectPlan(project);
    const pending = plan?.images.filter((image) => !image.taskId).length ?? 0;
    const status = !draft ? "商品资料损坏" : draft.planningTaskId ? "策划中" : !plan ? "待准备方案" : pending ? pending + " 张待生成" : "已提交";
    const sku = draft?.skus?.length === 1 ? draft.skus[0]?.name : draft?.skus?.length ? draft.skus.length + " 个 SKU" : "";
    const detail = [draft?.productCode, sku, draft?.language && labelOf(languages, draft.language), status].filter(Boolean).join(" · ");
    // 复用已保存的策划证据。仅提示可能的混组，关键词命中不能证明商品身份。
    const facts = Array.isArray(plan?.uncertainFacts) ? plan.uncertainFacts.filter((item) => typeof item === "string" && item.trim()) : [];
    const description = typeof plan?.productSummary === "string" ? plan.productSummary : "";
    const suspect = /混入|混杂|混组|串款|错款|非同款|不同(?:款式|品牌|商品|型号|产品)|(?:商品|型号|包装|品牌|规格|颜色).{0,8}(?:不一致|不符|冲突)|mismatch|different (?:products?|brands?|models?)|mixed products?/i.test([description, ...facts].join("\n"));
    const reviewKey = JSON.stringify([project.id, project.revision]);
    const photos = (draft?.references ?? []).filter((ref) => ["primary", "sku", "detail", "package", "logo"].includes(ref.role) && ref.resourceId);
    return { id: project.id, name: draft?.productName || project.name || "未命名商品", detail, pending, facts, description, suspect, reviewKey, photos };
}

export function CommerceBatchWorkspace({ draft, projectId, onOpenProject, onBusyChange }: Props) {
    const scope = getActiveUserScope();
    const config = useEffectiveConfig();
    const { message } = App.useApp();
    const client = useQueryClient();
    const [view, setView] = useState<BatchView>("new");
    const [translating, setTranslating] = useState(false);
    const [name, setName] = useState(() => "商品生产 " + new Date().toLocaleDateString("zh-CN"));
    const [concurrency, setConcurrency] = useState(2);
    const [sampleFirst, setSampleFirst] = useState(true);
    const [projects, setProjects] = useState<EcommerceProject[]>([]);
    const [sources, setSources] = useState<{ value: string; label: string }[]>([]);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [projectSearch, setProjectSearch] = useState("");
    const projectQuery = useDebouncedValue(projectSearch.trim(), 250);
    const searchingProjects = projectSearch.trim() !== projectQuery;
    const [batchId, setBatchId] = useState("");
    const [busy, setBusy] = useState(false);
    const [importing, setImporting] = useState(false);
    const [planning, setPlanning] = useState(false);
    const [failure, setFailure] = useState("");
    const [retryQuote, setRetryQuote] = useState<CommerceBatchQuote>();
    const [reviewId, setReviewId] = useState("");
    const [confirmedGroups, setConfirmedGroups] = useState<Set<string>>(() => new Set());
    const lock = useRef(false);
    const mounted = useRef(false);
    const workspaceTop = useRef<HTMLDivElement>(null);
    const disabled = busy || planning || importing;
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        onBusyChange?.(disabled || translating);
    }, [disabled, translating, onBusyChange]);
    useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

    const projectKey = ["commerce-batch-projects", scope];
    const library = useInfiniteQuery({
        queryKey: [...projectKey, projectQuery],
        enabled: pickerOpen && view === "new" && !searchingProjects,
        initialPageParam: 1,
        queryFn: ({ pageParam, signal }) => listEcommerceProjectPage(pageParam, 50, projectQuery, signal),
        getNextPageParam: (last) => (last.page * last.pageSize < last.total ? last.page + 1 : undefined),
        gcTime: projectQuery ? 0 : undefined,
        retry: false,
        refetchOnWindowFocus: false,
    });
    const available = useMemo(() => {
        const options = new Map<string, string>();
        const selected = new Set(projects.map((project) => project.id));
        for (const page of library.data?.pages ?? []) {
            for (const project of page.projects) {
                if (!project.id || selected.has(project.id)) continue;
                const summary = pendingSummary(project);
                options.set(project.id, summary.name + " · " + summary.detail + " · " + new Date(project.updatedAt).toLocaleString("zh-CN"));
            }
        }
        return Array.from(options, ([value, label]) => ({ value, label }));
    }, [library.data, projects]);
    const listKey = ["commerce-batches", scope];
    const detailKey = (id: string) => ["commerce-batch-detail", scope, id] as const;
    const records = useQuery({
        queryKey: listKey,
        queryFn: ({ signal }) => listCommerceBatches(signal),
        enabled: view === "history",
        retry: false,
    });
    const currentId = batchId || records.data?.[0]?.id || "";
    const detail = useQuery({
        queryKey: detailKey(currentId),
        queryFn: ({ signal }) => getCommerceBatch(currentId, signal),
        enabled: view === "history" && !!currentId && !busy,
        retry: false,
        refetchInterval: (query) => {
            const data = query.state.data;
            if (!data || view !== "history" || busy) return false;
            const active = data.status === "running" || data.status === "cancelling" || data.items.some((item) => item.status === "queued" || item.status === "running");
            return active ? (query.state.error ? 15000 : 5000) : false;
        },
    });

    const updateSelection = (rows: EcommerceProject[], replace = false) => {
        setProjects((prev) => {
            const map = new Map((replace ? [] : prev).map((p) => [p.id, p]));
            for (const row of rows) map.set(row.id, row);
            return [...map.values()];
        });
        setFailure("");
        setRetryQuote(undefined);
        setSources([]);
        setProjectSearch("");
        void client.invalidateQueries({ queryKey: projectKey });
    };

    const run = async (operation: (ensure: () => void) => Promise<void>) => {
        if (lock.current || disabled) return;
        lock.current = true;
        setBusy(true);
        setFailure("");
        try {
            const session = captureUserSession();
            const ensure = () => {
                assertCurrentUserSession(session);
                if (!mounted.current || scope !== getActiveUserScope() || scope !== session.scope) throw new DOMException("批次视图已切换", "AbortError");
            };
            ensure();
            await operation(ensure);
        } catch (error) {
            if (mounted.current && scope === getActiveUserScope()) {
                setFailure(errorText(error));
                message.error(errorText(error));
            }
        } finally {
            lock.current = false;
            if (mounted.current) setBusy(false);
        }
    };

    const addProjects = (ids: string[], replace = false) =>
        run(async (ensure) => {
            const incoming = Array.from(new Set(ids)).filter((id) => id && (replace || !projects.some((project) => project.id === id)));
            if (!incoming.length || incoming.length + (replace ? 0 : projects.length) > maxProjects) throw new Error("每批请选择 1–100 个商品项目");
            const loaded: EcommerceProject[] = [];
            // Lists may elide plans or include archived rounds. Read only current rounds, in a bounded window.
            for (let i = 0; i < incoming.length; i += 3) {
                ensure();
                const rows = await Promise.all(incoming.slice(i, i + 3).map((id) => getEcommerceProject(id, { history: "active" })));
                ensure();
                for (const [index, row] of rows.entries()) {
                    if (!row?.id || row.id !== incoming[i + index]) throw new Error("收到不匹配的商品项目，请重新选择");
                    projectDraft(row);
                    projectPlan(row, "restore");
                    loaded.push(row);
                }
            }
            updateSelection(loaded, replace);
        });

    const openBatch = (batch: CommerceBatch) => {
        client.setQueryData(detailKey(batch.id), batch);
        setBatchId(batch.id);
        setView("history");
        setRetryQuote(undefined);
        void client.invalidateQueries({ queryKey: listKey });
        workspaceTop.current?.scrollIntoView?.({ block: "nearest" });
    };
    const quote = (previous?: CommerceBatchQuote) =>
        run(async (ensure) => {
            if (unreviewed.length) throw new Error("请先核对商品分组与待确认的策划事实");
            let input = previous;
            if (!input) {
                if (!name.trim() || !projects.length || projects.length > maxProjects) throw new Error("请填写批次名称并选择 1–100 个项目");
                const items = await prepareBatchItems(projects, { config, assertCurrent: ensure, onProjectSaved: (saved) => setProjects((current) => current.map((p) => (p.id === saved.id ? saved : p))) });
                ensure();
                if (!items.length || items.length > 3000) throw new Error("每批应有 1–3000 张待生成图片，请拆分后重试");
                input = { idempotencyKey: createClientUUID(), name: name.trim(), concurrency, sampleFirst, items };
                if (new Blob([JSON.stringify(input)]).size > 16 * 1024 * 1024) throw new Error("本次方案内容超过 16 MB，请减少商品数量后重新核价");
            }
            // Preserve the exact request and key if the response is lost. No generation happens on quote.
            setRetryQuote(input);
            const batch = await quoteCommerceBatch(input).catch((error) => {
                ensure();
                if (error instanceof ApiError && error.status && error.status >= 400 && error.status < 500 && !error.retryable) setRetryQuote(undefined);
                throw error;
            });
            ensure();
            openBatch(batch);
            setProjects([]);
            setSources([]);
            setProjectSearch("");
        });
    const control = (batch: CommerceBatch, action: CommerceBatchAction) =>
        run(async (ensure) => {
            if (batch.id !== currentId) throw new Error("已切换批次，请重新核对操作");
            await client.cancelQueries({ queryKey: detailKey(batch.id) });
            ensure();
            try {
                const next = await controlCommerceBatch(batch, action);
                ensure();
                openBatch(next);
                window.dispatchEvent(new CustomEvent("wallet:updated"));
            } catch (error) {
                ensure();
                void client.invalidateQueries({ queryKey: detailKey(batch.id) });
                throw error;
            }
        });

    const summary = useMemo(() => projects.map(pendingSummary), [projects]);
    const unreviewed = summary.filter((row) => row.pending > 0 && (row.facts.length > 0 || (row.suspect && !confirmedGroups.has(row.reviewKey))));
    const reviewed = summary.find((row) => row.id === reviewId);
    const pending = summary.reduce((n, row) => n + row.pending, 0);
    const remaining = maxProjects - projects.length;
    const showBatch = detail.data?.id === currentId ? detail.data : undefined;
    const historyOptions = (records.data ?? []).map((row) => {
        const item = showBatch?.id === row.id ? showBatch : row;
        return { value: item.id, label: item.name + " · " + (batchLabels[item.status] || item.status) + " · " + new Date(item.createdAt).toLocaleString("zh-CN") };
    });
    if (showBatch && !historyOptions.some((option) => option.value === showBatch.id)) {
        historyOptions.unshift({ value: showBatch.id, label: showBatch.name + " · " + batchLabels[showBatch.status] });
    }
    return (
        <div className="ec-batch-space" ref={workspaceTop}>
            <div className="ec-batch-nav">
                <SegmentedControl<BatchView>
                    ariaLabel="批量生产模式"
                    value={view}
                    disabled={disabled || translating}
                    options={[
                        { value: "new", label: "准备商品", icon: <Layers size={15} /> },
                        { value: "translate", label: "图片翻译" },
                        { value: "history", label: "批次记录", icon: <History size={15} /> },
                        { value: "queue", label: "策划和质检" },
                    ]}
                    onChange={(next) => {
                        setView(next);
                        setFailure("");
                    }}
                />
                {busy && <Spin size="small" />}
            </div>
            {failure && (
                <div role="alert" className="ec-batch-notice">
                    {failure}
                </div>
            )}
            <section hidden={view !== "new"} className="ec-batch-setup">
                <div className="ec-batch-section">
                    <div className="ec-batch-actions">
                        <strong>商品来源</strong>
                        <Button disabled={disabled || remaining === 0} aria-expanded={pickerOpen} onClick={() => setPickerOpen((open) => !open)} icon={<FolderOpen size={15} />}>
                            选择已有项目
                        </Button>
                        {projectId && (
                            <Button disabled={disabled || remaining === 0 || projects.some((p) => p.id === projectId)} onClick={() => void addProjects([projectId])} icon={<Plus size={15} />}>
                                加入当前商品
                            </Button>
                        )}
                    </div>
                    {pickerOpen && (
                        <div className="ec-batch-actions">
                            <Select
                                mode="multiple"
                                className="ec-batch-select"
                                aria-label="待加入的商品项目"
                                placeholder="搜索项目、商品名、货号或 SKU"
                                showSearch={{ searchValue: projectSearch, onSearch: setProjectSearch, filterOption: false, autoClearSearchValue: false }}
                                labelInValue
                                maxTagCount={3}
                                maxCount={remaining}
                                disabled={disabled || !remaining}
                                options={searchingProjects ? [] : available}
                                value={sources}
                                onChange={setSources}
                                loading={searchingProjects || library.isFetching}
                                notFoundContent={searchingProjects || library.isFetching ? "正在读取项目" : library.isError ? "读取项目失败" : projectQuery ? "暂无匹配的可选项目" : "暂无其他项目"}
                            />
                            <Button disabled={disabled || !sources.length} onClick={() => void addProjects(sources.map((item) => item.value))}>
                                加入 {sources.length} 个
                            </Button>
                            {searchingProjects ? null : library.isError ? (
                                <Button title={errorText(library.error)} onClick={() => void (library.isFetchNextPageError ? library.fetchNextPage() : library.refetch())}>
                                    读取失败，重试
                                </Button>
                            ) : (
                                library.hasNextPage && (
                                    <Button type="text" disabled={library.isFetching} onClick={() => void library.fetchNextPage()}>
                                        加载更多
                                    </Button>
                                )
                            )}
                        </div>
                    )}
                    <p className="ec-batch-note">已有项目使用服务端保存的本轮方案。请先保存手动修改，每批最多 100 个项目。</p>
                    <CommerceBatchImport baseDraft={draft} onImported={(rows) => updateSelection(rows)} disabled={busy || planning} onBusyChange={setImporting} remaining={remaining} />
                </div>
                {!!projects.length && (
                    <>
                        <div className="ec-batch-section">
                            <div className="ec-batch-actions">
                                <strong>
                                    已选 {projects.length} 个项目 · {pending} 张待生成
                                </strong>
                                <Button
                                    size="small"
                                    disabled={disabled}
                                    icon={<RefreshCw size={14} />}
                                    onClick={() =>
                                        void addProjects(
                                            projects.map((p) => p.id),
                                            true,
                                        )
                                    }
                                >
                                    刷新方案
                                </Button>
                                <Button size="small" type="text" disabled={disabled} onClick={() => updateSelection([], true)}>
                                    清空选择
                                </Button>
                            </div>
                            <div className="ec-batch-chosen">
                                {summary.map((row) => (
                                    <div className="ec-batch-project" key={row.id}>
                                        <div className="ec-batch-desc">
                                            <strong>{row.name}</strong>
                                            <small>{row.detail}</small>
                                            {row.pending > 0 && (row.suspect || row.facts.length > 0) && (
                                                <span className="ec-batch-hint">{row.facts.length ? "有待确认事实" : confirmedGroups.has(row.reviewKey) ? "已人工核对分组" : "疑似混组，请核对"}</span>
                                            )}
                                        </div>
                                        <Button size="small" disabled={disabled} aria-expanded={row.id === reviewId} onClick={() => setReviewId(row.id === reviewId ? "" : row.id)}>
                                            对照
                                        </Button>
                                        <Button type="text" size="small" disabled={disabled} onClick={() => onOpenProject(row.id)}>
                                            查看
                                        </Button>
                                        <Button
                                            type="text"
                                            size="small"
                                            disabled={disabled}
                                            aria-label={"移出 " + row.name}
                                            icon={<X size={15} />}
                                            onClick={() =>
                                                updateSelection(
                                                    projects.filter((p) => p.id !== row.id),
                                                    true,
                                                )
                                            }
                                        />
                                    </div>
                                ))}
                            </div>
                            {unreviewed.length > 0 && (
                                <div className="ec-batch-actions" role="alert">
                                    <span className="ec-batch-hint">{unreviewed.length} 个项目需核对商品或补充事实，暂不能核价</span>
                                    <Button size="small" disabled={disabled} onClick={() => setReviewId(unreviewed.find((row) => row.id !== reviewId)?.id ?? unreviewed[0].id)}>
                                        查看待核对项
                                    </Button>
                                </div>
                            )}
                            {reviewed && (
                                <section className="ec-batch-section" aria-label="商品分组核对">
                                    <div className="ec-batch-actions">
                                        <strong>
                                            {reviewed.name} · {reviewed.detail}
                                        </strong>
                                        <Button size="small" type="text" onClick={() => setReviewId("")}>
                                            收起
                                        </Button>
                                    </div>
                                    <div className="ec-batch-actions">
                                        {reviewed.photos.map((photo) => (
                                            <span className="ec-batch-thumb" key={photo.resourceId} title={photo.name || photo.role}>
                                                <CachedResourceImage storageKey={resourceStorageKey(photo.resourceId)} variant="thumbnail" alt={photo.name || "商品参考"} fallback="待核对" />
                                            </span>
                                        ))}
                                    </div>
                                    <div>{reviewed.description || "尚无策划摘要，请逐张核对商品主图、角度和 SKU 专属图。"}</div>
                                    {reviewed.facts.length > 0 ? (
                                        <div role="alert" className="ec-batch-hint">
                                            请打开商品核实以下信息并重新保存方案：{reviewed.facts.join("；")}
                                        </div>
                                    ) : (
                                        reviewed.suspect && (
                                            <Checkbox
                                                disabled={disabled}
                                                checked={confirmedGroups.has(reviewed.reviewKey)}
                                                onChange={(event) => {
                                                    const checked = event.target.checked;
                                                    setConfirmedGroups((current) => {
                                                        const next = new Set(current);
                                                        if (checked) next.add(reviewed.reviewKey);
                                                        else next.delete(reviewed.reviewKey);
                                                        return next;
                                                    });
                                                }}
                                            >
                                                已核实本项目图片均属于目标商品和所选 SKU
                                            </Checkbox>
                                        )
                                    )}
                                    <div className="ec-batch-actions">
                                        <Button disabled={disabled} onClick={() => onOpenProject(reviewed.id)}>
                                            打开商品纠正资料
                                        </Button>
                                        <Button
                                            disabled={disabled}
                                            onClick={() => {
                                                updateSelection(
                                                    projects.filter((p) => p.id !== reviewed.id),
                                                    true,
                                                );
                                                setReviewId("");
                                            }}
                                        >
                                            移出本批
                                        </Button>
                                    </div>
                                </section>
                            )}
                            <p className="ec-batch-note">“对照”只读取已保存的商品图、策划摘要与待核实事实，无额外费用。可选 AI 策划需先核价；未提示混组的商品仍需人工核对。</p>
                            <CommerceBatchPlanning
                                projects={projects}
                                baseDraft={draft}
                                onPlanned={(rows) => {
                                    setReviewId("");
                                    updateSelection(rows, true);
                                }}
                                disabled={busy || importing}
                                onBusyChange={setPlanning}
                            />
                        </div>
                        <div className="ec-batch-section">
                            <strong>生产设置</strong>
                            <div className="ec-batch-actions">
                                <Input
                                    className="ec-batch-search"
                                    aria-label="批次名称"
                                    maxLength={64}
                                    value={name}
                                    disabled={disabled}
                                    onChange={(e) => {
                                        setName(e.target.value);
                                        setRetryQuote(undefined);
                                    }}
                                    placeholder="填写批次名称"
                                />
                                <Select
                                    aria-label="最大并发数"
                                    value={concurrency}
                                    options={[1, 2, 3, 4].map((value) => ({ value, label: "并发 " + value + " 项" }))}
                                    disabled={disabled}
                                    onChange={(value) => {
                                        setConcurrency(value);
                                        setRetryQuote(undefined);
                                    }}
                                />
                                <Checkbox
                                    checked={sampleFirst}
                                    disabled={disabled}
                                    onChange={(event) => {
                                        setSampleFirst(event.target.checked);
                                        setRetryQuote(undefined);
                                    }}
                                >
                                    先试做每个项目的第一张
                                </Checkbox>
                            </div>
                            <p className="ec-batch-note">{pending === 0 ? "请先准备待生成的方案，已提交的图片将保留。" : "跳过已提交的图片。核价后可逐项检查预算，确认后才开始出图。"}</p>
                            <div className="ec-batch-actions">
                                <Button type="primary" icon={<Calculator size={16} />} disabled={disabled || !name.trim() || !pending || !!unreviewed.length} onClick={() => void quote(retryQuote)}>
                                    {retryQuote ? "按原请求重查报价" : "核对整批费用"}
                                </Button>
                                {retryQuote && (
                                    <Button
                                        disabled={disabled}
                                        onClick={() => {
                                            setRetryQuote(undefined);
                                            setFailure("");
                                        }}
                                    >
                                        放弃本次报价
                                    </Button>
                                )}
                            </div>
                        </div>
                    </>
                )}
            </section>
            {view === "translate" && (
                <Suspense fallback={<p role="status">正在打开图片翻译…</p>}>
                    <CommerceTranslation key={scope} config={config} disabled={disabled} onBusyChange={setTranslating} />
                </Suspense>
            )}
            {view === "queue" && (
                <CommerceQueueHistory
                    onOpenProject={onOpenProject}
                    onPlanned={(rows) => {
                        setReviewId("");
                        updateSelection(rows, true);
                        setView("new");
                        workspaceTop.current?.scrollIntoView?.({ block: "nearest" });
                    }}
                />
            )}
            {view === "history" && (
                <section className="ec-batch-history">
                    <div className="ec-batch-actions">
                        <Select
                            className="ec-batch-select"
                            aria-label="选择批次"
                            placeholder="选择已保存的批次"
                            showSearch={{ optionFilterProp: "label" }}
                            disabled={disabled || !historyOptions.length}
                            value={currentId || undefined}
                            onChange={(id) => {
                                setBatchId(id);
                                setFailure("");
                            }}
                            options={historyOptions}
                            loading={records.isFetching}
                        />
                        <Button
                            icon={<RefreshCw size={15} />}
                            disabled={disabled}
                            onClick={() => {
                                setFailure("");
                                void records.refetch();
                                if (currentId) void detail.refetch();
                            }}
                        >
                            刷新进度
                        </Button>
                    </div>
                    {records.isError && (
                        <p role="alert" className="ec-batch-notice">
                            读取批次记录失败，请刷新重试。
                        </p>
                    )}
                    {detail.isError && (
                        <p role="alert" className="ec-batch-notice">
                            暂时无法核实最新进度，已暂停操作。请刷新后再试。
                        </p>
                    )}
                    {!showBatch && (records.isLoading || detail.isLoading) && <Spin />}
                    {!currentId && !records.isLoading && !records.isError && <p className="ec-batch-note">暂无批次。选择或导入商品，准备好方案后即可核价。</p>}
                    {showBatch && <CommerceBatchProgress key={showBatch.id} batch={showBatch} disabled={disabled || detail.isError} onOpenProject={onOpenProject} onControl={control} />}
                </section>
            )}
        </div>
    );
}
