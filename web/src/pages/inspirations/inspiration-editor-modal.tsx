import { Alert, AutoComplete, Button, Form, Input, Radio, Select } from "antd";
import { useRef, useState } from "react";

import { AppModal } from "@/components/ui/product/app-modal";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { normalizeDraft, type InspirationDraft } from "@/stores/use-inspiration-store";

export type InspirationCategoryChoice = { label: string; value: string };

/** 作者和 ID 由服务器决定，编辑器只提交内容与可见性。 */
type FormValues = {
    visibility: "private" | "public";
    title: string;
    description?: string;
    image: string;
    mode: CreationInspiration["mode"];
    category?: string;
    tags?: string;
    ratio?: string;
    prompt: string;
    promptZh?: string;
};

function toFormValues(item: CreationInspiration | null): FormValues {
    return {
        visibility: item?.visibility ?? "private",
        title: item?.title ?? "",
        description: item?.description ?? "",
        image: item?.image ?? "",
        mode: item?.mode ?? "image",
        category: item?.category ?? "",
        tags: item?.tags?.join("，") ?? "",
        ratio: item?.ratio ?? "",
        prompt: item?.prompt ?? "",
        promptZh: item?.promptZh ?? "",
    };
}

export function InspirationEditorModal({
    open,
    item,
    categoryOptions,
    serverSave,
    onClose,
    onSubmit,
}: {
    open: boolean;
    item: CreationInspiration | null;
    categoryOptions: InspirationCategoryChoice[];
    serverSave: boolean;
    onClose: () => void;
    onSubmit: (draft: InspirationDraft, visibility: "private" | "public") => Promise<void>;
}) {
    const [form] = Form.useForm<FormValues>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const submitting = useRef(false);

    const handleOk = async () => {
        if (submitting.current) return;
        submitting.current = true;
        const values = await form.validateFields().catch(() => null);
        if (!values) {
            submitting.current = false;
            return;
        }
        setSaving(true);
        setError("");
        try {
            const tags = (values.tags ?? "")
                .split(/[，,]/)
                .map((tag) => tag.trim())
                .filter(Boolean);
            // 走 store 里同一套收敛规则，表单不做第二套校验。
            const draft = normalizeDraft({
                title: values.title,
                description: values.description ?? "",
                image: values.image,
                mode: values.mode,
                prompt: values.prompt,
                promptZh: values.promptZh,
                category: values.category ?? "",
                ratio: values.ratio,
                ...(tags.length ? { tags } : {}),
            });
            await onSubmit(draft, values.visibility);
            form.resetFields();
            onClose();
        } catch (error) {
            setError(error instanceof Error ? error.message : "保存失败，请稍后重试");
        } finally {
            submitting.current = false;
            setSaving(false);
        }
    };

    return (
        <AppModal
            open={open}
            title={item ? "编辑灵感" : "新建灵感"}
            width={720}
            closable={!saving}
            maskClosable={!saving}
            keyboard={!saving}
            onCancel={() => {
                form.resetFields();
                onClose();
            }}
            afterOpenChange={(visible) => {
                if (visible) {
                    form.setFieldsValue(toFormValues(item));
                    setError("");
                }
            }}
            footer={
                <div className="flex justify-end gap-2">
                    <Button
                        disabled={saving}
                        onClick={() => {
                            form.resetFields();
                            onClose();
                        }}
                    >
                        取消
                    </Button>
                    <Button type="primary" loading={saving} onClick={() => void handleOk()}>
                        {serverSave ? "保存到服务器" : "保存本地改写"}
                    </Button>
                </div>
            }
        >
            {error ? (
                <div className="mb-4" role="alert">
                    <Alert type="error" showIcon title={error} />
                </div>
            ) : null}
            <Form form={form} layout="vertical" initialValues={toFormValues(item)} preserve={false} disabled={saving}>
                {/* 字段较多，不限高的话底部按钮会被顶出视口，提交就点不到了。 */}
                <div className="max-h-[64vh] overflow-y-auto pr-1">
                    {serverSave ? (
                        <Form.Item name="visibility" label="谁可以看到" extra={<span style={{ color: "var(--user-ink-muted)" }}>可随时修改。其他用户只能查看和使用，不能编辑你的灵感。</span>}>
                            <Radio.Group
                                className="flex flex-wrap gap-y-2"
                                options={[
                                    { label: "私有 · 仅自己可见", value: "private" },
                                    { label: "公开 · 登录用户可见", value: "public" },
                                ]}
                            />
                        </Form.Item>
                    ) : (
                        <p className="mb-4 text-sm text-foreground/70">外部目录的改写仅保存在当前浏览器，不会修改原始内容。</p>
                    )}
                    <Form.Item name="title" label="标题" rules={[{ required: true, message: "请填写标题" }]}>
                        <Input placeholder="例如：护肤品质感广告主视觉" maxLength={80} />
                    </Form.Item>
                    <Form.Item name="description" label="一句话描述">
                        <Input placeholder="卡片上铺两行，说明这个提示词适合做什么" maxLength={120} />
                    </Form.Item>
                    <Form.Item
                        name="image"
                        label="封面地址"
                        extra={serverSave ? <span style={{ color: "var(--user-ink-muted)" }}>使用可公开访问的图片链接或本站内置灵感图片，暂不支持私人素材链接。</span> : undefined}
                        rules={[{ required: true, message: "请填写封面图片地址" }]}
                    >
                        <Input placeholder="https:// 开头的图片地址，或 /inspirations/ 下的静态图片路径" maxLength={1000} />
                    </Form.Item>
                    <div className="grid gap-x-4 sm:grid-cols-3">
                        <Form.Item name="mode" label="创作类型" rules={[{ required: true }]}>
                            <Select
                                options={[
                                    { label: "图片", value: "image" },
                                    { label: "视频", value: "video" },
                                    { label: "文本", value: "text" },
                                ]}
                            />
                        </Form.Item>
                        <Form.Item
                            name="category"
                            label="分类（可选）"
                            getValueProps={(value) => ({ value: categoryOptions.find((option) => option.value === value)?.label ?? value ?? "" })}
                            getValueFromEvent={(value: string) => categoryOptions.find((option) => option.label === value)?.value ?? value}
                        >
                            <AutoComplete
                                allowClear
                                placeholder="选择已有分类或输入新分类"
                                styles={{ input: { color: "var(--user-ink)", caretColor: "var(--user-ink)" } }}
                                options={categoryOptions}
                                filterOption={(input, option) =>
                                    String(option?.label ?? option?.value ?? "")
                                        .toLowerCase()
                                        .includes(input.trim().toLowerCase())
                                }
                            />
                        </Form.Item>
                        <Form.Item name="ratio" label="画面比例">
                            <Input placeholder="例如 16:9" maxLength={12} />
                        </Form.Item>
                    </div>
                    <Form.Item name="tags" label="标签" extra="用逗号分隔，最多六个">
                        <Input placeholder="电商产品，海报排版" maxLength={120} />
                    </Form.Item>
                    <Form.Item name="prompt" label="提示词正文" rules={[{ required: true, message: "请填写提示词正文" }]}>
                        <Input.TextArea rows={6} placeholder="粘贴完整提示词；外部英文提示词也可以直接放这里" />
                    </Form.Item>
                    <Form.Item name="promptZh" label="中文正文（可选）" extra="填了以后，卡片和「用这个创意创作」会优先用中文这版">
                        <Input.TextArea rows={4} placeholder="中文改写版，留空则只用上面的正文" />
                    </Form.Item>
                </div>
            </Form>
        </AppModal>
    );
}
