// 复刻再创作使用工作区表面、边框和文字 token。参考图与数字人只随“采用改编”写入草稿。
import { App, Button, Checkbox, Input, InputNumber, Select } from "antd";
import { Check, Copy, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";

import { DigitalHumanPicker } from "@/components/digital-human/picker";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { adaptDraft, adaptFields, changedField, hasAdaptation, initialAdaptOptions, planLength, previewPrompt, shotLength, type AdaptField, type AdaptOptions } from "@/lib/remake/adapt";
import type { RemakeDraft } from "@/lib/remake/types";
import { AssetInput } from "./asset-input";
import "./adapt.css";

type Props = { draft: RemakeDraft; onChange: (draft: RemakeDraft) => void; disabled: boolean };
const examples: Record<AdaptField, string> = {
    subject: "例如，背着帆布包的旅行者",
    product: "填写商品名称、外观和已核实的卖点",
    scene: "例如，临街的咖啡馆，窗在画面左侧",
    style: "例如，低饱和胶片色，保留织物纹理",
    composition: "例如，主体靠右，左侧留出标题空间",
    copy: "填写要替换的文案，或仅替换指定词句",
};

export function AdaptPanel({ draft, onChange, disabled }: Props) {
    const { message } = App.useApp();
    const [field, setField] = useState<AdaptField>("subject");
    const [format, setFormat] = useState<"plain" | "seedance">("plain");
    const [shot, setShot] = useState("");
    const [uploading, setUploading] = useState(false);
    const [pending, setPending] = useState<{ base: RemakeDraft; options: AdaptOptions }>();
    const current = (entry: typeof pending) => (entry && entry.base.original === draft.original && entry.base.plan.kind === draft.plan.kind ? entry.options : initialAdaptOptions(draft));
    const options = current(pending);
    const text = draft.plan.kind === "text";
    const selected = text ? "copy" : field;
    const edit = options.changes[selected];
    const visual = selected !== "composition" && selected !== "copy" ? selected : undefined;
    const isVideo = draft.plan.kind === "video" && options.format === "original";
    const useTimeline = isVideo && format === "seedance";
    const changed = hasAdaptation(draft, options);
    const { preview, issue } = useMemo(() => {
        try {
            return { preview: changed ? adaptDraft(draft, options) : draft, issue: "" };
        } catch (error) {
            return { preview: draft, issue: error instanceof Error ? error.message : "请核对改编内容" };
        }
    }, [draft, changed, options]);
    const shownShot = preview.plan.shots.find((item) => item.id === shot);
    const prompt = issue ? "" : previewPrompt(preview, useTimeline, shownShot?.id);
    const seconds = planLength(draft.plan) / 1000;
    const canApply = changed && !disabled && !uploading && !issue;
    const update = (change: (prev: AdaptOptions) => Partial<AdaptOptions>) => {
        setPending((old) => {
            const prev = current(old);
            return { base: draft, options: { ...prev, ...change(prev) } };
        });
    };
    const patch = (data: Partial<AdaptOptions>) => update(() => data);
    const setWord = (key: "from" | "to", value: string) => update((prev) => ({ changes: { ...prev.changes, [selected]: { ...prev.changes[selected], [key]: value } } }));
    function reset() {
        setPending(undefined);
        setShot("");
    }
    function apply() {
        if (!canApply) return;
        onChange(preview);
        reset();
        message.success("已更新创作方案，原始分析仍可查看");
    }
    async function copy() {
        try {
            await navigator.clipboard.writeText(prompt);
            message.success("已复制提示词");
        } catch {
            message.warning("复制失败，请在预览中选中文字复制");
        }
    }
    return (
        <section className="rm-adapt-panel" aria-label="调整创作方案">
            <header className="rm-adapt-heading rm-adapt-top">
                <div className="rm-adapt-title">
                    <h3>替换与改编</h3>
                    <span>先在右侧核对提示词变化，确认后再写入当前方案，原始拆解始终保留</span>
                </div>
                <Button disabled={disabled || uploading || !changed} size="small" type="text" onClick={reset} icon={<RotateCcw size={13} />}>
                    撤销本次调整
                </Button>
            </header>
            <div className="rm-adapt-columns">
                <div className="rm-adapt-controls">
                    {!text && (
                        <div className="rm-adapt-tabs" role="group" aria-label="修改内容">
                            {(Object.keys(adaptFields) as AdaptField[]).map((key) => (
                                <button type="button" disabled={disabled || uploading} aria-pressed={selected === key} key={key} onClick={() => setField(key)}>
                                    {adaptFields[key]}
                                    {changedField(draft, options, key) && <Check size={12} aria-label="待采用" />}
                                </button>
                            ))}
                        </div>
                    )}
                    <div className="rm-adapt-fields">
                        {selected === "subject" && (
                            <>
                                <DigitalHumanPicker disabled={disabled || uploading} value={options.persona?.id} onChange={(persona) => patch({ persona })} />
                                {options.persona && (
                                    <p>
                                        沿用「{options.persona.name}」第 {options.persona.version} 版的角色设定。更换场景只影响本次创作。
                                    </p>
                                )}
                            </>
                        )}
                        {visual && (
                            <AssetInput
                                key={visual}
                                label={adaptFields[visual] + "参考图"}
                                kind="image"
                                compact
                                disabled={disabled}
                                value={options.references[visual]}
                                onBusyChange={setUploading}
                                onChange={(ref) => update((prev) => ({ references: { ...prev.references, [visual]: ref } }))}
                            />
                        )}
                        <Input key={selected + "-from"} value={edit?.from || ""} disabled={disabled} allowClear aria-label={adaptFields[selected] + "原词句"} placeholder="要替换的原词句（可选）" onChange={(event) => setWord("from", event.target.value)} />
                        <Input.TextArea
                            key={selected + "-to"}
                            value={edit?.to || ""}
                            disabled={disabled}
                            autoSize={{ minRows: 2, maxRows: 6 }}
                            aria-label={"新" + adaptFields[selected]}
                            placeholder={examples[selected]}
                            onChange={(event) => setWord("to", event.target.value)}
                        />
                        <p>
                            {edit?.from?.trim()
                                ? "在方案和镜头提示词中逐字替换，原始观察记录不变。"
                                : selected === "copy"
                                  ? isVideo && draft.plan.shots.length > 1
                                      ? `每个镜头一行，共 ${draft.plan.shots.length} 行，无台词写“无”。`
                                      : "不填原词句时，更新整段文案。"
                                  : "不填原词句时，作为整体要求应用到各镜头。需要去掉原描述时，请填写对应词句。"}
                        </p>
                    </div>
                    {!text && (
                        <>
                            <div className="rm-adapt-pair">
                                <div className="rm-adapt-control">
                                    <span>输出形式</span>
                                    <Select<AdaptOptions["format"]>
                                        aria-label="输出形式"
                                        value={options.format}
                                        disabled={disabled}
                                        onChange={(value) => {
                                            patch({ format: value, seconds: undefined });
                                            setShot("");
                                        }}
                                        options={[
                                            { value: "original", label: "沿用当前形式" },
                                            { value: "four", label: "四宫格分镜图" },
                                            { value: "nine", label: "九宫格分镜图" },
                                            { value: "character", label: "角色三视图" },
                                        ]}
                                    />
                                </div>
                                <div className="rm-adapt-control">
                                    <span>视觉增强</span>
                                    <Select<AdaptOptions["enhance"]>
                                        value={options.enhance}
                                        aria-label="视觉增强"
                                        disabled={disabled}
                                        onChange={(enhance) => patch({ enhance })}
                                        options={[
                                            { value: "none", label: "保持原样" },
                                            { value: "cinematic", label: "电影化光影" },
                                            { value: "realism", label: "真实材质与运动" },
                                        ]}
                                    />
                                </div>
                            </div>
                            {options.format !== "original" && (
                                <p>采用后将当前方案转成一张图片的提示词，原始分镜仍可查看。{options.format === "character" ? "统一三栏视角与底色，本次不沿用人物的表演、机位和背景。" : "镜头多时按顺序选取代表画面，不足时补充不同观察角度。"}</p>
                            )}
                            {isVideo && draft.plan.shots.length > 0 && (
                                <div className="rm-adapt-time">
                                    <span>目标总时长</span>
                                    <InputNumber<number>
                                        aria-label="目标时长（秒）"
                                        precision={3}
                                        disabled={disabled}
                                        placeholder={String(seconds)}
                                        value={options.seconds ?? null}
                                        onChange={(value) => patch({ seconds: value ?? undefined })}
                                        suffix="秒"
                                    />
                                    <span>原方案 {seconds} 秒，按各镜占比分配</span>
                                </div>
                            )}
                            <Checkbox checked={options.continuity} disabled={disabled} onChange={(e) => patch({ continuity: e.target.checked })}>
                                {isVideo ? "保持角色、动作与场景连续" : "保持主体和空间关系一致"}
                            </Checkbox>
                            {options.continuity && (
                                <div className="rm-adapt-fields">
                                    <Input disabled={disabled} aria-label="固定元素" placeholder="固定 · 身份、服装、空间关系" value={options.fixed} onChange={(event) => patch({ fixed: event.target.value })} />
                                    <Input disabled={disabled} aria-label="允许变化元素" placeholder="可变 · 动作、角度、景别" value={options.variable} onChange={(event) => patch({ variable: event.target.value })} />
                                    <Input disabled={disabled} aria-label="禁止变化元素" placeholder="禁止 · 道具变形、方向跳变" value={options.forbidden} onChange={(event) => patch({ forbidden: event.target.value })} />
                                </div>
                            )}
                        </>
                    )}
                </div>
                <div className="rm-adapt-preview">
                    <div className="rm-adapt-heading">
                        <strong>提示词预览</strong>
                        {isVideo && (
                            <SegmentedControl<"plain" | "seedance">
                                size="sm"
                                ariaLabel="复制格式"
                                options={[
                                    { value: "plain", label: "通用" },
                                    { value: "seedance", label: "Seedance" },
                                ]}
                                value={format}
                                onChange={setFormat}
                            />
                        )}
                        <Button type="text" size="small" disabled={!prompt} icon={<Copy size={14} />} onClick={() => void copy()}>
                            复制
                        </Button>
                    </div>
                    {!!preview.plan.shots.length && (
                        <Select<string>
                            aria-label="预览镜头"
                            value={shownShot?.id || ""}
                            onChange={setShot}
                            options={[{ value: "", label: useTimeline ? "全部镜头时间轴" : "全局提示词" }, ...preview.plan.shots.map((s, i) => ({ value: s.id, label: `${i + 1} · ${s.title}${isVideo ? " · " + shotLength(s) / 1000 + " 秒" : ""}` }))]}
                        />
                    )}
                    {issue ? (
                        <p role="alert" className="rm-adapt-issue">
                            {issue}
                        </p>
                    ) : (
                        <pre tabIndex={0} aria-label="改编提示词">
                            {prompt || "填写改编内容后查看提示词"}
                        </pre>
                    )}
                    {useTimeline && <p>Seedance 格式供复制使用。请按标注顺序添加图片，采用时保留通用描述。</p>}
                    <div className="rm-adapt-action">
                        <span>{uploading ? "正在添加参考图" : !changed ? "尚未调整" : isVideo && options.seconds !== undefined ? `目标时长 ${options.seconds} 秒` : "仅修改方案，不会生成作品"}</span>
                        <Button type="primary" disabled={!canApply} onClick={apply}>
                            采用改编
                        </Button>
                    </div>
                </div>
            </div>
        </section>
    );
}
