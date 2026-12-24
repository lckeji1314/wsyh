import { Button, Input, InputNumber, Select } from "antd";
import { ChevronRight, ListPlus } from "lucide-react";
import type { EcommerceDraft, EcommerceProductionGroup, EcommerceProductionGroupId } from "@/services/api/ecommerce";
import { imageSizeLabel } from "./catalog";
import { commerceGroupLabels, groupedCommerceDraft, productionGroupIssue, productionGroupOrder } from "./production-groups";
import "./production-list.css";

type Props = {
    draft: EcommerceDraft;
    onChange: (next: EcommerceDraft) => void;
    ratios: readonly string[];
    disabled: boolean;
};

const defaults = { main: 1, set: 7, detail: 9 };

export function ProductionList({ draft, onChange, ratios, disabled }: Props) {
    if (!["single", "set", "main", "detail"].includes(draft.imageType) || draft.cloneOptions || (draft.referenceMode && draft.referenceMode !== "product")) return null;
    const groups = draft.productionGroups ?? [];
    const create = (id: EcommerceProductionGroupId): EcommerceProductionGroup => ({
        id,
        count: defaults[id],
        ratio: id === "detail" && draft.imageType !== "detail" && ratios.includes("3:4") ? "3:4" : draft.ratio,
    });
    const apply = (next: EcommerceProductionGroup[]) => onChange(groupedCommerceDraft(draft, next));
    if (!groups.length) {
        return (
            <button type="button" className="ecs-production-open" disabled={disabled} onClick={() => apply(productionGroupOrder.map(create))}>
                <ListPlus size={16} aria-hidden />
                <span>组合制作主图、套图和详情页</span>
                <ChevronRight size={15} className="ecs-production-open-arrow" aria-hidden />
            </button>
        );
    }
    const issue = productionGroupIssue(draft);
    return (
        <section className="ecs-production-list" aria-label="本轮制作清单">
            <header>
                <strong>本轮制作清单</strong>
                <span>共 {draft.count} 张</span>
            </header>
            {productionGroupOrder.map((id) => {
                const group = groups.find((item) => item.id === id);
                const label = commerceGroupLabels[id];
                const change = (patch: Partial<EcommerceProductionGroup>) => apply(groups.map((item) => (item.id === id ? { ...item, ...patch } : item)));
                return (
                    <div className="ecs-production-group" key={id}>
                        <label>
                            <input
                                type="checkbox"
                                aria-label={label}
                                checked={Boolean(group)}
                                disabled={disabled || (Boolean(group) && groups.length === 1)}
                                onChange={() => apply(productionGroupOrder.flatMap((key) => (key === id ? (group ? [] : [create(id)]) : groups.filter((item) => item.id === key))))}
                            />
                            {id === "main" ? "主图" : id === "set" ? "套图" : "详情页"}
                        </label>
                        {group && (
                            <>
                                <div className="ecs-production-options">
                                    <Select aria-label={`${label}比例`} options={ratios.map((value) => ({ value, label: imageSizeLabel(value) }))} value={group.ratio} disabled={disabled} onChange={(ratio) => change({ ratio })} />
                                    <InputNumber
                                        aria-label={`${label}数量`}
                                        mode="spinner"
                                        suffix={id === "detail" ? "屏" : "张"}
                                        min={1}
                                        max={20}
                                        precision={0}
                                        value={group.count}
                                        disabled={disabled}
                                        onChange={(count) => count != null && change({ count })}
                                    />
                                </div>
                                <Input.TextArea
                                    aria-label={`${label}要求`}
                                    variant="filled"
                                    value={group.instruction ?? ""}
                                    autoSize={{ minRows: 1, maxRows: 3 }}
                                    maxLength={500}
                                    placeholder={`补充${label}要求（可选）`}
                                    disabled={disabled}
                                    onChange={(event) => change({ instruction: event.target.value })}
                                />
                            </>
                        )}
                    </div>
                );
            })}
            {groups.some((group) => group.id === "main") && groups.some((group) => group.id === "set") && <p>主图单独计算，套图只填其余张数。</p>}
            {issue && (
                <p className="ecs-notice is-error" role="alert">
                    {issue}
                </p>
            )}
        </section>
    );
}
