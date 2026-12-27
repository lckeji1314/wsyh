import { useEffect, useRef, useState } from "react";
import { assertCurrentUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import type { CutFilmReview, EpisodeCut } from "@/lib/drama/episode-cut";
import { readCutDraft, writeCutDraft } from "@/services/drama-cut-media";

type History = { past: EpisodeCut[]; present: EpisodeCut; future: EpisodeCut[] };
const reasonText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/** 两个入口共用顺序写入和撤销栈，各自提供初始素材与独立的草稿键。 */
export function useCutHistory(key: string, session: UserSessionSnapshot) {
    const [draftReadAttempt, setDraftReadAttempt] = useState(0);
    const [ready, setReady] = useState(false);
    const [history, setHistory] = useState<History | null>(null);
    // 成片批注可以独立于时间线存在，撤销剪辑时不回退成片的审阅状态。
    const [films, setFilms] = useState<CutFilmReview[]>([]);
    const [storageStatus, setStorageStatus] = useState("");
    const [storageError, setStorageError] = useState("");
    const [saving, setSaving] = useState(false);
    const serial = useRef(0);
    useEffect(() => {
        let active = true;
        setReady(false);
        setSaving(false);
        setHistory(null);
        setFilms([]);
        setStorageStatus("");
        setStorageError("");
        void readCutDraft(key)
            .then((saved) => {
                if (!active || session.signal.aborted) return;
                setFilms(saved?.films ?? []);
                if (saved?.clips) {
                    const { films, ...timeline } = saved;
                    setHistory({ past: [], present: timeline, future: [] });
                }
                setStorageStatus(saved ? "已恢复本机草稿" : "");
                setReady(true);
            })
            .catch((reason) => {
                if (active) setStorageError(`本机草稿读取失败：${reasonText(reason)}`);
            });
        return () => {
            active = false;
            serial.current++;
        };
    }, [key, session, draftReadAttempt]);

    function commit(next: History | null, reviews = films) {
        if (!ready) return;
        assertCurrentUserSession(session);
        const ticket = ++serial.current;
        setHistory(next);
        setFilms(reviews);
        setSaving(true);
        setStorageStatus("正在保存…");
        setStorageError("");
        const draft = next ? { ...next.present, ...(reviews.length ? { films: reviews } : {}) } : { films: reviews };
        void writeCutDraft(key, draft)
            .then(() => {
                if (serial.current === ticket) setStorageStatus("已保存到本机");
            })
            .catch((reason) => {
                if (serial.current === ticket) {
                    setStorageStatus("");
                    setStorageError(`本机草稿未保存：${reasonText(reason)}`);
                }
            })
            .finally(() => {
                if (serial.current === ticket) setSaving(false);
            });
    }
    return {
        present: history?.present,
        films,
        saveFilms: (reviews: CutFilmReview[]) => commit(history, reviews),
        start: (cut: EpisodeCut) => commit({ past: [], present: cut, future: [] }),
        ready,
        saving,
        storageStatus,
        storageError,
        canUndo: !!history?.past.length,
        canRedo: !!history?.future.length,
        retryRead: () => setDraftReadAttempt((current) => current + 1),
        retrySave: () => commit(history),
        change(cut: EpisodeCut, next: EpisodeCut) {
            if (next !== cut) commit({ past: [...(history?.past ?? []).slice(-49), cut], present: next, future: [] });
        },
        undo() {
            if (history?.past.length) commit({ past: history.past.slice(0, -1), present: history.past.at(-1)!, future: [history.present, ...history.future] });
        },
        redo() {
            if (history?.future.length) commit({ past: [...history.past, history.present], present: history.future[0], future: history.future.slice(1) });
        },
    };
}
