import { Check, PencilLine, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { NavCreateIcon, RefreshIcon, StyleLibraryIcon } from "@/components/ui/ecommerce-icons";
import type { EcommerceCreativeDirection, EcommerceStyleRewrite } from "@/services/api/ecommerce";
import "./style-picker.css";

type Swatch = { label: string; color?: string };

export type DirectionAction = "review" | "generate";
export type DirectionPrices = {
    planningCost?: number | null;
    imageCost?: number | null;
    imageCount?: number;
    groupSummary?: string;
};

function validCost(value?: number | null): value is number {
    return value != null && Number.isFinite(value) && value >= 0;
}

const credits = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });

/** 风格分析已单独计费。只有选定第二个操作才授权按当前报价出图。 */
export function DirectionActions({
    surface,
    selected,
    disabled,
    planningCost,
    imageCost,
    imageCount,
    onConfirm,
}: DirectionPrices & {
    surface: "direction" | "style-picker";
    selected: boolean;
    disabled: boolean;
    onConfirm: (intent: DirectionAction) => void;
}) {
    const quoted = validCost(planningCost);
    const locked = disabled || !selected || !quoted;
    return (
        <div className="commerce-direction-actions">
            <button type="button" className={surface === "direction" ? "commerce-direction-confirm" : "commerce-style-picker-confirm"} disabled={locked} onClick={() => onConfirm("review")}>
                <span>{selected ? "采用风格，先看方案" : "先选择一个方向"}</span>
                <small>{quoted ? `仅策划约 ${credits.format(planningCost)} 积分` : "等待策划报价"}</small>
            </button>
            {quoted && validCost(imageCost) && imageCount != null && Number.isInteger(imageCount) && imageCount > 0 && (
                <button type="button" className={surface === "direction" ? "commerce-direction-generate" : "commerce-style-picker-generate"} disabled={locked} onClick={() => onConfirm("generate")}>
                    <span>按此风格生成 {imageCount} 张</span>
                    <small>策划与出图约 {credits.format(planningCost + imageCost)} 积分</small>
                </button>
            )}
        </div>
    );
}

/** Palette entries arrive as "中文色名 #HEX"; older directions only have names. */
export function directionSwatches(direction: EcommerceCreativeDirection): Swatch[] {
    const source = direction.visual?.palette?.length ? direction.visual.palette : direction.tags.filter((tag) => !/^\d+:\d+$/.test(tag));
    return source.slice(0, 4).map((entry) => {
        const match = entry.match(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/i);
        return {
            label:
                entry
                    .replace(match?.[0] || "", "")
                    .replace(/[（）()]/g, "")
                    .trim() || entry,
            color: match?.[0],
        };
    });
}

/** The description a user reads and rewrites for a direction. */
export function directionDescription(direction: EcommerceCreativeDirection) {
    return direction.visual?.style || direction.summary;
}

/** An edited name and description replace the generated ones everywhere they are shown. */
export function rewriteDirection(direction: EcommerceCreativeDirection, rewrite: EcommerceStyleRewrite): EcommerceCreativeDirection {
    const name = rewrite.name.trim() || direction.name;
    const description = rewrite.description.trim() || directionDescription(direction);
    return { ...direction, name, summary: description, visual: direction.visual ? { ...direction.visual, style: description } : undefined };
}

function directionSpecs(direction: EcommerceCreativeDirection) {
    const visual = direction.visual;
    if (!visual) return [];
    return [
        ["布景", visual.scene],
        ["布光", visual.lighting],
        ["镜头", visual.camera],
        ["字体", visual.typography],
    ]
        .filter((entry): entry is [string, string] => Boolean(entry[1]?.trim()))
        .slice(0, 3);
}

/** Inline editor for one style: its name and its description. */
export function DirectionEditor({ index, value, className, onChange, onCancel, onSave }: { index: number; value: EcommerceStyleRewrite; className: string; onChange: (value: EcommerceStyleRewrite) => void; onCancel: () => void; onSave: () => void }) {
    return (
        <div className={className}>
            <input aria-label={`第 ${index + 1} 个风格名称`} value={value.name} maxLength={40} placeholder="风格名称，例如：电音派对" onChange={(event) => onChange({ ...value, name: event.target.value })} />
            <textarea aria-label={`第 ${index + 1} 个风格描述`} value={value.description} maxLength={500} placeholder="描述喜欢的布景、配色、光线与字体" onChange={(event) => onChange({ ...value, description: event.target.value })} />
            <div className="commerce-direction-edit-actions">
                <button type="button" onClick={onCancel}>
                    <X size={14} />
                    取消
                </button>
                <button type="button" disabled={!value.name.trim() && !value.description.trim()} onClick={onSave}>
                    <Check size={14} />
                    保存
                </button>
            </div>
        </div>
    );
}

function DirectionCard({ direction, index, chosen, disabled, onSelect }: { direction: EcommerceCreativeDirection; index: number; chosen: boolean; disabled: boolean; onSelect: () => void }) {
    const swatches = directionSwatches(direction);
    const colored = swatches.filter((swatch) => swatch.color);
    const specs = directionSpecs(direction);
    return (
        <button type="button" className={`flylep-direction-card${chosen ? " is-chosen" : ""}`} aria-pressed={chosen} disabled={disabled} onClick={onSelect}>
            <span className={`commerce-direction-palette${colored.length ? "" : " is-empty"}`} aria-hidden="true">
                {colored.length ? colored.map((swatch) => <i key={swatch.label + swatch.color} style={{ background: swatch.color }} />) : <b>{String(index + 1).padStart(2, "0")}</b>}
            </span>
            <span className="commerce-direction-body">
                <span className="commerce-direction-title">
                    <span className="commerce-direction-number" aria-hidden="true">
                        {String(index + 1).padStart(2, "0")}
                    </span>
                    <strong>{direction.name}</strong>
                    {chosen ? <Check size={15} className="commerce-direction-check" /> : null}
                </span>
                <span className="commerce-direction-description">{directionDescription(direction)}</span>
                {specs.length ? (
                    <span className="commerce-direction-specs">
                        {specs.map(([label, value]) => (
                            <span key={label}>
                                <em>{label}</em>
                                <span>{value}</span>
                            </span>
                        ))}
                    </span>
                ) : null}
                {swatches.length ? (
                    <span className="commerce-direction-tags">
                        {swatches.map((swatch) => (
                            <small key={swatch.label}>
                                {swatch.color ? <i style={{ background: swatch.color }} aria-hidden="true" /> : null}
                                {swatch.label}
                            </small>
                        ))}
                    </span>
                ) : null}
                {direction.visual?.why ? <span className="commerce-direction-why">{direction.visual.why}</span> : null}
            </span>
        </button>
    );
}

export function CommerceDirectionCards({
    directions,
    followup,
    disabled,
    degraded,
    outdated = false,
    libraryCount = 0,
    groupSummary,
    planningCost,
    imageCost,
    imageCount,
    refreshCost,
    onChoose,
    onRefresh,
    onOpenLibrary,
}: DirectionPrices & {
    directions: EcommerceCreativeDirection[];
    followup: boolean;
    disabled: boolean;
    degraded: boolean;
    outdated?: boolean;
    libraryCount?: number;
    refreshCost?: number | null;
    onChoose: (direction: EcommerceCreativeDirection, intent: DirectionAction) => void;
    onRefresh: () => void;
    onOpenLibrary?: () => void;
}) {
    const [items, setItems] = useState(directions);
    const [editing, setEditing] = useState<{ id: string; value: EcommerceStyleRewrite }>();
    const [selectedId, setSelectedId] = useState<string>();
    useEffect(() => {
        setItems(directions);
        setEditing(undefined);
        setSelectedId(undefined);
    }, [directions]);
    const save = () => {
        if (!editing) return;
        setItems((current) => current.map((entry) => (entry.id === editing.id ? rewriteDirection(entry, editing.value) : entry)));
        setSelectedId(editing.id);
        setEditing(undefined);
    };
    return (
        <section className={`flylep-directions-stage commerce-direction-message${followup ? " is-followup" : ""}`} aria-label={followup ? "为你推荐" : "为你的商品推荐四个设计方向"}>
            <header className="commerce-direction-header">
                <span className="commerce-direction-symbol">
                    <Sparkles size={18} aria-hidden="true" />
                </span>
                <h2>
                    {followup ? (
                        <>
                            <NavCreateIcon size={16} />
                            为你推荐
                        </>
                    ) : (
                        "选择视觉方向"
                    )}
                </h2>
                {onOpenLibrary ? (
                    <button type="button" className="commerce-direction-library" aria-label="打开风格库" title="按分类挑选更多风格，或写下你自己的风格" disabled={disabled || degraded || outdated} onClick={onOpenLibrary}>
                        <StyleLibraryIcon size={15} />
                        <span>风格库</span>
                        {libraryCount ? <span className="commerce-count-badge is-neutral">{libraryCount + items.length}</span> : null}
                    </button>
                ) : null}
            </header>
            <p className="commerce-direction-intro">
                {outdated
                    ? "这是上一轮的推荐。商品资料已更新，可发送新需求或换一组方向。"
                    : degraded
                      ? "本次推荐不完整，请重新推荐后再选择。"
                      : followup
                        ? "上一组已完成。为同一商品选择新风格，原作品会保留。"
                        : "选择或改写风格不会扣费。先看方案可以逐张调整画面和文案，再决定试做哪张。"}
            </p>
            {!outdated && groupSummary && <p className="commerce-direction-intro">视觉方向应用于 {groupSummary}</p>}
            <div className="flylep-directions-grid">
                {items.map((direction, index) =>
                    editing?.id === direction.id ? (
                        <DirectionEditor
                            key={direction.id}
                            className="flylep-direction-card is-editing"
                            index={index}
                            value={editing.value}
                            onChange={(value) => setEditing({ id: direction.id, value })}
                            onCancel={() => setEditing(undefined)}
                            onSave={save}
                        />
                    ) : (
                        <div className="commerce-direction-item" key={direction.id}>
                            <DirectionCard direction={direction} index={index} chosen={selectedId === direction.id} disabled={disabled || degraded || outdated} onSelect={() => setSelectedId(direction.id)} />
                            <button
                                type="button"
                                className="commerce-direction-edit"
                                aria-label={`编辑第 ${index + 1} 个风格`}
                                title="改写这个风格"
                                disabled={disabled || degraded || outdated}
                                onClick={() => setEditing({ id: direction.id, value: { name: direction.name, description: directionDescription(direction) } })}
                            >
                                <PencilLine size={13} />
                            </button>
                        </div>
                    ),
                )}
            </div>
            <footer>
                <button type="button" className="commerce-direction-refresh" onClick={onRefresh} disabled={disabled || Boolean(editing) || !validCost(refreshCost)}>
                    <RefreshIcon size={15} />
                    <span>换一组方向 · {validCost(refreshCost) ? `约 ${credits.format(refreshCost)} 积分` : "待报价"}</span>
                </button>
                <DirectionActions
                    surface="direction"
                    selected={Boolean(selectedId)}
                    disabled={disabled || degraded || outdated || Boolean(editing)}
                    planningCost={planningCost}
                    imageCost={imageCost}
                    imageCount={imageCount}
                    onConfirm={(intent) => {
                        const item = items.find((entry) => entry.id === selectedId);
                        if (item) onChoose(item, intent);
                    }}
                />
            </footer>
        </section>
    );
}
