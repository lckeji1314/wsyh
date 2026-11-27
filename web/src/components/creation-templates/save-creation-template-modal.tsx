import { App, Button, Input, Modal, Upload } from "antd";
import { CloudUpload } from "lucide-react";
import { useEffect, useState } from "react";

import { saveMyCreationTemplate, type CreationTemplate, type CreationTemplateArea, type CreationTemplateConfig, type CreationTemplateTarget, type CreationTemplateVisibility } from "@/services/api/creation-templates";
import { uploadResourceFile } from "@/services/api/resources";
import { resolveWorkbenchResourceURL } from "@/services/api/workbench";

import "./creation-templates.css";

type CanvasTemplateTarget = CreationTemplateTarget;

export function SaveCreationTemplateModal({
    open,
    onClose,
    onSaved,
    editing,
    defaultTitle,
    area,
    launchTarget,
    workbenchToolId,
    canvasProjectId,
    config,
    beforeSave,
}: {
    open: boolean;
    onClose: () => void;
    onSaved?: (template: CreationTemplate) => void;
    editing?: CreationTemplate | null;
    defaultTitle?: string;
    area: CreationTemplateArea;
    launchTarget: CanvasTemplateTarget;
    workbenchToolId?: string;
    canvasProjectId?: string;
    config: CreationTemplateConfig;
    beforeSave?: () => Promise<boolean | void>;
}) {
    const { message } = App.useApp();
    const [title, setTitle] = useState("");
    const [description, setDescription] = useState("");
    const [coverResourceId, setCoverResourceId] = useState("");
    const [coverUrl, setCoverUrl] = useState("");
    const [coverPreviewUrl, setCoverPreviewUrl] = useState("");
    const [visibility, setVisibility] = useState<CreationTemplateVisibility>("private");
    const [uploading, setUploading] = useState(false);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        setTitle(editing?.title || defaultTitle || "");
        setDescription(editing?.description || "");
        setCoverResourceId(editing?.coverResourceId || "");
        setCoverUrl(editing?.coverResourceId ? "" : editing?.coverUrl || "");
        setCoverPreviewUrl(editing?.coverUrl || "");
        setVisibility(editing?.visibility === "public" ? "public" : "private");
    }, [defaultTitle, editing, open]);

    const uploadCover = async (file: File) => {
        setUploading(true);
        try {
            const resource = await uploadResourceFile(file, "image", { fileName: file.name });
            setCoverResourceId(resource.id);
            setCoverUrl("");
            try {
                const url = await resolveWorkbenchResourceURL(resource.id, "original");
                setCoverPreviewUrl(url || "");
            } catch {
                setCoverPreviewUrl("");
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : "封面上传失败");
        } finally {
            setUploading(false);
        }
        return false;
    };

    const save = async () => {
        if (!title.trim()) {
            message.error("请填写模板标题");
            return;
        }
        if (!coverResourceId && !coverUrl.trim()) {
            message.error("请上传封面或填写封面地址");
            return;
        }
        setSaving(true);
        try {
            if (beforeSave) {
                const saved = await beforeSave();
                if (saved === false) return;
            }
            const saved = await saveMyCreationTemplate({
                id: editing?.id,
                title: title.trim(),
                description: description.trim(),
                coverResourceId,
                coverUrl: coverResourceId ? "" : coverUrl.trim(),
                area: editing?.area || area,
                launchTarget: editing?.launchTarget || launchTarget,
                workbenchToolId: editing?.workbenchToolId || workbenchToolId,
                canvasProjectId: editing ? undefined : canvasProjectId,
                config: editing?.config || config,
                visibility,
            });
            message.success(saved.status === "pending" ? "已提交审核，通过后会展示在模板中心" : editing ? "模板已更新" : "已保存到「我的模板」");
            onSaved?.(saved);
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模板保存失败");
        } finally {
            setSaving(false);
        }
    };

    const preview = coverPreviewUrl || coverUrl;

    return (
        <Modal
            title={editing ? "编辑模板" : "保存为模板"}
            open={open}
            onCancel={() => !saving && !uploading && onClose()}
            onOk={() => void save()}
            okText={visibility === "public" ? "提交审核" : "保存"}
            okButtonProps={{ disabled: uploading }}
            cancelButtonProps={{ disabled: saving }}
            confirmLoading={saving}
            maskClosable={!saving && !uploading}
            keyboard={!saving && !uploading}
            closable={!saving && !uploading}
            destroyOnHidden
            width={560}
        >
            <div className="creation-template-save-form">
                <label className="creation-template-save-field">
                    <span>模板标题</span>
                    <Input maxLength={80} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="给这套工作流起个名字" />
                </label>

                <label className="creation-template-save-field">
                    <span>模板描述</span>
                    <Input.TextArea
                        maxLength={200}
                        showCount
                        autoSize={{ minRows: 2, maxRows: 3 }}
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                        placeholder="一句话说明这套模板适合什么场景"
                    />
                </label>

                <div className="creation-template-save-cover">
                    <div className="creation-template-save-cover-preview">{preview ? <img src={preview} alt="" /> : <span>4:5</span>}</div>
                    <div className="creation-template-save-cover-body">
                        <span>封面</span>
                        <Upload accept="image/*" showUploadList={false} beforeUpload={(file) => uploadCover(file)}>
                            <Button icon={<CloudUpload className="size-4" />} loading={uploading}>
                                上传封面
                            </Button>
                        </Upload>
                        <Input
                            maxLength={1024}
                            value={coverUrl}
                            onChange={(event) => {
                                setCoverUrl(event.target.value);
                                setCoverResourceId("");
                                setCoverPreviewUrl(event.target.value);
                            }}
                            placeholder="或填写站内路径 / 公开图片地址"
                        />
                    </div>
                </div>

                <div className="creation-template-save-field">
                    <span>谁可以使用</span>
                    <div className="creation-template-save-visibility" role="radiogroup" aria-label="模板可见性">
                        <button type="button" role="radio" aria-checked={visibility === "private"} aria-pressed={visibility === "private"} onClick={() => setVisibility("private")}>
                            <strong>仅自己</strong>
                            <small>保存在「我的模板」，随时继续使用</small>
                        </button>
                        <button type="button" role="radio" aria-checked={visibility === "public"} aria-pressed={visibility === "public"} onClick={() => setVisibility("public")}>
                            <strong>公开模板</strong>
                            <small>提交审核，通过后展示在模板中心</small>
                        </button>
                    </div>
                </div>

                {launchTarget === "canvas" ? (
                    <p className="creation-template-save-note">画布模板引用的是长期公开分享：之后修改画布内容会直接生效，不会重新审核；删除模板或改为私有也不会自动停止该分享，需要停止时请在分享弹窗手动操作。停止分享后模板将不可用。</p>
                ) : null}
                {launchTarget === "workbench" ? <p className="creation-template-save-note">保存后会保留当前场景、提示词和生成参数，下次打开时恢复到对应工作台工具。</p> : null}
                {visibility === "public" ? <p className="creation-template-save-note">修改已公开的模板后会重新进入审核，审核期间仍可在「我的模板」中使用。</p> : null}
            </div>
        </Modal>
    );
}
