import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { listCreationTemplates, type CreationTemplate } from "@/services/api/creation-templates";

import { useCreationTemplateLaunch } from "./use-creation-template-launch";
import "./creation-templates.css";

const fallbackDescriptions: Record<CreationTemplate["launchTarget"], string> = {
    workbench: "打开对应工作台工具，继续你的创作。",
    create: "带入提示词与画面参数，快速开始。",
    canvas: "复制公开画布，继续编辑。",
    ecommerce: "带入平台、品类和默认指令。",
};

export function CreationTemplateCard({
    template,
    onLaunch,
    launching = false,
    variant = "cover",
}: {
    template: CreationTemplate;
    onLaunch: (template: CreationTemplate) => void;
    launching?: boolean;
    variant?: "cover" | "wide";
}) {
    const [failed, setFailed] = useState(false);
    useEffect(() => setFailed(false), [template.coverUrl]);
    const wide = variant === "wide";
    const description = template.description?.trim() || fallbackDescriptions[template.launchTarget];
    const cover = template.coverUrl && !failed ? <img src={template.coverUrl} alt="" loading="lazy" onError={() => setFailed(true)} /> : <span className="creation-template-card-fallback" aria-hidden="true" />;
    return (
        <button type="button" className={`creation-template-card${wide ? " is-wide" : ""}`} aria-label={template.title} aria-busy={launching} disabled={launching} onClick={() => onLaunch(template)}>
            {wide ? (
                <>
                    <span className="creation-template-card-media">{cover}</span>
                    <span className="creation-template-card-body">
                        <span className="creation-template-card-title">{template.title}</span>
                        <span className="creation-template-card-description-row">
                            <span className="creation-template-card-description">{description}</span>
                            <ArrowRight className="creation-template-card-description-arrow" aria-hidden="true" />
                        </span>
                    </span>
                </>
            ) : (
                <>
                    {cover}
                    <span className="creation-template-card-scrim" aria-hidden="true" />
                    <span className="creation-template-card-caption">
                        <span className="creation-template-card-title">{template.title}</span>
                        <span className="creation-template-card-cover-description">{description}</span>
                    </span>
                </>
            )}
        </button>
    );
}

export function CreationTemplateSkeleton({ variant = "cover" }: { variant?: "cover" | "wide" }) {
    return (
        <div className={`creation-template-skeleton${variant === "wide" ? " is-wide" : ""}`} aria-hidden="true">
            <span />
        </div>
    );
}

export const CreationTemplateRail = memo(function CreationTemplateRail() {
    const { launch, launchingId } = useCreationTemplateLaunch();
    const templates = useQuery({
        queryKey: ["creation-templates", "homepage"],
        queryFn: ({ signal }) => listCreationTemplates({ homepage: true, limit: 48 }, signal),
        staleTime: 60_000,
        retry: false,
    });
    if (!templates.isPending && !templates.data?.length) return null;
    return (
        <section className="creation-template-rail" aria-label="创作模板">
            <div className="creation-template-rail-scroll">
                <div className="creation-template-rail-grid">
                    {templates.isPending
                        ? Array.from({ length: 8 }, (_, index) => <CreationTemplateSkeleton key={index} variant="wide" />)
                        : templates.data?.map((template) => <CreationTemplateCard key={template.id} template={template} onLaunch={launch} launching={launchingId === template.id} variant="wide" />)}
                </div>
            </div>
        </section>
    );
});
