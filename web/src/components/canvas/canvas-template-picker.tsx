import { useQuery } from "@tanstack/react-query";
import { LayoutTemplate, X } from "lucide-react";

import { CreationTemplateCard, CreationTemplateSkeleton } from "@/components/creation-templates/creation-template-rail";
import { useCreationTemplateLaunch } from "@/components/creation-templates/use-creation-template-launch";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { listCreationTemplates } from "@/services/api/creation-templates";

import "./canvas-template-picker.css";

export function CanvasTemplatePickerModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    const templates = useQuery({
        queryKey: ["creation-templates", "canvas", "picker"],
        queryFn: ({ signal }) => listCreationTemplates({ area: "canvas", limit: 48 }, signal),
        enabled: open,
        staleTime: 60_000,
        retry: false,
    });
    const { launch, launchingId } = useCreationTemplateLaunch();

    const pick = (template: Parameters<typeof launch>[0]) => {
        void launch(template).then(onClose);
    };

    return (
        <AppModal open={open} onCancel={onClose} footer={null} title={null} closable={false} centered width="min(1120px, calc(100vw - 32px))" className="canvas-template-picker-modal" flush>
            <div className="canvas-template-picker">
                <header className="canvas-template-picker-head">
                    <div className="canvas-template-picker-copy">
                        <span className="canvas-template-picker-kicker">
                            <LayoutTemplate aria-hidden="true" />
                            画布模板
                        </span>
                        <h2>从一套画面开始</h2>
                        <p>选择模板会复制成一份新画布，不会改动当前画布。</p>
                    </div>
                    <button type="button" className="canvas-template-picker-close" aria-label="关闭画布模板" onClick={onClose}>
                        <X aria-hidden="true" />
                    </button>
                </header>

                {templates.isError ? (
                    <div className="canvas-template-picker-state" role="alert">
                        <p>画布模板加载失败</p>
                        <button type="button" onClick={() => void templates.refetch()}>
                            重试
                        </button>
                    </div>
                ) : templates.isPending ? (
                    <div className="canvas-template-picker-grid">
                        {Array.from({ length: 4 }, (_, index) => (
                            <CreationTemplateSkeleton key={index} />
                        ))}
                    </div>
                ) : !templates.data?.length ? (
                    <div className="canvas-template-picker-state">
                        <span className="canvas-template-picker-state-icon">
                            <LayoutTemplate aria-hidden="true" />
                        </span>
                        <p>还没有画布模板</p>
                        <span>在画布分享里把当前画布保存为模板后，会出现在这里。</span>
                    </div>
                ) : (
                    <div className="canvas-template-picker-grid">
                        {templates.data.map((template) => (
                            <CreationTemplateCard key={template.id} template={template} onLaunch={pick} launching={launchingId === template.id} />
                        ))}
                    </div>
                )}

                <footer className="canvas-template-picker-foot">模板来自公开画布分享，复制后是一份独立画布，原模板和当前画布都不会被修改。</footer>
            </div>
        </AppModal>
    );
}
