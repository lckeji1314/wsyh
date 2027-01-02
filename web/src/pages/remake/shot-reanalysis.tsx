import { useEffect, useRef, useState } from "react";
import { Alert, App, Button, Checkbox, Input, Popconfirm, Select } from "antd";
import { ScanLine } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { TextThinkingControl } from "@/components/text-thinking-control";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { formatVideoFrameTime } from "@/lib/canvas/canvas-video-frame";
import { configuredModelDisplayName, modelCompatibilityError } from "@/lib/model-selection";
import { analysisModels, requirements as analysisRequirements } from "@/lib/remake/analyze";
import { hasSourceRange } from "@/lib/remake/shot-edit";
import { adoptShotChanges, compareShots, contiguousShots, quoteSelectedShots, shotProgress, type ShotAnalysisForm, type ShotAnalysisRun, type ShotChange, type ShotInputMode, type ShotSuggestion } from "@/lib/remake/shot-reanalysis";
import type { RemakeDraft, RemakePlan, RemakeShot } from "@/lib/remake/types";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { modules } from "./analysis-panel";

type Props = { draft: RemakeDraft; shot: RemakeShot; disabled: boolean; onChange: (plan: RemakePlan) => void };
type Price = Awaited<ReturnType<typeof quoteSelectedShots>>;
type Storage = Awaited<ReturnType<typeof shotProgress>>;
type Comparison = { items: ShotSuggestion[]; notice?: string };
const dimensions = modules.video.filter((name) => !["视频分镜", "关键帧提取", "爆款结构分析"].includes(name));
const rangeText = (s: RemakeShot) => formatVideoFrameTime(s.startMs) + " – " + formatVideoFrameTime(s.endMs);

function canRead(base: AiConfig, model: string, mode: "frames" | "video") {
    return !!model && !modelCompatibilityError(base, model, mode === "frames" ? analysisRequirements(1, 0) : analysisRequirements(0, 1));
}

export function ShotReanalysis(props: Props) {
    const [open, setOpen] = useState(false);
    const ready = !!(props.draft.evidence && props.draft.source.resourceId && hasSourceRange(props.shot));
    return (
        <>
            <Button size="small" icon={<ScanLine size={14} />} title={ready ? "可多选镜头" : "此镜头没有可核对的原片区间"} disabled={props.disabled || !ready} onClick={() => setOpen(true)}>
                重新分析
            </Button>
            {open && <ReanalysisDialog {...props} close={() => setOpen(false)} />}
        </>
    );
}

function ReanalysisDialog({ draft, shot, disabled, onChange, close }: Props & { close: () => void }) {
    const base = useEffectiveConfig();
    const { message } = App.useApp();
    const available = analysisModels(base, "video");
    const [initial] = useState(draft);
    const [session] = useState(() => captureUserSession());
    const [form, setForm] = useState<ShotAnalysisForm>(() => {
        const model = available.find((m) => m === draft.options?.model) ?? available.find((m) => m === base.textModel) ?? available[0] ?? "";
        return {
            ids: [shot.id],
            mode: canRead(base, model, "frames") ? "frames" : "clip",
            options: { mode: "custom", model, modules: ["提示词反推", "运镜分析", "动作分析"], goal: "", thinkingLevel: model === draft.options?.model ? draft.options.thinkingLevel : undefined },
        };
    });
    const [store, setStore] = useState<Storage>();
    const [saved, setSaved] = useState<ShotAnalysisRun>();
    const [price, setPrice] = useState<Price>();
    const [comparison, setComparison] = useState<Comparison>();
    const [accepted, setAccepted] = useState(new Set<ShotChange>());
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const request = useRef<AbortController | null>(null);
    const stale = initial.plan !== draft.plan || initial.source.resourceId !== draft.source.resourceId;
    const busy = !!progress;
    const locked = busy || !!price || !!saved || disabled || !store || stale;
    const selected = draft.plan.shots.filter((s) => form.ids.includes(s.id));
    const { options, mode } = form;
    const frames = canRead(base, options.model, "frames");
    const video = canRead(base, options.model, "video");
    const continuous = contiguousShots(selected);
    const changes = comparison?.items.flatMap((s) => s.changes) ?? [];
    const valid = available.includes(options.model) && options.modules.length > 0 && selected.length > 0 && (mode === "frames" ? frames : video && (mode === "whole" || continuous));

    useEffect(() => {
        let active = true;
        void shotProgress(initial, session)
            .then(async (storage) => {
                const found = await storage.read();
                if (!active) return;
                setStore(storage);
                if (found) {
                    setSaved(found);
                    setForm(found.form);
                }
            })
            .catch(() => {
                if (active) setError("未能读取本机分析进度，请检查浏览器存储后重试。");
            });
        return () => {
            active = false;
            request.current?.abort();
        };
    }, [initial, session]);

    function change(next: Partial<ShotAnalysisForm>) {
        if (locked) return;
        setForm({ ...form, ...next });
        setError("");
    }

    async function process(action: "quote" | "run" | "accept" | "discard") {
        if (request.current || !store || disabled || (stale && action !== "discard")) return;
        const controller = (request.current = new AbortController());
        const signal = AbortSignal.any([session.signal, controller.signal]);
        setError("");
        setProgress(action === "quote" ? (saved ? "正在核对已提交任务" : "正在准备参考和报价") : action === "run" ? "正在分析" : "正在更新进度");
        try {
            await store.exclusive(signal, async () => {
                const previous = await store.read();
                signal.throwIfAborted();
                if (JSON.stringify(previous?.recovery) !== JSON.stringify(saved?.recovery)) throw new Error("另一页面已更新进度，请关闭后重新打开。");
                if (action === "discard" || action === "accept") {
                    const next = action === "accept" && comparison ? adoptShotChanges(draft.plan, comparison.items, accepted) : undefined;
                    await store.write();
                    if (next) {
                        onChange(next);
                        message.success("已采用所选字段，请保存编辑稿");
                    }
                    close();
                    return;
                }
                let batch = price;
                if (action === "quote") {
                    batch = await quoteSelectedShots(
                        base,
                        draft,
                        form,
                        signal,
                        async (run) => {
                            await store.write(run);
                            setSaved(run);
                        },
                        previous,
                    );
                    signal.throwIfAborted();
                    if (batch.quote.count) {
                        setPrice(batch);
                        return;
                    }
                }
                if (!batch) return;
                setPrice(undefined);
                const plan = await batch.quote.run(signal, setProgress);
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                setComparison({ items: compareShots(draft, batch.run, plan), notice: plan.uncertainty });
            });
        } catch (reason) {
            setError(signal.aborted ? "已停止等待。已提交的任务仍可能计费，再次打开可核对进度。" : reason instanceof Error ? reason.message : "分析未完成，请核对任务记录。");
        } finally {
            request.current = null;
            setProgress("");
        }
    }

    function checkRows(items: ShotChange[], checked: boolean) {
        setAccepted((previous) => {
            const next = new Set(previous);
            for (const item of items) {
                if (checked) next.add(item);
                else next.delete(item);
            }
            return next;
        });
    }

    const referenceLabel =
        mode === "whole"
            ? "完整原片 · 只输出选中镜头"
            : mode === "frames"
              ? "仅发送选中镜头的关键帧，不含原声"
              : continuous
                ? "参考区间 " + formatVideoFrameTime(selected[0].startMs) + " – " + formatVideoFrameTime(selected[selected.length - 1].endMs)
                : "裁片需要连续镜头，请选择关键帧或完整原片";
    return (
        <AppModal
            title="重新分析所选镜头"
            open
            centered
            width={780}
            rootClassName="rm-workspace"
            mask={{ closable: false }}
            closable={!busy}
            keyboard={!busy}
            onCancel={close}
            footer={
                <div className="flex flex-wrap items-center justify-end gap-2">
                    {busy ? (
                        <Button onClick={() => request.current?.abort()}>停止等待</Button>
                    ) : (
                        <>
                            {saved && (
                                <Popconfirm title={comparison ? "放弃本次候选？" : "清除本机续跑进度？"} description="已提交任务不会取消，重新分析可能再次收费。" okText="确认放弃" cancelText="保留" onConfirm={() => process("discard")}>
                                    <Button type="text" className="mr-auto">
                                        {comparison ? "放弃候选" : "放弃本机进度"}
                                    </Button>
                                </Popconfirm>
                            )}
                            {price ? <Button onClick={() => setPrice(undefined)}>返回核对</Button> : <Button onClick={close}>{saved ? "稍后继续" : "取消"}</Button>}
                            {comparison ? (
                                <Button type="primary" disabled={!accepted.size || stale || disabled} onClick={() => void process("accept")}>
                                    采用已选 {accepted.size} 项
                                </Button>
                            ) : price ? (
                                <Button type="primary" disabled={disabled || stale} onClick={() => void process("run")}>
                                    确认费用并分析
                                </Button>
                            ) : (
                                <Button type="primary" disabled={disabled || !valid || !store || stale} onClick={() => void process("quote")}>
                                    {saved ? "核对进度并继续" : "查看分析费用"}
                                </Button>
                            )}
                        </>
                    )}
                </div>
            }
        >
            <div className="grid max-h-[65dvh] min-w-0 gap-4 overflow-y-auto overscroll-contain py-2 pr-1">
                {stale && <Alert type="warning" showIcon title="分镜已变化，请关闭并重新核对。" />}
                {error && <Alert type="warning" showIcon title={error} />}
                {progress ? (
                    <span role="status">{progress}</span>
                ) : comparison ? (
                    <div className="grid min-w-0 gap-3">
                        {comparison.notice && <Alert type="warning" showIcon title={comparison.notice} />}
                        <Checkbox checked={!!changes.length && accepted.size === changes.length} indeterminate={accepted.size > 0 && accepted.size < changes.length} disabled={!changes.length || busy} onChange={(e) => checkRows(changes, e.target.checked)}>
                            全选候选内容 · 仅更新勾选字段，保留原始拆解
                        </Checkbox>
                        {comparison.items.map((item) => {
                            const count = item.changes.filter((c) => accepted.has(c)).length;
                            return (
                                <section key={item.shot.id} className="grid min-w-0 gap-2 border-t border-[var(--rm-border)] pt-3">
                                    <Checkbox checked={!!count && count === item.changes.length} indeterminate={count > 0 && count < item.changes.length} disabled={!item.changes.length || busy} onChange={(e) => checkRows(item.changes, e.target.checked)}>
                                        第 {item.index} 镜 · {item.shot.title} · {item.changes.length ? "选择整镜" : "没有可采用的新内容"}
                                    </Checkbox>
                                    <small className="rm-hint">
                                        {item.evidence} {item.uncertainty}
                                    </small>
                                    {item.changes.map((c) => (
                                        <div key={c.field} className="grid min-w-0 gap-2 sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)]">
                                            <Checkbox checked={accepted.has(c)} disabled={busy} onChange={(e) => checkRows([c], e.target.checked)}>
                                                {c.label}
                                            </Checkbox>
                                            <div className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere] text-[var(--rm-muted)]">
                                                <strong>当前 · </strong>
                                                {c.before || "未填写"}
                                            </div>
                                            <div className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
                                                <strong>候选 · </strong>
                                                {c.after}
                                            </div>
                                        </div>
                                    ))}
                                </section>
                            );
                        })}
                    </div>
                ) : price ? (
                    <div className="rm-quote">
                        {price.quote.notice && <Alert type="warning" showIcon title={price.quote.notice} />}
                        <strong>
                            {configuredModelDisplayName(base, options.model)} · 待提交 {price.quote.count} 批
                        </strong>
                        <span className="rm-quote-price">{price.quote.price}</span>
                        <div>{referenceLabel}</div>
                        <small className="rm-hint">{options.modules.join("、")}</small>
                        {options.goal.trim() && <p className="break-words">{options.goal}</p>}
                        <ul className="grid gap-1">
                            {price.run.targets.map((target) => {
                                const chosen = draft.plan.shots[target.index - 1];
                                return (
                                    chosen && (
                                        <li key={chosen.id}>
                                            第 {target.index} 镜 · {rangeText(chosen)} · {chosen.title}
                                        </li>
                                    )
                                );
                            })}
                        </ul>
                    </div>
                ) : (
                    <>
                        {saved?.recovery && (
                            <span className="rm-hint">
                                本机已保存 {saved.recovery.completed.length}/{saved.recovery.total} 批分析进度。请在本机同一账号继续。
                            </span>
                        )}
                        {!available.includes(options.model) && <Alert type="warning" showIcon title="当前工作区没有可用的对应分析模型，请检查模型设置。" />}
                        <div className="rm-field">
                            <span className="rm-field-label">分析范围 · 已选 {selected.length} 镜</span>
                            <Select
                                aria-label="分析镜头"
                                mode="multiple"
                                showSearch={{ optionFilterProp: "label" }}
                                disabled={locked}
                                maxTagCount={3}
                                allowClear
                                value={form.ids}
                                onChange={(ids) => change({ ids })}
                                options={draft.plan.shots.map((s, i) => ({ value: s.id, label: "第 " + (i + 1) + " 镜 · " + s.title + " · " + (hasSourceRange(s) ? rangeText(s) : "无原片区间"), disabled: !hasSourceRange(s) }))}
                            />
                        </div>
                        <div className="rm-model-row">
                            <ModelPicker
                                ariaLabel="分析模型"
                                capability="text"
                                className="creation-model-picker rm-model-picker"
                                config={base}
                                disabled={locked}
                                fullWidth
                                modelFilter={(m) => available.includes(m)}
                                placeholder="暂无适用的系统模型"
                                preferGroupListOnMobile
                                showConfiguredModelName
                                showOptionPrices
                                showSelectedPrice={false}
                                value={options.model || undefined}
                                variant="creation"
                                onChange={(model) => {
                                    if (!available.includes(model)) return;
                                    const next = canRead(base, model, "frames") ? "frames" : "clip";
                                    change({ mode: next, options: { ...options, model, thinkingLevel: undefined, modules: options.modules.filter((name) => next !== "frames" || name !== "声音分析") } });
                                }}
                            />
                            <TextThinkingControl compact config={base} model={options.model} disabled={locked} value={options.thinkingLevel} onChange={(thinkingLevel) => change({ options: { ...options, thinkingLevel } })} />
                        </div>
                        <div className="rm-field">
                            <SegmentedControl<ShotInputMode>
                                ariaLabel="发送的参考素材"
                                value={mode}
                                disabled={locked}
                                options={[
                                    { value: "frames", label: "关键帧", disabled: !frames },
                                    { value: "clip", label: "选中片段", disabled: !video || !continuous },
                                    { value: "whole", label: "完整原片", disabled: !video },
                                ]}
                                onChange={(mode) => change({ mode, options: { ...options, modules: options.modules.filter((name) => mode !== "frames" || name !== "声音分析") } })}
                            />
                            <small className="rm-hint">{referenceLabel}</small>
                        </div>
                        <div className="rm-modules">
                            <span className="rm-modules-head">分析内容 · 需要听取原声时请选择视频参考</span>
                            <Checkbox.Group
                                disabled={locked}
                                options={dimensions.map((name) => ({ value: name, label: name, disabled: locked || (name === "声音分析" && (mode === "frames" || !draft.evidence?.hasAudio)) }))}
                                value={options.modules}
                                onChange={(values) => change({ options: { ...options, modules: values.map(String) } })}
                            />
                        </div>
                        <Input.TextArea
                            aria-label="镜头分析要求"
                            disabled={locked}
                            value={options.goal}
                            placeholder="补充要求，例如更详细地描述手部动作和摄影机运动"
                            autoSize={{ minRows: 2, maxRows: 4 }}
                            onChange={(e) => change({ options: { ...options, goal: e.target.value } })}
                        />
                    </>
                )}
            </div>
        </AppModal>
    );
}
