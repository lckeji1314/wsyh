import { useCallback, useEffect, useRef, useState } from "react";
import { saveNovelChapter, type NovelChapter } from "@/services/api/novel";
import { ApiError } from "@/services/api/request";

type ChapterDraft = Pick<NovelChapter, "title" | "outline" | "content" | "summary">;

function sameDraft(left: ChapterDraft, right: ChapterDraft) {
    return left.title === right.title && left.outline === right.outline && left.content === right.content && left.summary === right.summary;
}

export function useNovelChapterDraft(initialChapter: NovelChapter, onSaved: (chapter: NovelChapter) => void) {
    const [base, setBase] = useState(initialChapter);
    const [draft, setDraft] = useState<ChapterDraft>(initialChapter);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [conflict, setConflict] = useState(false);
    const baseRef = useRef(base);
    const draftRef = useRef(draft);
    const savedCallback = useRef(onSaved);
    savedCallback.current = onSaved;
    const pending = useRef<Promise<NovelChapter> | null>(null);
    const dirty = !sameDraft(draft, base);

    const change = useCallback((patch: Partial<ChapterDraft>) => {
        const next = { ...draftRef.current, ...patch };
        draftRef.current = next;
        setDraft(next);
    }, []);

    const replace = useCallback((chapter: NovelChapter) => {
        baseRef.current = chapter;
        draftRef.current = chapter;
        setBase(chapter);
        setDraft(chapter);
        setError(null);
        setConflict(false);
        savedCallback.current(chapter);
    }, []);

    const save = useCallback(async (): Promise<NovelChapter> => {
        while (pending.current) await pending.current;
        const currentBase = baseRef.current;
        const submitted = draftRef.current;
        if (sameDraft(submitted, currentBase)) return currentBase;
        setSaving(true);
        setError(null);
        const operation = saveNovelChapter(currentBase.projectId, currentBase.id, {
            title: submitted.title,
            outline: submitted.outline,
            content: submitted.content,
            revision: currentBase.revision,
            ...(submitted.summary !== currentBase.summary ? { summary: submitted.summary } : {}),
        });
        pending.current = operation;
        try {
            const chapter = await operation;
            baseRef.current = chapter;
            setBase(chapter);
            // 保存请求发出后继续输入的内容留在编辑器，下一次保存使用新 revision。
            if (sameDraft(draftRef.current, submitted)) {
                draftRef.current = chapter;
                setDraft(chapter);
            }
            setConflict(false);
            savedCallback.current(chapter);
            return chapter;
        } catch (cause) {
            const stale = cause instanceof ApiError && cause.reason === "novel_revision_conflict";
            setConflict(stale);
            setError(stale ? "章节已在其他位置更新。当前编辑已保留，请查看最新正文后再继续。" : cause instanceof Error ? cause.message : "保存失败，请重试");
            throw cause;
        } finally {
            pending.current = null;
            setSaving(false);
        }
    }, []);

    useEffect(() => {
        if (initialChapter.revision > baseRef.current.revision && !pending.current && sameDraft(draftRef.current, baseRef.current)) {
            replace(initialChapter);
        }
    }, [initialChapter, replace]);

    return { base, draft, dirty, saving, error, conflict, change, replace, save };
}
