import { useRef, useState } from "react";
import { Button } from "antd";
import { ArrowDown, ArrowUp, Monitor, Smartphone, X } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import type { EcommerceDraft, EcommercePlanImage } from "@/services/api/ecommerce";
import type { EcommerceExportItem } from "./export";
import { commerceGroupLabels } from "./production-groups";
import { CommerceSpecExport } from "./spec-export";

export function DeliveryPreview({
    items,
    draft,
    projectId,
    activeRoundId,
    verify,
    source,
    missing,
    disabled,
    blocked = false,
    onChange,
    onExport,
    onLong,
    onClose,
}: {
    items: EcommerceExportItem[];
    draft: EcommerceDraft;
    projectId?: string;
    activeRoundId?: string;
    verify?: () => Promise<void>;
    source: (image: EcommercePlanImage, variant: "original" | "thumbnail") => string | undefined;
    missing: number[];
    disabled: boolean;
    blocked?: boolean;
    onChange: (ids: string[]) => void;
    onExport?: () => void;
    onLong?: () => void;
    onClose: () => void;
}) {
    const pendingLayouts = items.filter((item) => item.image.layoutMode === "precise" && !item.deliverableId).length;
    const [phone, setPhone] = useState(true);
    const [current, setCurrent] = useState<string>();
    const stage = useRef<HTMLDivElement>(null);
    const covers = items.filter((item) => item.groupId === "main" || item.groupId === "set");
    const cover = covers.find((item) => item.selectionKey === current) ?? covers[0];
    const pages = items.filter((item) => item.groupId !== "main" && item.groupId !== "set");
    const ids = items.map((item) => item.selectionKey!);
    const move = (i: number, delta: number) => {
        const [id] = ids.splice(i, 1);
        if (delta) ids.splice(i + delta, 0, id);
        onChange(ids);
    };
    const focus = (item: EcommerceExportItem) => {
        const container = stage.current;
        if (!container) return;
        if (covers.includes(item)) {
            setCurrent(item.selectionKey);
            container.scrollTop = 0;
        } else {
            const row = container.querySelectorAll<HTMLElement>("[data-delivery-page]")[pages.indexOf(item)];
            if (row) container.scrollTop = row.offsetTop;
        }
    };
    const picture = ({ image }: EcommerceExportItem, thumbnail = false) => {
        const src = source(image, thumbnail ? "thumbnail" : "original");
        return src ? <img src={src} alt={thumbnail ? "" : image.goal || image.theme || "商品作品"} loading="lazy" /> : <span>暂无预览</span>;
    };
    return (
        <AppModal open centered title="整套预览" width="min(1120px, calc(100vw - 20px))" footer={null} onCancel={onClose}>
            <section className="ecs-delivery" aria-label="整套商品预览">
                <header>
                    <Button size="small" icon={<Smartphone size={14} />} aria-pressed={phone} onClick={() => setPhone(true)}>
                        手机
                    </Button>
                    <Button size="small" icon={<Monitor size={14} />} aria-pressed={!phone} onClick={() => setPhone(false)}>
                        桌面
                    </Button>
                    <span>仅调整本次交付，不影响原方案和历史作品</span>
                </header>
                <div className="ecs-delivery-columns">
                    <div ref={stage} className="ecs-delivery-stage" data-phone={phone}>
                        <div>
                            {cover && (
                                <>
                                    <div className="ecs-delivery-cover">{picture(cover)}</div>
                                    {covers.length > 1 && (
                                        <nav aria-label="切换主图和套图">
                                            {covers.map((item, i) => (
                                                <button type="button" key={item.selectionKey} aria-label={`查看第 ${i + 1} 张`} aria-pressed={item === cover} onClick={() => focus(item)}>
                                                    {picture(item, true)}
                                                </button>
                                            ))}
                                        </nav>
                                    )}
                                </>
                            )}
                            {(draft.productName || draft.claims) && (
                                <div className="ecs-delivery-product">
                                    <strong>{draft.productName}</strong>
                                    {draft.claims && <div>{draft.claims}</div>}
                                </div>
                            )}
                            {pages.map((item) => (
                                <div data-delivery-page key={item.selectionKey}>
                                    {picture(item)}
                                </div>
                            ))}
                        </div>
                    </div>
                    <div className="ecs-delivery-list" aria-label="交付顺序">
                        {items.map((item, i) => {
                            const { image, groupId = "other" } = item;
                            const first = i === 0 || items[i - 1].groupId !== groupId;
                            const last = i === items.length - 1 || items[i + 1].groupId !== groupId;
                            const version = (image.versions?.findIndex((v) => v.taskId === image.taskId) ?? -1) + 1;
                            const name = image.goal || image.theme || commerceGroupLabels[groupId];
                            return (
                                <div key={items[i].selectionKey}>
                                    {first && (
                                        <h4>
                                            {commerceGroupLabels[groupId]} · {items.filter((it) => it.groupId === groupId).length}
                                        </h4>
                                    )}
                                    <div className="ecs-delivery-row">
                                        <button type="button" onClick={() => focus(item)}>
                                            {picture(item, true)}
                                            <span>
                                                <strong>{name}</strong>
                                                <small>
                                                    {image.roundId ? "历史" : image.reused ? "已复用" : "本轮"} · 版本 {version || 1} · {image.ratio}
                                                    {image.layoutMode === "precise" && !item.deliverableId && " · 待排版"}
                                                </small>
                                            </span>
                                        </button>
                                        <Button type="text" size="small" aria-label={`上移第 ${i + 1} 张`} icon={<ArrowUp size={14} />} disabled={disabled || first} onClick={() => move(i, -1)} />
                                        <Button type="text" size="small" aria-label={`下移第 ${i + 1} 张`} icon={<ArrowDown size={14} />} disabled={disabled || last} onClick={() => move(i, 1)} />
                                        <Button type="text" size="small" aria-label={`从交付中移除第 ${i + 1} 张`} title="仅从本次交付移除" icon={<X size={14} />} disabled={disabled || items.length === 1} onClick={() => move(i, 0)} />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
                <footer>
                    <span>
                        共 {items.length} 张{pendingLayouts > 0 && ` · ${pendingLayouts} 张待排版，请先排版或移出清单`}
                        {missing.length > 0 && ` · 第 ${missing.join("、")} 屏未完成，导出时跳过`}
                    </span>
                    {onLong && items.length > 1 && (
                        <Button disabled={disabled || blocked} onClick={onLong}>
                            按顺序拼成长图
                        </Button>
                    )}
                    {onExport && (
                        <CommerceSpecExport
                            projectId={projectId}
                            activeRoundId={activeRoundId}
                            verify={verify}
                            items={items}
                            draft={draft}
                            disabled={disabled || blocked || pendingLayouts > 0}
                            onOriginal={onExport}
                            originalLabel={`导出 ${items.length} 张`}
                        />
                    )}
                </footer>
            </section>
        </AppModal>
    );
}
