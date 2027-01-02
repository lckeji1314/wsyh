import { Button, Checkbox, InputNumber, Select } from "antd";
import { ExternalLink, RotateCcw } from "lucide-react";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { buildCommerceSpec, newSpecDraft, specError, specLimits, specPlatformName, specPurposes, specSuggestion, type SpecDraft, type SpecPurpose } from "./spec-rules";

type Props = {
    drafts: SpecDraft[];
    current: SpecDraft;
    disabled: boolean;
    select: (id: string) => void;
    update: (next: SpecDraft) => void;
};

const modes: { value: SpecDraft["fit"]; label: string }[] = [
    { value: "pad", label: "等比补边" },
    { value: "crop", label: "居中裁切" },
    { value: "convert", label: "仅转格式" },
];

export function SpecSettings({ drafts, current, disabled, select, update }: Props) {
    const { id, width, height, format, background, maxKB, fit, purpose, allowUpscale } = current;
    const transparent = background === "transparent";
    const name = specPlatformName(id);
    const info = specSuggestion(id);
    const limits = specLimits(current);
    const change = (patch: Partial<SpecDraft>) => update({ ...current, ...patch });
    const purposes = Object.entries(specPurposes)
        .filter(([key]) => key !== "apparel" || id === "douyin")
        .map(([value, label]) => ({ value, label }));
    return (
        <>
            {drafts.length > 1 && (
                <nav aria-label="分别设置各平台规格">
                    {drafts.map((draft) => (
                        <Button key={draft.id} disabled={disabled} danger={!!specError(draft)} aria-pressed={id === draft.id} onClick={() => select(draft.id)}>
                            {specPlatformName(draft.id)} · {draft.fit === "convert" ? "原尺寸" : [draft.width || "—", draft.height || "—"].join("×")}
                        </Button>
                    ))}
                </nav>
            )}
            <section className="ecs-spec-export-panel" aria-label={name + "规格"}>
                <div className="ecs-spec-export-row">
                    <strong>{name} · 输出规格</strong>
                    <Button type="text" size="small" disabled={disabled} icon={<RotateCcw size={14} />} onClick={() => update(newSpecDraft(id, purpose))}>
                        重置参数
                    </Button>
                </div>
                <div className="ecs-spec-export-grid">
                    <label>
                        <span>应用用途</span>
                        <Select aria-label="图片用途" disabled={disabled} value={purpose} options={purposes} onChange={(value: SpecPurpose) => change({ purpose: value })} />
                    </label>
                    <div>
                        <span>处理方式</span>
                        <SegmentedControl<SpecDraft["fit"]> ariaLabel="处理方式" disabled={disabled} options={modes} value={fit} onChange={(value) => change({ fit: value })} />
                    </div>
                    {fit !== "convert" && (
                        <div>
                            <span>宽 × 高（像素）</span>
                            <div className="ecs-spec-export-size">
                                <InputNumber aria-label="目标宽度" min={1} max={8192} precision={0} disabled={disabled} value={width} onChange={(value) => change({ width: value })} />
                                <span>×</span>
                                <InputNumber aria-label="目标高度" min={1} max={8192} precision={0} disabled={disabled} value={height} onChange={(value) => change({ height: value })} />
                            </div>
                        </div>
                    )}
                    <div>
                        <span>输出格式</span>
                        <SegmentedControl<SpecDraft["format"]>
                            ariaLabel="输出格式"
                            disabled={disabled}
                            options={[
                                { value: "jpg", label: "JPG" },
                                { value: "png", label: "PNG" },
                            ]}
                            value={format}
                            onChange={(next) => change({ format: next, background: next === "jpg" && transparent ? "#ffffff" : background })}
                        />
                    </div>
                    <label>
                        <span>单张上限（KB）</span>
                        <InputNumber aria-label="单张文件上限 KB" min={1} max={131072} precision={0} disabled={disabled} value={maxKB} placeholder={limits.maxBytes ? "按平台上限" : "留空不限"} onChange={(value) => change({ maxKB: value })} />
                    </label>
                    <div>
                        <span>补边及透明区域</span>
                        <div className="ecs-spec-export-row">
                            <label className="ecs-spec-export-color">
                                <input type="color" aria-label="铺底颜色" disabled={disabled || transparent} value={transparent ? "#ffffff" : background} onChange={(event) => change({ background: event.target.value })} />
                                {transparent ? "透明" : background.toUpperCase()}
                            </label>
                            {format === "png" && (
                                <Checkbox disabled={disabled} checked={transparent} onChange={(event) => change({ background: event.target.checked ? "transparent" : "#ffffff" })}>
                                    保留透明
                                </Checkbox>
                            )}
                        </div>
                    </div>
                </div>
                {fit !== "convert" && (
                    <Checkbox disabled={disabled} checked={allowUpscale} onChange={(event) => change({ allowUpscale: event.target.checked })}>
                        允许放大小图（清晰度可能下降）
                    </Checkbox>
                )}
                <div className="ecs-spec-export-notes">
                    {fit === "crop" && <p>裁切可能移除文字或商品边缘，下载前需核对预览。{!allowUpscale && "尺寸不足的裁切项将跳过。"}</p>}
                    {fit === "pad" && <p>完整保留画面并居中，空白处按铺底设置填充。</p>}
                    {fit === "convert" && <p>保持原图宽高，按选定格式和体积上限处理。</p>}
                    {purpose === "auto" && <p>按原用途归档。{fit !== "convert" && "详情页图组按目标宽度等比处理，不裁切。"}选择具体用途可将全部图片按同一用途处理。</p>}
                    {buildCommerceSpec(current).white && <p>自动检查纯白边缘。实际背景、商品占比、文字与标志请人工确认。</p>}
                    {limits.maxBytes && maxKB && maxKB * 1024 > limits.maxBytes ? <p>所填上限超过平台要求，将按小于 20 MB 处理。</p> : null}
                    {id !== "custom" && (
                        <>
                            <p>
                                预设尺寸可自行调整。{info.note}{" "}
                                {info.source && (
                                    <a href={info.source} target="_blank" rel="noopener noreferrer">
                                        查看来源 <ExternalLink size={12} />
                                    </a>
                                )}
                            </p>
                            {info.rules.length > 0 && (
                                <details>
                                    <summary>平台资料与适用范围</summary>
                                    <p>{info.scope}</p>
                                    {info.rules.map((rule) => (
                                        <p key={rule}>{rule}</p>
                                    ))}
                                    <small>
                                        {info.date && `核对日期 ${info.date} · `}
                                        {info.version}
                                    </small>
                                </details>
                            )}
                        </>
                    )}
                </div>
            </section>
        </>
    );
}
