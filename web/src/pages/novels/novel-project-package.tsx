import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Input } from "antd";
import { ArrowUpFromLine } from "lucide-react";
import { useNavigate } from "react-router";

import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
import { SUPPORTED_LOCALES } from "@/i18n/locales";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { getNovelProjectImport, importNovelProject, parseNovelProjectPackage, previewNovelProjectImport, type NovelProjectImportPreview, type NovelProjectImportResult, type NovelProjectPackage, type NovelProjectPackageCounts } from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";
import "./novel-transfer.css";

const packageCountLabels: Record<keyof NovelProjectPackageCounts, string> = {
    chapters: "章节正文",
    chapterCandidates: "正文候选",
    chapterVersions: "正文历史",
    planNodes: "规划节点",
    planCandidates: "规划候选",
    planVersions: "规划历史",
    referenceBooks: "参考作品",
    referenceChapters: "参考章节",
    referenceEntries: "拆解条目",
    referenceVersions: "拆解历史",
    storyAnalyses: "故事档案",
    storyVersions: "档案历史",
    audits: "审校报告",
};

export function NovelProjectPackageSummary({ counts, formatVersion, exportedAt }: { counts: NovelProjectPackageCounts; formatVersion: number; exportedAt: string }) {
    return (
        <section aria-label="项目包内容" className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-body">
                <span className="font-medium">格式版本 {formatVersion}</span>
                {Number.isFinite(Date.parse(exportedAt)) ? (
                    <time dateTime={exportedAt} className="text-muted-foreground">
                        导出于 {new Date(exportedAt).toLocaleString()}
                    </time>
                ) : (
                    <span className="text-muted-foreground">导出时间无效</span>
                )}
            </div>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
                {Object.entries(packageCountLabels).map(([key, label]) => (
                    <div key={key} className="flex min-w-0 justify-between gap-2 text-body">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="tabular-nums">{counts[key as keyof NovelProjectPackageCounts].toLocaleString()}</dd>
                    </div>
                ))}
            </dl>
        </section>
    );
}

type ImportReceipt = { requestId: string; packageHash: string; fileHash: string; fileName: string; name: string };
type PackageFile = { package: NovelProjectPackage; fileHash: string; fileName: string };
type Operation = { controller: AbortController };
const pendingReceiptKey = "novel-project-import-pending";
const noWriteReasons = new Set(["novel_import_invalid_package", "novel_import_too_large", "novel_import_package_changed", "invalid_argument"]);

function readReceipt(raw: string | null): ImportReceipt | null {
    if (!raw) return null;
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        throw new Error("无法读取本机待核对的导入记录，请重试。");
    }
    const receipt = value as ImportReceipt | null;
    if (
        !receipt ||
        typeof receipt.requestId !== "string" ||
        !receipt.requestId ||
        !/^[a-f0-9]{64}$/i.test(receipt.packageHash) ||
        !/^[a-f0-9]{64}$/i.test(receipt.fileHash) ||
        typeof receipt.fileName !== "string" ||
        typeof receipt.name !== "string" ||
        !receipt.name.trim()
    )
        throw new Error("本机待核对的导入记录不完整，请先检查记录，避免重复创建。");
    return receipt;
}

export function NovelProjectPackageImport({ open, onClose }: { open: boolean; onClose: () => void }) {
    const userId = useUserStore((state) => state.user?.id);
    return open && userId ? <PackageImportSession key={userId} userId={userId} onClose={onClose} /> : null;
}

function PackageImportSession({ userId, onClose }: { userId: string; onClose: () => void }) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const storage = useMemo(() => localForageStorageForScope(userId), [userId]);
    const [file, setFile] = useState<PackageFile | null>(null);
    const [name, setName] = useState("");
    const [preview, setPreview] = useState<NovelProjectImportPreview | null>(null);
    const [receipt, setReceipt] = useState<ImportReceipt | null>(null);
    const [result, setResult] = useState<NovelProjectImportResult | null>(null);
    const [terminalDeleted, setTerminalDeleted] = useState(false);
    const [storageReady, setStorageReady] = useState(false);
    const [stage, setStage] = useState<"loading" | "reading" | "previewing" | "creating" | "checking" | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const errorRef = useRef<HTMLDivElement>(null);
    const operation = useRef<Operation | null>(null);
    const mounted = useRef(true);
    const busy = stage !== null;
    const nameValid = Boolean(name.trim()) && Array.from(name.trim()).length <= 160;
    const active = (request: Operation) => mounted.current && operation.current === request && useUserStore.getState().user?.id === userId;
    const begin = (nextStage: NonNullable<typeof stage>) => {
        if (operation.current || !mounted.current || useUserStore.getState().user?.id !== userId) return null;
        const request = { controller: new AbortController() };
        operation.current = request;
        setStage(nextStage);
        setError(null);
        setNotice(null);
        return request;
    };
    const finish = (request: Operation) => {
        if (operation.current !== request) return;
        operation.current = null;
        if (mounted.current && useUserStore.getState().user?.id === userId) setStage(null);
    };
    const clearReceipt = async (requestId: string) => {
        const current = readReceipt(await storage.getItem(pendingReceiptKey));
        if (current?.requestId === requestId) await storage.removeItem(pendingReceiptKey);
    };
    const acceptResult = async (created: NovelProjectImportResult, request: Operation) => {
        if (!active(request)) return;
        setResult(created);
        setNotice(null);
        void queryClient.invalidateQueries({ queryKey: ["novels", userId] });
        try {
            await clearReceipt(created.requestId);
            if (active(request)) setReceipt(null);
        } catch {
            if (active(request)) setError("新作品已创建，本机导入记录暂未清理。再次打开时可核对结果。");
        }
    };
    const checkReceipt = async (pending: ImportReceipt, request: Operation) => {
        try {
            const created = await getNovelProjectImport(pending.requestId, request.controller.signal);
            await acceptResult(created, request);
        } catch (cause) {
            if (!active(request) || request.controller.signal.aborted) return;
            if (cause instanceof ApiError && cause.status === 410 && cause.reason === "novel_import_project_deleted") {
                setTerminalDeleted(true);
                setNotice("这次导入创建的作品已被删除，原请求不会重新创建作品。需要再次导入时，请开始新的导入。");
            } else if (cause instanceof ApiError && cause.status === 404 && cause.reason === "novel_import_not_found") setNotice("暂未查到已完成的导入。可稍后核对，或选择原文件重试同一请求。");
            else setError(cause instanceof Error ? cause.message : "暂时无法核对导入结果，请稍后重试。");
        }
    };
    const restoreReceipt = async () => {
        const request = begin("loading");
        if (!request) return;
        setStorageReady(false);
        try {
            const pending = readReceipt(await storage.getItem(pendingReceiptKey));
            if (!active(request)) return;
            setReceipt(pending);
            setStorageReady(true);
            if (pending) {
                setName(pending.name);
                setStage("checking");
                await checkReceipt(pending, request);
            }
        } catch (cause) {
            if (active(request)) setError(cause instanceof Error ? cause.message : "无法读取本机导入记录，请重试。");
        } finally {
            finish(request);
        }
    };

    useEffect(() => {
        mounted.current = true;
        void restoreReceipt();
        return () => {
            mounted.current = false;
            operation.current?.controller.abort();
            operation.current = null;
        };
    }, [userId]);
    useEffect(() => {
        if (error) errorRef.current?.focus();
    }, [error]);
    useEffect(() => {
        if (stage !== "creating") return;
        const beforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", beforeUnload);
        return () => window.removeEventListener("beforeunload", beforeUnload);
    }, [stage]);

    const close = () => {
        if (stage === "creating") return;
        operation.current?.controller.abort();
        operation.current = null;
        onClose();
    };
    const readFile = async (selected: File) => {
        if (!storageReady || result || terminalDeleted) return;
        const request = begin("reading");
        if (!request) return;
        setFile(null);
        setPreview(null);
        try {
            if (!/\.json$/i.test(selected.name)) throw new Error("请选择 JSON 项目包文件。");
            if (selected.size > 64 * 1024 * 1024) throw new Error("项目包不能超过 64 MiB。");
            const buffer = await selected.arrayBuffer();
            if (!active(request)) return;
            const fileHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)), (byte) => byte.toString(16).padStart(2, "0")).join("");
            if (!active(request)) return;
            if (receipt && receipt.fileHash !== fileHash) throw new Error("这个文件与待核对的导入不一致，请选择原项目包文件。");
            const projectPackage = parseNovelProjectPackage(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
            setFile({ package: projectPackage, fileName: selected.name, fileHash });
            setName(receipt?.name ?? `${Array.from(projectPackage.project.name).slice(0, 156).join("")}（导入）`);
        } catch (cause) {
            if (active(request)) setError(cause instanceof Error ? cause.message : "读取项目包失败，请重新选择。");
        } finally {
            finish(request);
        }
    };
    const validate = async () => {
        if (!file || !nameValid || result || terminalDeleted) return;
        const request = begin("previewing");
        if (!request) return;
        setPreview(null);
        try {
            const checked = await previewNovelProjectImport(file.package, request.controller.signal);
            if (!active(request)) return;
            if (receipt && checked.packageHash !== receipt.packageHash) throw new Error("项目包与原导入请求不一致，请重新选择原文件。");
            setPreview(checked);
        } catch (cause) {
            if (active(request) && !request.controller.signal.aborted) setError(cause instanceof Error ? cause.message : "校验项目包失败，请重试。");
        } finally {
            finish(request);
        }
    };
    const check = async () => {
        if (!receipt || result || terminalDeleted) return;
        const request = begin("checking");
        if (!request) return;
        try {
            await checkReceipt(receipt, request);
        } finally {
            finish(request);
        }
    };
    const submit = async () => {
        if (!file || !preview?.canImport || !nameValid || !storageReady || result || terminalDeleted) return;
        const request = begin("creating");
        if (!request) return;
        const pending: ImportReceipt = receipt ?? { requestId: crypto.randomUUID(), packageHash: preview.packageHash, fileHash: file.fileHash, fileName: file.fileName, name: name.trim() };
        let dispatched = false;
        try {
            const existing = readReceipt(await storage.getItem(pendingReceiptKey));
            if (!active(request)) return;
            if (existing && (existing.requestId !== pending.requestId || existing.packageHash !== pending.packageHash || existing.fileHash !== pending.fileHash || existing.name !== pending.name)) {
                setReceipt(existing);
                setName(existing.name);
                setFile(null);
                setPreview(null);
                throw new Error("还有一笔导入结果待核对，请先核对该请求。");
            }
            const encoded = JSON.stringify(pending);
            await storage.setItem(pendingReceiptKey, encoded);
            if (!active(request)) return;
            if ((await storage.getItem(pendingReceiptKey)) !== encoded) throw new Error("无法保存本机导入记录，本次尚未提交，请重试。");
            if (!active(request)) return;
            setReceipt(pending);
            dispatched = true;
            const created = await importNovelProject({ package: file.package, name: pending.name, requestId: pending.requestId, packageHash: pending.packageHash }, request.controller.signal);
            await acceptResult(created, request);
        } catch (cause) {
            if (!active(request) || request.controller.signal.aborted) return;
            if (dispatched && cause instanceof ApiError && cause.status === 410 && cause.reason === "novel_import_project_deleted") {
                setTerminalDeleted(true);
                setNotice("这次导入创建的作品已被删除，原请求不会重新创建作品。需要再次导入时，请开始新的导入。");
            } else if (dispatched && cause instanceof ApiError && cause.reason && noWriteReasons.has(cause.reason)) {
                try {
                    await clearReceipt(pending.requestId);
                    if (!active(request)) return;
                    setReceipt(null);
                    setPreview(null);
                } catch {
                    setNotice("本机记录尚未清理，请先核对结果后再操作。");
                }
            } else if (dispatched) setNotice("导入结果尚未确认。请核对结果，或重试同一请求，避免重复创建。");
            if (active(request)) setError(cause instanceof Error ? cause.message : "导入未完成，请核对结果。");
        } finally {
            finish(request);
        }
    };
    const startFresh = async () => {
        if (!terminalDeleted || !receipt) return;
        const request = begin("loading");
        if (!request) return;
        try {
            await clearReceipt(receipt.requestId);
            if (!active(request)) return;
            setReceipt(null);
            setFile(null);
            setPreview(null);
            setName("");
            setTerminalDeleted(false);
        } catch (cause) {
            if (active(request)) setError(cause instanceof Error ? cause.message : "无法清理本机导入记录，请重试。");
        } finally {
            finish(request);
        }
    };
    const status = { loading: "正在读取本机导入记录…", reading: "正在读取项目包…", previewing: "正在校验项目包…", creating: "正在创建新作品…", checking: "正在核对导入结果…" };

    return (
        <AppModal className="novel-transfer-modal" title="导入项目包" open onCancel={close} closable={stage !== "creating"} mask={{ closable: stage !== "creating" }} keyboard={stage !== "creating"} width={720} footer={null}>
            <div className="flex min-w-0 flex-col gap-4">
                {error ? (
                    <div ref={errorRef} tabIndex={-1}>
                        <Callout tone="error" role="alert">
                            {error}
                        </Callout>
                    </div>
                ) : null}
                {notice ? (
                    <Callout tone="warning" role="status">
                        {notice}
                    </Callout>
                ) : null}
                {result ? (
                    <>
                        <p role="status" className="text-body">
                            已创建《{result.projectName}》。当前作品和编辑内容保持不变。
                        </p>
                        <div className="flex flex-wrap justify-end gap-2">
                            <Button onClick={close}>关闭</Button>
                            <Button
                                type="primary"
                                disabled={busy}
                                onClick={() => {
                                    if (useUserStore.getState().user?.id !== userId) return;
                                    onClose();
                                    navigate(`/novels/${encodeURIComponent(result.projectId)}`);
                                }}
                            >
                                打开新作品
                            </Button>
                        </div>
                    </>
                ) : (
                    <>
                        <p className="text-body text-muted-foreground">先校验项目包，再创建独立的新作品。原作品不会被覆盖，导入不会启动生成任务。</p>
                        {receipt && !terminalDeleted ? (
                            <Callout tone="info">
                                待核对导入：《{receipt.name}》。重新选择文件时须使用 {receipt.fileName} 的原文件。
                            </Callout>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-3">
                            <Button icon={<ArrowUpFromLine className="size-4" />} disabled={busy || !storageReady || terminalDeleted} onClick={() => inputRef.current?.click()}>
                                {receipt ? "选择原项目包" : "选择 JSON 文件"}
                            </Button>
                            <span className="min-w-0 break-all text-body text-muted-foreground">{file?.fileName}</span>
                            <input
                                ref={inputRef}
                                type="file"
                                accept=".json,application/json"
                                hidden
                                aria-label="选择小说项目包"
                                onChange={(event) => {
                                    const selected = event.target.files?.[0];
                                    event.target.value = "";
                                    if (selected) void readFile(selected);
                                }}
                            />
                        </div>
                        {file || receipt ? (
                            <label className="flex flex-col gap-2 text-body">
                                新作品名称
                                <Input
                                    aria-label="新作品名称"
                                    value={name}
                                    maxLength={160}
                                    disabled={busy || Boolean(receipt)}
                                    onChange={(event) => {
                                        setName(event.target.value);
                                        setPreview(null);
                                        setError(null);
                                    }}
                                />
                            </label>
                        ) : null}
                        {preview ? (
                            <>
                                <p className="text-body">
                                    来源：《{preview.projectName}》 · 语言：{SUPPORTED_LOCALES.find((locale) => locale.code === preview.language)?.label ?? preview.language}
                                </p>
                                <NovelProjectPackageSummary counts={preview.counts} formatVersion={preview.formatVersion} exportedAt={preview.exportedAt} />
                                {preview.issues.length ? (
                                    <Callout tone="error" role="alert">
                                        <p>项目包未通过校验：</p>
                                        <ul className="list-disc space-y-1 pl-5">
                                            {preview.issues.map((item, index) => (
                                                <li key={`${item.code}:${item.path}:${index}`}>{item.message}</li>
                                            ))}
                                        </ul>
                                    </Callout>
                                ) : null}
                                {preview.warnings.length ? (
                                    <Callout tone="warning">
                                        <ul className="list-disc space-y-1 pl-5">
                                            {preview.warnings.map((item, index) => (
                                                <li key={`${item.code}:${item.path}:${index}`}>{item.message}</li>
                                            ))}
                                        </ul>
                                    </Callout>
                                ) : null}
                            </>
                        ) : null}
                        {stage ? (
                            <p role="status" className="text-body">
                                {status[stage]}
                            </p>
                        ) : null}
                        <div className="flex flex-wrap justify-end gap-2">
                            <Button disabled={stage === "creating"} onClick={close}>
                                {busy ? "关闭" : "取消"}
                            </Button>
                            {!storageReady ? (
                                <Button loading={busy} onClick={() => void restoreReceipt()}>
                                    重试读取记录
                                </Button>
                            ) : null}
                            {receipt && !terminalDeleted ? (
                                <Button disabled={busy} onClick={() => void check()}>
                                    核对结果
                                </Button>
                            ) : null}
                            {terminalDeleted ? (
                                <Button type="primary" disabled={busy} onClick={() => void startFresh()}>
                                    开始新的导入
                                </Button>
                            ) : (
                                storageReady &&
                                (!preview?.canImport ? (
                                    <Button type="primary" disabled={!file || !nameValid || busy} loading={stage === "previewing"} onClick={() => void validate()}>
                                        校验项目包
                                    </Button>
                                ) : (
                                    <Button type="primary" disabled={busy} loading={stage === "creating"} onClick={() => void submit()}>
                                        {receipt ? "重试导入" : "创建新作品"}
                                    </Button>
                                ))
                            )}
                        </div>
                    </>
                )}
            </div>
        </AppModal>
    );
}
