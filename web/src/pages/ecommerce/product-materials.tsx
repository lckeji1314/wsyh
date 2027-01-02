import { ChevronLeft, ChevronRight, ImageOff, Maximize2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AppModal } from "@/components/ui/product/app-modal";
import type { EcommerceReference } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import { ProductPreviewContext, referenceRoleOptions } from "./reference-uploader";
import { referenceViewOptions } from "./product-identity";
import "./creation-start.css";

export function ProductMaterials({ references, reserved, uploader, brief }: { references: EcommerceReference[]; reserved?: ReadonlySet<string>; uploader: ReactNode; brief: ReactNode }) {
    const [selectedId, setSelectedId] = useState<string>();
    const [enlarged, setEnlarged] = useState(false);
    const current = references.find((ref) => ref.resourceId === selectedId) ?? references.find((ref) => ref.role === "primary") ?? references[0];
    const index = references.indexOf(current);
    const role = referenceRoleOptions.find((item) => item.value === current?.role)?.label || "商品图";
    const view = referenceViewOptions.find((item) => item.value === current?.view)?.label;
    const changePhoto = (step: number) => setSelectedId(references[(index + step + references.length) % references.length].resourceId);

    const photo = current && (
        <CachedResourceImage
            key={current.resourceId}
            storageKey={resourceStorageKey(current.resourceId)}
            alt={current.name || role}
            decoding="async"
            eager
            loadingFallback={<span role="status">正在读取商品图…</span>}
            fallback={
                <span className="ecs-photo-unavailable">
                    <ImageOff aria-hidden size={20} />
                    图片暂不可用
                </span>
            }
        />
    );

    const controls = references.length > 1 && (
        <div className="ecs-photo-paging">
            <button type="button" aria-label="上一张商品图" onClick={() => changePhoto(-1)}>
                <ChevronLeft aria-hidden size={16} />
            </button>
            <span aria-live="polite">
                {index + 1} / {references.length}
            </span>
            <button type="button" aria-label="下一张商品图" onClick={() => changePhoto(1)}>
                <ChevronRight aria-hidden size={16} />
            </button>
        </div>
    );

    return (
        <section className="ecs-materials" aria-label="商品素材">
            {brief}
            {current && (
                <div
                    className="ecs-preview"
                    onKeyDown={(event) => {
                        if (references.length <= 1) return;
                        if (event.key === "ArrowLeft") {
                            event.preventDefault();
                            changePhoto(-1);
                        } else if (event.key === "ArrowRight") {
                            event.preventDefault();
                            changePhoto(1);
                        }
                    }}
                >
                    <button type="button" className="ecs-photo-stage" aria-label={`放大查看第 ${index + 1} 张商品图`} onClick={() => setEnlarged(true)}>
                        {photo}
                        <span className="ecs-photo-expand" aria-hidden="true">
                            <Maximize2 aria-hidden size={15} />
                        </span>
                    </button>
                    {controls}
                    <span className="ecs-photo-info">
                        <strong className="ecs-photo-role">{role}</strong>
                        {view && ` · ${view}`}
                        {reserved?.has(current.resourceId) && " · 本轮未使用"}
                        {references.length > 1 && ` · 本轮使用 ${references.length - (reserved?.size || 0)} / ${references.length}`}
                    </span>
                </div>
            )}
            <ProductPreviewContext.Provider
                value={{
                    selectedId: current?.resourceId,
                    onSelect: setSelectedId,
                }}
            >
                {uploader}
            </ProductPreviewContext.Provider>
            {enlarged && current && (
                <AppModal open centered width="min(1080px, calc(100vw - 32px))" title={current.name ? `${role} · ${current.name}` : role} onCancel={() => setEnlarged(false)} footer={null}>
                    <div
                        className="ecs-photo-inspect"
                        tabIndex={-1}
                        onKeyDown={(event) => {
                            if (references.length <= 1) return;
                            if (event.key === "ArrowLeft") {
                                event.preventDefault();
                                changePhoto(-1);
                            } else if (event.key === "ArrowRight") {
                                event.preventDefault();
                                changePhoto(1);
                            }
                        }}
                    >
                        {photo}
                        {controls}
                    </div>
                </AppModal>
            )}
        </section>
    );
}
