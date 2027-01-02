import { useRef, useState } from "react";
import { Button, Checkbox, Popconfirm, Select, Spin } from "antd";
import { RotateCw } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { getActiveUserScope } from "@/lib/user-scope";
import { modelSelectionLabel } from "@/stores/config-model-options";
import { useUserStore } from "@/stores/use-user-store";
import type { AiConfig } from "@/stores/use-config-store";
import type { TranslationBatch } from "@/services/api/ecommerce-translation";
import type { EcommerceExportItem } from "./export";
import { useCommerceAdminModels } from "./admin-models";
import { TranslationSources } from "./translation-sources";
import { TranslationEditor, type Cursor } from "./translation-editor";
import { TranslationResults } from "./translation-results";
import { translationModels } from "./translation-model";
import { useTranslationSession } from "./translation-session";
import { canReflow, editable, orderFor, replaceImage, replaceTarget, targetFor, translationLanguage, translationStageNames, translationSteps, type TranslationStage, type TranslationStep } from "./translation-draft";
import type { TranslationQuote } from "./translation-run";
import "./translation.css";

type Props = {
    config: AiConfig;
    disabled?: boolean;
    projectId?: string;
    initialItems?: EcommerceExportItem[];
    verify?: () => Promise<void>;
    onBusyChange?: (busy: boolean) => void;
};

type Session = ReturnType<typeof useTranslationSession>;
const credits = (value: number) => (value / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 });

export function CommerceTranslation(props: Props) {
    return <ScopedTranslation key={getActiveUserScope()} {...props} />;
}

function ScopedTranslation({ config, disabled, initialItems, projectId, verify, onBusyChange }: Props) {
    const session = useTranslationSession(config, disabled, onBusyChange);
    const { batch, progress, error, quote, dirty, history, needsRefresh } = session;
    const locked = !!disabled || !!progress || !!quote;
    const historyLocked = locked || dirty;
    return (
        <div className="ec-trans">
            <div className="ec-trans-actions">
                <strong>商品图片翻译</strong>
                <Select
                    aria-label="翻译记录"
                    className="ec-trans-wide"
                    placeholder="打开已保存的翻译批次"
                    disabled={historyLocked}
                    value={batch?.id}
                    options={history.map((row) => ({ value: row.id, label: row.name + " · " + new Date(row.updatedAt).toLocaleString("zh-CN") }))}
                    onChange={(id) => void session.open(id)}
                />
                <Button aria-label="刷新翻译记录" disabled={locked} icon={<RotateCw size={14} />} onClick={session.refreshHistory} />
                {batch && (
                    <Button disabled={historyLocked} onClick={session.clear}>
                        新建翻译
                    </Button>
                )}
            </div>
            {session.historyError && <p role="alert">{session.historyError}</p>}
            {!batch && <TranslationSources initialItems={initialItems} disabled={locked} projectId={projectId} verify={verify} create={session.create} />}
            {batch && <BatchView key={batch.id} config={config} batch={batch} locked={locked || needsRefresh} session={session} />}
            {progress && (
                <div className="ec-trans-actions" role="status">
                    <Spin size="small" />
                    {progress}
                    {!session.critical && (
                        <Button size="small" onClick={session.stop}>
                            停止等待
                        </Button>
                    )}
                </div>
            )}
            {error && <p role="alert">{error}</p>}
            {needsRefresh && batch && (
                <div className="ec-trans-actions">
                    <small>保存回执未核实。请先复制需要保留的修改，再读取服务器批次。</small>
                    <Button disabled={locked} onClick={() => void session.open(batch.id)}>
                        重新读取
                    </Button>
                </div>
            )}
            {quote && batch && <QuoteReview config={config} batch={batch} quote={quote} session={session} disabled={!!disabled || !!progress} />}
        </div>
    );
}

type BatchProps = { batch: TranslationBatch; session: Session; locked: boolean; config: AiConfig };
function BatchView({ batch, session, locked, config }: BatchProps) {
    const [cursor, setCursor] = useState<Cursor>({ index: 0, language: batch.languages[0] });
    const [overrides, setOverrides] = useState<Partial<Record<TranslationStage, string>>>({});
    const [single, setSingle] = useState(false);
    const [stepFilter, setStepFilter] = useState<"all" | "current">("all");
    const editor = useRef<HTMLDivElement>(null);
    const admin = useCommerceAdminModels(config);
    const imageEnabled = useUserStore((state) => state.features.imageWorkbenchEnabled);
    const { ready, failed, pending } = translationSteps(batch);
    const busy = locked || pending.length > 0;
    const skipped = batch.images.filter((image) => image.recognized && !editable(image)).length;
    const done = batch.images.reduce((total, image) => total + (image.targets?.filter((item) => !!item.resultResourceId).length ?? 0), 0);
    const invalid = batch.images.some((image) => image.lines?.some((line) => !line.original.trim() || !line.location.trim()));
    const partial = batch.images.reduce((count, image) => count + (image.targets?.filter((t) => t.texts?.length && t.texts.some((text) => !text.trim())).length ?? 0), 0);
    const filter = (step: TranslationStep) => stepFilter === "all" || (step.index === cursor.index && (!step.language || step.language === cursor.language));
    const formLocked = busy || invalid;
    function editResult(index: number, language: string) {
        setCursor({ index, language });
        setStepFilter("current");
        editor.current?.scrollIntoView({ block: "nearest" });
    }
    function approveResult(index: number, language: string, approved: boolean) {
        const image = batch.images[index];
        void session.saveChanges(replaceImage(batch, index, replaceTarget(image, { ...targetFor(image, language), approved })));
    }

    return (
        <>
            <div className="ec-trans-actions">
                <strong>{batch.name}</strong>
                <small>
                    {translationLanguage(batch.sourceLanguage)} → {batch.languages.map(translationLanguage).join("、")}
                </small>
                <small>
                    {batch.images.length} 张原图 · 跳过 {skipped} 张 · 完成 {done} 张译图
                </small>
            </div>
            {pending.length > 0 && (
                <div className="ec-trans-actions" role="status">
                    <Button type="primary" disabled={locked} onClick={() => void session.sync()}>
                        同步 {pending.length} 项回执
                    </Button>
                    <small>先查原任务和结算状态，不会再次提交。</small>
                </div>
            )}
            {!!failed.length && (
                <details>
                    <summary>查看 {failed.length} 个未完成项</summary>
                    {failed.map((step, i) => (
                        <div className="ec-trans-actions" key={i}>
                            <Button type="link" onClick={() => editResult(step.index, step.language || cursor.language)}>
                                {step.index + 1} · {step.language && translationLanguage(step.language)} {translationStageNames[step.stage]}
                            </Button>
                            <small>{orderFor(batch, step)?.error || "请核对本项"}</small>
                        </div>
                    ))}
                </details>
            )}
            <div className="ec-trans-actions">
                <span>处理范围</span>
                <Select
                    aria-label="翻译处理范围"
                    disabled={busy}
                    value={stepFilter}
                    onChange={setStepFilter}
                    options={[
                        { value: "all", label: "全部原图和语言" },
                        { value: "current", label: "仅当前原图和语言" },
                    ]}
                />
                <small>已完成项不会自动重做。每一步单独确认费用。</small>
            </div>
            {(["detect", "translate", "render"] as const).map((stage, stageIndex) => {
                const todo = ready[stage].filter(filter);
                const retry = failed.filter((step) => step.stage === stage && filter(step));
                const canEditImage = stage !== "render" || imageEnabled;
                const available = canEditImage ? translationModels(config, stage) : [];
                const preferred = stage === "detect" ? admin.visionModel : stage === "translate" ? admin.planningModel : config.imageModel;
                const model = overrides[stage] ?? (available.includes(preferred) ? preferred : (available[0] ?? ""));
                const needsModel = (steps: TranslationStep[]) => steps.some((step) => !canReflow(batch, step));
                const canQuote = (steps: TranslationStep[]) => !formLocked && !!steps.length && (!needsModel(steps) || available.includes(model));
                const subset = (steps: TranslationStep[]) => (stage === "render" && single ? steps.slice(0, 1) : steps);
                const localCount = stage === "render" ? todo.filter((step) => canReflow(batch, step)).length : 0;
                const offline = stage === "detect" ? [...todo, ...retry] : [];
                const allowed = (step: TranslationStep) => (stage === "detect" ? !batch.images[step.index].deliverableId : canEditImage || canReflow(batch, step));
                const modelTodo = todo.filter(allowed);
                const modelRetry = retry.filter(allowed);
                return (
                    <section className="ec-trans-stage" key={stage} aria-label={translationStageNames[stage]}>
                        <div className="ec-trans-actions">
                            <strong>
                                {stageIndex + 1}. {translationStageNames[stage]}
                            </strong>
                            <small>
                                待处理 {todo.length} 项{localCount ? " · 可重排 " + localCount + " 项" : ""}
                            </small>
                            {stage === "render" && (
                                <Checkbox disabled={busy} checked={single} onChange={(e) => setSingle(e.target.checked)}>
                                    仅先做第一张样稿
                                </Checkbox>
                            )}
                            {!canEditImage && <small>图片模型编辑未开放，仅处理可复用底图的排版。</small>}
                        </div>
                        <div className="ec-trans-actions">
                            {stage === "detect" && (
                                <Button disabled={formLocked || !offline.length} onClick={() => void session.readLocally(offline)}>
                                    离线识字 / 读取排版
                                </Button>
                            )}
                            <div className="ec-trans-model">
                                <ModelPicker
                                    config={config}
                                    disabled={busy || !canEditImage}
                                    ariaLabel={translationStageNames[stage] + "模型"}
                                    placeholder="选择可用模型"
                                    capability={stage === "render" ? "image" : "text"}
                                    value={model}
                                    fullWidth
                                    modelFilter={(value) => available.includes(value)}
                                    onChange={(value) => setOverrides((current) => ({ ...current, [stage]: value }))}
                                />
                            </div>
                            <Button disabled={!canQuote(subset(modelTodo))} onClick={() => void session.requestQuote(subset(modelTodo), model)}>
                                {stage === "detect" ? "AI 识别核价" : stage === "translate" ? "翻译核价" : "译图核价"}
                            </Button>
                            {!!modelRetry.length && (
                                <Button disabled={!canQuote(subset(modelRetry))} onClick={() => void session.requestQuote(subset(modelRetry), model)}>
                                    只核价失败项 {subset(modelRetry).length}
                                </Button>
                            )}
                        </div>
                    </section>
                );
            })}
            <small>离线识字只定位文字，请逐行锁定品牌、包装和型号。精排成品只读取可编辑段落。无字、全锁定或译文未变化的图片不生成译图。模型编辑可能改变细节，请核对实物。</small>
            <div ref={editor} className="ec-trans-grid">
                <div className="ec-trans-actions">
                    <strong>原文与译稿</strong>
                    <Button size="small" disabled={formLocked || !session.dirty} onClick={() => void session.saveChanges()}>
                        保存校对
                    </Button>
                    {session.dirty && (
                        <>
                            <small>有未保存的修改</small>
                            <Popconfirm title="放弃未保存的校对？" onConfirm={() => void session.open(batch.id)}>
                                <Button size="small" disabled={busy}>
                                    放弃修改
                                </Button>
                            </Popconfirm>
                        </>
                    )}
                    {!session.dirty && (
                        <Button size="small" disabled={busy} onClick={() => void session.open(batch.id)}>
                            读取最新
                        </Button>
                    )}
                </div>
                {invalid && <p role="alert">请补全原文和位置，或移除空行后再保存。</p>}
                {!!partial && <p role="alert">有 {partial} 份译稿未填完，请逐条补全或清空该语言后重新核价。</p>}
                <TranslationEditor batch={batch} disabled={busy} cursor={cursor} select={setCursor} edit={session.edit} />
            </div>
            <TranslationResults batch={batch} disabled={busy || session.dirty} onEdit={editResult} onApprove={approveResult} />
            <div className="ec-trans-actions">
                <Popconfirm title="移除此翻译批次？" description="批次中的原文、校对和对应关系将移除，保留原素材、译图和已有任务。" okText="移除记录" cancelText="取消" onConfirm={() => session.remove()}>
                    <Button danger type="text" disabled={busy || session.dirty}>
                        移除本批翻译记录
                    </Button>
                </Popconfirm>
            </div>
        </>
    );
}

function QuoteReview({ batch, quote, session, config, disabled }: { batch: TranslationBatch; quote: TranslationQuote; session: Session; config: AiConfig; disabled: boolean }) {
    const stage = quote.entries[0].step.stage;
    const paid = quote.entries.filter((item) => item.prepared).length;
    return (
        <section className="ec-trans-quote" role="region" aria-label="翻译报价">
            {quote.deferred && (
                <small role="alert">
                    已达到询价频率上限。本次仅确认以下 {quote.entries.length} 项，其余 {quote.deferred} 项请稍后另行核价。
                </small>
            )}
            <div className="ec-trans-actions">
                <strong>
                    {translationStageNames[stage]} · 共 {quote.entries.length} 项
                </strong>
                {paid > 0 && (
                    <span>
                        {modelSelectionLabel(config, quote.model)} · {paid} 次模型调用
                    </span>
                )}
                {paid < quote.entries.length && <span>免费排版 {quote.entries.length - paid} 张</span>}
                <strong>
                    {quote.estimated ? "预计上限" : "合计"} {credits(quote.amount)} 积分
                </strong>
            </div>
            <details>
                <summary>核对报价明细</summary>
                <div className="ec-trans-lines" data-canvas-wheel-scroll>
                    {quote.entries.map(({ step, prepared }, i) => (
                        <p key={i}>
                            {batch.images[step.index].name} · {step.language && translationLanguage(step.language) + " · "}
                            {prepared ? credits(prepared.priceMicrocredits) + " 积分" : "复用排版"}
                        </p>
                    ))}
                </div>
            </details>
            <div className="ec-trans-actions">
                <Button disabled={disabled} onClick={session.cancelQuote}>
                    取消
                </Button>
                <Button type="primary" disabled={disabled} onClick={() => void session.approve()}>
                    {stage === "render" ? "已核对译稿，确认生成" : "确认" + translationStageNames[stage]}
                </Button>
                <small>提交完成前请保留页面，已提交的任务可从翻译记录同步。</small>
            </div>
        </section>
    );
}
