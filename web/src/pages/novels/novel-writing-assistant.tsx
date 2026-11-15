import { Button, Checkbox, Collapse, Input, InputNumber, Select } from "antd";
import { Eye, Sparkles, X } from "lucide-react";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { ModelPicker } from "@/components/model-picker";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { formatCredits } from "@/constant/credits";
import type { NovelChapter, NovelChapterBatchPreview, NovelModelChoice, NovelPlanning, NovelPlanIssue, NovelProject, NovelWritingContext, NovelWritingOperation, NovelWritingPreview, NovelWorldBible } from "@/services/api/novel";
import type { AiConfig } from "@/stores/use-config-store";
import { NovelReferencePicker } from "./novel-reference-picker";
import { NovelStoryPicker } from "./novel-story-picker";

export const writingOperationLabels: Record<NovelWritingOperation["kind"], string> = {
    generate: "创作正文",
    expand: "扩写",
    shorten: "缩写",
    rewrite: "改写",
    perspective: "转换视角",
    dialogue: "优化对话",
    pacing: "调整节奏",
    complete: "光标续写",
    summarize: "生成摘要",
};

export const writingModeLabels: Record<NovelWritingOperation["applicationMode"], string> = {
    replace_chapter: "替换整章",
    replace_selection: "替换选区",
    insert: "插入光标处",
    append: "追加到章末",
    summary: "更新章节摘要",
};

const worldLabels: Record<keyof NovelWorldBible, string> = { coreWorldview: "世界观", powerSystem: "力量体系", locations: "地点", timeline: "时间线" };
const wordCount = (value: string) => Array.from(value).length;

export function defaultWritingOperation(kind: NovelWritingOperation["kind"] = "generate", selection?: NovelWritingOperation["selection"]): NovelWritingOperation {
    return {
        kind,
        applicationMode: kind === "summarize" ? "summary" : kind === "complete" ? "insert" : selection && selection.to > selection.from ? "replace_selection" : "replace_chapter",
        instruction: "",
        ...(selection && kind !== "summarize" ? { selection } : {}),
        context: { currentChapter: true, previousChapterIds: [], summaryChapterIds: [], characterIds: [], worldFields: [], snippets: [] },
        maxOutputTokens: 0,
    };
}

type Props = {
    open: boolean;
    onClose: () => void;
    project: NovelProject;
    model: string;
    chapter: NovelChapter;
    chapters: NovelChapter[];
    content: string;
    selection?: NovelWritingOperation["selection"];
    operation: NovelWritingOperation;
    onChange: (operation: NovelWritingOperation) => void;
    preview: NovelWritingPreview | null;
    budgetMicrocredits?: number;
    onBudgetChange: (value: number | undefined) => void;
    onPreview: () => void;
    onGenerate: () => void;
    busy: string | null;
    error: string | null;
    disabled: boolean;
    planning?: NovelPlanning;
    planningError?: string;
    onReloadPlanning: () => void;
    refinement?: { label: string; characters: number; sourceRevision: number; baseRevision: number; dirty: boolean };
    retrying?: boolean;
    batch?: {
        available: boolean;
        enabled: boolean;
        models: string[];
        frozenModels?: NovelModelChoice[];
        config: AiConfig;
        onModeChange: (mode: "single" | "batch") => void;
        onModelsChange: (models: string[]) => void;
        modelDisabledReason: (model: string, index: number) => string;
        preview: NovelChapterBatchPreview | null;
        error: string | null;
    };
};

export function NovelWritingAssistant({
    open,
    onClose,
    project,
    model,
    chapter,
    chapters,
    content,
    selection,
    operation,
    onChange,
    preview,
    budgetMicrocredits,
    onBudgetChange,
    onPreview,
    onGenerate,
    busy,
    error,
    disabled,
    planning,
    planningError,
    onReloadPlanning,
    refinement,
    retrying,
    batch,
}: Props) {
    const config = useEffectiveConfig();
    const selectedModels = batch?.enabled ? batch.models.filter(Boolean) : [model];
    const modelOutputLimit = Math.min(...(selectedModels.length ? selectedModels : [model]).map((value) => modelCapabilityConfigFor(config, value).text?.maxOutputTokens ?? 16384));
    const controlsLocked = Boolean(busy) || Boolean(retrying);
    const patch = (change: Partial<NovelWritingOperation>) => onChange({ ...operation, ...change, ...("selection" in change || "applicationMode" in change ? { auditRef: undefined } : {}) });
    const context = operation.context;
    const selected = Boolean(operation.selection && operation.selection.to > operation.selection.from);
    const summary = operation.kind === "summarize";
    const batching = Boolean(batch?.enabled);
    const batchCount = batch?.frozenModels?.length ?? batch?.models.length ?? 0;
    return (
        <AppDrawer
            title="写作助手"
            open={open}
            onClose={onClose}
            size="large"
            className="novel-writing-drawer"
            footer={
                <div className="novel-assistant-footer">
                    <Button icon={<Eye className="size-4" />} onClick={onPreview} disabled={disabled || Boolean(busy) || retrying} loading={busy === "preview"}>
                        {batching ? "保存并预览批次" : refinement ? "保存候选并预览" : "保存并预览"}
                    </Button>
                    <Button data-novel-retry={retrying ? true : undefined} type="primary" icon={<Sparkles className="size-4" />} onClick={onGenerate} disabled={disabled || Boolean(busy)} loading={busy === "generate"}>
                        {retrying ? "重试本次提交" : batching ? `生成 ${batchCount} 份正文候选` : refinement ? "生成细化候选" : "生成候选"}
                    </Button>
                </div>
            }
        >
            <div className="novel-assistant-form">
                {retrying ? <Callout>{batching ? "本次批次结果尚未确认。重试沿用相同模型、正文版本、写作要求和引用资料，避免重复创建任务。" : "本次提交结果尚未确认。重试会继续提交相同候选、细化要求、模型和引用资料。"}</Callout> : null}
                {refinement ? (
                    <Callout>
                        <p>
                            正在细化{refinement.label}（候选版本 {refinement.sourceRevision}，基于正文版本 {refinement.baseRevision}）。{refinement.dirty ? "提交前会保存此候选的修改。" : ""}
                        </p>
                        <p>请为本轮选择引用资料。当前章节只引用已保存正文；结果另存为整章候选，采用时替换整章。</p>
                    </Callout>
                ) : null}
                {operation.auditRef ? <Callout>本次修订来自审校问题。提交和采用时会检查原文与依据，候选采用后可重新审校。</Callout> : null}
                {error ? (
                    <Callout tone="error" role="alert">
                        {error}
                    </Callout>
                ) : null}
                {!refinement ? (
                    <div className="novel-assistant-fields">
                        <label className="novel-field">
                            <span>写作方法</span>
                            <Select
                                aria-label="写作方法"
                                value={operation.kind}
                                disabled={controlsLocked}
                                options={Object.entries(writingOperationLabels)
                                    .filter(([kind]) => kind !== "complete")
                                    .map(([value, label]) => ({ value, label }))}
                                onChange={(kind: NovelWritingOperation["kind"]) => {
                                    const next = defaultWritingOperation(kind, kind === "summarize" ? undefined : operation.selection);
                                    onChange({ ...next, instruction: operation.instruction, context: kind === "summarize" ? { ...context, referenceRefs: [], storyRefs: [] } : context, maxOutputTokens: operation.maxOutputTokens });
                                }}
                            />
                        </label>
                        {!summary ? (
                            <label className="novel-field">
                                <span>处理范围</span>
                                <Select
                                    aria-label="处理范围"
                                    value={selected ? "selection" : "chapter"}
                                    disabled={controlsLocked}
                                    options={[
                                        { value: "chapter", label: "当前整章" },
                                        { value: "selection", label: "已选文字", disabled: !selection || selection.to === selection.from },
                                    ]}
                                    onChange={(scope) => patch({ selection: scope === "selection" ? selection : undefined, applicationMode: scope === "selection" ? "replace_selection" : "replace_chapter" })}
                                />
                            </label>
                        ) : null}
                    </div>
                ) : null}
                {selected ? (
                    <label className="novel-field">
                        <span>选中文字 · {wordCount(operation.selection?.text ?? "")} 字</span>
                        <Input.TextArea aria-label="待修改的选中文字" value={operation.selection?.text} readOnly autoSize={{ minRows: 2, maxRows: 6 }} />
                    </label>
                ) : null}
                <label className="novel-field">
                    <span>{refinement ? "细化要求" : "具体要求"}</span>
                    <Input.TextArea
                        aria-label={refinement ? "细化要求" : "写作要求"}
                        value={operation.instruction}
                        onChange={(event) => patch({ instruction: event.target.value })}
                        disabled={controlsLocked}
                        maxLength={10000}
                        autoSize={{ minRows: 3, maxRows: 8 }}
                        placeholder={operation.kind === "perspective" ? "例如：改为第三人称限知，只描写主角知道的事情" : operation.kind === "pacing" ? "例如：缩短铺垫，加快争执段落，保留关键线索" : "补充希望保留、加强或避免的内容"}
                    />
                </label>
                {!summary && !refinement ? (
                    <label className="novel-field">
                        <span>采用方式</span>
                        <Select
                            aria-label="候选采用方式"
                            disabled={controlsLocked}
                            value={operation.applicationMode}
                            options={(selected ? ["replace_selection", "append", "replace_chapter"] : ["replace_chapter", "append"]).map((value) => ({ value, label: writingModeLabels[value as NovelWritingOperation["applicationMode"]] }))}
                            onChange={(applicationMode: NovelWritingOperation["applicationMode"]) => patch({ applicationMode })}
                        />
                    </label>
                ) : null}
                {batch?.available ? (
                    <section className="novel-assistant-section" aria-label="正文生成方式">
                        <div className="novel-assistant-fields">
                            <label className="novel-field">
                                <span>生成方式</span>
                                <Select
                                    aria-label="正文生成方式"
                                    value={batching ? "batch" : "single"}
                                    disabled={controlsLocked}
                                    options={[
                                        { value: "single", label: "单模型" },
                                        { value: "batch", label: "多模型对比" },
                                    ]}
                                    onChange={batch.onModeChange}
                                />
                            </label>
                            {batching ? (
                                <label className="novel-field">
                                    <span>候选数量</span>
                                    <Select
                                        aria-label="正文候选数量"
                                        value={batchCount}
                                        disabled={controlsLocked}
                                        options={[
                                            { value: 2, label: "2 份" },
                                            { value: 3, label: "3 份" },
                                        ]}
                                        onChange={(count) => batch.onModelsChange(Array.from({ length: count }, (_, index) => batch.models[index] ?? ""))}
                                    />
                                </label>
                            ) : null}
                        </div>
                        {batching ? (
                            <>
                                <p className="novel-assistant-note">选择不同文本模型，共用当前正文、写作要求和引用资料。每份结果都可编辑、比较和采用。</p>
                                <fieldset disabled={controlsLocked} className="novel-assistant-form">
                                    {batch.frozenModels
                                        ? batch.frozenModels.map((item, index) => (
                                              <div className="novel-field" key={index}>
                                                  <span>文本模型 {index + 1}</span>
                                                  <p>{item.label || item.modelKey || item.logicalModelId}</p>
                                              </div>
                                          ))
                                        : batch.models.map((value, index) => (
                                              <label className="novel-field" key={index}>
                                                  <span>文本模型 {index + 1}</span>
                                                  <ModelPicker
                                                      config={batch.config}
                                                      value={value}
                                                      capability="text"
                                                      fullWidth
                                                      placeholder={`选择正文文本模型 ${index + 1}`}
                                                      modelDisabledReason={(option) => batch.modelDisabledReason(option, index)}
                                                      onChange={(next) => {
                                                          if (!controlsLocked) batch.onModelsChange(batch.models.map((item, position) => (position === index ? next : item)));
                                                      }}
                                                  />
                                              </label>
                                          ))}
                                </fieldset>
                                {batch.error && !retrying ? <Callout tone="warning">{batch.error}</Callout> : null}
                            </>
                        ) : null}
                    </section>
                ) : null}
                <NovelWritingContextFields
                    project={project}
                    chapter={chapter}
                    chapters={chapters}
                    content={content}
                    context={context}
                    onChange={(value) => patch({ context: value })}
                    disabled={controlsLocked}
                    planning={planning}
                    planningError={planningError}
                    onReloadPlanning={onReloadPlanning}
                    preview={preview}
                    refinement={refinement}
                    summary={summary}
                />
                {batching || preview?.budgetSupported || budgetMicrocredits !== undefined ? (
                    <label className="novel-field">
                        <span>{batching ? "整批预算（积分，留空不额外限制）" : "本次预算（积分，留空不额外限制）"}</span>
                        <InputNumber
                            aria-label="本次生成积分预算"
                            value={budgetMicrocredits === undefined ? null : budgetMicrocredits / 1000000}
                            min={0.000001}
                            precision={6}
                            disabled={controlsLocked}
                            onChange={(value) => onBudgetChange(value === null ? undefined : Math.round(value * 1000000))}
                        />
                    </label>
                ) : (
                    <p className="novel-assistant-note">本次未设置额外预算。预览会检查当前渠道是否支持预算限制。</p>
                )}
                <Collapse
                    items={[
                        {
                            key: "advanced",
                            label: "生成参数与提示词",
                            children: (
                                <div className="novel-assistant-form">
                                    <label className="novel-field">
                                        <span>输出上限（Token）</span>
                                        <InputNumber
                                            aria-label="输出 Token 上限"
                                            value={operation.maxOutputTokens || (batching ? null : modelOutputLimit)}
                                            placeholder="各模型最大输出"
                                            min={64}
                                            max={modelOutputLimit}
                                            precision={0}
                                            disabled={controlsLocked}
                                            onChange={(value) => patch({ maxOutputTokens: value ?? 0 })}
                                        />
                                    </label>
                                    {preview ? (
                                        <>
                                            <p className="novel-assistant-note">
                                                输入约 {preview.inputCharacters.toLocaleString()} 字。
                                                {preview.estimatedMicrocredits === null
                                                    ? batching
                                                        ? "本批包含供应商结算模型，无法合计全部费用，也不能使用整批积分预算。"
                                                        : "该渠道费用由供应商结算，平台不提供金额预估。"
                                                    : `${batching ? "整批" : "本次"}预授权 ${formatCredits(preview.estimatedMicrocredits, 6)} 积分，实际结算以任务账单为准。`}
                                            </p>
                                            {batching && batch?.preview ? (
                                                <ul className="novel-reference-list" aria-label="正文批次模型费用">
                                                    {batch.preview.models.map((item) => (
                                                        <li key={item.index}>
                                                            <span>
                                                                {item.index + 1}. {item.modelLabel}
                                                            </span>
                                                            <span>{item.estimatedMicrocredits === null ? "供应商结算，费用未知" : `预授权 ${formatCredits(item.estimatedMicrocredits, 6)} 积分`}</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                            ) : null}
                                            <label className="novel-field">
                                                <span>实际提交的提示词</span>
                                                <Input.TextArea aria-label="提示词预览" readOnly value={preview.prompt} autoSize={{ minRows: 8, maxRows: 18 }} />
                                            </label>
                                        </>
                                    ) : (
                                        <p className="novel-assistant-note">点击“保存并预览”，查看本次实际引用与模型预授权金额。</p>
                                    )}
                                </div>
                            ),
                        },
                    ]}
                />
            </div>
        </AppDrawer>
    );
}

export function NovelWritingContextFields({
    project,
    chapter,
    chapters,
    content,
    context,
    onChange,
    disabled = false,
    planning,
    planningError,
    onReloadPlanning,
    preview,
    refinement,
    summary = false,
}: Pick<Props, "project" | "chapter" | "chapters" | "content" | "planning" | "planningError" | "onReloadPlanning"> & {
    context: NovelWritingContext;
    onChange: (context: NovelWritingContext) => void;
    disabled?: boolean;
    preview?: NovelWritingPreview | null;
    refinement?: Props["refinement"];
    summary?: boolean;
}) {
    const controlsLocked = disabled;
    const patchContext = (change: Partial<NovelWritingContext>) => onChange({ ...context, ...change });
    const previous = chapters.filter((item) => item.number < chapter.number);
    const linkedPlans = planning?.nodes.filter((node) => node.kind === "chapter" && (node.draft.chapterId === chapter.id || node.confirmed?.chapterId === chapter.id)) ?? [];
    const selectedPlans = planning?.nodes.filter((node) => linkedPlans.some((linked) => linked.id === node.id) || context.planNodeIds?.includes(node.id)) ?? [];
    const planIssues = new Map<string, NovelPlanIssue>();
    for (const node of selectedPlans) {
        if (node.confirmedRevision !== node.revision || node.issues.length)
            planIssues.set(node.id, { nodeId: node.id, title: node.draft.title, revision: node.revision, confirmedRevision: node.confirmedRevision, reason: node.issues.length ? "stale" : "unconfirmed" });
        for (const issue of node.issues) planIssues.set(issue.nodeId, issue);
    }
    const references = [
        ...(refinement ? [{ title: `待细化候选 · ${refinement.label}`, characters: refinement.characters }] : []),
        ...(context.currentChapter ? [{ title: refinement ? `已保存正文 v${chapter.revision}` : "当前章节", characters: wordCount(content) }] : []),
        ...previous.filter((item) => context.previousChapterIds.includes(item.id)).map((item) => ({ title: `正文 · ${item.title || `第 ${item.number} 章`}`, characters: wordCount(item.content) })),
        ...previous.filter((item) => context.summaryChapterIds.includes(item.id)).map((item) => ({ title: `摘要 · ${item.title || `第 ${item.number} 章`}`, characters: wordCount(item.summary) })),
        ...project.settings.characters.filter((item) => context.characterIds.includes(item.id)).map((item) => ({ title: item.name, characters: wordCount([item.name, item.personality, item.goal, item.relationships].join("\n")) })),
        ...context.worldFields.map((field) => ({ title: worldLabels[field], characters: wordCount(project.settings.worldBible[field]) })),
        ...context.snippets.map((item) => ({ title: `片段 · ${item.title}`, characters: wordCount(item.content) })),
        ...selectedPlans.map((node) => {
            const snapshot = context.useDraftRefs?.some((ref) => ref.id === node.id && ref.revision === node.revision) ? node.draft : node.confirmed;
            return { title: `规划 · ${node.draft.title}`, characters: snapshot ? wordCount([snapshot.title, ...Object.values(snapshot.fields)].join("\n")) : 0 };
        }),
    ];
    const displayedReferences = preview?.references ?? references;
    return (
        <>
            <section className="novel-assistant-section" aria-labelledby="novel-context-heading">
                <h3 id="novel-context-heading">引用资料</h3>
                {planningError ? (
                    <Callout tone="error" role="alert" action={<Button onClick={onReloadPlanning}>重新读取</Button>}>
                        {planningError}
                    </Callout>
                ) : null}
                {linkedPlans.length ? <p className="novel-assistant-note">已关联章纲：{linkedPlans.map((node) => node.draft.title).join("、")}。本次会引用章纲及其设定依据。</p> : null}
                <label className="novel-field">
                    <span>规划档案</span>
                    <Select
                        aria-label="引用规划档案"
                        mode="multiple"
                        value={context.planNodeIds ?? []}
                        disabled={controlsLocked || !planning}
                        onChange={(planNodeIds) => patchContext({ planNodeIds, useDraftRefs: [] })}
                        options={(planning?.nodes ?? [])
                            .filter((node) => !linkedPlans.some((linked) => linked.id === node.id))
                            .map((node) => ({ value: node.id, label: `${node.draft.title}${node.confirmedRevision !== node.revision ? "（未确认修改）" : node.issues.length ? "（待核对引用）" : "（已确认）"}` }))}
                        optionFilterProp="label"
                        placeholder="选择人物、世界规则或其他规划"
                    />
                </label>
                {planIssues.size ? (
                    <Callout tone="warning">
                        <div className="flex flex-col gap-3">
                            <p>以下规划尚未确认或引用已变化。请先到大纲与设定中核对，或明确选择本次使用当前草稿。</p>
                            {[...planIssues.values()].map((issue) => (
                                <Checkbox
                                    key={issue.nodeId}
                                    disabled={controlsLocked}
                                    checked={Boolean(context.useDraftRefs?.some((ref) => ref.id === issue.nodeId && ref.revision === issue.revision))}
                                    onChange={(event) =>
                                        patchContext({
                                            useDraftRefs: event.target.checked
                                                ? [...(context.useDraftRefs ?? []).filter((ref) => ref.id !== issue.nodeId), { id: issue.nodeId, revision: issue.revision }]
                                                : (context.useDraftRefs ?? []).filter((ref) => ref.id !== issue.nodeId),
                                        })
                                    }
                                >
                                    本次使用“{issue.title}”草稿 v{issue.revision}
                                </Checkbox>
                            ))}
                        </div>
                    </Callout>
                ) : null}
                <Checkbox checked={context.currentChapter} disabled={controlsLocked} onChange={(event) => patchContext({ currentChapter: event.target.checked })}>
                    {refinement ? `已保存正文 v${chapter.revision}` : "当前章节正文"}
                </Checkbox>
                <label className="novel-field">
                    <span>前文正文</span>
                    <Select
                        aria-label="引用前文正文"
                        mode="multiple"
                        value={context.previousChapterIds}
                        onChange={(previousChapterIds) => patchContext({ previousChapterIds })}
                        disabled={controlsLocked}
                        options={previous.map((item) => ({ value: item.id, label: `第 ${item.number} 章 · ${item.title || "未命名"}` }))}
                        placeholder="选择已保存的前文章节"
                        optionFilterProp="label"
                    />
                </label>
                <label className="novel-field">
                    <span>前文摘要</span>
                    <Select
                        aria-label="引用前文摘要"
                        mode="multiple"
                        value={context.summaryChapterIds}
                        onChange={(summaryChapterIds) => patchContext({ summaryChapterIds })}
                        disabled={controlsLocked}
                        options={previous.map((item) => ({
                            value: item.id,
                            label: `第 ${item.number} 章 · ${item.title || "未命名"}${!item.summary ? "（无摘要）" : item.summaryRevision !== item.revision ? "（已过期）" : ""}`,
                            disabled: !item.summary || item.summaryRevision !== item.revision,
                        }))}
                        placeholder="选择与正文版本一致的摘要"
                        optionFilterProp="label"
                    />
                </label>
                {project.settings.characters.length ? (
                    <label className="novel-field">
                        <span>初始角色设定</span>
                        <Select
                            aria-label="引用角色"
                            mode="multiple"
                            value={context.characterIds}
                            onChange={(characterIds) => patchContext({ characterIds })}
                            disabled={controlsLocked}
                            options={project.settings.characters.map((item) => ({ value: item.id, label: item.name }))}
                            optionFilterProp="label"
                            placeholder="选择本次相关角色"
                        />
                    </label>
                ) : null}
                <label className="novel-field">
                    <span>初始世界设定</span>
                    <Select
                        aria-label="引用世界设定"
                        mode="multiple"
                        value={context.worldFields}
                        onChange={(worldFields) => patchContext({ worldFields })}
                        disabled={controlsLocked}
                        options={Object.entries(worldLabels).map(([value, label]) => ({ value, label, disabled: !project.settings.worldBible[value as keyof NovelWorldBible] }))}
                        placeholder="选择本次相关设定"
                    />
                </label>
                {context.snippets.length ? (
                    <div className="novel-reference-snippets">
                        {context.snippets.map((item) => (
                            <div key={item.id}>
                                <span>{item.title}</span>
                                <Button type="text" aria-label={`取消引用 ${item.title}`} icon={<X className="size-4" />} disabled={controlsLocked} onClick={() => patchContext({ snippets: context.snippets.filter((snippet) => snippet.id !== item.id) })} />
                            </div>
                        ))}
                    </div>
                ) : null}
                <div className="novel-reference-summary" role="status">
                    {preview ? "实际提交" : "已选择"} {displayedReferences.length} 项引用 · {displayedReferences.reduce((sum, item) => sum + item.characters, 0).toLocaleString()} 字
                    {!preview && context.referenceRefs?.length ? `；另选 ${context.referenceRefs.length} 项拆书参考资料` : null}
                    {!preview && context.storyRefs?.length ? `；另选 ${context.storyRefs.length} 章故事记录` : null}
                </div>
                {displayedReferences.length ? (
                    <ul className="novel-reference-list">
                        {displayedReferences.map((item, index) => (
                            <li key={`${item.title}:${index}`}>
                                <span>{item.title}</span>
                                <span>{item.characters.toLocaleString()} 字</span>
                            </li>
                        ))}
                    </ul>
                ) : null}
                {project.settings.writingSkill ? <p className="novel-assistant-note">写作技能：{project.settings.writingSkill.skillName}</p> : null}
            </section>
            {!summary ? <NovelReferencePicker projectId={project.id} value={context.referenceRefs ?? []} onChange={(referenceRefs) => patchContext({ referenceRefs })} disabled={controlsLocked} /> : null}
            {!summary ? <NovelStoryPicker projectId={project.id} chapter={chapter} value={context.storyRefs ?? []} onChange={(storyRefs) => patchContext({ storyRefs })} disabled={controlsLocked} /> : null}
        </>
    );
}
