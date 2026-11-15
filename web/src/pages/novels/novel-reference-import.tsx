import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, Select } from "antd";
import { ArrowUpFromLine } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
import { decodeNovelText, splitTextIntoChapters } from "@/lib/canvas/canvas-document";
import { ApiError } from "@/services/api/request";

type Chapter = { number: number; title: string; content: string; selected: boolean };
type ImportInput = { requestId: string; title: string; fileName: string; chapters: { number: number; title: string; content: string }[] };
type Props = { open: boolean; onClose: () => void; onImport: (input: ImportInput) => Promise<void> };

export function NovelReferenceImport({ open, onClose, onImport }: Props) {
    const [title, setTitle] = useState("");
    const [fileName, setFileName] = useState("");
    const [chapters, setChapters] = useState<Chapter[]>([]);
    const [previewIndex, setPreviewIndex] = useState(0);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [submission, setSubmission] = useState<ImportInput | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const sequence = useRef(0);
    const pending = useRef(false);
    const selected = chapters.filter((chapter) => chapter.selected);
    const preview = chapters[previewIndex];

    useEffect(() => {
        sequence.current++;
        if (open) {
            setTitle("");
            setFileName("");
            setChapters([]);
            setError(null);
            setSubmission(null);
        }
        return () => {
            sequence.current++;
        };
    }, [open]);

    const readFile = async (file: File) => {
        if (pending.current) return;
        const generation = ++sequence.current;
        pending.current = true;
        setBusy(true);
        setError(null);
        setChapters([]);
        try {
            if (!/\.(txt|md|markdown)$/i.test(file.name)) throw new Error("请选择 TXT 或 Markdown 文件。");
            if (file.size > 10 * 1024 * 1024) throw new Error("文件不能超过 10 MB，请拆分后导入。");
            const text = decodeNovelText(await file.arrayBuffer());
            if (!text.trim()) throw new Error("文件中没有正文。");
            const parsed = splitTextIntoChapters(text).map((chapter, index) => ({ number: index + 1, title: chapter.title, content: chapter.plainText, selected: Boolean(chapter.plainText.trim()) }));
            if (parsed.length > 1000) throw new Error("识别到超过 1000 章，请拆分文件后导入。");
            if (new TextEncoder().encode(parsed.map((chapter) => chapter.content).join("")).byteLength > 10 * 1024 * 1024) throw new Error("解码后的正文超过 10 MiB，请拆分后导入。");
            if (parsed.some((chapter) => Array.from(chapter.content).length > 200000)) throw new Error("有章节超过 20 万字，请拆分该章节后导入。");
            if (sequence.current !== generation) return;
            setTitle(file.name.replace(/\.(txt|md|markdown)$/i, ""));
            setFileName(file.name);
            setPreviewIndex(0);
            setChapters(parsed);
        } catch (cause) {
            if (sequence.current === generation) setError(cause instanceof Error ? cause.message : "读取文件失败。");
        } finally {
            pending.current = false;
            if (sequence.current === generation) setBusy(false);
        }
    };

    const submit = async () => {
        if (pending.current || (!submission && (!selected.length || !title.trim()))) return;
        const generation = sequence.current;
        pending.current = true;
        setBusy(true);
        setError(null);
        const input = submission ?? { requestId: crypto.randomUUID(), title: title.trim(), fileName, chapters: selected.map(({ number, title: chapterTitle, content }) => ({ number, title: chapterTitle, content })) };
        setSubmission(input);
        try {
            await onImport(input);
            if (generation === sequence.current) onClose();
        } catch (cause) {
            if (generation === sequence.current) {
                setError(cause instanceof Error ? cause.message : "导入失败，请重试。");
                const failureStatus = cause instanceof ApiError ? (cause.status && cause.status >= 400 ? cause.status : cause.code) : undefined;
                if (failureStatus && failureStatus >= 400 && failureStatus < 500 && failureStatus !== 408 && (!(cause instanceof ApiError) || cause.code !== 408)) setSubmission(null);
            }
        } finally {
            pending.current = false;
            if (generation === sequence.current) setBusy(false);
        }
    };

    return (
        <AppModal
            title="导入参考作品"
            open={open}
            onCancel={() => {
                if (!pending.current) onClose();
            }}
            closable={!busy}
            keyboard={!busy}
            mask={{ closable: !busy }}
            width={840}
            footer={null}
        >
            <div className="novel-reference-form">
                {error ? (
                    <Callout tone="error" role="alert">
                        {error}
                    </Callout>
                ) : null}
                <div className="novel-reference-actions">
                    <Button icon={<ArrowUpFromLine className="size-4" />} disabled={busy || Boolean(submission)} onClick={() => fileInput.current?.click()}>
                        选择 TXT / Markdown
                    </Button>
                    <span className="novel-reference-note">{fileName}</span>
                    <input
                        ref={fileInput}
                        type="file"
                        accept=".txt,.md,.markdown"
                        hidden
                        aria-label="选择参考作品文件"
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (file) void readFile(file);
                        }}
                    />
                </div>
                {chapters.length ? (
                    <>
                        <label className="novel-field">
                            <span>参考作品名称</span>
                            <Input aria-label="参考作品名称" value={title} maxLength={200} disabled={busy || Boolean(submission)} onChange={(event) => setTitle(event.target.value)} />
                        </label>
                        <p className="novel-reference-note">
                            已识别 {chapters.length} 章，选中 {selected.length} 章。保留文件中的章节顺序；导入后再选择分析范围。
                        </p>
                        <Checkbox
                            disabled={busy || Boolean(submission)}
                            checked={selected.length === chapters.filter((chapter) => chapter.content.trim()).length}
                            indeterminate={selected.length > 0 && selected.length < chapters.filter((chapter) => chapter.content.trim()).length}
                            onChange={(event) => setChapters((current) => current.map((chapter) => ({ ...chapter, selected: Boolean(chapter.content.trim()) && event.target.checked })))}
                        >
                            选择全部非空章节
                        </Checkbox>
                        <div className="novel-reference-import-list">
                            {chapters.map((chapter, index) => (
                                <Checkbox
                                    key={chapter.number}
                                    disabled={busy || Boolean(submission) || !chapter.content.trim()}
                                    checked={chapter.selected}
                                    onChange={(event) => setChapters((current) => current.map((item, position) => (position === index ? { ...item, selected: event.target.checked } : item)))}
                                >
                                    <span>
                                        {chapter.number}. {chapter.title} · {Array.from(chapter.content).length.toLocaleString()} 字
                                    </span>
                                </Checkbox>
                            ))}
                        </div>
                        <label className="novel-field">
                            <span>切章预览</span>
                            <Select aria-label="参考作品切章预览" value={previewIndex} onChange={setPreviewIndex} disabled={busy} options={chapters.map((chapter, index) => ({ value: index, label: `${chapter.number}. ${chapter.title}` }))} />
                        </label>
                        <Input.TextArea aria-label="参考作品原文预览" value={preview?.content ?? ""} readOnly rows={8} />
                    </>
                ) : (
                    <p className="novel-reference-note">先检查章节切分，再导入需要学习的内容。支持中文和英文章节标题。</p>
                )}
                {submission ? <Callout tone="warning">重试会使用同一批导入请求，避免重复保存参考作品。</Callout> : null}
                <div className="novel-reference-actions is-end">
                    <Button disabled={busy} onClick={onClose}>
                        关闭
                    </Button>
                    <Button type="primary" loading={busy} disabled={busy || (!submission && (!selected.length || !title.trim()))} onClick={() => void submit()}>
                        {submission ? "重试导入" : "导入所选章节"}
                    </Button>
                </div>
            </div>
        </AppModal>
    );
}
