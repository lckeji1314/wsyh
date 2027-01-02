import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Input } from "antd";
import { AlertTriangle, FileUp, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { readDramaSourceFile } from "@/lib/drama/storyboard-file";
import { EPISODE_SOURCE_CHARS, MAX_CHAPTER_WORDS, sourceChars } from "@/lib/drama/novel-parse";
import { addDramaEpisode, getDramaChapter, updateDramaChapter, updateDramaEpisode, type DramaChapterRef, type DramaSourceFormat } from "@/services/api/drama";

import { formatCount, SOURCE_FORMAT_LABEL, SourceFormatPicker } from "../drama-shared";

// 逐集制作：在作品末尾追加一集、插到某一集前后，或修改某一集的原文与素材类型。原文修改后需要重新改编才会重写剧本。

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const TEXT_FILE = /\.(txt|md|markdown|csv|tsv|xlsx|json)$/i;

function useTextFile(onText: (text: string, fileName: string) => void) {
    const { message } = App.useApp();
    const inputRef = useRef<HTMLInputElement>(null);
    const read = async (file: File) => {
        if (!TEXT_FILE.test(file.name)) {
            message.warning("支持 TXT、Markdown、Excel (.xlsx)、CSV、TSV 和分镜 JSON");
            return;
        }
        if (file.size > MAX_FILE_BYTES) {
            message.warning("单集文件不超过 2MB");
            return;
        }
        try {
            onText(await readDramaSourceFile(file, true), file.name);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "文件读取失败");
        }
    };
    const input = (
        <input
            ref={inputRef}
            type="file"
            accept=".txt,.md,.markdown,.csv,.tsv,.xlsx,.json,text/plain,text/markdown"
            className="hidden"
            onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void read(file);
            }}
        />
    );
    return { input, open: () => inputRef.current?.click(), read };
}

function CharCounter({ chars, limit }: { chars: number; limit: number }) {
    const over = chars > limit;
    return (
        <span className={`drama-composer-count ${over ? "is-over" : ""}`}>
            {formatCount(chars)} / {formatCount(limit)} 字{over ? " · 超出部分会丢台词，请拆成多集" : ""}
        </span>
    );
}

/** 原文编辑弹窗外壳：左栏放标题、素材类型和格式说明，右侧整块是原文编辑区，可直接拖入文件。 */
function SourceComposer({
    open,
    title,
    subtitle,
    format,
    onFormat,
    side,
    text,
    onText,
    loading,
    saving,
    notice,
    footer,
    onClose,
}: {
    open: boolean;
    title: string;
    subtitle: string;
    format: DramaSourceFormat;
    onFormat: (format: DramaSourceFormat) => void;
    side?: ReactNode;
    text: string;
    onText: (text: string, fileName?: string) => void;
    loading?: boolean;
    saving?: boolean;
    notice?: ReactNode;
    footer: ReactNode;
    onClose: () => void;
}) {
    const [dragOver, setDragOver] = useState(false);
    const file = useTextFile(onText);
    const onDrop = (event: DragEvent<HTMLElement>) => {
        event.preventDefault();
        setDragOver(false);
        const dropped = event.dataTransfer.files?.[0];
        if (dropped && !saving && !loading) void file.read(dropped);
    };
    return (
        <AppModal
            open={open}
            onCancel={() => {
                if (!saving) onClose();
            }}
            footer={null}
            title={null}
            closable={false}
            flush
            centered
            width="min(1120px, calc(100vw - 48px))"
            rootClassName="drama-root"
            aria-label={title}
        >
            <div className="drama-composer">
                <header className="drama-composer-head">
                    <div className="min-w-0">
                        <strong>{title}</strong>
                        <span>{subtitle}</span>
                    </div>
                    <Button type="text" icon={<X className="size-4" />} aria-label="关闭" disabled={saving} onClick={onClose} />
                </header>
                <div className="drama-composer-body">
                    <aside className="drama-composer-side thin-scrollbar" inert={saving || loading}>
                        {side}
                        <div className="drama-composer-field">
                            <span className="drama-composer-label">素材类型</span>
                            <SourceFormatPicker value={format} onChange={onFormat} />
                        </div>
                        <div className="drama-composer-guide">
                            <span className="drama-composer-label">{SOURCE_FORMAT_LABEL[format].title}怎么写</span>
                            <ul>
                                {SOURCE_FORMAT_LABEL[format].guide.map((line) => (
                                    <li key={line}>{line}</li>
                                ))}
                            </ul>
                        </div>
                        <Button block icon={<FileUp className="size-4" />} onClick={file.open}>
                            从文件导入
                        </Button>
                        {file.input}
                    </aside>
                    <section
                        className={`drama-composer-editor ${dragOver ? "is-over" : ""}`}
                        onDragOver={(event) => {
                            event.preventDefault();
                            setDragOver(true);
                        }}
                        onDragLeave={() => setDragOver(false)}
                        onDrop={onDrop}
                    >
                        {notice}
                        <Input.TextArea
                            className="drama-composer-text thin-scrollbar"
                            value={loading ? "" : text}
                            disabled={loading || saving}
                            placeholder={loading ? "正在读取原文…" : `${SOURCE_FORMAT_LABEL[format].placeholder}\n\n也可以把 TXT / Markdown 文件拖到这里。`}
                            aria-label="本集原文"
                            onChange={(event) => onText(event.target.value)}
                        />
                    </section>
                </div>
                <footer className="drama-composer-foot">{footer}</footer>
            </div>
        </AppModal>
    );
}

/** 插入位置：放到锚点集之前或之后，新集取得的集号就是 nextNumber，后续各集顺延。 */
export type EpisodePlacement = { anchorId: string; anchorNumber: number; position: "before" | "after" };

export function AddEpisodeModal({
    open,
    projectId,
    nextNumber,
    placement,
    defaultFormat,
    defaultPassthrough = true,
    blockedReason,
    onClose,
    onAdded,
}: {
    open: boolean;
    projectId: string;
    nextNumber: number;
    /** 不传时追加到末尾。 */
    placement?: EpisodePlacement;
    defaultFormat: DramaSourceFormat;
    defaultPassthrough?: boolean;
    blockedReason?: string;
    onClose: () => void;
    onAdded: (episodeId: string) => void;
}) {
    const { message } = App.useApp();
    const [title, setTitle] = useState("");
    const [format, setFormat] = useState<DramaSourceFormat>(defaultFormat);
    const [text, setText] = useState("");
    const [passthrough, setPassthrough] = useState(defaultPassthrough);
    const limit = format === "storyboard" && passthrough ? MAX_CHAPTER_WORDS : EPISODE_SOURCE_CHARS;
    useEffect(() => {
        if (!open) return;
        setTitle("");
        setText("");
        setFormat(defaultFormat);
        setPassthrough(defaultPassthrough);
    }, [defaultFormat, defaultPassthrough, open]);
    const chars = sourceChars(text);
    const add = useMutation({
        mutationFn: () => addDramaEpisode(projectId, { title: title.trim(), text, sourceFormat: format, passthrough, ...(placement ? { anchorEpisodeId: placement.anchorId, position: placement.position } : {}) }),
        onSuccess: (detail) => {
            message.success(`已${placement ? "插入" : "添加"}第 ${detail.episode.number} 集，开始${format === "novel" ? "改编" : "拆镜"}`);
            onAdded(detail.episode.id);
        },
        onError: (error) => message.error(error instanceof Error ? error.message : placement ? "插入失败" : "添加失败"),
    });
    return (
        <SourceComposer
            open={open}
            title={placement ? `在第 ${placement.anchorNumber} 集${placement.position === "before" ? "前" : "后"}插入一集` : `添加第 ${nextNumber} 集`}
            subtitle={placement ? `新的一集成为第 ${nextNumber} 集，后面各集集号顺延；已做好的集内容不受影响` : "一次只放这一集的内容，前面已做好的集不会受影响"}
            format={format}
            onFormat={setFormat}
            text={text}
            onText={(value, fileName) => {
                setText(value);
                if (fileName && /\.(xlsx|csv|tsv|json)$/i.test(fileName)) {
                    setFormat("storyboard");
                    setPassthrough(true);
                }
                if (fileName && !title) setTitle(fileName.replace(/\.[^.]+$/, "").slice(0, 60));
            }}
            onClose={onClose}
            side={
                <>
                    <label className="drama-composer-field">
                        <span className="drama-composer-label">集标题</span>
                        <Input value={title} maxLength={60} placeholder={`留空为“第 ${nextNumber} 集”`} aria-label="集标题" onChange={(event) => setTitle(event.target.value)} />
                    </label>
                    {format === "storyboard" && (
                        <Checkbox checked={passthrough} onChange={(event) => setPassthrough(event.target.checked)}>
                            直通保真导入
                        </Checkbox>
                    )}
                </>
            }
            notice={
                blockedReason ? (
                    <div className="drama-composer-notice">
                        <AlertTriangle className="size-4 shrink-0" />
                        {blockedReason}
                    </div>
                ) : null
            }
            footer={
                <>
                    <CharCounter chars={chars} limit={limit} />
                    <span className="flex-1" />
                    <Button onClick={onClose}>取消</Button>
                    <Button type="primary" loading={add.isPending} disabled={Boolean(blockedReason) || !chars || chars > limit} onClick={() => add.mutate()}>
                        {format === "storyboard" ? "导入这一集" : placement ? "插入并开始拆镜" : "添加并开始拆镜"}
                    </Button>
                </>
            }
        />
    );
}

export function SourceEditModal({
    passthrough,
    open,
    projectId,
    episodeId,
    episodeFormat,
    chapter,
    onClose,
    onSaved,
}: {
    open: boolean;
    projectId: string;
    episodeId: string;
    episodeFormat: DramaSourceFormat;
    passthrough?: boolean;
    chapter?: DramaChapterRef;
    onClose: () => void;
    onSaved: (rescript: boolean) => void;
}) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const queryKey = ["drama", projectId, "chapter", chapter?.id || ""];
    const query = useQuery({ queryKey, queryFn: ({ signal }) => getDramaChapter(projectId, chapter!.id, signal), enabled: open && Boolean(chapter), staleTime: 300_000 });
    // 编辑期间后台刷新只更新缓存，保留用户开始编辑的原文和版本。
    const [base, setBase] = useState<typeof query.data>();
    const editing = base && base.chapter.id === chapter?.id ? base.chapter : undefined;
    const stale = editing && query.data && editing.updatedAt !== query.data.chapter.updatedAt;
    const original = editing?.sourceText || "";
    const [text, setText] = useState("");
    const [format, setFormat] = useState<DramaSourceFormat>(episodeFormat);
    const [rescript, setRescript] = useState(false);
    useEffect(() => {
        if (!open) {
            setBase(undefined);
            return;
        }
        if (editing || !query.data || query.data.chapter.id !== chapter?.id) return;
        setBase(query.data);
        setText(query.data.chapter.sourceText);
        setFormat(episodeFormat);
        setRescript(false);
    }, [chapter?.id, editing, episodeFormat, open, query.data]);
    const limit = passthrough && format === "storyboard" ? MAX_CHAPTER_WORDS : Math.max(EPISODE_SOURCE_CHARS, sourceChars(original));
    const chars = sourceChars(text);
    const changed = text !== original || format !== episodeFormat;
    const save = useMutation({
        mutationFn: async () => {
            if (!editing?.updatedAt) throw new Error("请重新读取原文后再保存");
            if (text !== original) {
                const saved = await updateDramaChapter(projectId, editing.id, { text, expectedUpdatedAt: editing.updatedAt });
                queryClient.setQueryData(queryKey, saved);
                setBase(saved);
                setText(saved.chapter.sourceText);
            }
            if (format !== episodeFormat) await updateDramaEpisode(projectId, episodeId, { sourceFormat: format });
        },
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey });
            message.success(rescript ? "原文已保存" : "原文已保存，当前分镜保持不变");
            onSaved(rescript);
        },
        onError: (error) => {
            void queryClient.invalidateQueries({ queryKey });
            message.error(error instanceof Error ? error.message : "保存失败");
        },
    });
    return (
        <SourceComposer
            open={open}
            title={chapter ? `编辑原文 · ${chapter.title}` : "编辑原文"}
            subtitle={query.isError && !editing ? "原文读取失败，请关闭后重试。" : "保存原文会保留当前分镜。勾选重新改编后，已有分镜可先与新稿对比，再决定是否替换。"}
            format={format}
            onFormat={setFormat}
            text={text}
            onText={(value) => setText(value)}
            loading={query.isLoading || !editing}
            saving={save.isPending}
            notice={
                stale ? (
                    <div className="drama-composer-notice" role="alert">
                        <AlertTriangle className="size-4 shrink-0" />
                        其他窗口已修改这一章。编辑区保留了你的输入，请先复制要保留的内容，再关闭并重新打开原文。
                    </div>
                ) : null
            }
            onClose={onClose}
            footer={
                <>
                    <Checkbox checked={rescript} disabled={save.isPending} onChange={(event) => setRescript(event.target.checked)}>
                        {passthrough && format === "storyboard" ? "保存后重新导入分镜" : "保存后重新改编本集"}
                    </Checkbox>
                    <CharCounter chars={chars} limit={limit} />
                    <span className="flex-1" />
                    <Button disabled={save.isPending} onClick={onClose}>
                        取消
                    </Button>
                    <Button type="primary" loading={save.isPending} disabled={!editing?.updatedAt || stale || !changed || !chars || chars > limit || query.isLoading} onClick={() => save.mutate()}>
                        {rescript ? (passthrough && format === "storyboard" ? "保存并导入" : "保存并重新改编") : "保存原文"}
                    </Button>
                </>
            }
        />
    );
}
