import { useEffect, useRef, useState } from "react";
import { App, Button, Checkbox, Dropdown, Input, Radio, Select } from "antd";
import { ArrowDownToLine, ArrowUpFromLine, FileText, Package } from "lucide-react";
import { saveAs } from "file-saver";

import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
import { decodeNovelText, splitTextIntoChapters } from "@/lib/canvas/canvas-document";
import { createNovelChapter, getNovelProject, getNovelProjectPackage, type NovelChapter, type NovelProjectPackageCounts } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";
import { NovelProjectPackageImport, NovelProjectPackageSummary } from "./novel-project-package";
import "./novel-transfer.css";

type ImportChapter = { title: string; content: string; selected: boolean; imported: boolean };
type TransferMode = "import" | "export" | "package";
type PreparedPackage = { scope: string; sequence: number; json: string; projectName: string; exportedAt: string; formatVersion: number; counts: NovelProjectPackageCounts };

type NovelTransferProps = {
    projectId: string;
    projectName: string;
    chapters: NovelChapter[];
    currentChapterId?: string;
    beforeExport?: () => Promise<void>;
    onImported: (chapters: NovelChapter[]) => void;
    initialImport?: boolean;
    onImportOpened?: () => void;
    disabled?: boolean;
};

export function NovelTransfer({ projectId, projectName, chapters, currentChapterId, beforeExport, onImported, initialImport = false, onImportOpened, disabled }: NovelTransferProps) {
    const { message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const [mode, setMode] = useState<TransferMode | null>(null);
    const [packageImportOpen, setPackageImportOpen] = useState(false);
    const [entries, setEntries] = useState<ImportChapter[]>([]);
    const [previewIndex, setPreviewIndex] = useState(0);
    const [fileName, setFileName] = useState("");
    const [exportIds, setExportIds] = useState<string[]>([]);
    const [format, setFormat] = useState<"txt" | "md">("txt");
    const [saveFirst, setSaveFirst] = useState(true);
    const [busy, setBusy] = useState(false);
    const [uncertain, setUncertain] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [progress, setProgress] = useState("");
    const [packageStage, setPackageStage] = useState<"saving" | "reading" | null>(null);
    const [preparedPackage, setPreparedPackage] = useState<PreparedPackage | null>(null);
    const packageRequest = useRef<AbortController | null>(null);
    const pending = useRef(false);
    const importResult = useRef<NovelChapter[] | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const generation = useRef(0);
    const mounted = useRef(true);
    const scope = JSON.stringify([userId, projectId]);
    const scopeRef = useRef(scope);
    scopeRef.current = scope;
    const selectedEntries = entries.filter((entry) => entry.selected && !entry.imported);
    const preview = entries[previewIndex];
    const prepared = preparedPackage?.scope === scope && preparedPackage.sequence === generation.current ? preparedPackage : null;
    const canClose = !busy || (mode === "package" && packageStage === "reading");

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            generation.current += 1;
            packageRequest.current?.abort();
            packageRequest.current = null;
        };
    }, []);
    useEffect(() => {
        generation.current += 1;
        packageRequest.current?.abort();
        packageRequest.current = null;
        pending.current = false;
        setMode(null);
        setPackageImportOpen(false);
        setEntries([]);
        setExportIds([]);
        setBusy(false);
        setPackageStage(null);
        setPreparedPackage(null);
        importResult.current = null;
    }, [userId, projectId]);
    useEffect(() => {
        if (!initialImport || !userId || disabled || pending.current) return;
        generation.current += 1;
        setMode("import");
        setEntries([]);
        setFileName("");
        setError(null);
        setProgress("");
        setUncertain(false);
        importResult.current = null;
        onImportOpened?.();
    }, [initialImport, userId, projectId, disabled, onImportOpened]);

    const currentSession = (sequence: number) => mounted.current && sequence === generation.current && scopeRef.current === scope && Boolean(userId) && useUserStore.getState().user?.id === userId;
    const close = () => {
        if (pending.current && !(mode === "package" && packageStage === "reading")) return;
        generation.current += 1;
        packageRequest.current?.abort();
        packageRequest.current = null;
        pending.current = false;
        setBusy(false);
        setPackageStage(null);
        setPreparedPackage(null);
        setMode(null);
        setError(null);
        const imported = importResult.current;
        importResult.current = null;
        if (imported) onImported(imported);
    };
    const open = (nextMode: TransferMode) => {
        if (disabled || pending.current) return;
        generation.current += 1;
        setError(null);
        setProgress("");
        setUncertain(false);
        setEntries([]);
        setFileName("");
        importResult.current = null;
        setExportIds(currentChapterId ? [currentChapterId] : chapters.map((chapter) => chapter.id));
        setPreparedPackage(null);
        setPackageStage(null);
        setSaveFirst(nextMode !== "package");
        setMode(nextMode);
    };
    const readFile = async (file: File) => {
        if (pending.current) return;
        const sequence = ++generation.current;
        pending.current = true;
        setBusy(true);
        setError(null);
        setEntries([]);
        setFileName(file.name);
        try {
            if (!/\.(txt|md|markdown)$/i.test(file.name)) throw new Error("请选择 TXT 或 Markdown 文件。");
            if (file.size > 10 * 1024 * 1024) throw new Error("文件不能超过 10 MB，请分批导入。");
            const content = decodeNovelText(await file.arrayBuffer());
            if (!content.trim()) throw new Error("文件没有正文，请选择其他文件。");
            const parsed = splitTextIntoChapters(content).map((chapter) => ({ title: chapter.title, content: chapter.plainText, selected: Boolean(chapter.plainText.trim()), imported: false }));
            if (parsed.length > 200) throw new Error("识别到超过 200 章，请拆分文件后导入。");
            if (parsed.some((chapter) => Array.from(chapter.content).length > 200000)) throw new Error("有章节超过 20 万字，请拆分后再导入。");
            if (currentSession(sequence)) {
                setEntries(parsed);
                setPreviewIndex(0);
                setUncertain(false);
            }
        } catch (cause) {
            if (currentSession(sequence)) setError(cause instanceof Error ? cause.message : "读取文件失败。");
        } finally {
            if (currentSession(sequence)) {
                pending.current = false;
                setBusy(false);
            }
        }
    };
    const importSelected = async () => {
        if (pending.current || !selectedEntries.length || uncertain || !userId) return;
        const sequence = generation.current;
        const created: NovelChapter[] = [];
        pending.current = true;
        setBusy(true);
        setError(null);
        try {
            const latest = await getNovelProject(projectId);
            if (!currentSession(sequence)) return;
            if (latest.chapters.length + selectedEntries.length > 200) throw new Error(`最多可再导入 ${Math.max(0, 200 - latest.chapters.length)} 章，请减少选择。`);
            for (let index = 0; index < entries.length; index += 1) {
                const entry = entries[index];
                if (!entry.selected || entry.imported) continue;
                if (!currentSession(sequence)) return;
                setProgress(`正在导入 ${created.length + 1} / ${selectedEntries.length}`);
                let chapter: NovelChapter;
                try {
                    chapter = await createNovelChapter(projectId, { title: entry.title, content: entry.content });
                } catch (cause) {
                    // A lost response can still mean a saved chapter. Do not resubmit this batch.
                    if (currentSession(sequence)) setUncertain(true);
                    throw new Error(`已确认导入 ${created.length} 章，导入已暂停。${cause instanceof Error ? cause.message : "请求失败。"} 请核对章节目录后，再选择尚未导入的内容。`);
                }
                created.push(chapter);
                if (currentSession(sequence)) setEntries((current) => current.map((item, position) => (position === index ? { ...item, selected: false, imported: true } : item)));
            }
            if (currentSession(sequence)) {
                setProgress(`已导入 ${created.length} 章`);
                message.success(`已导入 ${created.length} 章`);
            }
        } catch (cause) {
            if (currentSession(sequence)) setError(cause instanceof Error ? cause.message : "导入失败，请核对章节目录。");
        } finally {
            if (currentSession(sequence)) {
                pending.current = false;
                setBusy(false);
                importResult.current = [...(importResult.current ?? []), ...created];
            }
        }
    };
    const exportSelected = async () => {
        if (pending.current || !exportIds.length || !userId) return;
        const sequence = generation.current;
        pending.current = true;
        setBusy(true);
        setError(null);
        try {
            if (saveFirst && beforeExport) await beforeExport();
            if (!currentSession(sequence)) return;
            const latest = await getNovelProject(projectId);
            if (!currentSession(sequence)) return;
            const selected = latest.chapters.filter((chapter) => exportIds.includes(chapter.id)).sort((left, right) => left.number - right.number);
            if (selected.length !== exportIds.length) throw new Error("部分章节已不存在，请关闭弹窗并重新选择导出章节。");
            const text = selected
                .map((chapter) => {
                    const title = chapter.title.trim();
                    // Keep exports recognizable by the same chapter parser used for imports.
                    const recognized = title && splitTextIntoChapters(`${title}\n正文`)[0]?.title === title;
                    const heading = recognized ? title : `第 ${chapter.number} 章${title ? ` ${title}` : ""}`;
                    return `${format === "md" ? "## " : ""}${heading}\n\n${chapter.content}`;
                })
                .join("\n\n");
            const title = projectName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 100) || "小说";
            saveAs(new Blob(["\uFEFF", text], { type: format === "md" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8" }), `${title}.${format}`);
            setMode(null);
            message.success(`已导出 ${selected.length} 章的已保存正文`);
        } catch (cause) {
            if (currentSession(sequence)) setError(cause instanceof Error ? cause.message : "导出失败，请重试。");
        } finally {
            if (currentSession(sequence)) {
                pending.current = false;
                setBusy(false);
            }
        }
    };
    const preparePackage = async () => {
        if (pending.current || !userId) return;
        const sequence = generation.current;
        const controller = new AbortController();
        packageRequest.current = controller;
        pending.current = true;
        setBusy(true);
        setError(null);
        setPreparedPackage(null);
        setPackageStage(saveFirst && beforeExport ? "saving" : "reading");
        try {
            if (saveFirst && beforeExport) await beforeExport();
            if (!currentSession(sequence) || controller.signal.aborted) return;
            setPackageStage("reading");
            const result = await getNovelProjectPackage(projectId, controller.signal);
            if (!currentSession(sequence) || controller.signal.aborted) return;
            setPreparedPackage({ scope, sequence, json: JSON.stringify(result), projectName: result.project.name, exportedAt: result.exportedAt, formatVersion: result.formatVersion, counts: result.counts });
        } catch (cause) {
            if (currentSession(sequence) && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : "准备项目包失败，请重试。");
        } finally {
            if (packageRequest.current === controller) {
                packageRequest.current = null;
                pending.current = false;
                if (currentSession(sequence)) {
                    setBusy(false);
                    setPackageStage(null);
                }
            }
        }
    };
    const downloadPackage = () => {
        if (pending.current || !prepared || !currentSession(prepared.sequence)) return;
        try {
            const title = prepared.projectName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 100) || "小说";
            const date = new Date(prepared.exportedAt).toISOString().replace(/[:.]/g, "-");
            saveAs(new Blob([prepared.json], { type: "application/json;charset=utf-8" }), `${title}-项目包-${date}.json`);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "下载项目包失败，请重试。");
        }
    };

    return (
        <>
            <Dropdown
                trigger={["click"]}
                disabled={disabled || busy}
                menu={{
                    items: [
                        { key: "import", label: "导入章节", icon: <ArrowUpFromLine className="size-4" /> },
                        { key: "export", label: "导出正文", icon: <ArrowDownToLine className="size-4" />, disabled: chapters.length === 0 },
                        { key: "package", label: "导出项目包（JSON）", icon: <Package className="size-4" /> },
                        { key: "package-import", label: "导入项目包", icon: <ArrowUpFromLine className="size-4" /> },
                    ],
                    onClick: ({ key }) => (key === "package-import" ? setPackageImportOpen(true) : open(key as TransferMode)),
                }}
            >
                <Button className="novel-transfer-trigger" icon={<FileText className="size-4" />}>
                    文件
                </Button>
            </Dropdown>
            <NovelProjectPackageImport open={packageImportOpen} onClose={() => setPackageImportOpen(false)} />
            <AppModal
                className="novel-transfer-modal"
                title={mode === "import" ? "导入章节" : mode === "package" ? "导出项目包" : "导出正文"}
                open={mode !== null}
                onCancel={close}
                closable={canClose}
                mask={{ closable: canClose }}
                keyboard={canClose}
                width={720}
                footer={null}
            >
                <div className="flex min-w-0 flex-col gap-4">
                    {error ? (
                        <Callout tone="error" role="alert">
                            {error}
                        </Callout>
                    ) : null}
                    {mode === "import" ? (
                        <>
                            <div className="flex flex-wrap items-center gap-3">
                                <Button icon={<ArrowUpFromLine className="size-4" />} onClick={() => inputRef.current?.click()} disabled={busy || uncertain}>
                                    选择 TXT / Markdown
                                </Button>
                                <span className="min-w-0 break-all text-body text-muted-foreground">{fileName}</span>
                                <input
                                    ref={inputRef}
                                    type="file"
                                    accept=".txt,.md,.markdown"
                                    className="hidden"
                                    aria-label="选择小说文件"
                                    onChange={(event) => {
                                        const file = event.target.files?.[0];
                                        event.target.value = "";
                                        if (file) void readFile(file);
                                    }}
                                />
                            </div>
                            {entries.length ? (
                                <>
                                    <p className="text-body text-muted-foreground">已识别 {entries.length} 章。选中的章节将追加到目录，空章默认不选中。</p>
                                    <Checkbox
                                        disabled={busy || uncertain}
                                        checked={entries.every((entry) => entry.imported || entry.selected)}
                                        indeterminate={selectedEntries.length > 0 && entries.some((entry) => !entry.imported && !entry.selected)}
                                        onChange={(event) => setEntries((current) => current.map((entry) => ({ ...entry, selected: !entry.imported && event.target.checked })))}
                                    >
                                        选择全部
                                    </Checkbox>
                                    <div className="grid max-h-52 gap-2 overflow-y-auto">
                                        {entries.map((entry, index) => (
                                            <Checkbox
                                                key={index}
                                                disabled={busy || uncertain || entry.imported}
                                                checked={entry.selected || entry.imported}
                                                onChange={(event) => setEntries((current) => current.map((item, position) => (position === index ? { ...item, selected: event.target.checked } : item)))}
                                            >
                                                <span className="break-all">
                                                    {entry.title} · {Array.from(entry.content).length.toLocaleString()} 字{entry.imported ? " · 已导入" : ""}
                                                </span>
                                            </Checkbox>
                                        ))}
                                    </div>
                                    <label className="flex flex-col gap-2 text-body">
                                        预览章节
                                        <Select value={previewIndex} onChange={setPreviewIndex} options={entries.map((entry, index) => ({ value: index, label: entry.title }))} />
                                    </label>
                                    <Input.TextArea aria-label="导入章节预览" value={preview?.content ?? ""} readOnly rows={7} />
                                </>
                            ) : (
                                <p className="text-body text-muted-foreground">支持按中文或英文的章节标题拆分。先预览，再选择需要导入的章节。</p>
                            )}
                            {progress ? (
                                <p role="status" className="text-body">
                                    {progress}
                                </p>
                            ) : null}
                            <div className="flex flex-wrap justify-end gap-2">
                                <Button disabled={busy} onClick={close}>
                                    {uncertain ? "返回核对目录" : "关闭"}
                                </Button>
                                <Button type="primary" disabled={!selectedEntries.length || uncertain} loading={busy} onClick={() => void importSelected()}>
                                    导入所选章节
                                </Button>
                            </div>
                        </>
                    ) : mode === "package" ? (
                        <>
                            <p className="text-body text-muted-foreground">导出本项目已保存的作品设置、正文、候选与历史、大纲与设定、拆书参考、故事账本和审校报告。</p>
                            <Radio.Group
                                className="flex flex-col gap-2"
                                aria-label="项目包保存方式"
                                value={saveFirst}
                                disabled={busy}
                                onChange={(event) => {
                                    setSaveFirst(event.target.value);
                                    setPreparedPackage(null);
                                    setError(null);
                                }}
                                options={[{ label: "仅导出服务端已保存资料", value: false }, ...(beforeExport ? [{ label: "保存当前修改后准备", value: true }] : [])]}
                            />
                            {saveFirst && beforeExport ? <p className="text-body text-muted-foreground">先保存当前章节的正文与候选修改，再准备项目包。</p> : null}
                            <p className="text-body text-muted-foreground">项目包不包含运行中的任务、账号凭据、本地片段库和已安装技能。导入项目包会创建新作品，不会恢复运行中的任务。</p>
                            {prepared ? (
                                <>
                                    <NovelProjectPackageSummary counts={prepared.counts} formatVersion={prepared.formatVersion} exportedAt={prepared.exportedAt} />
                                    <p role="status" className="text-body text-muted-foreground">
                                        下载将使用这次准备的资料；如需纳入之后的修改，请重新准备。
                                    </p>
                                </>
                            ) : null}
                            {busy ? (
                                <p role="status" className="text-body">
                                    {packageStage === "saving" ? "正在保存当前章节的正文与候选修改…" : "正在读取已保存资料…"}
                                </p>
                            ) : null}
                            <div className="flex flex-wrap justify-end gap-2">
                                <Button disabled={!canClose} onClick={close}>
                                    {packageStage === "reading" ? "取消准备" : "关闭"}
                                </Button>
                                {prepared ? (
                                    <>
                                        <Button onClick={() => void preparePackage()}>重新准备</Button>
                                        <Button type="primary" icon={<ArrowDownToLine className="size-4" />} onClick={downloadPackage}>
                                            下载项目包
                                        </Button>
                                    </>
                                ) : (
                                    <Button type="primary" loading={busy} onClick={() => void preparePackage()}>
                                        准备项目包
                                    </Button>
                                )}
                            </div>
                        </>
                    ) : (
                        <>
                            <label className="flex flex-col gap-2 text-body">
                                导出章节
                                <Select
                                    mode="multiple"
                                    aria-label="导出章节"
                                    value={exportIds}
                                    disabled={busy}
                                    onChange={setExportIds}
                                    options={chapters.map((chapter) => ({ value: chapter.id, label: `第 ${chapter.number} 章 · ${chapter.title || "未命名"}` }))}
                                />
                            </label>
                            <Button className="self-start" disabled={busy} onClick={() => setExportIds(chapters.map((chapter) => chapter.id))}>
                                选择全书
                            </Button>
                            <Radio.Group
                                aria-label="导出格式"
                                value={format}
                                disabled={busy}
                                onChange={(event) => setFormat(event.target.value)}
                                options={[
                                    { label: "TXT", value: "txt" },
                                    { label: "Markdown", value: "md" },
                                ]}
                            />
                            {beforeExport ? (
                                <Radio.Group
                                    className="flex flex-col gap-2"
                                    aria-label="导出保存方式"
                                    value={saveFirst}
                                    disabled={busy}
                                    onChange={(event) => setSaveFirst(event.target.value)}
                                    options={[
                                        { label: "保存当前修改后导出", value: true },
                                        { label: "仅导出服务端已保存的正文", value: false },
                                    ]}
                                />
                            ) : null}
                            <p className="text-body text-muted-foreground">导出所选章节的已保存版本，不包含未采用的 AI 候选稿。</p>
                            <div className="flex justify-end gap-2">
                                <Button disabled={busy} onClick={close}>
                                    取消
                                </Button>
                                <Button type="primary" icon={<ArrowDownToLine className="size-4" />} loading={busy} disabled={!exportIds.length} onClick={() => void exportSelected()}>
                                    导出正文
                                </Button>
                            </div>
                        </>
                    )}
                </div>
            </AppModal>
        </>
    );
}
