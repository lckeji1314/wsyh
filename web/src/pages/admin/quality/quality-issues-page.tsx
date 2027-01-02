import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Form, Grid, Input, Skeleton } from "antd";
import type { ColumnsType } from "antd/es/table";
import dayjs from "dayjs";
import { RefreshCw } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";

import {
    getAdminQualityIssue,
    getAdminQualitySummary,
    listAdminQualityIssues,
    updateAdminQualityIssue,
    type AdminQualityCommand,
    type AdminQualityIssue,
    type QualityFixAction,
    type QualitySeverity,
    type QualitySource,
    type QualityStatus,
} from "@/services/api/admin-quality";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";
import { AdminPageFrame } from "../components/admin-shell";
import { AdminDataTable, AdminStatusBadge, AdminTableEmpty, AdminViewTabs, PaginationBar, type AdminStatusTone } from "../components/admin-ui";
import { AdminCallout, AdminSelect } from "../ui/controls";
import { AdminDrawer } from "../ui/overlays";
import { AdminFieldTag, AdminRecordCell, AdminRecordFacts, AdminRecordTime } from "../ui/record";

const sources: Record<QualitySource, string> = { drama: "短剧", ecommerce: "电商", remake: "复刻", task: "创作任务" };
const severities: Record<QualitySeverity, string> = { warning: "提醒", error: "错误" };
const statuses: Record<QualityStatus, { label: string; tone: AdminStatusTone }> = {
    open: { label: "待处理", tone: "warning" },
    acknowledged: { label: "已受理", tone: "info" },
    fixing: { label: "修复中", tone: "info" },
    verifying: { label: "待复核", tone: "warning" },
    resolved: { label: "已解决", tone: "success" },
    dismissed: { label: "已忽略", tone: "neutral" },
};
const fixActions: Record<QualityFixAction, string> = {
    prompt_template: "调整提示词模板",
    style_profile: "调整风格配置",
    skill_version: "更新技能版本",
    model_route: "调整模型路由",
    retake: "重拍",
    manual: "人工处理",
};
const refTypes: Record<string, string> = { drama_segment: "剧情段", remake_source: "复刻原片", remake_comparison: "原片与成片", ecommerce_image: "商品图范围", ecommerce_task: "电商任务", drama_task: "短剧任务", remake_task: "复刻任务" };
const pageSizes = [20, 50, 100];

function optionsOf<T extends string>(labels: Record<T, string>) {
    return (Object.keys(labels) as T[]).map((value) => ({ value, label: labels[value] }));
}

function readOption<T extends string>(labels: Record<T, unknown>, value: string | null) {
    return value && Object.hasOwn(labels, value) ? (value as T) : undefined;
}

function queryRoot(userId: string) {
    return ["admin-quality-issues", userId] as const;
}

export default function AdminQualityIssuesPage() {
    const client = useQueryClient();
    const userId = useUserStore((s) => s.user?.id);
    const screens = Grid.useBreakpoint();
    const [searchParams, setSearchParams] = useSearchParams();
    const issueId = searchParams.get("issueId") || "";
    const status = readOption(statuses, searchParams.get("status"));
    const source = readOption(sources, searchParams.get("source"));
    const severity = readOption(severities, searchParams.get("severity"));
    const projectId = searchParams.get("projectId")?.trim() || "";
    const code = searchParams.get("code")?.trim() || "";
    const filtered = Boolean(status || source || severity || projectId || code);
    const rawPage = Number(searchParams.get("page"));
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const rawSize = Number(searchParams.get("pageSize"));
    const pageSize = pageSizes.includes(rawSize) ? rawSize : 20;
    const filters = { source, severity, projectId, code };
    const params = { ...filters, status, page, pageSize };
    const root = queryRoot(userId || "");
    const list = useQuery({ queryKey: [...root, "list", params], queryFn: ({ signal }) => listAdminQualityIssues(params, signal), enabled: Boolean(userId) });
    const summary = useQuery({ queryKey: [...root, "summary", filters], queryFn: ({ signal }) => getAdminQualitySummary(filters, signal), enabled: Boolean(userId) });

    function update(patch: Record<string, string | number>, replace = false) {
        setSearchParams(
            (current) => {
                const next = new URLSearchParams(current);
                for (const [key, value] of Object.entries(patch)) {
                    if (!value || (key === "page" && value === 1) || (key === "pageSize" && value === 20)) next.delete(key);
                    else next.set(key, String(value));
                }
                return next;
            },
            { replace },
        );
    }

    const total = list.data?.total || 0;
    useEffect(() => {
        if (!list.data || list.isFetching || page <= Math.max(1, Math.ceil(total / pageSize))) return;
        setSearchParams(
            (current) => {
                const next = new URLSearchParams(current);
                next.set("page", String(Math.max(1, Math.ceil(total / pageSize))));
                return next;
            },
            { replace: true },
        );
    }, [list.data, list.isFetching, page, total, pageSize, setSearchParams]);

    const columns: ColumnsType<AdminQualityIssue> = [
        { title: "最近发现", key: "lastSeenAt", width: 120, align: "center", render: (_, row) => <AdminRecordTime value={row.lastSeenAt} /> },
        { title: "来源", key: "source", align: "center", width: 105, render: (_, row) => <AdminFieldTag>{sources[row.source]}</AdminFieldTag> },
        {
            title: "问题摘要",
            key: "summary",
            render: (_, row) => (
                <AdminRecordCell
                    primary={
                        <button type="button" className="admin-table-primary-link max-w-full truncate text-start" title={row.safeSummary} onClick={() => update({ issueId: row.id })}>
                            {row.safeSummary}
                        </button>
                    }
                    secondary={[refTypes[row.refType] || row.refType, row.code, row.projectId].filter(Boolean).join(" · ")}
                />
            ),
        },
        { title: "级别", key: "severity", align: "center", width: 92, render: (_, row) => <AdminStatusBadge tone={row.severity} label={severities[row.severity]} /> },
        { title: "出现次数", key: "occurrences", align: "center", width: 100, dataIndex: "occurrences" },
        { title: "状态", key: "status", align: "center", width: 106, render: (_, row) => <AdminStatusBadge {...statuses[row.status]} /> },
        {
            title: "操作",
            key: "actions",
            fixed: screens.md ? "right" : undefined,
            align: "center",
            width: 88,
            render: (_, row) => (
                <Button type="text" size="small" onClick={() => update({ issueId: row.id })}>
                    详情
                </Button>
            ),
        },
    ];

    return (
        <AdminPageFrame
            title="质量问题"
            description="查看短剧、电商和复刻的检测结果，跟进修复与复核"
            actions={
                <Button icon={<RefreshCw className="size-4" />} loading={list.isFetching || summary.isFetching} onClick={() => void client.invalidateQueries({ queryKey: root })}>
                    刷新
                </Button>
            }
        >
            <AdminDataTable<AdminQualityIssue>
                toolbar={
                    <div className="min-w-0 max-w-full overflow-x-auto whitespace-nowrap">
                        <AdminViewTabs<QualityStatus | "">
                            ariaLabel="质量问题状态"
                            value={status || ""}
                            onChange={(value) => update({ status: value, page: 1 })}
                            options={[{ value: "", label: "全部", count: summary.data?.total }, ...(Object.keys(statuses) as QualityStatus[]).map((value) => ({ value, label: statuses[value].label, count: summary.data?.[value] }))]}
                        />
                    </div>
                }
                toolbarActive={filtered}
                onReset={() => update({ status: "", source: "", severity: "", projectId: "", code: "", page: 1 })}
                toolbarFilters={
                    <>
                        <AdminSelect<QualitySource | ""> className="w-32" ariaLabel="质量问题来源" value={source || ""} options={[{ value: "", label: "全部来源" }, ...optionsOf(sources)]} onChange={(value) => update({ source: value, page: 1 })} />
                        <AdminSelect<QualitySeverity | "">
                            className="w-28"
                            ariaLabel="质量问题级别"
                            value={severity || ""}
                            options={[{ value: "", label: "全部级别" }, ...optionsOf(severities)]}
                            onChange={(value) => update({ severity: value, page: 1 })}
                        />
                        <form
                            className="flex max-w-full flex-wrap gap-2"
                            key={JSON.stringify([projectId, code])}
                            onSubmit={(event) => {
                                event.preventDefault();
                                const data = new FormData(event.currentTarget);
                                update({ projectId: String(data.get("projectId") || "").trim(), code: String(data.get("code") || "").trim(), page: 1 });
                            }}
                        >
                            <Input aria-label="项目 ID" name="projectId" placeholder="项目 ID" style={{ width: 160 }} maxLength={160} defaultValue={projectId} allowClear />
                            <Input aria-label="问题代码" name="code" placeholder="问题代码" style={{ width: 150 }} maxLength={64} defaultValue={code} allowClear />
                            <Button htmlType="submit">查询</Button>
                        </form>
                    </>
                }
                batchActions={
                    summary.isError && (
                        <AdminCallout
                            tone="warning"
                            action={
                                <Button size="small" onClick={() => void summary.refetch()}>
                                    重试
                                </Button>
                            }
                        >
                            暂时无法统计各状态的数量。
                        </AdminCallout>
                    )
                }
                empty={
                    list.isError ? (
                        <div className="admin-inline-load-error" role="alert">
                            <span>{list.error.message || "暂时无法读取质量问题。"}</span>
                            <Button size="small" onClick={() => void list.refetch()}>
                                重试
                            </Button>
                        </div>
                    ) : (
                        <AdminTableEmpty filtered={filtered} title={filtered ? "没有符合条件的质量问题" : "暂无质量问题"} description={filtered ? "请调整筛选条件。" : "短剧、电商和复刻任务检测到的异常会显示在这里。"} />
                    )
                }
                skeletonColumns={columns.length}
                footer={<PaginationBar alwaysShow current={page} pageSize={pageSize} total={total} pageSizeOptions={pageSizes} onChange={(next, size) => update({ page: size === pageSize ? next : 1, pageSize: size })} />}
                table={{ className: "app-data-table", size: "small", rowKey: "id", loading: list.isPending, columns, dataSource: list.isError ? [] : list.data?.items, pagination: false, scroll: { x: 970 } }}
            />
            {issueId && userId ? <IssueDrawer key={`${userId}:${issueId}`} userId={userId} issueId={issueId} onClose={() => update({ issueId: "" }, true)} /> : null}
        </AdminPageFrame>
    );
}

type EditMode = "fix" | "dismiss";
type IssueFormValues = { fixAction: QualityFixAction; fixNote: string; fixRefId?: string };

function IssueDrawer({ userId, issueId, onClose }: { userId: string; issueId: string; onClose: () => void }) {
    const { message } = App.useApp();
    const formId = useId();
    const client = useQueryClient();
    const [editing, setEditing] = useState<EditMode | null>(null);
    const root = queryRoot(userId);
    const key = [...root, "detail", issueId];
    const query = useQuery({ queryKey: key, queryFn: ({ signal }) => getAdminQualityIssue(issueId, signal), staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false });
    const issue = query.data?.issue;
    const mutation = useMutation({
        mutationFn: (command: AdminQualityCommand) => {
            if (!issue || issue.id !== issueId || !Number.isSafeInteger(issue.revision) || issue.revision < 1) throw new Error("请重新打开问题详情。");
            return updateAdminQualityIssue(issue, command);
        },
        onSuccess(result) {
            client.setQueryData(key, result);
            setEditing(null);
            message.success(`问题状态已更新为「${statuses[result.issue.status].label}」`);
        },
        onError(cause) {
            if (cause instanceof ApiError && cause.status === 409) {
                setEditing(null);
                void query.refetch();
            }
        },
        onSettled() {
            void client.invalidateQueries({ queryKey: [...root, "list"] });
            void client.invalidateQueries({ queryKey: [...root, "summary"] });
        },
    });

    const busy = mutation.isPending || query.isFetching;
    function edit(mode: EditMode | null) {
        mutation.reset();
        setEditing(mode);
    }
    function submit(values: IssueFormValues) {
        if (busy) return;
        const fixNote = values.fixNote.trim();
        if (editing === "fix") mutation.mutate({ action: "fix", fixAction: values.fixAction, fixNote, fixRefId: values.fixRefId?.trim() || undefined });
        if (editing === "dismiss") mutation.mutate({ action: "dismiss", fixNote });
    }

    const closed = issue?.status === "resolved" || issue?.status === "dismissed";
    const footer = (
        <div className="flex flex-wrap justify-end gap-2">
            {editing ? (
                <>
                    <Button onClick={() => edit(null)} disabled={busy}>
                        取消
                    </Button>
                    <Button htmlType="submit" form={formId} type="primary" danger={editing === "dismiss"} loading={mutation.isPending} disabled={query.isFetching}>
                        {editing === "fix" ? "保存修复记录" : "确认忽略"}
                    </Button>
                </>
            ) : (
                <>
                    {issue && !closed && !query.isError && (
                        <>
                            <Button danger disabled={busy} onClick={() => edit("dismiss")}>
                                忽略
                            </Button>
                            {issue.status === "open" && (
                                <Button type="primary" disabled={busy} onClick={() => mutation.mutate({ action: "ack" })}>
                                    受理
                                </Button>
                            )}
                            {issue.status !== "verifying" && (
                                <Button type={issue.status === "acknowledged" ? "primary" : "default"} disabled={busy} onClick={() => edit("fix")}>
                                    {issue.status === "fixing" ? "修改记录" : "登记修复"}
                                </Button>
                            )}
                            {issue.status === "fixing" && (
                                <Button type="primary" disabled={busy} onClick={() => mutation.mutate({ action: "verify" })}>
                                    开始复核
                                </Button>
                            )}
                        </>
                    )}
                    <Button disabled={mutation.isPending} onClick={onClose}>
                        关闭
                    </Button>
                </>
            )}
        </div>
    );

    return (
        <AdminDrawer
            open
            detail
            title="质量问题详情"
            onClose={() => {
                if (!mutation.isPending) onClose();
            }}
            footer={footer}
            extra={
                !editing && (
                    <Button
                        size="small"
                        disabled={busy}
                        onClick={() => {
                            mutation.reset();
                            void query.refetch();
                        }}
                    >
                        刷新
                    </Button>
                )
            }
        >
            {query.isError ? (
                <AdminCallout
                    tone="error"
                    title="无法读取问题详情"
                    action={
                        <Button size="small" onClick={() => void query.refetch()}>
                            重试
                        </Button>
                    }
                >
                    {query.error.message}
                </AdminCallout>
            ) : !issue ? (
                <Skeleton active paragraph={{ rows: 7 }} />
            ) : (
                <div className="admin-record-layout">
                    <div className="flex flex-col gap-5">
                        <AdminRecordFacts
                            title="检测对象"
                            entries={[
                                ["来源", sources[issue.source]],
                                ["级别", <AdminStatusBadge tone={issue.severity} label={severities[issue.severity]} />],
                                ["项目 ID", issue.projectId || "—"],
                                ["用户 ID", issue.userId],
                                [refTypes[issue.refType] || issue.refType, issue.refId],
                                ["问题代码", issue.code],
                                ["证据 ID", issue.evidenceRef?.id || "—"],
                                ["问题 ID", issue.id],
                            ]}
                        />
                        <AdminRecordFacts
                            title="检测记录"
                            entries={[
                                ["首次发现", dayjs(issue.createdAt).format("YYYY-MM-DD HH:mm:ss")],
                                ["最近发现", dayjs(issue.lastSeenAt).format("YYYY-MM-DD HH:mm:ss")],
                                ["出现次数", issue.occurrences],
                            ]}
                        />
                    </div>
                    <div className="flex flex-col gap-5">
                        <div className="flex items-start gap-3">
                            <AdminStatusBadge {...statuses[issue.status]} />
                            <p className="min-w-0 break-words text-sm font-medium">{issue.safeSummary}</p>
                        </div>
                        {mutation.isError && (
                            <AdminCallout tone="error" title="操作未完成">
                                {mutation.error.message}
                            </AdminCallout>
                        )}
                        {editing ? (
                            <Form<IssueFormValues>
                                key={editing}
                                id={formId}
                                layout="vertical"
                                disabled={busy}
                                initialValues={editing === "fix" ? { fixAction: issue.fixAction || undefined, fixNote: issue.fixNote, fixRefId: issue.fixRefId } : {}}
                                onFinish={submit}
                            >
                                {editing === "fix" ? (
                                    <>
                                        <Form.Item label="修复方式" name="fixAction" rules={[{ required: true, message: "请选择修复方式" }]}>
                                            <AdminSelect ariaLabel="修复方式" placeholder="选择已采取的措施" options={optionsOf(fixActions)} />
                                        </Form.Item>
                                        <Form.Item label="关联记录 ID" name="fixRefId" extra="可填写模板版本、技能版本、模型配置或重拍任务的编号。">
                                            <Input maxLength={160} placeholder="选填" />
                                        </Form.Item>
                                    </>
                                ) : null}
                                <Form.Item name="fixNote" label={editing === "fix" ? "修复说明" : "忽略原因"} rules={[{ required: true, whitespace: true, message: "请填写说明" }]} extra="请勿粘贴用户原稿、密钥或素材链接。">
                                    <Input.TextArea rows={4} maxLength={500} showCount placeholder={editing === "fix" ? "记录调整的内容和复核要点" : "说明无需处理的原因"} />
                                </Form.Item>
                                <AdminCallout>{editing === "fix" ? "请在对应功能中完成调整。此处只保存修复记录，不会重跑生成任务。" : "忽略后若再次检测到同一问题，系统会重新提醒。"}</AdminCallout>
                            </Form>
                        ) : (
                            <>
                                {issue.status === "verifying" || issue.status === "fixing" ? (
                                    <AdminCallout>{issue.status === "verifying" ? "等待该对象的后续检测结果。检测通过后，系统会自动标记为已解决。" : "完成调整后，点击「开始复核」等待后续检测。复核不会发起付费生成。"}</AdminCallout>
                                ) : null}
                                <IssueHistory issue={issue} />
                                {!closed && issue.status !== "verifying" && (
                                    <section className="admin-record-section">
                                        <h2>调整入口</h2>
                                        <div className="flex flex-wrap gap-4 text-sm underline underline-offset-4">
                                            <Link to="/admin/prompt-templates">提示词模板</Link>
                                            <Link to="/admin/skill-updates">技能版本</Link>
                                            <Link to="/admin/channels">模型路由</Link>
                                        </div>
                                    </section>
                                )}
                            </>
                        )}
                    </div>
                </div>
            )}
        </AdminDrawer>
    );
}

function IssueHistory({ issue }: { issue: AdminQualityIssue }) {
    const entries: [string, string][] = [];
    function record(label: string, time?: string, actor?: string) {
        if (time) entries.push([label, [dayjs(time).format("YYYY-MM-DD HH:mm:ss"), actor].filter(Boolean).join(" · ")]);
    }
    record("受理", issue.acknowledgedAt, issue.acknowledgedBy);
    record("登记修复", issue.fixedAt, issue.fixedBy);
    if (issue.fixAction) entries.push(["修复方式", fixActions[issue.fixAction]]);
    if (issue.fixRefId) entries.push(["关联记录 ID", issue.fixRefId]);
    if (issue.fixNote) entries.push([issue.status === "dismissed" ? "忽略原因" : "修复说明", issue.fixNote]);
    record("开始复核", issue.verifyingAt, issue.verifyingBy);
    record("复核通过", issue.resolvedAt);
    record("忽略", issue.dismissedAt, issue.dismissedBy);
    return entries.length ? <AdminRecordFacts title="处理记录" entries={entries} /> : <AdminCallout>受理问题后，请核对检测对象，完成调整并登记修复。</AdminCallout>;
}
