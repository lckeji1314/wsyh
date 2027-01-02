import { useEffect, useRef, useState } from "react";
import { App } from "antd";
import { isProductionRecord, type ProductionRecord } from "@/lib/remake/production";
import type { RemakeReviewMap } from "@/lib/remake/results";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getCreativeRecord, saveCreativeRecord } from "@/services/api/creative-library";

type Change = { base: ProductionRecord; reviews: RemakeReviewMap; session: ReturnType<typeof captureUserSession> };

// 批注和任务回执使用同一个档案版本。仅重放当前页面改动的键，不能用旧清单覆盖别处的生成结果。
function mergeChanges({ base, reviews, session }: Change, current: ProductionRecord) {
    const before = base.data.reviews ?? {};
    const merged = { ...current.data.reviews };
    let conflict = false;
    for (const key of Object.keys(reviews)) {
        if (JSON.stringify(before[key]) === JSON.stringify(reviews[key])) continue;
        if (JSON.stringify(before[key]) !== JSON.stringify(merged[key]) && JSON.stringify(merged[key]) !== JSON.stringify(reviews[key])) conflict = true;
        merged[key] = reviews[key];
    }
    return { conflict, change: { base: current, reviews: merged, session } };
}

export function useProductionReviews(active: ProductionRecord | undefined, onSaved: (saved: ProductionRecord) => void) {
    const { modal, message } = App.useApp();
    const [draft, setDraft] = useState<Change>();
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const mounted = useRef(false);
    const inFlight = useRef(false);
    const next = useRef<Change | undefined>(undefined);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    function change(reviews: RemakeReviewMap) {
        if (!active) return;
        const edit = (next.current = { base: next.current?.base ?? active, reviews, session: captureUserSession() });
        setDraft(edit);
        clearTimeout(timer.current);
        if (!error) timer.current = setTimeout(() => void flush(), 350);
    }
    async function flush() {
        const edit = next.current;
        if (!edit || inFlight.current) return;
        inFlight.current = true;
        if (mounted.current) setSaving(true);
        try {
            assertCurrentUserSession(edit.session);
            const saved = await saveCreativeRecord({ ...edit.base, data: { ...edit.base.data, reviews: edit.reviews } });
            assertCurrentUserSession(edit.session);
            next.current = next.current && next.current !== edit ? { ...next.current, base: saved } : undefined;
            if (mounted.current) {
                onSaved(saved);
                setDraft(next.current);
                setError("");
            }
        } catch (e) {
            const reason = e instanceof Error ? e.message : "请稍后重试";
            if (mounted.current) setError("复核意见尚未保存 · " + reason);
            else if (!edit.session.signal.aborted) message.error("复核意见保存失败 · " + reason);
            return;
        } finally {
            inFlight.current = false;
            if (mounted.current) setSaving(false);
        }
        if (next.current) void flush();
    }
    async function retry() {
        const edit = next.current;
        if (!edit || inFlight.current) return;
        try {
            assertCurrentUserSession(edit.session);
            const current = await getCreativeRecord<unknown>(edit.base.id, edit.session.signal);
            if (!mounted.current || edit !== next.current) return;
            if (!isProductionRecord(current) || current.data.rows.some((r) => r.state === "pending")) throw new Error("请先核对后台任务进度");
            const { conflict, change } = mergeChanges(edit, current);
            const apply = () => {
                if (!mounted.current || edit !== next.current) return;
                next.current = change;
                setDraft(change);
                void flush();
            };
            if (!conflict) return apply();
            modal.confirm({ title: "同一版本的复核意见已在其他页面修改", content: "继续保存将使用本页意见覆盖冲突项，其他作品的记录会保留。", okText: "使用本页意见", cancelText: "暂不保存", onOk: apply });
        } catch (e) {
            if (mounted.current) setError(e instanceof Error ? e.message : "请稍后重试");
        }
    }
    useEffect(() => {
        mounted.current = true;
        function warn(event: BeforeUnloadEvent) {
            if (!next.current) return;
            event.preventDefault();
            event.returnValue = true;
        }
        window.addEventListener("beforeunload", warn);
        return () => {
            mounted.current = false;
            window.removeEventListener("beforeunload", warn);
            clearTimeout(timer.current);
            void flush();
        };
    }, []);
    return {
        dirty: !!draft,
        reviews: draft?.reviews ?? active?.data.reviews ?? {},
        onReviewsChange: change,
        reviewStatus: error || (draft ? "正在保存复核意见…" : "复核意见随作品版本保存"),
        reviewConflict: !!error,
        onRetryReviewSave: error && !saving ? retry : undefined,
    };
}
