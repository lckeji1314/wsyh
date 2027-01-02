import { useEffect, useRef, useState } from "react";
import { App, Button, Checkbox } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { AppModal } from "@/components/ui/product/app-modal";
import { planPrevisDramaWriteback, selectedPrevisDramaPatch, type PrevisWritebackField } from "@/lib/canvas/previs/previs-drama-writeback";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { getDramaEpisode, updateDramaShot } from "@/services/api/drama";
import type { CanvasDramaRef } from "@/types/canvas";
import type { PrevisScene } from "@/types/previs";

type Source = CanvasDramaRef & { episodeId: string };
type Plan = ReturnType<typeof planPrevisDramaWriteback>;

export function PrevisDramaWriteback({ scene, dramaRef }: { scene: PrevisScene; dramaRef?: CanvasDramaRef }) {
    const shot = scene.shots.find((item) => item.id === scene.activeShotId);
    if (dramaRef?.kind !== "segment" || !dramaRef.id || !dramaRef.projectId || !dramaRef.episodeId || !shot?.sourceDramaShotId) return null;
    const identity = JSON.stringify([scene.id, shot.id, shot.sourceDramaShotId, dramaRef.projectId, dramaRef.episodeId, dramaRef.id]);
    return <WritebackAction key={identity} scene={scene} source={{ ...dramaRef, episodeId: dramaRef.episodeId }} />;
}

function WritebackAction({ scene, source }: { scene: PrevisScene; source: Source }) {
    const { message } = App.useApp();
    const [session, setSession] = useState<UserSessionSnapshot>();
    const open = () => {
        try {
            const owner = captureUserSession();
            if (!owner.userId || owner.userId === "guest") throw new Error("请登录后再回写短剧分镜");
            setSession(owner);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "请重新登录");
        }
    };
    useEffect(() => {
        if (!session) return;
        const close = () => setSession(undefined);
        if (session.signal.aborted) close();
        else session.signal.addEventListener("abort", close);
        return () => session.signal.removeEventListener("abort", close);
    }, [session]);
    return (
        <section className="previs-inspector-group">
            <Button block size="small" onClick={open}>
                核对并回写短剧分镜
            </Button>
            {session && <WritebackDialog scene={scene} source={source} session={session} onClose={() => setSession(undefined)} />}
        </section>
    );
}

function WritebackDialog({ scene, source, session, onClose }: { scene: PrevisScene; source: Source; session: UserSessionSnapshot; onClose: () => void }) {
    const { message } = App.useApp();
    const client = useQueryClient();
    const [snapshot] = useState(scene);
    const [plan, setPlan] = useState<Plan>();
    const [selected, setSelected] = useState<PrevisWritebackField[]>([]);
    const [failure, setFailure] = useState("");
    const [saving, setSaving] = useState(false);
    const savingRef = useRef(false);
    const { projectId, episodeId, id } = source;
    const stale = scene !== snapshot;
    const live = useRef(true);
    useEffect(() => {
        live.current = !stale;
        return () => {
            live.current = false;
        };
    }, [stale]);

    useEffect(() => {
        const read = new AbortController();
        async function preview() {
            try {
                assertCurrentUserSession(session);
                const detail = await getDramaEpisode(projectId, episodeId, read.signal);
                assertCurrentUserSession(session);
                if (!read.signal.aborted) setPlan(planPrevisDramaWriteback(snapshot, { kind: "segment", projectId, episodeId, id }, detail));
            } catch (error) {
                if (!read.signal.aborted && !session.signal.aborted) setFailure(error instanceof Error ? error.message : "无法读取来源分镜");
            }
        }
        void preview();
        return () => read.abort();
    }, [snapshot, session, projectId, episodeId, id]);

    const save = async () => {
        if (stale || !plan || savingRef.current || failure) return;
        try {
            assertCurrentUserSession(session);
            const patch = selectedPrevisDramaPatch(plan, selected);
            savingRef.current = true;
            setSaving(true);
            const current = await getDramaEpisode(projectId, episodeId, session.signal);
            assertCurrentUserSession(session);
            if (!live.current) throw new Error("预演场景已变化，请重新核对");
            const check = planPrevisDramaWriteback(snapshot, source, current);
            if (check.revision !== plan.revision || check.updatedAt !== plan.updatedAt || check.shotId !== plan.shotId) throw new Error("本集分镜已变化，请重新核对");
            const { shot } = await updateDramaShot(projectId, plan.shotId, patch);
            assertCurrentUserSession(session);
            if (shot?.id !== plan.shotId || shot.episodeId !== episodeId || shot.projectId !== projectId) throw new Error("未确认回写结果，请在制作台核对");
            void client.invalidateQueries({ queryKey: ["drama", projectId] });
            message.success("已回写所选分镜内容，请在制作台核对剧情段提示词");
            onClose();
        } catch (error) {
            if (session.signal.aborted) return;
            const reason = error instanceof Error ? error.message : "回写失败";
            // 提交结果不确定或分集已变化时，禁止基于旧预览再次写入。
            if (savingRef.current) setFailure(reason + "。请关闭后重新核对。");
            else message.error(reason);
        } finally {
            savingRef.current = false;
            setSaving(false);
        }
    };

    return (
        <AppModal
            open
            centered
            getContainer={() => document.querySelector<HTMLElement>("[data-canvas-previs-workbench]") ?? document.body}
            title={plan?.title ?? "核对短剧分镜"}
            width="min(750px, calc(100vw - 24px))"
            closable={!saving}
            onCancel={() => {
                if (!savingRef.current) onClose();
            }}
            cancelText="关闭"
            cancelButtonProps={{ disabled: saving }}
            okText={selected.length ? `回写 ${selected.length} 项` : "回写所选内容"}
            okButtonProps={{ disabled: stale || !!failure || !selected.length }}
            confirmLoading={saving}
            onOk={() => void save()}
        >
            <div data-canvas-no-zoom data-canvas-wheel-scroll className="grid max-h-[60vh] gap-3 overflow-y-auto text-sm">
                {stale || failure ? (
                    <p role="alert">{stale ? "预演场景已变化，请关闭后重新核对。" : failure}</p>
                ) : !plan ? (
                    <p role="status">正在读取制作台分镜…</p>
                ) : !plan.changes.length ? (
                    <p>该镜头与制作台一致。</p>
                ) : (
                    <>
                        <p>只更新勾选的字段。受影响的提示词和成片会标记为待核对，相关排队任务可能取消。回写不会提交新的生成任务。</p>
                        {plan.changes.map(({ field, label, before, after }) => (
                            <div key={field} className="grid min-w-0 gap-1">
                                <Checkbox disabled={saving} checked={selected.includes(field)} onChange={(event) => setSelected((current) => (event.target.checked ? [...current, field] : current.filter((item) => item !== field)))}>
                                    {label}
                                </Checkbox>
                                <dl className="grid min-w-0 gap-2 whitespace-pre-wrap break-words rounded-md bg-[var(--pd-s2)] p-3 sm:grid-cols-2">
                                    <div className="min-w-0">
                                        <dt className="text-xs text-[var(--pd-t2)]">制作台原文</dt>
                                        <dd>{before || "未填写"}</dd>
                                    </div>
                                    <div className="min-w-0">
                                        <dt className="text-xs text-[var(--pd-t2)]">回写后</dt>
                                        <dd>{after}</dd>
                                    </div>
                                </dl>
                            </div>
                        ))}
                    </>
                )}
            </div>
        </AppModal>
    );
}
