import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button } from "antd";
import { LayoutTemplate, Pencil, Search, Trash2 } from "lucide-react";
import { useDeferredValue, useState } from "react";

import { CreationTemplateCard, CreationTemplateSkeleton } from "@/components/creation-templates/creation-template-rail";
import { SaveCreationTemplateModal } from "@/components/creation-templates/save-creation-template-modal";
import { useCreationTemplateLaunch } from "@/components/creation-templates/use-creation-template-launch";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { deleteMyCreationTemplate, listCreationTemplates, listMyCreationTemplates, type CreationTemplate, type CreationTemplateArea } from "@/services/api/creation-templates";
import { useUserStore } from "@/stores/use-user-store";

import "./templates.css";

const filters: Array<{ value: "all" | CreationTemplateArea; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图片" },
    { value: "video", label: "视频" },
    { value: "canvas", label: "画布" },
    { value: "ecommerce", label: "电商" },
];

const areaLabels: Record<CreationTemplateArea, string> = {
    image: "图片",
    video: "视频",
    text: "文本",
    canvas: "画布",
    ecommerce: "电商",
};

function myTemplateState(template: CreationTemplate) {
    if (template.visibility !== "public") return { label: "仅自己", tone: "neutral" };
    if (template.status === "pending") return { label: "审核中", tone: "pending" };
    if (template.status === "rejected") return { label: "未通过", tone: "danger" };
    return { label: "已公开", tone: "success" };
}

function myTemplateTargetLabel(template: CreationTemplate) {
    if (template.launchTarget === "canvas") return "画布";
    if (template.launchTarget === "ecommerce") return "电商";
    if (template.launchTarget === "workbench") return template.area === "video" ? "影视创作" : "图片生成";
    return "创作页";
}

export default function TemplatesPage() {
    const { message, modal } = App.useApp();
    const queryClient = useQueryClient();
    const user = useUserStore((state) => state.user);
    const { openAuth } = useAuthEntry();
    const [view, setView] = useState<"public" | "mine">("public");
    const [area, setArea] = useState<"all" | CreationTemplateArea>("all");
    const [search, setSearch] = useState("");
    const [editorOpen, setEditorOpen] = useState(false);
    const [editing, setEditing] = useState<CreationTemplate | null>(null);
    const deferredSearch = useDeferredValue(search.trim());
    const { launch, launchingId } = useCreationTemplateLaunch();
    const templates = useQuery({
        queryKey: ["creation-templates", "center", area, deferredSearch],
        queryFn: ({ signal }) => listCreationTemplates({ area: area === "all" ? undefined : area, q: deferredSearch || undefined, limit: 48 }, signal),
        staleTime: 60_000,
        retry: false,
        enabled: view === "public",
    });
    const mine = useQuery({
        queryKey: ["creation-templates", "mine", user?.id],
        queryFn: ({ signal }) => listMyCreationTemplates(signal),
        staleTime: 15_000,
        retry: false,
        enabled: view === "mine" && Boolean(user),
    });

    const switchView = (next: "public" | "mine") => {
        setView(next);
        if (next === "mine" && !user) openAuth({ preferDialog: true });
    };

    const invalidateTemplates = () => void queryClient.invalidateQueries({ queryKey: ["creation-templates"] });

    const edit = (template: CreationTemplate) => {
        setEditing(template);
        setEditorOpen(true);
    };

    const remove = (template: CreationTemplate) => {
        modal.confirm({
            title: "删除模板",
            content: `确定删除「${template.title}」？删除后不能恢复。`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteMyCreationTemplate(template.id);
                    message.success("模板已删除");
                    invalidateTemplates();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "模板删除失败");
                }
            },
        });
    };

    const mineTemplates = (mine.data || []).filter((template) => !deferredSearch || template.title.toLowerCase().includes(deferredSearch.toLowerCase()));

    return (
        <div className="creation-template-center">
            <div className="creation-template-center-stage">
                <header className="creation-template-hero">
                    <div className="creation-template-hero-copy">
                        <span className="creation-template-kicker">
                            <LayoutTemplate aria-hidden="true" />
                            模板库
                        </span>
                        <h1>创作模板</h1>
                        <p>从一套成熟的工作流开始，也可以把自己的场景、提示词和参数留成模板。</p>
                    </div>
                    <label className="creation-template-search">
                        <Search aria-hidden="true" />
                        <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索创作模板" aria-label="搜索创作模板" />
                    </label>
                </header>

                <div className="creation-template-toolbar">
                    <div className="creation-template-tabs" role="tablist" aria-label="模板范围">
                        <button type="button" role="tab" aria-selected={view === "public"} onClick={() => switchView("public")}>
                            公开模板
                        </button>
                        <button type="button" role="tab" aria-selected={view === "mine"} onClick={() => switchView("mine")}>
                            我的模板
                        </button>
                    </div>

                    {view === "public" ? (
                        <div className="creation-template-filters" role="group" aria-label="按类型筛选模板">
                            {filters.map((filter) => (
                                <button key={filter.value} type="button" aria-pressed={area === filter.value} onClick={() => setArea(filter.value)}>
                                    {filter.label}
                                </button>
                            ))}
                        </div>
                    ) : null}
                </div>

                {view === "public" ? (
                    <>
                        {templates.isError ? (
                            <div className="creation-template-state" role="alert">
                                <span className="creation-template-state-icon">
                                    <LayoutTemplate aria-hidden="true" />
                                </span>
                                <p>模板加载失败</p>
                                <button type="button" onClick={() => void templates.refetch()}>
                                    重试
                                </button>
                            </div>
                        ) : templates.isPending ? (
                            <div className="creation-template-center-grid">
                                {Array.from({ length: 8 }, (_, index) => (
                                    <CreationTemplateSkeleton key={index} />
                                ))}
                            </div>
                        ) : !templates.data?.length ? (
                            <div className="creation-template-state">
                                <span className="creation-template-state-icon">
                                    <LayoutTemplate aria-hidden="true" />
                                </span>
                                <p>没有找到模板</p>
                                {search || area !== "all" ? (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setSearch("");
                                            setArea("all");
                                        }}
                                    >
                                        查看全部
                                    </button>
                                ) : null}
                            </div>
                        ) : (
                            <div className="creation-template-center-grid">
                                {templates.data.map((template) => (
                                    <CreationTemplateCard key={template.id} template={template} onLaunch={launch} launching={launchingId === template.id} />
                                ))}
                            </div>
                        )}
                    </>
                ) : !user ? (
                    <div className="creation-template-state">
                        <span className="creation-template-state-icon">
                            <LayoutTemplate aria-hidden="true" />
                        </span>
                        <p>登录后可以保存和管理自己的模板</p>
                        <button type="button" onClick={() => openAuth({ preferDialog: true })}>
                            去登录
                        </button>
                    </div>
                ) : mine.isError ? (
                    <div className="creation-template-state" role="alert">
                        <span className="creation-template-state-icon">
                            <LayoutTemplate aria-hidden="true" />
                        </span>
                        <p>我的模板加载失败</p>
                        <button type="button" onClick={() => void mine.refetch()}>
                            重试
                        </button>
                    </div>
                ) : mine.isPending ? (
                    <div className="creation-template-center-grid">
                        {Array.from({ length: 4 }, (_, index) => (
                            <CreationTemplateSkeleton key={index} />
                        ))}
                    </div>
                ) : !mineTemplates.length ? (
                    <div className="creation-template-state">
                        <span className="creation-template-state-icon">
                            <LayoutTemplate aria-hidden="true" />
                        </span>
                        <p>还没有个人模板</p>
                        <p className="creation-template-state-hint">在创作页输入提示词后点“保存为模板”，或在画布分享里保存画布模板。</p>
                        <button type="button" onClick={() => setView("public")}>
                            浏览公开模板
                        </button>
                    </div>
                ) : (
                    <div className="creation-template-mine-list">
                        {mineTemplates.map((template) => {
                            const state = myTemplateState(template);
                            return (
                                <article className="creation-template-mine-row" key={template.id}>
                                    <span className="creation-template-mine-cover">{template.coverUrl ? <img src={template.coverUrl} alt="" /> : <span aria-hidden="true" />}</span>
                                    <div className="creation-template-mine-main">
                                        <div className="creation-template-mine-title">
                                            <strong>{template.title}</strong>
                                            <span className={`creation-template-mine-status is-${state.tone}`}>{state.label}</span>
                                        </div>
                                        <span className="creation-template-mine-meta">
                                            {areaLabels[template.area]} · {myTemplateTargetLabel(template)}
                                        </span>
                                        {template.status === "rejected" && template.reviewNote ? <span className="creation-template-mine-review">审核备注：{template.reviewNote}</span> : null}
                                    </div>
                                    <div className="creation-template-mine-actions">
                                        <Button size="small" loading={launchingId === template.id} onClick={() => void launch(template)}>
                                            使用
                                        </Button>
                                        <Button size="small" icon={<Pencil className="size-3.5" />} aria-label={`编辑${template.title}`} onClick={() => edit(template)} />
                                        <Button size="small" danger icon={<Trash2 className="size-3.5" />} aria-label={`删除${template.title}`} onClick={() => remove(template)} />
                                    </div>
                                </article>
                            );
                        })}
                    </div>
                )}
            </div>

            <SaveCreationTemplateModal
                open={editorOpen}
                editing={editing}
                onClose={() => {
                    setEditorOpen(false);
                    setEditing(null);
                }}
                onSaved={invalidateTemplates}
                area={editing?.area || "image"}
                launchTarget={editing?.launchTarget || "create"}
                workbenchToolId={editing?.workbenchToolId}
                config={editing?.config || {}}
            />
        </div>
    );
}
