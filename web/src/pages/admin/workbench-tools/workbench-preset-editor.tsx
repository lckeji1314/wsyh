import { Button, Form, Input, InputNumber, Select, Switch } from "antd";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentRef } from "react";
import { compileWorkbenchTemplate, mergeWorkbenchTemplateValues, validateWorkbenchTemplateDefinition } from "@/lib/workbench-template";
import type { WorkbenchPromptPreset, WorkbenchReferenceSlot, WorkbenchTemplateField, WorkbenchTemplateValues } from "@/services/api/workbench";

const FIELD_TYPES: Array<{ value: WorkbenchTemplateField["type"]; label: string }> = [
    { value: "text", label: "短文本" },
    { value: "textarea", label: "多行文本" },
    { value: "select", label: "单选" },
    { value: "multiselect", label: "多选" },
    { value: "number", label: "数字" },
    { value: "boolean", label: "开关" },
    { value: "media", label: "素材引用" },
];

function FieldValueInput({
    field,
    value,
    onChange,
    id,
    disabled,
}: {
    field: WorkbenchTemplateField;
    value: WorkbenchTemplateValues[string] | undefined;
    onChange: (value: WorkbenchTemplateValues[string] | undefined) => void;
    id: string;
    disabled?: boolean;
}) {
    if (field.type === "number") return <InputNumber id={id} value={typeof value === "number" ? value : null} min={field.min} max={field.max} disabled={disabled} onChange={(next) => onChange(next ?? undefined)} />;
    if (field.type === "boolean")
        return (
            <Select
                id={id}
                allowClear
                value={typeof value === "boolean" ? String(value) : undefined}
                disabled={disabled}
                options={[
                    { value: "true", label: field.trueText || "是" },
                    { value: "false", label: field.falseText || "否" },
                ]}
                onChange={(next) => onChange(next === undefined ? undefined : next === "true")}
                placeholder="未设置"
            />
        );
    if (field.type === "select" || field.type === "multiselect")
        return (
            <Select
                id={id}
                allowClear
                mode={field.type === "multiselect" ? "multiple" : undefined}
                value={field.type === "multiselect" ? (Array.isArray(value) ? value : []) : typeof value === "string" ? value : undefined}
                disabled={disabled}
                options={field.options || []}
                onChange={(next) => onChange(next)}
                placeholder="请选择"
            />
        );
    if (field.type === "textarea") return <Input.TextArea id={id} rows={3} value={typeof value === "string" ? value : ""} maxLength={field.maxLength || 12000} disabled={disabled} onChange={(event) => onChange(event.target.value)} />;
    return <Input id={id} value={typeof value === "string" ? value : ""} maxLength={field.maxLength || 12000} disabled={disabled} onChange={(event) => onChange(event.target.value)} />;
}

function FieldEditor({
    field,
    index,
    count,
    slots,
    disabled,
    onChange,
    onMove,
    onRemove,
    onInsert,
}: {
    field: WorkbenchTemplateField;
    index: number;
    count: number;
    slots: WorkbenchReferenceSlot[];
    disabled: boolean;
    onChange: (patch: Partial<WorkbenchTemplateField>) => void;
    onMove: (direction: -1 | 1) => void;
    onRemove: () => void;
    onInsert: () => void;
}) {
    const id = useId();
    const [keyDraft, setKeyDraft] = useState(field.key);
    useEffect(() => setKeyDraft(field.key), [field.key]);
    const hasOptions = field.type === "select" || field.type === "multiselect";
    const changeType = (type: WorkbenchTemplateField["type"]) =>
        onChange({
            type,
            defaultValue: type === "boolean" ? false : undefined,
            options: type === "select" || type === "multiselect" ? [{ label: "选项一", value: "选项一" }] : undefined,
            slotKey: type === "media" ? slots[0]?.key : undefined,
            min: undefined,
            max: undefined,
            maxLength: undefined,
            trueText: undefined,
            falseText: undefined,
        });
    return (
        <div className="admin-workbench-template-field">
            <div className="admin-workbench-template-field-header">
                <strong>
                    {index + 1}. {field.label || "未命名字段"}
                </strong>
                <div className="admin-workbench-template-actions">
                    <Button size="small" disabled={disabled || !field.key.trim()} onClick={onInsert}>
                        插入占位符
                    </Button>
                    <Button size="small" aria-label={`上移字段 ${field.label || index + 1}`} icon={<ArrowUp className="size-3.5" />} disabled={disabled || index === 0} onClick={() => onMove(-1)} />
                    <Button size="small" aria-label={`下移字段 ${field.label || index + 1}`} icon={<ArrowDown className="size-3.5" />} disabled={disabled || index === count - 1} onClick={() => onMove(1)} />
                    <Button size="small" danger aria-label={`移除字段 ${field.label || index + 1}`} icon={<Trash2 className="size-3.5" />} disabled={disabled} onClick={onRemove} />
                </div>
            </div>
            <div className="admin-workbench-template-grid">
                <Form.Item label="显示名称" htmlFor={`${id}-label`}>
                    <Input id={`${id}-label`} value={field.label} maxLength={120} disabled={disabled} onChange={(event) => onChange({ label: event.target.value })} />
                </Form.Item>
                <Form.Item label="占位符标识" htmlFor={`${id}-key`} extra="支持中文、字母、数字、下划线和短横线，不能以数字开头，也不支持空格。修改后同步已有占位符。">
                    <Input
                        id={`${id}-key`}
                        value={keyDraft}
                        maxLength={64}
                        disabled={disabled}
                        onChange={(event) => setKeyDraft(event.target.value)}
                        onBlur={() => {
                            const key = keyDraft.trim();
                            if (!key) setKeyDraft(field.key);
                            else if (key !== field.key) onChange({ key });
                        }}
                        onKeyDown={(event) => {
                            if (event.key === "Enter") {
                                event.preventDefault();
                                event.currentTarget.blur();
                            }
                        }}
                    />
                </Form.Item>
                <Form.Item label="填写方式" htmlFor={`${id}-type`}>
                    <Select id={`${id}-type`} value={field.type} options={FIELD_TYPES} disabled={disabled} onChange={changeType} />
                </Form.Item>
                <Form.Item label="必填" htmlFor={`${id}-required`}>
                    <Switch id={`${id}-required`} checked={Boolean(field.required)} disabled={disabled} onChange={(required) => onChange({ required })} />
                </Form.Item>
            </div>
            {field.type === "media" ? (
                <Form.Item label="绑定素材槽位" htmlFor={`${id}-slot`} extra="素材仍由用户上传或从素材库选择；提示词自动引用对应素材编号。">
                    <Select
                        id={`${id}-slot`}
                        value={field.slotKey}
                        disabled={disabled}
                        options={slots.map((slot) => ({ value: slot.key, label: slot.name || "未命名素材槽位" }))}
                        onChange={(slotKey) => onChange({ slotKey })}
                        placeholder="先在“用户需要提供什么”中添加素材槽位"
                    />
                </Form.Item>
            ) : (
                <>
                    {hasOptions && (
                        <div className="admin-workbench-template-options">
                            <div className="admin-workbench-template-field-header">
                                <strong>选项</strong>
                                <Button size="small" disabled={disabled || (field.options?.length || 0) >= 50} icon={<Plus className="size-3.5" />} onClick={() => onChange({ options: [...(field.options || []), { label: "", value: "" }] })}>
                                    添加选项
                                </Button>
                            </div>
                            {(field.options || []).map((option, optionIndex) => (
                                <div className="admin-workbench-template-option" key={optionIndex}>
                                    <Form.Item label="显示文字" htmlFor={`${id}-option-label-${optionIndex}`}>
                                        <Input
                                            id={`${id}-option-label-${optionIndex}`}
                                            value={option.label}
                                            maxLength={120}
                                            disabled={disabled}
                                            onChange={(event) => onChange({ options: field.options?.map((item, i) => (i === optionIndex ? { ...item, label: event.target.value } : item)) })}
                                        />
                                    </Form.Item>
                                    <Form.Item label="写入提示词的内容" htmlFor={`${id}-option-value-${optionIndex}`}>
                                        <Input
                                            id={`${id}-option-value-${optionIndex}`}
                                            value={option.value}
                                            maxLength={500}
                                            disabled={disabled}
                                            onChange={(event) => onChange({ options: field.options?.map((item, i) => (i === optionIndex ? { ...item, value: event.target.value } : item)) })}
                                        />
                                    </Form.Item>
                                    <Button
                                        size="small"
                                        danger
                                        aria-label={`移除选项 ${optionIndex + 1}`}
                                        disabled={disabled}
                                        icon={<Trash2 className="size-3.5" />}
                                        onClick={() => onChange({ options: field.options?.filter((_, i) => i !== optionIndex) })}
                                    />
                                </div>
                            ))}
                        </div>
                    )}
                    <Form.Item label="默认值" htmlFor={`${id}-default`} extra="不设置则由用户填写。">
                        <FieldValueInput id={`${id}-default`} field={field} value={field.defaultValue} disabled={disabled} onChange={(defaultValue) => onChange({ defaultValue })} />
                    </Form.Item>
                </>
            )}
            <details className="admin-workbench-template-details">
                <summary>填写说明与输出规则</summary>
                <Form.Item label="填写说明" htmlFor={`${id}-help`}>
                    <Input id={`${id}-help`} value={field.help || ""} maxLength={500} disabled={disabled} onChange={(event) => onChange({ help: event.target.value })} />
                </Form.Item>
                <div className="admin-workbench-template-grid">
                    <Form.Item label="非空时添加的前缀" htmlFor={`${id}-prefix`} extra="例如“补充要求：”。字段留空时不输出前后缀。">
                        <Input id={`${id}-prefix`} value={field.prefix || ""} maxLength={500} disabled={disabled} onChange={(event) => onChange({ prefix: event.target.value })} />
                    </Form.Item>
                    <Form.Item label="非空时添加的后缀" htmlFor={`${id}-suffix`}>
                        <Input id={`${id}-suffix`} value={field.suffix || ""} maxLength={500} disabled={disabled} onChange={(event) => onChange({ suffix: event.target.value })} />
                    </Form.Item>
                    {(field.type === "text" || field.type === "textarea") && (
                        <Form.Item label="最多字符数" htmlFor={`${id}-length`}>
                            <InputNumber id={`${id}-length`} min={1} max={12000} precision={0} value={field.maxLength ?? null} placeholder="12000" disabled={disabled} onChange={(maxLength) => onChange({ maxLength: maxLength ?? undefined })} />
                        </Form.Item>
                    )}
                    {field.type === "number" && (
                        <>
                            <Form.Item label="最小值" htmlFor={`${id}-min`}>
                                <InputNumber id={`${id}-min`} value={field.min ?? null} disabled={disabled} onChange={(min) => onChange({ min: min ?? undefined })} />
                            </Form.Item>
                            <Form.Item label="最大值" htmlFor={`${id}-max`}>
                                <InputNumber id={`${id}-max`} value={field.max ?? null} disabled={disabled} onChange={(max) => onChange({ max: max ?? undefined })} />
                            </Form.Item>
                        </>
                    )}
                    {field.type === "boolean" && (
                        <>
                            <Form.Item label="开启时写入" htmlFor={`${id}-true`}>
                                <Input id={`${id}-true`} value={field.trueText ?? "是"} maxLength={500} disabled={disabled} onChange={(event) => onChange({ trueText: event.target.value })} />
                            </Form.Item>
                            <Form.Item label="关闭时写入" htmlFor={`${id}-false`}>
                                <Input id={`${id}-false`} value={field.falseText ?? "否"} maxLength={500} disabled={disabled} onChange={(event) => onChange({ falseText: event.target.value })} />
                            </Form.Item>
                        </>
                    )}
                </div>
            </details>
        </div>
    );
}

export function WorkbenchPresetEditor({
    preset,
    index,
    slots,
    disabled,
    removable,
    onChange,
    onRemove,
}: {
    preset: WorkbenchPromptPreset;
    index: number;
    slots: WorkbenchReferenceSlot[];
    disabled: boolean;
    removable: boolean;
    onChange: (patch: Partial<WorkbenchPromptPreset>) => void;
    onRemove: () => void;
}) {
    const id = useId();
    const textarea = useRef<ComponentRef<typeof Input.TextArea>>(null);
    const selection = useRef<{ start: number; end: number } | null>(null);
    const [previewValues, setPreviewValues] = useState<WorkbenchTemplateValues>({});
    const [previewSlots, setPreviewSlots] = useState<Record<string, { count: number; kind: "image" | "video" | "audio" }>>({});
    const rememberSelection = (target: HTMLTextAreaElement) => {
        selection.current = { start: target.selectionStart, end: target.selectionEnd };
    };
    const fields = preset.fields || [];
    const definitionIssues = validateWorkbenchTemplateDefinition(preset.promptTemplate, fields, slots);
    const values: WorkbenchTemplateValues = { ...mergeWorkbenchTemplateValues([], {}, fields), ...previewValues };
    const mediaSlots = slots.filter((slot) => fields.some((field) => field.type === "media" && field.slotKey === slot.key));
    const previewReferences = mediaSlots.flatMap((slot) => {
        const setting = previewSlots[slot.key];
        const kind = setting && slot.mediaTypes.includes(setting.kind) ? setting.kind : slot.mediaTypes[0];
        if (!kind) return [];
        const count = Math.max(0, Math.min(slot.maxCount, setting?.count ?? Math.max(1, slot.minCount)));
        return Array.from({ length: count }, (_, item) => ({ kind, slotKey: slot.key, resourceId: `preview-${slot.key}-${item}` }));
    });
    const compiled = compileWorkbenchTemplate({ template: preset.promptTemplate, fields, values, references: previewReferences });
    const replaceFields = (next: WorkbenchTemplateField[]) => {
        setPreviewValues((current) => mergeWorkbenchTemplateValues(fields, current, next));
        onChange({ fields: next });
    };
    const updateField = (fieldIndex: number, patch: Partial<WorkbenchTemplateField>) => {
        const field = fields[fieldIndex];
        const next = fields.map((item, i) => (i === fieldIndex ? { ...item, ...patch } : item));
        setPreviewValues((current) => mergeWorkbenchTemplateValues(fields, current, next));
        // A label can change freely; changing the stable key updates its existing tokens as well.
        const promptTemplate =
            patch.key && field.key && !fields.some((item, i) => i !== fieldIndex && item.key === patch.key)
                ? preset.promptTemplate.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (token, key: string) => (key.trim() === field.key ? `{{${patch.key}}}` : token))
                : preset.promptTemplate;
        onChange({ fields: next, promptTemplate });
    };
    const insert = (key: string) => {
        const token = `{{${key}}}`;
        const start = Math.min(selection.current?.start ?? preset.promptTemplate.length, preset.promptTemplate.length);
        const end = Math.min(selection.current?.end ?? start, preset.promptTemplate.length);
        onChange({ promptTemplate: preset.promptTemplate.slice(0, start) + token + preset.promptTemplate.slice(end) });
        selection.current = { start: start + token.length, end: start + token.length };
        requestAnimationFrame(() => {
            textarea.current?.focus();
            textarea.current?.resizableTextArea?.textArea.setSelectionRange(start + token.length, start + token.length);
        });
    };
    const addField = () => {
        let number = fields.length + 1;
        while (fields.some((field) => field.key === `字段${number}`)) number += 1;
        const field: WorkbenchTemplateField = { key: `字段${number}`, label: `字段${number}`, type: "text" };
        onChange({ fields: [...fields, field], promptTemplate: `${preset.promptTemplate.trimEnd()}${preset.promptTemplate.trim() ? "\n" : ""}{{${field.key}}}` });
    };
    return (
        <section className="admin-workbench-preset-editor" aria-label={`预设 ${index + 1}`}>
            <div className="admin-workbench-template-field-header">
                <strong>预设 {index + 1}</strong>
                <div className="admin-workbench-template-actions">
                    <label htmlFor={`${id}-enabled`}>启用</label>
                    <Switch id={`${id}-enabled`} checked={preset.enabled !== false} disabled={disabled} onChange={(enabled) => onChange({ enabled })} />
                    {removable && (
                        <Button danger size="small" disabled={disabled} onClick={onRemove}>
                            移除预设
                        </Button>
                    )}
                </div>
            </div>
            <div className="admin-workbench-template-grid">
                <Form.Item label="预设名称" htmlFor={`${id}-name`}>
                    <Input id={`${id}-name`} maxLength={120} value={preset.name} disabled={disabled} onChange={(event) => onChange({ name: event.target.value })} />
                </Form.Item>
                <Form.Item label="简介" htmlFor={`${id}-summary`}>
                    <Input id={`${id}-summary`} maxLength={500} value={preset.summary || ""} disabled={disabled} onChange={(event) => onChange({ summary: event.target.value })} />
                </Form.Item>
            </div>
            <Form.Item label="提示词模板" htmlFor={`${id}-template`} extra="添加字段后，使用 {{字段标识}} 引用填写内容；同一字段可重复引用。">
                <Input.TextArea
                    id={`${id}-template`}
                    ref={textarea}
                    rows={5}
                    maxLength={12000}
                    value={preset.promptTemplate}
                    disabled={disabled}
                    onClick={(event) => rememberSelection(event.currentTarget)}
                    onKeyUp={(event) => rememberSelection(event.currentTarget)}
                    onSelect={(event) => {
                        rememberSelection(event.currentTarget);
                    }}
                    onChange={(event) => onChange({ promptTemplate: event.target.value })}
                />
            </Form.Item>
            <details className="admin-workbench-template-details">
                <summary>
                    填写字段 <span>{fields.length} / 30</span>
                </summary>
                <p className="admin-workbench-template-help">用户选择此预设后，按下面的字段填写内容。素材字段绑定上方已配置的输入槽位。</p>
                {fields.map((field, fieldIndex) => (
                    <FieldEditor
                        key={fieldIndex}
                        field={field}
                        index={fieldIndex}
                        count={fields.length}
                        slots={slots}
                        disabled={disabled}
                        onChange={(patch) => updateField(fieldIndex, patch)}
                        onInsert={() => insert(field.key)}
                        onRemove={() => {
                            const next = fields.filter((_, i) => i !== fieldIndex);
                            setPreviewValues((current) => mergeWorkbenchTemplateValues(fields, current, next));
                            const promptTemplate = next.some((item) => item.key === field.key) ? preset.promptTemplate : preset.promptTemplate.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (token, key: string) => (key.trim() === field.key ? "" : token));
                            onChange({ fields: next, promptTemplate });
                        }}
                        onMove={(direction) => {
                            const next = [...fields];
                            [next[fieldIndex], next[fieldIndex + direction]] = [next[fieldIndex + direction], next[fieldIndex]];
                            replaceFields(next);
                        }}
                    />
                ))}
                <Button disabled={disabled || fields.length >= 30} icon={<Plus className="size-3.5" />} onClick={addField}>
                    添加填写字段
                </Button>
            </details>
            {definitionIssues.length > 0 && (
                <div className="admin-workbench-template-errors" role="status">
                    <strong>保存前需要处理</strong>
                    <ul>
                        {definitionIssues.map((issue, issueIndex) => (
                            <li key={issueIndex}>{issue}</li>
                        ))}
                    </ul>
                </div>
            )}
            {fields.length === 0 && /\{\{\s*[^{}]+?\s*\}\}/.test(preset.promptTemplate) && <p className="admin-workbench-template-help">当前没有配置填写字段；提示词中的双花括号将作为普通文字提交。需要用户填写时，请添加对应字段。</p>}
            <details className="admin-workbench-template-details">
                <summary>试填与提示词预览</summary>
                <p className="admin-workbench-template-help">试填只用于检查此模板，不会保存为默认值，也不会提交生成。</p>
                <Button
                    size="small"
                    disabled={disabled}
                    onClick={() => {
                        setPreviewValues({});
                        setPreviewSlots({});
                    }}
                >
                    恢复默认试填值
                </Button>
                <div className="admin-workbench-template-grid">
                    {fields
                        .filter((field) => field.type !== "media")
                        .map((field, fieldIndex) => (
                            <Form.Item
                                key={fieldIndex}
                                label={field.label || field.key}
                                required={field.required}
                                htmlFor={`${id}-preview-${fieldIndex}`}
                                help={compiled.fieldIssues[field.key] || field.help}
                                validateStatus={compiled.fieldIssues[field.key] ? "error" : undefined}
                            >
                                <FieldValueInput id={`${id}-preview-${fieldIndex}`} field={field} value={values[field.key]} disabled={disabled} onChange={(value) => setPreviewValues((current) => ({ ...current, [field.key]: value ?? "" }))} />
                            </Form.Item>
                        ))}
                </div>
                {mediaSlots.length > 0 && (
                    <div className="admin-workbench-template-preview-media">
                        <strong>模拟素材数量</strong>
                        <p className="admin-workbench-template-help">仅预览素材编号；实际生成时使用用户上传的素材。</p>
                        {mediaSlots.map((slot) => (
                            <div className="admin-workbench-template-option" key={slot.key}>
                                <Form.Item label={slot.name} htmlFor={`${id}-preview-slot-${slot.key}`}>
                                    <InputNumber
                                        id={`${id}-preview-slot-${slot.key}`}
                                        min={0}
                                        max={slot.maxCount}
                                        precision={0}
                                        value={previewSlots[slot.key]?.count ?? Math.max(1, slot.minCount)}
                                        disabled={disabled}
                                        onChange={(count) => setPreviewSlots((current) => ({ ...current, [slot.key]: { kind: current[slot.key]?.kind || slot.mediaTypes[0], count: count ?? 0 } }))}
                                    />
                                </Form.Item>
                                <Form.Item label="素材类型" htmlFor={`${id}-preview-kind-${slot.key}`}>
                                    <Select
                                        id={`${id}-preview-kind-${slot.key}`}
                                        value={previewSlots[slot.key]?.kind || slot.mediaTypes[0]}
                                        options={slot.mediaTypes.map((kind) => ({ value: kind, label: kind === "image" ? "图片" : kind === "video" ? "视频" : "音频" }))}
                                        disabled={disabled}
                                        onChange={(kind) => setPreviewSlots((current) => ({ ...current, [slot.key]: { count: current[slot.key]?.count ?? Math.max(1, slot.minCount), kind } }))}
                                    />
                                </Form.Item>
                            </div>
                        ))}
                    </div>
                )}
                {compiled.issues.length > 0 && (
                    <p className="admin-workbench-template-errors" role="status">
                        {compiled.issues.join("；")}
                    </p>
                )}
                <Form.Item label="最终提示词" htmlFor={`${id}-preview-output`}>
                    <Input.TextArea id={`${id}-preview-output`} readOnly rows={6} value={compiled.prompt} placeholder="填写内容后查看组合结果" />
                </Form.Item>
            </details>
        </section>
    );
}
