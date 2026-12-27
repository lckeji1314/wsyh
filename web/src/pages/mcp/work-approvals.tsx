import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox, Select, Skeleton } from "antd";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { EmptyState } from "@/components/ui/product/empty-state";
import { currentLocale } from "@/i18n";
import { audioUsageLabel } from "@/lib/audio-parameters";
import { mcpDevicesPath } from "@/lib/workspace-routes";
import { decideMCPWork, getMCPWork, listMCPWorks, type MCPWork, type MCPWorkDecision, type MCPWorkStatus } from "@/services/api/mcp-work";
import { useUserStore } from "@/stores/use-user-store";
import { MCPStatusPill, type MCPStatusTone } from "./mcp-access-setup";

const TransferAction = lazy(() => import("./transfer-action").then(({ TransferAction }) => ({ default: TransferAction })));

const STATUSES: Record<MCPWorkStatus, [string, MCPStatusTone]> = {
    pending: ["待审批", "warning"],
    executing: ["执行中", "processing"],
    submitted: ["已提交", "processing"],
    awaiting_web: ["待网页操作", "warning"],
    completed: ["已完成", "active"],
    failed: ["失败", "danger"],
    rejected: ["已拒绝", "muted"],
    expired: ["已过期", "muted"],
    revoked: ["已撤销", "muted"],
};
const TASK_LABELS: Record<string, string> = { pending: "等待中", queued: "排队中", running: "运行中", text_replay: "恢复文本中", succeeded: "已成功", failed: "失败", cancelled: "已取消" };
const JOB_LABELS: Record<string, string> = { text: "文本", image: "图片", video: "视频", audio: "音频", fixed_request: "按次", per_second: "按秒", token: "按用量", image_usage: "按图片用量" };

function statusOf(work: MCPWork, now: number) {
    return (work.status === "pending" || work.status === "awaiting_web") && Date.parse(work.expiresAt) <= now ? "expired" : work.status;
}

function WorkStatus({ work, now }: { work: MCPWork; now: number }) {
    if (work.status === "completed" && work.toolName.startsWith("bridge_") && work.toolName !== "bridge_job_cancel") return <MCPStatusPill tone="active">已派发</MCPStatusPill>;
    if (work.status === "completed" && isDramaEstimate(work)) return <MCPStatusPill tone="active">操作已执行</MCPStatusPill>;
    const [label, tone] = STATUSES[statusOf(work, now)] ?? [work.status, "muted"];
    return <MCPStatusPill tone={tone}>{label}</MCPStatusPill>;
}

function source(work: MCPWork) {
    return [work.sourceType === "bridge" ? "本地设备" : "远程接入", work.sourceName].filter(Boolean).join(" · ");
}

function dateTime(value: string) {
    return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(currentLocale(), { dateStyle: "medium", timeStyle: "medium" }) : "时间不可用";
}

function validAmount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function credits(value: unknown) {
    return validAmount(value) ? `${(value / 1_000_000).toLocaleString(currentLocale(), { maximumFractionDigits: 6 })} 积分` : "金额不可用";
}

function isDramaEstimate(work: MCPWork) {
    return work.toolName.startsWith("drama_") && work.summary.estimate;
}

// 选择和本人授权都绑定用户看到的这份审批内容，轮询后不能沿用到新报价。
function reviewKey(work: MCPWork) {
    const { amountMicrocredits, capMicrocredits, personConsent, estimate } = work.summary;
    return JSON.stringify([work.id, work.status, work.fingerprint, work.expiresAt, amountMicrocredits, capMicrocredits, personConsent, estimate]);
}

function canDecide(work: MCPWork, now: number) {
    const { amountMicrocredits, capMicrocredits, personConsent, estimate } = work.summary;
    return (
        work.status === "pending" &&
        Date.parse(work.expiresAt) > now &&
        Boolean(work.id?.trim() && work.fingerprint?.trim()) &&
        validAmount(amountMicrocredits) &&
        validAmount(capMicrocredits) &&
        typeof estimate === "boolean" &&
        typeof personConsent === "boolean"
    );
}

function approvalAllowed(work: MCPWork, consent: Set<string>) {
    const { amountMicrocredits, capMicrocredits, personConsent } = work.summary;
    return (isDramaEstimate(work) ? capMicrocredits > 0 : amountMicrocredits <= capMicrocredits) && (!personConsent || consent.has(work.id));
}

function describeRisk(work: MCPWork) {
    const { toolName, summary } = work;
    if (toolName.endsWith("_delete")) return "删除时将移除全部历史版本，无法恢复。";
    if (isDramaEstimate(work)) return `${toolName === "drama_retry" ? "仅重试选定范围内的失败作业。整剧估算不代表重试费用。" : "启动后可连续派发多个任务。"}整剧估算可能只覆盖部分模型，新增费用受本单上限和项目预算约束。`;
    if (toolName === "bridge_media_inspect") return "所选媒体会下载到指定设备进行质检，设备端可能要求再次确认。";
    if (toolName === "bridge_jianying_draft") return "所选音视频会下载到指定设备并创建剪映草稿，设备端可能要求再次确认。";
    if (toolName === "bridge_comfyui_render") return "指定设备将使用本机算力生成图片并写入本机输出目录，设备端可能要求再次确认。";
    if (toolName === "transfer_team_publish") return "团队会独立持有该素材。此前发布过时，将在团队素材库新增一个版本。";
    if (toolName === "transfer_export" || toolName === "transfer_team_export")
        return summary.details?.mode === "portable" ? "完整包包含实际素材文件，可跨站导入。批准后需在网页继续下载，请妥善保管。" : "站内包持有人可领取画布与相关素材，请仅向可信接收方分享。";
    if (toolName.startsWith("transfer_")) return "画布与引用素材会复制到接收空间并占用容量。接收方独立持有副本，请核对来源和接收空间。";
    if (summary.personConsent) return "本单涉及人物素材，请核对使用对象、用途和授权范围。";
    if (toolName.endsWith("_save") && work.targetId) return "批准后将更新已有记录，请核对名称和版本。";
    if (summary.capMicrocredits > 0) return "批准后将立即提交任务，实际扣费以账单结算为准。";
    return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown) {
    return Array.isArray(value) ? value.filter(isRecord) : [];
}

function field(value: unknown) {
    return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function Facts({ fields }: { fields: [string, unknown][] }) {
    const shown = fields.filter(([, value]) => field(value));
    if (!shown.length) return null;
    return (
        <dl className="mcp-access-facts">
            {shown.map(([label, value]) => (
                <div key={label}>
                    <dt>{label}</dt>
                    <dd>{field(value)}</dd>
                </div>
            ))}
        </dl>
    );
}

function FeeSummary({ work }: { work: MCPWork }) {
    const { amountMicrocredits, capMicrocredits, estimate, details } = work.summary;
    const drama = isDramaEstimate(work);
    const range = isRecord(details?.estimate) ? details.estimate : undefined;
    const breakdown = range?.priced === false ? "暂无可靠估算" : validAmount(range?.minMicrocredits) && validAmount(range?.maxMicrocredits) ? `${credits(range.minMicrocredits)} 至 ${credits(range.maxMicrocredits)}` : credits(amountMicrocredits);
    return (
        <>
            <div className="mcp-quote-banner" aria-label="费用核对">
                <div className="mcp-quote-metric">
                    <span>{drama ? "整剧估算" : estimate ? "预计费用" : "本单报价"}</span>
                    <strong>{drama ? breakdown : credits(amountMicrocredits)}</strong>
                </div>
                <div className="mcp-quote-metric">
                    <span>本单新增费用上限</span>
                    <strong>{credits(capMicrocredits)}</strong>
                </div>
                {(work.status === "pending" || work.status === "awaiting_web") && (
                    <div className="mcp-quote-metric">
                        <span>{work.status === "pending" ? "审批截止" : "操作截止"}</span>
                        <strong>{dateTime(work.expiresAt)}</strong>
                    </div>
                )}
            </div>
            {drama && details && (
                <Facts
                    fields={[
                        ["估算说明", range?.note],
                        ["项目预算", validAmount(details.budgetMicrocredits) ? (details.budgetMicrocredits === 0 ? "未设置" : credits(details.budgetMicrocredits)) : undefined],
                        ["已消耗", validAmount(details.spentMicrocredits) ? credits(details.spentMicrocredits) : undefined],
                        ["冻结中", validAmount(details.heldMicrocredits) ? credits(details.heldMicrocredits) : undefined],
                        ["重试范围", details.scope === "videos" ? "视频" : details.scope === "images" ? "图片" : details.scope === "all" ? "全部失败项" : details.scope],
                        ["重试作业数", details.retryCount],
                    ]}
                />
            )}
        </>
    );
}

function jobDescription(item: Record<string, unknown>) {
    const mode = field(item.mode);
    const billing = field(item.billingMode);
    const quantity = typeof item.quantity === "number" ? item.quantity : undefined;
    const usage = quantity !== undefined ? audioUsageLabel(billing, quantity) : undefined;
    const charge = usage || [JOB_LABELS[billing] || billing, quantity === undefined ? "" : `数量 ${quantity}`].filter(Boolean).join(" · ");
    return [field(item.model), JOB_LABELS[mode] || mode, charge].filter(Boolean).join(" · ");
}

function WorkParameters({ work }: { work: MCPWork }) {
    const details = work.summary.details;
    if (!details || !Object.keys(details).length) return null;
    const jobs = rows(details.items);
    const person = isRecord(details.persona) ? details.persona : details;
    const target = isRecord(details.target) ? details.target : undefined;
    const models = isRecord(details.models)
        ? Object.values(details.models)
              .filter(isRecord)
              .map((model) => field(model.label) || field(model.logicalModelId) || field(model.modelKey))
              .filter(Boolean)
        : [];
    return (
        <>
            <Facts
                fields={[
                    ["名称", person.name ?? details.title],
                    ["素材编号", details.assetId],
                    ["素材版本", details.versionId],
                    ["版本", details.version],
                    ["章节数", details.chapterCount],
                    ["字数", details.wordCount],
                    ["模型", [...new Set(models)].join("、")],
                    ["媒体生成", details.mediaMode === "auto" ? "自动派发" : details.mediaMode === "manual" ? "手动放行" : undefined],
                    ["审核方式", details.reviewMode === "every" ? "逐项审核" : details.reviewMode === "sample" ? "抽样审核" : details.reviewMode === "auto" ? "自动审核" : undefined],
                    ["自动切换模型", typeof details.autoFallbackModel === "boolean" ? (details.autoFallbackModel ? "已开启" : "已关闭") : undefined],
                    ["主形象", person.imageResourceId],
                    ["声音样本", person.sampleResourceId],
                    ["音色", person.voice],
                    ["动作参考", person.motionResourceId],
                    ["来源空间", details.sourceName],
                    ["接收空间", details.targetName],
                    ["画布包", details.mode === "portable" ? "完整包" : details.mode === "internal" ? "站内轻量包" : undefined],
                    [
                        "涉及画布",
                        rows(details.canvases)
                            .map((item) => field(item.title) || field(item.id))
                            .join("、"),
                    ],
                    ["合并至画布", target?.canvasId],
                    ["目标设备", details.deviceName],
                    ["设备编号", details.deviceId],
                    [
                        "传输文件",
                        rows(details.inputs)
                            .map((input) => field(input.filename) || field(input.artifactId))
                            .join("、"),
                    ],
                    ["本地模型", details.checkpoint],
                    ["提示词", details.prompt],
                    ["负面提示词", details.negativePrompt],
                ]}
            />
            {jobs.length > 0 && (
                <>
                    <h4>本单任务明细（{jobs.length} 项）</h4>
                    <ul className="mcp-access-task-list">
                        {jobs.map((item, index) => (
                            <li key={index} className="mcp-access-operation-choice-top">
                                <div>
                                    <strong>{field(item.label) || `任务 ${index + 1}`}</strong>
                                    <p className="mcp-access-muted">{jobDescription(item)}</p>
                                </div>
                                <span className="shrink-0">
                                    {item.estimated ? "预计 " : ""}
                                    {credits(item.amountMicrocredits)}
                                </span>
                            </li>
                        ))}
                    </ul>
                    {work.status === "pending" && <p className="mcp-access-muted">{jobs.length > 1 ? "批准后会提交本单全部任务。需要试做时，请先让 Agent 单独申请一项，查看结果后再继续。" : "可先核对这一项的结果，再让 Agent 申请后续任务。"}</p>}
                </>
            )}
            <details className="mcp-access-result">
                <summary>查看完整操作参数</summary>
                <pre tabIndex={0}>{JSON.stringify(details, null, 2)}</pre>
            </details>
        </>
    );
}

function resultLink(work: MCPWork, result: Record<string, unknown>) {
    if (result.deleted || work.toolName.endsWith("_delete")) return;
    if (work.toolName.startsWith("bridge_") && field(result.jobId)) return { to: mcpDevicesPath({ search: "", hash: "#bridge-jobs" }), label: "在本地设备查看执行进度" };
    const id = field(result.recordId);
    if (id && work.toolName.startsWith("persona_")) return { to: `/digital-human?recordId=${encodeURIComponent(id)}`, label: "打开数字人记录" };
    if (id && work.toolName.startsWith("remake_")) {
        const template = result.kind === "template" || work.toolName.startsWith("remake_template_");
        return { to: `/remake?${template ? "templateId" : "recordId"}=${encodeURIComponent(id)}`, label: template ? "打开复刻模板" : "打开复刻记录" };
    }
    const project = field(result.projectId) || work.targetId;
    if (work.toolName.startsWith("drama_") && project && project !== "." && project !== "..") return { to: `/projects/${encodeURIComponent(project)}`, label: "查看短剧制作进度" };
}

function WorkResult({ work }: { work: MCPWork }) {
    const result = isRecord(work.result) ? work.result : {};
    const link = resultLink(work, result);
    const tasks = rows(result.items).filter((item) => field(item.taskId));
    const writeback = field(result.writebackStatus);
    return (
        <>
            {(work.error || work.status === "failed") && (
                <p className="mcp-access-error" role="alert">
                    {work.error || "工作单执行失败，请核对执行结果或任务详情。"}
                </p>
            )}
            {work.toolName.startsWith("bridge_") && field(result.jobId) && (
                <Facts
                    fields={[
                        ["设备任务编号", result.jobId],
                        ["设备提示", result.note],
                    ]}
                />
            )}
            {work.status === "submitted" && (
                <p className="mcp-access-note" role="status">
                    任务已提交，后台仍在处理。请等待结果，避免重复申请。
                </p>
            )}
            {tasks.length > 0 && (
                <>
                    <h4>任务进度</h4>
                    <ul className="mcp-access-task-list">
                        {tasks.map((task) => (
                            <li key={field(task.taskId)}>
                                <strong>{field(task.label) || "任务"}</strong> · {TASK_LABELS[field(task.status)] ?? (field(task.status) || "已提交")}
                                {typeof task.progress === "number" && ` · ${task.progress}%`}
                                <p className="mcp-access-muted">{[field(task.stage), field(task.taskId)].filter(Boolean).join(" · ")}</p>
                            </li>
                        ))}
                    </ul>
                </>
            )}
            {writeback && (
                <p className={writeback === "failed" ? "mcp-access-error" : "mcp-access-muted"}>
                    结果回写 · {TASK_LABELS[writeback] ?? writeback} {field(result.writebackError) || field(result.writebackReason)}
                </p>
            )}
            {link && (
                <p className="mcp-access-facts">
                    <Link to={link.to}>{link.label}</Link>
                </p>
            )}
            {work.result != null && (!isRecord(work.result) || Object.keys(result).length > 0) && (
                <details className="mcp-access-result">
                    <summary>查看执行结果</summary>
                    <pre tabIndex={0}>{JSON.stringify(work.result, null, 2)}</pre>
                </details>
            )}
        </>
    );
}

type ReviewProps = {
    works: MCPWork[];
    now: number;
    busy?: MCPWorkDecision;
    onDecide: (decision: MCPWorkDecision, consent: Set<string>) => void;
    onRefresh: () => void;
};

function WorkReview({ works, now, busy, onDecide, onRefresh }: ReviewProps) {
    const [consent, setConsent] = useState(new Set<string>());
    const pending = works.every((work) => work.status === "pending");
    const ready = pending && !busy && works.every((work) => canDecide(work, now));
    const totalCap = works.reduce((total, work) => total + work.summary.capMicrocredits, 0);
    const totalQuote = works.reduce((total, work) => total + work.summary.amountMicrocredits, 0);
    const canApprove = ready && validAmount(totalCap) && works.every((work) => approvalAllowed(work, consent));
    return (
        <div className="mcp-access-stack">
            {works.map((work) => {
                const { summary } = work;
                const status = statusOf(work, now);
                const risk = describeRisk(work);
                const expired = status === "expired";
                return (
                    <article key={work.id} aria-label="工作单详情" className="mcp-access-operation-detail wrap-anywhere">
                        <div className="mcp-access-section-header">
                            <div>
                                <h3>{summary.title || work.toolName}</h3>
                                <p>
                                    {source(work)} · {dateTime(work.createdAt)}
                                </p>
                            </div>
                            <WorkStatus work={work} now={now} />
                        </div>
                        <Facts
                            fields={[
                                ["操作内容", summary.summary],
                                ["操作工具", work.toolName],
                                ["执行方式", summary.direct ? "按已有授权直接执行" : undefined],
                                ["目标编号", work.targetId],
                                ["工作单号", work.id],
                                ["最后更新", work.updatedAt && dateTime(work.updatedAt)],
                            ]}
                        />
                        {risk && (status === "pending" || status === "awaiting_web") && (
                            <p className="mcp-access-note">
                                <ShieldCheck aria-hidden className="size-4" />
                                {risk}
                            </p>
                        )}
                        <FeeSummary work={work} />
                        <WorkParameters work={work} />
                        <WorkResult work={work} />
                        {expired && (
                            <p role="status" className="mcp-access-error">
                                工作单已过期，请让 Agent 重新申请。
                            </p>
                        )}
                        {status === "awaiting_web" && Date.parse(work.expiresAt) > now && (
                            <Suspense fallback={<Skeleton active={false} paragraph={{ rows: 2 }} />}>
                                <TransferAction work={work} onRefresh={onRefresh} />
                            </Suspense>
                        )}
                        {status === "pending" && (!canDecide(work, now) || (!isDramaEstimate(work) && summary.amountMicrocredits > summary.capMicrocredits)) && (
                            <p className="mcp-access-error" role="alert">
                                工作单资料不完整或报价超出费用上限，请让 Agent 重新申请。
                            </p>
                        )}
                        {status === "pending" && summary.personConsent && (
                            <Checkbox
                                className="mt-4"
                                checked={consent.has(work.id)}
                                disabled={Boolean(busy)}
                                onChange={(event) => {
                                    const next = new Set(consent);
                                    if (event.target.checked) next.add(work.id);
                                    else next.delete(work.id);
                                    setConsent(next);
                                }}
                            >
                                我确认本人有权在本单所列用途中使用涉及的肖像、声音与动作素材，并同意本次使用。
                            </Checkbox>
                        )}
                    </article>
                );
            })}
            {pending && (
                <div className="mcp-access-actions">
                    {works.length > 1 && !works.some(isDramaEstimate) && (
                        <span>
                            {works.some((work) => work.summary.estimate) ? "预估合计" : "报价合计"} {credits(totalQuote)}
                        </span>
                    )}
                    <strong role="status">
                        {works.length > 1 ? `已选 ${works.length} 单，新增费用上限合计` : "本单新增费用上限"} {credits(totalCap)}
                    </strong>
                    <Button danger disabled={!ready} loading={busy === "reject"} onClick={() => onDecide("reject", consent)}>
                        {works.length > 1 ? "拒绝所选" : "拒绝本单"}
                    </Button>
                    <Button type="primary" disabled={!canApprove} loading={busy === "approve"} onClick={() => onDecide("approve", consent)}>
                        {works.length > 1 ? "批准所选并立即执行" : "批准并立即执行"}
                    </Button>
                </div>
            )}
        </div>
    );
}

type DecisionReceipt = { id: string; title: string; work?: MCPWork; error?: string };

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : "工作单请求未完成，请刷新核对。";
}

export function WorkApprovals({ userId, workId, onSelect }: { userId: string; workId: string; onSelect: (id: string) => void }) {
    const queryClient = useQueryClient();
    const baseKey = ["mcp-access", userId, "works"];
    const [page, setPage] = useState(1);
    const [status, setStatus] = useState<MCPWorkStatus>();
    const [selected, setSelected] = useState<string[]>([]);
    const [receipts, setReceipts] = useState<DecisionReceipt[]>([]);
    const [busy, setBusy] = useState<MCPWorkDecision>();
    const guard = useRef(false);
    const list = useQuery({
        queryKey: [...baseKey, "list", page, status],
        queryFn: ({ signal }) => listMCPWorks(page, status, signal),
        retry: false,
        refetchInterval: busy ? false : 15_000,
    });
    const detail = useQuery({
        queryKey: [...baseKey, "detail", workId],
        queryFn: ({ signal }) => getMCPWork(workId, signal),
        enabled: Boolean(workId),
        retry: false,
        refetchInterval: (query) => (!busy && ["pending", "awaiting_web", "submitted", "executing"].includes(query.state.data?.status || "") ? 8_000 : false),
    });
    const refresh = () => void queryClient.invalidateQueries({ queryKey: baseKey });
    const items = list.data?.items ?? [];
    const current = workId && detail.data?.id === workId ? detail.data : undefined;
    const chosen = selected.map((key) => items.find((work) => reviewKey(work) === key)).filter((work): work is MCPWork => !!work);
    const works = workId ? (current ? [current] : []) : chosen;
    const staleSelection = !workId && selected.length !== chosen.length;
    const now = Date.now();
    const deadline = Math.min(
        ...(current ? [...items, current] : items)
            .filter((work) => work.status === "pending" || work.status === "awaiting_web")
            .map((work) => Date.parse(work.expiresAt))
            .filter((at) => at > now),
    );
    useEffect(() => {
        if (busy || !Number.isFinite(deadline)) return;
        const timer = window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "works"] }), Math.max(0, deadline - Date.now()));
        return () => window.clearTimeout(timer);
    }, [busy, deadline, queryClient, userId]);

    function changePage(nextPage: number, nextStatus: MCPWorkStatus | undefined) {
        setSelected([]);
        setReceipts([]);
        setPage(nextPage);
        setStatus(nextStatus);
        if (workId) onSelect("");
    }

    async function decide(decision: MCPWorkDecision, consent: Set<string>) {
        if (guard.current || !works.length || staleSelection || (workId ? detail.error : list.error)) return;
        const isCurrentUser = () => useUserStore.getState().user?.id === userId;
        if (!isCurrentUser()) return;
        guard.current = true;
        setBusy(decision);
        setReceipts([]);
        try {
            await queryClient.cancelQueries({ queryKey: baseKey });
            const results: DecisionReceipt[] = [];
            // 各单独立执行，不能因一单超时而重发已经受理的请求。
            for (const work of works) {
                if (!isCurrentUser()) return;
                const receipt = { id: work.id, title: work.summary.title || work.toolName };
                try {
                    if (!canDecide(work, Date.now()) || (decision === "approve" && !approvalAllowed(work, consent))) throw new Error("工作单已过期或缺少授权，请刷新后重新核对。");
                    const updated = await decideMCPWork(work, decision, decision === "approve" && work.summary.personConsent && consent.has(work.id));
                    if (!isCurrentUser()) return;
                    if (updated.id !== work.id) throw new Error("工作单回执不匹配，请刷新后核对。");
                    queryClient.setQueryData([...baseKey, "detail", work.id], updated);
                    results.push({ ...receipt, work: updated, error: updated.error });
                } catch (error) {
                    results.push({ ...receipt, error: errorMessage(error) });
                }
                if (!workId || !results[0]?.work) setReceipts([...results]);
            }
            setSelected([]);
        } finally {
            if (isCurrentUser()) await queryClient.invalidateQueries({ queryKey: baseKey });
            guard.current = false;
            setBusy(undefined);
        }
    }

    return (
        <div className="mcp-access-stack">
            <div className="mcp-access-section-header">
                <div>
                    <h3>创作与协作</h3>
                    <p>打开工作单查看审批和执行记录，勾选多单可一起核对。批准后立即逐单执行，画布包下载和导入还需在网页完成。</p>
                </div>
                <div className="mcp-access-actions">
                    <Select<MCPWorkStatus>
                        className="min-w-32"
                        allowClear
                        aria-label="筛选工作单状态"
                        placeholder="全部状态"
                        disabled={Boolean(busy)}
                        value={status}
                        options={Object.entries(STATUSES).map(([value, [label]]) => ({ value, label }))}
                        onChange={(value) => changePage(1, value)}
                    />
                    <Button icon={<RefreshCw aria-hidden className="size-4" />} disabled={Boolean(busy)} loading={list.isFetching || detail.isFetching} onClick={refresh}>
                        刷新
                    </Button>
                </div>
            </div>
            {list.error && (
                <p role="alert" className="mcp-access-error">
                    读取工作单列表失败。{errorMessage(list.error)}
                </p>
            )}
            {receipts.length > 0 && (
                <div role="status" className="mcp-access-stack">
                    {receipts.map((entry) => (
                        <div key={entry.id} className={entry.error ? "mcp-access-error" : "mcp-access-row-title"}>
                            <strong>{entry.title}</strong>
                            {entry.work ? <WorkStatus work={entry.work} now={now} /> : <span>未收到确认</span>}
                            {entry.error && <span>{entry.error}</span>}
                            {entry.id !== workId && (
                                <Button size="small" disabled={Boolean(busy)} onClick={() => onSelect(entry.id)}>
                                    查看工作单
                                </Button>
                            )}
                        </div>
                    ))}
                </div>
            )}
            <div className="mcp-access-operations-layout">
                <div className="mcp-access-stack">
                    {selected.length > 0 && (
                        <div className="mcp-access-row-title">
                            <strong>已选 {selected.length} 单</strong>
                            {workId && (
                                <Button size="small" disabled={Boolean(busy)} onClick={() => onSelect("")}>
                                    核对所选
                                </Button>
                            )}
                            <Button size="small" disabled={Boolean(busy)} onClick={() => setSelected([])}>
                                清空选择
                            </Button>
                        </div>
                    )}
                    {list.isPending ? (
                        <Skeleton active={false} paragraph={{ rows: 4 }} />
                    ) : items.length ? (
                        <ul className="mcp-access-operation-list" aria-label="创作与协作工作单">
                            {items.map((work) => {
                                const key = reviewKey(work);
                                const checked = selected.includes(key);
                                return (
                                    <li key={work.id} className="flex min-w-0 items-start gap-1">
                                        {work.status === "pending" && (
                                            <Checkbox
                                                className="mt-3"
                                                aria-label={`选择${work.summary.title || work.toolName}工作单 ${work.id}`}
                                                checked={checked}
                                                disabled={Boolean(busy || list.error) || (!checked && !canDecide(work, now))}
                                                onChange={(event) => {
                                                    setSelected(event.target.checked ? [...selected, key] : selected.filter((value) => value !== key));
                                                    setReceipts([]);
                                                    if (workId) onSelect("");
                                                }}
                                            />
                                        )}
                                        <button type="button" className="mcp-access-operation-choice min-w-0" aria-pressed={workId === work.id} disabled={Boolean(busy)} onClick={() => onSelect(work.id)}>
                                            <div className="mcp-access-operation-choice-top">
                                                <strong>{work.summary.title || work.toolName}</strong>
                                                <WorkStatus work={work} now={now} />
                                            </div>
                                            <span className="mcp-access-muted">{source(work)}</span>
                                            {work.status === "pending" && <span>费用上限 {credits(work.summary.capMicrocredits)}</span>}
                                            <time dateTime={work.createdAt}>{dateTime(work.createdAt)}</time>
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    ) : (
                        !list.error && <EmptyState size="compact" title="暂无工作单" description={status ? "试试其他状态。" : "外部 Agent 发起的创作与协作请求会显示在这里。"} />
                    )}
                    {(page > 1 || (list.data && page * list.data.pageSize < list.data.total)) && (
                        <nav className="mcp-access-actions" aria-label="工作单分页">
                            <Button size="small" disabled={page === 1 || Boolean(busy)} onClick={() => changePage(page - 1, status)}>
                                上一页
                            </Button>
                            <span>第 {page} 页</span>
                            <Button size="small" disabled={!list.data || page * list.data.pageSize >= list.data.total || Boolean(busy)} onClick={() => changePage(page + 1, status)}>
                                下一页
                            </Button>
                        </nav>
                    )}
                </div>
                <div className="mcp-access-detail-region">
                    {workId && detail.data && !current && (
                        <p className="mcp-access-error" role="alert">
                            工作单编号不匹配，请刷新后核对。
                        </p>
                    )}
                    {workId && detail.error && (
                        <p role="alert" className="mcp-access-error">
                            读取工作单详情失败。{errorMessage(detail.error)}
                        </p>
                    )}
                    {workId && detail.isPending ? (
                        <Skeleton active={false} paragraph={{ rows: 6 }} />
                    ) : staleSelection ? (
                        <p className="mcp-access-error" role="alert">
                            所选工作单已变化或移出当前页，请清空选择后重新核对。
                        </p>
                    ) : works.length > 0 && (!(workId ? detail.error : list.error) || current?.status === "awaiting_web") ? (
                        <WorkReview key={JSON.stringify(works.map(reviewKey))} works={works} now={now} busy={busy} onDecide={(decision, consent) => void decide(decision, consent)} onRefresh={refresh} />
                    ) : !workId && items.length > 0 && !list.error ? (
                        <div className="mcp-access-operation-empty">
                            <EmptyState size="compact" icon={ShieldCheck} title="选择工作单" description="打开一单查看来源、操作范围和费用上限，或勾选多单查看合计。" />
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
