import { Button, Input, InputNumber, Select } from "antd";
import { useId, useState } from "react";
import type { WorkbenchReferenceSlot, WorkbenchTemplateField, WorkbenchTemplateValue, WorkbenchTemplateValues } from "@/services/api/workbench";

export function WorkbenchTemplateForm({
    fields,
    values,
    slots,
    fieldIssues,
    prompt,
    maxChars,
    onChange,
    onFreeEdit,
    allowFreeEdit = true,
}: {
    fields: WorkbenchTemplateField[];
    values: WorkbenchTemplateValues;
    slots: WorkbenchReferenceSlot[];
    fieldIssues: Record<string, string>;
    prompt: string;
    maxChars: number;
    onChange: (key: string, value: WorkbenchTemplateValue | undefined) => void;
    onFreeEdit: () => void;
    allowFreeEdit?: boolean;
}) {
    const id = useId();
    const [touched, setTouched] = useState<Set<string>>(() => new Set());
    const update = (key: string, value: WorkbenchTemplateValue | undefined) => {
        setTouched((current) => new Set(current).add(key));
        onChange(key, value);
    };
    return (
        <div className="wb-template-form">
            <p className="wb-muted-note">填写模板内容，素材在上方对应位置选择。生成描述会随填写内容更新。</p>
            {fields.map((field, index) => {
                const controlId = `${id}-field-${index}`;
                const helpId = `${controlId}-help`;
                const errorId = `${controlId}-error`;
                const value = Object.hasOwn(values, field.key) ? values[field.key] : field.defaultValue;
                const issue = fieldIssues[field.key] && (touched.has(field.key) || Boolean(field.required && (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)))) ? fieldIssues[field.key] : "";
                const accessibility = {
                    id: controlId,
                    "aria-describedby": [field.help || field.type === "media" ? helpId : "", issue ? errorId : ""].filter(Boolean).join(" ") || undefined,
                    "aria-invalid": Boolean(issue),
                    "aria-required": Boolean(field.required),
                };
                const options = field.options || [];
                return (
                    <div className="wb-template-field" key={field.key}>
                        <label htmlFor={field.type === "media" ? undefined : controlId} className="wb-field-label">
                            {field.label}
                            <span className="wb-template-required">{field.required ? "必填" : "可选"}</span>
                        </label>
                        {field.type === "media" ? (
                            <p id={helpId} className="wb-muted-note">
                                使用素材区“{slots.find((slot) => slot.key === field.slotKey)?.name || field.label}”中的素材{field.help ? `；${field.help}` : ""}。
                            </p>
                        ) : field.type === "textarea" ? (
                            <Input.TextArea {...accessibility} rows={4} maxLength={field.maxLength} value={typeof value === "string" ? value : ""} status={issue ? "error" : undefined} onChange={(event) => update(field.key, event.target.value)} />
                        ) : field.type === "select" || field.type === "multiselect" ? (
                            <Select
                                {...accessibility}
                                className="w-full"
                                mode={field.type === "multiselect" ? "multiple" : undefined}
                                options={options}
                                value={field.type === "multiselect" ? (Array.isArray(value) ? value : []) : typeof value === "string" && value ? value : undefined}
                                allowClear
                                placeholder={`请选择${field.label}`}
                                status={issue ? "error" : undefined}
                                onChange={(next: string | string[] | undefined) => update(field.key, next)}
                            />
                        ) : field.type === "number" ? (
                            <InputNumber
                                {...accessibility}
                                className="w-full"
                                min={field.min}
                                max={field.max}
                                value={typeof value === "number" ? value : null}
                                status={issue ? "error" : undefined}
                                onChange={(next) => update(field.key, next ?? undefined)}
                            />
                        ) : field.type === "boolean" ? (
                            <Select
                                {...accessibility}
                                className="w-full"
                                value={typeof value === "boolean" ? String(value) : undefined}
                                options={[
                                    { value: "true", label: field.trueText || "是" },
                                    { value: "false", label: field.falseText || "否" },
                                ]}
                                allowClear
                                placeholder={`请选择${field.label}`}
                                status={issue ? "error" : undefined}
                                onChange={(next: string | undefined) => update(field.key, next === undefined ? undefined : next === "true")}
                            />
                        ) : (
                            <Input {...accessibility} maxLength={field.maxLength} value={typeof value === "string" ? value : ""} status={issue ? "error" : undefined} onChange={(event) => update(field.key, event.target.value)} />
                        )}
                        {field.help && field.type !== "media" ? (
                            <p id={helpId} className="wb-muted-note">
                                {field.help}
                            </p>
                        ) : null}
                        {issue ? (
                            <p id={errorId} role="alert" className="wb-template-error">
                                {issue}
                            </p>
                        ) : null}
                    </div>
                );
            })}
            <details className="wb-template-preview">
                <summary>
                    查看完整生成描述{" "}
                    <span>
                        {prompt.length.toLocaleString("zh-CN")} / {maxChars.toLocaleString("zh-CN")}
                    </span>
                </summary>
                <div className="wb-template-preview-body">
                    <p className="wb-template-preview-text">{prompt || "填写后将在这里显示完整描述。"}</p>
                    {allowFreeEdit ? (
                        <>
                            <Button onClick={onFreeEdit}>转为自由编辑</Button>
                            <p className="wb-muted-note">转为自由编辑后，可直接修改完整描述。</p>
                        </>
                    ) : null}
                </div>
            </details>
        </div>
    );
}
