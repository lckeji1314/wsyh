import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { App, Button } from "antd";

import { teamKeys } from "@/lib/team-query-keys";
import { captureUserSession, assertCurrentUserSession, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import { prepareCanvasTransferImport, type CanvasTransferMode, type TransferExport, type TransferTarget } from "@/services/api/canvas-transfer";
import { finishMCPWork, getMCPWork, type MCPWork } from "@/services/api/mcp-work";
import { getTeam } from "@/services/api/teams";
import type { PreparedTransferArchive } from "@/services/canvas-transfer";
import { useUserStore } from "@/stores/use-user-store";

type Transfer = { mode: CanvasTransferMode; teamId?: string } & ({ action: "export"; canvasIds: string[]; revisions: Record<string, number>; exportId?: string } | { action: "import"; target: TransferTarget; importId?: string });
type TransferProps = { work: MCPWork; onRefresh: () => void };
type PendingReceipt = { receipt: Record<string, string>; cancel: boolean };

function validId(value: unknown): value is string {
    return typeof value === "string" && !!value.trim() && value !== "." && value !== "..";
}

function readTransfer(work: MCPWork): Transfer | null {
    if (work.sourceType !== "mcp" || !work.result || typeof work.result !== "object" || !validId(work.id) || !work.fingerprint?.trim()) return null;
    const { action, mode, teamId, canvasIds, revisions, target, exportId, importId } = work.result as Partial<{
        action: string;
        mode: CanvasTransferMode;
        teamId: string;
        canvasIds: string[];
        revisions: Record<string, number>;
        target: TransferTarget;
        exportId: string;
        importId: string;
    }>;
    if ((mode !== "internal" && mode !== "portable") || (action !== "import" && action !== "export")) return null;
    if (work.toolName.startsWith("transfer_team_") ? !validId(teamId) : !!teamId) return null;
    if (work.toolName !== `transfer_${teamId ? "team_" : ""}${action}`) return null;
    if ((exportId !== undefined && !validId(exportId)) || (importId !== undefined && !validId(importId))) return null;
    if (action === "export" && Array.isArray(canvasIds) && canvasIds.length && canvasIds.length <= 100 && revisions && canvasIds.every((id) => validId(id) && Number.isSafeInteger(revisions[id]) && revisions[id] > 0)) {
        return { action, mode, teamId, canvasIds, revisions, exportId };
    }
    if (action !== "import" || (target !== undefined && (!target || typeof target !== "object" || Array.isArray(target)))) return null;
    if (target?.canvasId !== undefined && (!validId(target.canvasId) || !Number.isSafeInteger(target.revision) || (target.revision ?? 0) < 1)) return null;
    if ((target?.x !== undefined && !Number.isFinite(target.x)) || (target?.y !== undefined && !Number.isFinite(target.y))) return null;
    return { action, mode, teamId, target: target ?? {}, importId };
}

export function TransferAction(props: TransferProps) {
    const userId = useUserStore((state) => state.user?.id);
    const { work } = props;
    if (!userId || work.status !== "awaiting_web" || !["transfer_export", "transfer_import", "transfer_team_export", "transfer_team_import"].includes(work.toolName)) return null;
    const transfer = readTransfer(work);
    if (!transfer)
        return (
            <p className="mcp-access-error" role="alert">
                画布包操作信息不完整，请刷新工作单。
            </p>
        );
    return <TransferControls key={`${userId}:${work.id}:${work.fingerprint}`} {...props} transfer={transfer} userId={userId} />;
}

function TransferControls({ work, transfer, onRefresh, userId }: TransferProps & { transfer: Transfer; userId: string }) {
    const { message } = App.useApp();
    const { teamId, mode } = transfer;
    const team = useQuery({ queryKey: [...teamKeys.space(userId, teamId || ""), "detail"], queryFn: ({ signal }) => getTeam(teamId!, signal), enabled: !!teamId, retry: false });
    const input = useRef<HTMLInputElement>(null);
    const active = useRef<AbortController | null>(null);
    const [exported, setExported] = useState<TransferExport>();
    const receipt = useRef<Record<string, string>>({});
    const [pending, setPending] = useState<PendingReceipt>();
    const [archive, setArchive] = useState<PreparedTransferArchive>();
    const [busy, setBusy] = useState(false);
    const [done, setDone] = useState(false);
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const modeLabel = mode === "internal" ? "站内轻量包" : "完整包";
    const verifyDownload = transfer.action === "export" && mode === "internal" && !!transfer.exportId && !exported;
    const requireZip = verifyDownload || (transfer.action === "import" && !transfer.importId);
    const denied = teamId && (team.isPending ? "正在确认团队权限…" : team.isError ? "无法确认团队权限，请刷新重试。" : team.data.id !== teamId || team.data.role !== "owner" || team.data.ownerUserId !== userId ? "仅团队拥有者可导入或导出团队画布。" : "");

    useEffect(() => {
        const unsubscribe = subscribeUserSessionInvalidation(() => {
            active.current?.abort();
            setExported(undefined);
            receipt.current = {};
            setArchive(undefined);
            setPending(undefined);
            setDone(true);
        });
        return () => {
            active.current?.abort();
            unsubscribe();
        };
    }, []);

    async function run(task: (signal: AbortSignal, report: (label: string) => void) => Promise<void>) {
        if (active.current || done) return;
        const controller = new AbortController();
        active.current = controller;
        setBusy(true);
        setError("");
        setProgress("");
        try {
            const session = captureUserSession();
            if (session.userId !== userId) throw new Error("账号已切换，请刷新工作单");
            const signal = AbortSignal.any([controller.signal, session.signal]);
            await task(signal, (label) => {
                if (!signal.aborted) setProgress(label);
            });
            assertCurrentUserSession(session);
        } catch (failure) {
            if (!controller.signal.aborted) {
                setProgress("");
                setError(failure instanceof Error ? failure.message : "画布包操作未完成，请重试");
            }
        } finally {
            if (active.current === controller) {
                active.current = null;
                setBusy(false);
            }
        }
    }

    async function finish(signal: AbortSignal, request: PendingReceipt) {
        signal.throwIfAborted();
        // 操作已经提交或已发起下载。回执失败时只补交编号，绝不再次导入或发起下载。
        setPending(request);
        setArchive(undefined);
        setExported(undefined);
        setProgress(request.cancel ? "正在取消传输…" : "正在更新工作单…");
        const updated = await finishMCPWork(work.id, request.receipt, request.cancel);
        signal.throwIfAborted();
        if (updated.id !== work.id) throw new Error("工作单回执不匹配，请刷新后核对");
        if (updated.status === "completed") {
            message.success(request.cancel ? "此操作已完成，无法取消" : transfer.action === "import" ? "画布和素材已保存" : verifyDownload ? "导出回执已补交" : "画布已打包，已发起下载");
        } else if (request.cancel && updated.status === "rejected") {
            message.info("已取消传输");
        } else {
            throw new Error(updated.error || "工作单状态尚未确认，请刷新或重试");
        }
        setDone(true);
        onRefresh();
    }

    function selectFile(file: File) {
        void run(async (signal, report) => {
            setArchive(undefined);
            report("正在检查画布包…");
            const { readCanvasTransferArchive } = await import("@/services/canvas-transfer");
            const selected = await readCanvasTransferArchive(file, report, signal);
            signal.throwIfAborted();
            if (selected.manifest.mode !== mode) throw new Error(`画布包与审批模式不符，请选择${modeLabel} ZIP`);
            if (transfer.action === "export" && transfer.exportId !== selected.manifest.ticket?.exportId) throw new Error("请选择本工作单已下载的站内 ZIP");
            setArchive(selected);
            const snapshot = selected.manifest.snapshot;
            report(verifyDownload ? "包编号与工作单一致，可补交回执" : snapshot ? `已选择 ${file.name} · ${snapshot.projects.length} 张画布 · ${snapshot.files.length} 个文件` : `已选择 ${file.name}，导入时将核对领取凭证和有效期`);
        });
    }

    async function execute(signal: AbortSignal, report: (label: string) => void) {
        if (denied) throw new Error(denied);
        // 本机画稿可能要先上传图片。执行前复核审批，服务端在创建和提交时还会重新校验。
        report("正在核对审批状态…");
        const [latest, service] = await Promise.all([getMCPWork(work.id, signal), import("@/services/canvas-transfer")]);
        signal.throwIfAborted();
        const approved = readTransfer(latest);
        if (
            !approved ||
            latest.id !== work.id ||
            approved.teamId !== teamId ||
            approved.mode !== mode ||
            approved.action !== transfer.action ||
            latest.status !== "awaiting_web" ||
            latest.fingerprint !== work.fingerprint ||
            !(Date.parse(latest.expiresAt) > Date.now())
        ) {
            onRefresh();
            throw new Error("工作单已变化或过期，请核对最新状态");
        }
        if (approved.action === "export") {
            const { canvasIds, revisions, exportId } = approved;
            if (exportId && !exported) {
                receipt.current = { exportId };
                if (mode === "portable") {
                    await service.saveCanvasTransferExport({ id: exportId, mode }, "画布", report, signal, teamId);
                } else if (archive?.manifest.ticket?.exportId !== exportId) {
                    onRefresh();
                    throw new Error("此工作单已生成站内包，请选择已下载的 ZIP 补交回执");
                }
            } else {
                const result = exported ?? (await service.prepareApprovedCanvasExport(canvasIds, mode, { workId: work.id, teamId, revisions }, signal, report));
                signal.throwIfAborted();
                if (!validId(result.id) || result.mode !== mode || !result.enabled || (exportId && exportId !== result.id)) throw new Error("导出包不可用，请刷新工作单");
                setExported(result);
                receipt.current = { exportId: result.id };
                await service.saveCanvasTransferExport(result, result.title || "画布", report, signal, teamId);
            }
        } else {
            let importId = approved.importId;
            report("正在检查导入权限和可用容量…");
            if (archive) {
                if (archive.manifest.mode !== mode) throw new Error(`请选择${modeLabel} ZIP`);
                const prepared = await prepareCanvasTransferImport(archive.manifest, approved.target, `mcp-${work.id}`, signal, teamId);
                signal.throwIfAborted();
                if (!validId(prepared.id) || (importId && importId !== prepared.id)) throw new Error("导入编号不一致，请刷新工作单");
                importId = prepared.id;
            }
            if (!importId) throw new Error(`请选择${modeLabel} ZIP`);
            receipt.current = { importId };
            const saved = await service.runCanvasTransferImport(importId, archive ?? null, signal, report, approved);
            signal.throwIfAborted();
            if (saved.status !== "succeeded" || !saved.result) throw new Error(saved.error || "导入尚未完成，请重试");
            if (!teamId) {
                setPending({ receipt: receipt.current, cancel: false });
                report("导入已保存，正在同步画布…");
                try {
                    await service.applyCanvasTransferResult(saved);
                } catch {
                    signal.throwIfAborted();
                    message.warning("服务端已保存，当前页面同步失败，请刷新画布列表");
                }
            }
        }
        await finish(signal, { receipt: receipt.current, cancel: false });
    }

    function cancel() {
        active.current?.abort();
        active.current = null;
        if (transfer.action === "export" && transfer.exportId) receipt.current = { exportId: transfer.exportId };
        if (transfer.action === "import" && transfer.importId) receipt.current = { importId: transfer.importId };
        void run((signal) => finish(signal, { receipt: receipt.current, cancel: true }));
    }

    if (done) return null;
    return (
        <section className="mcp-access-stack" aria-label="画布包传输">
            <p className="mcp-access-muted">
                {teamId ? `团队「${team.data?.name || teamId}」` : "个人空间"} · {modeLabel} · {transfer.action === "export" ? `导出 ${transfer.canvasIds.length} 张画布` : transfer.target.canvasId ? "加入指定画布，保留原有内容" : "导入为新画布"}
            </p>
            {denied && <p role="status">{denied}</p>}
            {!pending && transfer.action === "export" && mode === "internal" && !verifyDownload && <p className="mcp-access-muted">下载前请留在本页。站内包的领取凭证只生成一次。</p>}
            {!pending && verifyDownload && <p className="mcp-access-muted">站内包的领取凭证只保存在原 ZIP 中。请选择已下载的 ZIP 在本机核对编号，未收到文件请取消后重新申请。</p>}
            {!pending && transfer.action === "import" && transfer.importId && mode === "portable" && <p className="mcp-access-muted">可以继续原导入。若还有素材未上传，请重新选择原 ZIP。</p>}
            {progress && (
                <p className="mcp-access-muted break-all" role="status" aria-live="polite">
                    {progress}
                </p>
            )}
            {error && (
                <p className="mcp-access-error" role="alert">
                    {error}
                </p>
            )}
            <div className="mcp-access-actions">
                {pending ? (
                    <Button type="primary" loading={busy} onClick={() => void run((signal) => finish(signal, pending))}>
                        {busy ? "更新中" : pending.cancel ? "重试取消" : "重交回执"}
                    </Button>
                ) : (
                    <>
                        <Button onClick={cancel}>取消传输</Button>
                        {(transfer.action === "import" || verifyDownload) && (
                            <>
                                <input
                                    ref={input}
                                    type="file"
                                    accept=".zip,application/zip"
                                    className="hidden"
                                    onChange={(event) => {
                                        const file = event.target.files?.[0];
                                        event.target.value = "";
                                        if (file) selectFile(file);
                                    }}
                                />
                                <Button disabled={busy || !!denied} loading={busy && !archive && requireZip} onClick={() => input.current?.click()}>
                                    {archive ? "重新选择 ZIP" : "选择本机 ZIP"}
                                </Button>
                            </>
                        )}
                        <Button type="primary" disabled={!!denied || (requireZip && !archive)} loading={busy && (!requireZip || !!archive)} onClick={() => void run(execute)}>
                            {transfer.action === "import" ? (transfer.importId ? "继续导入" : "开始导入") : verifyDownload ? "补交导出回执" : transfer.exportId ? "重新下载" : "打包并下载"}
                        </Button>
                    </>
                )}
            </div>
        </section>
    );
}
