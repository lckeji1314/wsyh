import { Button, Dropdown, Image, Progress, Select, Switch } from "antd";
import { ArrowRight, ArrowUp, Check, ChevronDown, ChevronUp, Clapperboard, FolderOpen, ImagePlus, Images, LayoutGrid, Megaphone, Mic, Palette, PenLine, Plus, RotateCcw, ScanSearch, ShoppingBag, UserRound, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { CreditStar } from "@/components/ui/credit-star";
import { promptHasPhrase } from "@/lib/prompt-phrases";
import { cn } from "@/lib/utils";
import { resourceStorageKey } from "@/services/api/resources";
import type { WorkbenchKind, WorkbenchPromptPreset, WorkbenchReferenceSlot, WorkbenchTool } from "@/services/api/workbench";

import { workbenchMediaLabel } from "./workbench-catalog";
import { workbenchRatioUsage, workbenchSceneTone, workbenchToolSubtitle, type InspirationGroup, type SceneTone } from "./workbench-presets";

export type WorkbenchReference = {
    id: string;
    name: string;
    kind: "image" | "video" | "audio";
    resourceId?: string;
    previewUrl: string;
    progress: number;
    uploading: boolean;
    error?: string;
    role: "reference" | "first_frame" | "last_frame";
    slotKey?: string;
};

const TONE_ICONS: Record<SceneTone, typeof ShoppingBag> = {
    product: ShoppingBag,
    people: UserRound,
    scene: Images,
    detail: ScanSearch,
    marketing: Megaphone,
    video: Clapperboard,
    creative: Palette,
};

export function SceneGlyph({ tool, kind, size = "md" }: { tool: WorkbenchTool | null; kind: WorkbenchKind; size?: "sm" | "md" | "lg" }) {
    const tone = workbenchSceneTone(tool, kind);
    const Icon = tool ? TONE_ICONS[tone] : PenLine;
    const image = tool?.coverUrl || tool?.iconUrl;
    return (
        <span className={cn("wb-scene-glyph", `is-${size}`)} data-tone={tool ? tone : "free"} aria-hidden>
            {image ? <img src={image} alt="" loading="lazy" /> : <Icon />}
        </span>
    );
}

export function ComposerSection({ title, hint, aside, children, className }: { title: string; hint?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
    return (
        <section className={cn("wb-section", className)} aria-label={title}>
            <header className="wb-section-head">
                <div className="wb-section-title">
                    <h3>{title}</h3>
                    {hint ? <span>{hint}</span> : null}
                </div>
                {aside ? <div className="wb-section-aside">{aside}</div> : null}
            </header>
            {children}
        </section>
    );
}

export function SceneSection({
    kind,
    tool,
    quickTools,
    loading,
    error,
    onOpenLibrary,
    onChoose,
    onRetry,
    onReset,
}: {
    kind: WorkbenchKind;
    tool: WorkbenchTool | null;
    quickTools: WorkbenchTool[];
    loading: boolean;
    error: string;
    onOpenLibrary: () => void;
    onChoose: (tool: WorkbenchTool | null) => void;
    onRetry: () => void;
    onReset?: () => void;
}) {
    const subtitle = tool ? workbenchToolSubtitle(tool) : kind === "image" ? "不套用场景模板，直接描述想要的商品画面" : "不套用场景模板，直接描述镜头里发生什么";
    const example = tool?.resultExample;
    const exampleImages = example?.imageUrls?.filter((url) => url.trim()) || [];
    return (
        <ComposerSection
            title={kind === "image" ? "图片工具" : "视频工具"}
            hint={tool ? undefined : "选用工具可套用模板"}
            aside={
                <>
                    <Button size="small" type="text" className="wb-text-action" onClick={onOpenLibrary}>
                        全部工具
                        <ArrowRight className="size-3.5" />
                    </Button>
                    {onReset ? (
                        <Tooltip title="清空场景、素材、描述和参数（作品不受影响）">
                            <button type="button" className="wb-icon-button" data-icon-only aria-label="重置创作面板" onClick={onReset}>
                                <RotateCcw />
                            </button>
                        </Tooltip>
                    ) : null}
                </>
            }
        >
            <button type="button" className="wb-scene-current" onClick={onOpenLibrary} aria-haspopup="dialog" title={tool ? `${tool.name}\n${subtitle}` : "选择工具"}>
                <SceneGlyph tool={tool} kind={kind} size="lg" />
                <span className="wb-scene-current-copy">
                    <strong>{tool?.name || "自由创作"}</strong>
                    <small>{subtitle}</small>
                </span>
                <span className="wb-scene-current-switch">更换</span>
            </button>
            {exampleImages.length ? (
                <section className="wb-result-example" aria-label="效果示例">
                    <div className="wb-result-example-head">
                        <h4>{example?.title?.trim() || "效果示例"}</h4>
                        <span>点击放大</span>
                    </div>
                    {example?.description?.trim() ? <p>{example.description}</p> : null}
                    <Image.PreviewGroup key={tool?.id}>
                        <div className="wb-result-example-images">
                            {exampleImages.map((url, index) => (
                                <Image
                                    key={`${url}-${index}`}
                                    src={url}
                                    alt={`${tool?.name || "工具"}效果示例 ${index + 1}`}
                                    aria-label={`查看${tool?.name || "工具"}效果示例 ${index + 1}`}
                                    loading="lazy"
                                    classNames={{ root: "wb-result-example-image", image: "wb-result-example-picture" }}
                                />
                            ))}
                        </div>
                    </Image.PreviewGroup>
                </section>
            ) : null}
            {error ? (
                <div className="wb-inline-error" role="alert">
                    <span>{error}</span>
                    <Button size="small" onClick={onRetry}>
                        重试
                    </Button>
                </div>
            ) : loading ? (
                <div className="wb-scene-chips is-loading" aria-hidden>
                    {Array.from({ length: 4 }, (_, index) => (
                        <span key={index} className="wb-skeleton-chip" />
                    ))}
                </div>
            ) : quickTools.length ? (
                <div className="wb-scene-chips" role="group" aria-label="推荐工具">
                    {quickTools.map((item) => (
                        <button key={item.id} type="button" className="wb-chip" aria-pressed={item.id === tool?.id} title={workbenchToolSubtitle(item) || item.name} onClick={() => onChoose(item.id === tool?.id ? null : item)}>
                            {item.name}
                        </button>
                    ))}
                </div>
            ) : null}
        </ComposerSection>
    );
}

function slotRequirementText(slot: WorkbenchReferenceSlot) {
    const media = slot.mediaTypes.map(workbenchMediaLabel).join(" / ");
    return slot.required || slot.minCount > 0 ? `${media} · 必填` : `${media} · 可选`;
}

function roleLabel(role: WorkbenchReference["role"]) {
    return role === "first_frame" ? "首帧" : role === "last_frame" ? "尾帧" : "参考";
}

export type ProductVideoSource = { resourceId: string; label: string; group: string };

export function ProductMaterials({
    kind,
    sources,
    references,
    targets,
    disabled,
    onPick,
    onOpenLibrary,
    onAssign,
}: {
    kind: WorkbenchKind;
    sources: ProductVideoSource[];
    references: WorkbenchReference[];
    targets: Array<{ slotKey?: string; slotName?: string; maxCount: number }>;
    disabled: boolean;
    onPick: (slotKey?: string) => void;
    onOpenLibrary: (slotKey?: string) => void;
    onAssign: (source: ProductVideoSource, role: WorkbenchReference["role"]) => void;
}) {
    const [selectedId, setSelectedId] = useState("");
    const previous = useRef(references);
    useEffect(() => {
        const added = references.find((ref) => ref.resourceId && !previous.current.some((item) => item.resourceId === ref.resourceId));
        previous.current = references;
        if (added?.resourceId) setSelectedId(added.resourceId);
    }, [references]);
    const media = [...sources];
    for (const ref of references) {
        if (!ref.resourceId || media.some((item) => item.resourceId === ref.resourceId)) continue;
        media.push({ resourceId: ref.resourceId, label: ref.name, group: ref.kind === "audio" ? "音频素材" : ref.kind === "video" ? "视频素材" : "参考图片" });
    }
    const byResource = new Map(references.filter((ref) => ref.resourceId).map((ref) => [ref.resourceId, ref]));
    const roles: WorkbenchReference["role"][] = kind === "image" ? ["reference"] : ["first_frame", "last_frame", "reference"];
    const primary = references.find((ref) => ref.role === roles[0]);
    const selected = media.find((item) => item.resourceId === selectedId) || media.find((item) => item.resourceId === primary?.resourceId) || media[0];
    const reference = selected && byResource.get(selected.resourceId);
    const groups = Array.from(new Set(media.map((item) => item.group)));
    const canAdd = targets.some((target) => target.maxCount > 0);
    const addButton = (label: string, icon: ReactNode, onAdd: (slotKey?: string) => void) => {
        const button = (
            <Button icon={icon} disabled={disabled || !canAdd} onClick={targets.length === 1 ? () => onAdd(targets[0].slotKey) : undefined}>
                {label}
                {targets.length > 1 && <ChevronDown size={14} />}
            </Button>
        );
        if (targets.length === 1) return button;
        return (
            <Dropdown
                trigger={["click"]}
                disabled={disabled || !canAdd}
                menu={{
                    items: targets.map((target) => ({ key: target.slotKey!, label: target.slotName, disabled: !target.maxCount })),
                    onClick: ({ key }) => onAdd(key),
                }}
            >
                {button}
            </Dropdown>
        );
    };
    return (
        <section aria-label={kind === "image" ? "商品图片素材" : "商品视频素材"} className="wb-product-materials">
            {(selected || reference) && (
                <div className="wb-product-heading">
                    {selected && (
                        <span>
                            {reference ? `已用作${roleLabel(reference.role)} · ` : ""}
                            {selected.label}
                        </span>
                    )}
                    <div className="wb-product-import" title={!canAdd ? "当前模型或场景没有可添加的素材位置" : undefined}>
                        {addButton("本地上传", <Plus size={15} />, onPick)}
                        {addButton("素材库", <FolderOpen size={15} />, onOpenLibrary)}
                    </div>
                </div>
            )}
            <div className="wb-product-preview" data-empty={!selected && !reference}>
                {reference?.kind === "audio" ? (
                    <audio controls preload="metadata" key={reference.id} src={reference.previewUrl} aria-label={reference.name} />
                ) : reference?.kind === "video" ? (
                    reference.previewUrl ? (
                        <video controls playsInline preload="metadata" key={reference.id} src={reference.previewUrl} aria-label={reference.name} />
                    ) : (
                        <span>视频暂时无法预览</span>
                    )
                ) : selected ? (
                    <CachedResourceImage storageKey={resourceStorageKey(selected.resourceId)} alt={selected.label} fallback={<span>预览不可用</span>} />
                ) : (
                    <div className="wb-product-empty-card">
                        <span className="ecs-upload-symbol" aria-hidden>
                            <ImagePlus size={22} strokeWidth={1.65} />
                        </span>
                        <div className="wb-product-empty-copy">
                            <strong>添加商品素材</strong>
                            <small>{canAdd ? "上传或从素材库选择商品素材，也可以直接填写画面描述。" : "当前模型或场景无法添加素材，可直接填写画面描述。"}</small>
                        </div>
                        {canAdd && (
                            <div className="wb-product-empty-actions">
                                {addButton("本地上传", <Plus size={16} />, onPick)}
                                {addButton("素材库", <FolderOpen size={16} />, onOpenLibrary)}
                            </div>
                        )}
                        {canAdd && (
                            <p className="wb-product-empty-roles" aria-hidden="true">
                                {kind === "video" ? "首帧 · 尾帧 · 商品参考图" : "主图 · 细节 · 包装与参考"}
                            </p>
                        )}
                    </div>
                )}
            </div>
            {selected && (!reference || reference.kind === "image") && (
                <div className="wb-product-actions" aria-label="素材用途">
                    {roles.map((role) => (
                        <button key={role} type="button" className="wb-chip" disabled={disabled} aria-pressed={reference?.role === role} onClick={() => onAssign(selected, role)}>
                            {reference?.role === role ? "已设为" : "设为"}
                            {roleLabel(role)}
                        </button>
                    ))}
                </div>
            )}
            {groups.map((group) => (
                <div className="wb-product-row" key={group}>
                    <strong>{group}</strong>
                    <div className="wb-product-strip" role="group" aria-label={group}>
                        {media
                            .filter((item) => item.group === group)
                            .map((item) => {
                                const ref = byResource.get(item.resourceId);
                                return (
                                    <button key={item.resourceId} type="button" aria-pressed={item.resourceId === selected.resourceId} title={item.label} aria-label={item.label} onClick={() => setSelectedId(item.resourceId)}>
                                        {ref?.kind === "audio" ? (
                                            <Mic size={18} />
                                        ) : ref?.kind === "video" ? (
                                            <video muted playsInline preload="metadata" src={ref.previewUrl || undefined} />
                                        ) : (
                                            <CachedResourceImage storageKey={resourceStorageKey(item.resourceId)} variant="thumbnail" alt={item.label} fallback={<span>预览不可用</span>} />
                                        )}
                                        {ref && <small>{roleLabel(ref.role)}</small>}
                                    </button>
                                );
                            })}
                    </div>
                </div>
            ))}
        </section>
    );
}

function ReferenceThumb({ reference, kind, onRemove, onRoleChange }: { reference: WorkbenchReference; kind: WorkbenchKind; onRemove: () => void; onRoleChange: (role: WorkbenchReference["role"]) => void }) {
    const canChooseRole = kind === "video" && reference.kind === "image";
    return (
        <div className={cn("wb-ref", reference.error && "is-error")} title={reference.error || reference.name}>
            <span className="wb-ref-media">
                {reference.kind === "video" ? (
                    <video src={reference.previewUrl} muted playsInline preload="metadata" />
                ) : reference.kind === "audio" ? (
                    <span className="wb-ref-audio">
                        <Mic />
                    </span>
                ) : reference.previewUrl ? (
                    <img src={reference.previewUrl} alt={reference.name} loading="lazy" />
                ) : (
                    <span className="wb-ref-audio">
                        <ImagePlus />
                    </span>
                )}
                {reference.uploading ? (
                    <span className="wb-ref-progress">
                        <Progress type="circle" percent={Math.round(reference.progress)} size={30} strokeWidth={10} showInfo={false} />
                    </span>
                ) : null}
                {reference.error ? <span className="wb-ref-error">上传失败</span> : null}
            </span>
            <button type="button" className="wb-ref-remove" data-icon-only aria-label={`移除${reference.name}`} onClick={onRemove}>
                <X />
            </button>
            {canChooseRole ? (
                <Dropdown
                    trigger={["click"]}
                    menu={{
                        selectable: true,
                        selectedKeys: [reference.role],
                        items: [
                            { key: "first_frame", label: "作为首帧" },
                            { key: "last_frame", label: "作为尾帧" },
                            { key: "reference", label: "作为参考图" },
                        ],
                        onClick: ({ key }) => onRoleChange(key as WorkbenchReference["role"]),
                    }}
                >
                    <button type="button" className="wb-ref-role" aria-label={`素材用途：${roleLabel(reference.role)}，点击更改`}>
                        {roleLabel(reference.role)}
                        <ChevronDown />
                    </button>
                </Dropdown>
            ) : null}
        </div>
    );
}

function hasDraggedFiles(event: DragEvent) {
    return Array.from(event.dataTransfer?.types || []).includes("Files");
}

/** 一组素材（一个输入槽位或无槽位的参考区）：整行都可以拖入文件。 */
function ReferenceGroup({
    kind,
    items,
    limit,
    label,
    detail,
    compact = false,
    onPick,
    onDrop,
    onOpenLibrary,
    onRemove,
    onRoleChange,
}: {
    kind: WorkbenchKind;
    items: WorkbenchReference[];
    limit: number;
    label: string;
    detail: string;
    compact?: boolean;
    onPick: () => void;
    onDrop: (files: File[]) => void;
    onOpenLibrary: () => void;
    onRemove: (reference: WorkbenchReference) => void;
    onRoleChange: (reference: WorkbenchReference, role: WorkbenchReference["role"]) => void;
}) {
    const [dragging, setDragging] = useState(false);
    const full = items.length >= limit;
    const compactRow = compact && !items.length;
    return (
        <div
            className={cn("wb-ref-row", compactRow && "is-compact-empty", dragging && "is-dragging")}
            onDragOver={(event) => {
                if (full || !hasDraggedFiles(event)) return;
                event.preventDefault();
                setDragging(true);
            }}
            onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={(event) => {
                if (!hasDraggedFiles(event)) return;
                event.preventDefault();
                setDragging(false);
                if (!full) onDrop(Array.from(event.dataTransfer.files));
            }}
        >
            {items.map((reference) => (
                <ReferenceThumb key={reference.id} reference={reference} kind={kind} onRemove={() => onRemove(reference)} onRoleChange={(role) => onRoleChange(reference, role)} />
            ))}
            {full ? null : items.length ? (
                <Tooltip title={label}>
                    <button type="button" className="wb-ref-add" data-icon-only aria-label={label} onClick={onPick}>
                        <ImagePlus />
                    </button>
                </Tooltip>
            ) : (
                <button type="button" className="wb-drop" onClick={onPick}>
                    <span className="wb-drop-icon">
                        <ImagePlus />
                    </span>
                    <span className="wb-drop-copy">
                        <strong>{label}</strong>
                        {!compactRow ? <small>{detail}</small> : null}
                    </span>
                </button>
            )}
            <button type="button" className="wb-ref-library" aria-label="从素材库选择" title={full ? "已达到数量上限" : "从素材库选择"} disabled={full} onClick={onOpenLibrary}>
                <FolderOpen />
                <small>素材库</small>
            </button>
        </div>
    );
}

export function ReferenceSection({
    kind,
    tool,
    references,
    unslottedLimit,
    compactEmpty = false,
    onPick,
    onDropFiles,
    onOpenLibrary,
    onRemove,
    onRoleChange,
    onClear,
}: {
    kind: WorkbenchKind;
    tool: WorkbenchTool | null;
    references: WorkbenchReference[];
    unslottedLimit: number;
    compactEmpty?: boolean;
    onPick: (slotKey?: string) => void;
    onDropFiles: (files: File[], slotKey?: string) => void;
    onOpenLibrary: (slotKey?: string) => void;
    onRemove: (reference: WorkbenchReference) => void;
    onRoleChange: (reference: WorkbenchReference, role: WorkbenchReference["role"]) => void;
    onClear: () => void;
}) {
    const slots = tool?.inputContract?.slots || [];
    const mediaHint = kind === "image" ? "支持拖拽、粘贴截图" : "图片 / 视频 / 音频，支持拖拽";
    const clearAction = references.length ? (
        <Button size="small" type="text" className="wb-text-action" onClick={onClear}>
            清空
        </Button>
    ) : null;
    const renderGroup = (items: WorkbenchReference[], options: { slotKey?: string; limit: number; label: string; detail: string; compact?: boolean }) => (
        <ReferenceGroup
            kind={kind}
            items={items}
            limit={options.limit}
            label={options.label}
            detail={options.detail}
            compact={options.compact}
            onPick={() => onPick(options.slotKey)}
            onDrop={(files) => onDropFiles(files, options.slotKey)}
            onOpenLibrary={() => onOpenLibrary(options.slotKey)}
            onRemove={onRemove}
            onRoleChange={onRoleChange}
        />
    );
    if (!slots.length) {
        if (unslottedLimit <= 0) {
            return (
                <ComposerSection title={kind === "image" ? "商品素材" : "参考素材"} hint="当前模型不接受参考素材">
                    <p className="wb-muted-note">换一个支持参考图的模型后，可以上传商品原图保持外观一致。</p>
                </ComposerSection>
            );
        }
        return (
            <ComposerSection title={kind === "image" ? "商品素材" : "参考素材"} hint={`${references.length} / ${unslottedLimit} · ${mediaHint}`} aside={clearAction}>
                {renderGroup(references, {
                    limit: unslottedLimit,
                    label: kind === "image" ? "上传商品图" : "上传参考素材",
                    detail: kind === "image" ? "白底或实拍图，外观越清晰越好" : "图片可设为首帧或尾帧",
                    compact: compactEmpty,
                })}
            </ComposerSection>
        );
    }
    return (
        <ComposerSection title="商品素材" hint={mediaHint} aside={clearAction}>
            <div className="wb-slot-list">
                {slots.map((slot) => {
                    const items = references.filter((reference) => reference.slotKey === slot.key);
                    const required = slot.required || slot.minCount > 0;
                    const minimum = Math.max(slot.minCount, required ? 1 : 0);
                    const missing = items.filter((item) => item.resourceId && !item.uploading && !item.error).length < minimum;
                    return (
                        <div key={slot.key} className={cn("wb-slot", missing && "is-missing")}>
                            <div className="wb-slot-head">
                                <strong>{slot.name || "参考素材"}</strong>
                                <span className={cn("wb-badge", required && "is-required")}>{required ? "必填" : "可选"}</span>
                                <small>
                                    {items.length} / {slot.maxCount}
                                    {minimum > 1 ? ` · 至少 ${minimum} 个` : ""}
                                </small>
                            </div>
                            {slot.sampleUrl || slot.coverUrl ? (
                                <div className="wb-slot-example">
                                    <Image src={slot.sampleUrl || slot.coverUrl} alt={`${slot.name}素材示例`} width={56} height={56} />
                                    <span>素材示例 · 点击查看</span>
                                </div>
                            ) : null}
                            {renderGroup(items, { slotKey: slot.key, limit: slot.maxCount, label: `上传${slot.name || "素材"}`, detail: slotRequirementText(slot) })}
                        </div>
                    );
                })}
            </div>
        </ComposerSection>
    );
}

export function PromptSection({
    kind,
    tool,
    preset,
    prompt,
    maxChars,
    inspirations,
    editor,
    onChoosePreset,
    onTogglePhrase,
    onClear,
    templateForm,
}: {
    kind: WorkbenchKind;
    tool: WorkbenchTool | null;
    preset: WorkbenchPromptPreset | null;
    prompt: string;
    maxChars: number;
    inspirations: InspirationGroup[];
    editor: ReactNode;
    onChoosePreset: (preset: WorkbenchPromptPreset) => void;
    onTogglePhrase: (phrase: string) => void;
    onClear: () => void;
    templateForm?: ReactNode;
}) {
    const [group, setGroup] = useState(inspirations[0]?.key || "");
    const activeGroup = inspirations.find((item) => item.key === group) || inspirations[0];
    return (
        <ComposerSection
            title="画面描述"
            hint={kind === "image" ? "写清商品、场景、光线和需要保留的细节" : "写清主体动作、运镜、节奏和结尾画面"}
            aside={
                prompt ? (
                    <Button size="small" type="text" className="wb-text-action" onClick={onClear}>
                        清空
                    </Button>
                ) : null
            }
        >
            {tool && tool.presets.length > 5 ? (
                <Select
                    className="w-full"
                    aria-label="提示词预设"
                    value={preset?.id}
                    placeholder="选择预设"
                    showSearch
                    optionFilterProp="label"
                    options={tool.presets.map((item) => ({ value: item.id, label: item.name, title: item.summary }))}
                    onChange={(id) => {
                        const next = tool.presets.find((item) => item.id === id);
                        if (next) onChoosePreset(next);
                    }}
                />
            ) : tool?.presets.length ? (
                <div className="wb-preset-row" role="group" aria-label="场景提示词模板">
                    {tool.presets.map((item) => (
                        <button key={item.id} type="button" className="wb-preset" aria-pressed={preset?.id === item.id} title={item.summary || item.name} onClick={() => onChoosePreset(item)}>
                            {preset?.id === item.id ? <Check /> : null}
                            <span>{item.name}</span>
                        </button>
                    ))}
                </div>
            ) : null}
            {preset?.summary ? <p className="wb-muted-note">{preset.summary}</p> : null}
            {templateForm || (
                <div className="wb-prompt">
                    {editor}
                    <div className="wb-prompt-meta">
                        <span className={cn(prompt.length > maxChars * 0.9 && "is-warning")}>
                            {prompt.length.toLocaleString("zh-CN")} / {maxChars.toLocaleString("zh-CN")}
                        </span>
                        <span>输入 @ 引用素材 · ⌘ / Ctrl + Enter 生成</span>
                    </div>
                </div>
            )}
            {!templateForm && activeGroup ? (
                <div className="wb-inspire">
                    <div className="wb-inspire-tabs" role="tablist" aria-label="灵感词分类">
                        {inspirations.map((item) => (
                            <button key={item.key} type="button" role="tab" aria-selected={item.key === activeGroup.key} className={item.key === activeGroup.key ? "is-active" : ""} onClick={() => setGroup(item.key)}>
                                {item.label}
                            </button>
                        ))}
                    </div>
                    <div className="wb-inspire-chips" role="group" aria-label={`${activeGroup.label}灵感词，点击加入或移出描述`}>
                        {activeGroup.phrases.map((phrase) => {
                            const active = promptHasPhrase(prompt, phrase);
                            return (
                                <button key={phrase} type="button" className="wb-chip is-soft" aria-pressed={active} onClick={() => onTogglePhrase(phrase)}>
                                    {active ? <Check /> : null}
                                    {phrase}
                                </button>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </ComposerSection>
    );
}

export function ChoiceChips({
    label,
    action,
    value,
    options,
    onChange,
    columns,
}: {
    label: string;
    action?: ReactNode;
    value: string;
    options: Array<{ value: string; label: string; caption?: string; title?: string; ratio?: number }>;
    onChange: (value: string) => void;
    columns?: number;
}) {
    const heading = action ? (
        <div className="wb-field-heading">
            <span className="wb-field-label">{label}</span>
            {action}
        </div>
    ) : (
        <span className="wb-field-label">{label}</span>
    );
    if (options.length > 8) {
        const Field = action ? "div" : "label";
        return (
            <Field className="wb-field">
                {heading}
                <Select aria-label={label} value={value} onChange={onChange} options={options.map((option) => ({ value: option.value, label: option.caption ? `${option.label} · ${option.caption}` : option.label }))} />
            </Field>
        );
    }
    return (
        <div className="wb-field">
            {heading}
            <div className={cn("wb-choice-grid", options.some((option) => option.caption) && "has-caption")} role="radiogroup" aria-label={label} style={columns ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined}>
                {options.map((option) => (
                    <button key={option.value} type="button" role="radio" aria-checked={value === option.value} className={cn("wb-choice", value === option.value && "is-active")} title={option.title} onClick={() => onChange(option.value)}>
                        {option.ratio ? <RatioIcon ratio={option.ratio} /> : null}
                        <span>{option.label}</span>
                        {option.caption ? <small>{option.caption}</small> : null}
                    </button>
                ))}
            </div>
        </div>
    );
}

function RatioIcon({ ratio }: { ratio: number }) {
    const width = 18 * Math.min(1, ratio);
    const height = 18 * Math.min(1, 1 / ratio);
    return <span className="wb-ratio-icon" style={{ width, height }} aria-hidden />;
}

export function videoRatioOptions(ratios: string[]) {
    return ratios.map((value) => {
        const usage = workbenchRatioUsage("video", value);
        const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value.trim());
        return { value, label: value === "adaptive" ? "自适应" : value, ...(usage ? { caption: usage.label, title: usage.title } : {}), ...(match ? { ratio: Number(match[1]) / Number(match[2]) } : {}) };
    });
}

export function SwitchRow({ items }: { items: Array<{ key: string; label: string; detail?: string; checked: boolean; onChange: (checked: boolean) => void }> }) {
    if (!items.length) return null;
    return (
        <div className="wb-switches">
            {items.map((item) => (
                <label key={item.key} className="wb-switch">
                    <span>
                        <strong>{item.label}</strong>
                        {item.detail ? <small>{item.detail}</small> : null}
                    </span>
                    <Switch size="small" checked={item.checked} onChange={item.onChange} />
                </label>
            ))}
        </div>
    );
}

/** 生成数量沿用全站“[1][2][3][4▲▼]”四格规范：前三格直选，第四格为可输入的微调框。 */
export function CountStepper({ kind, value, max, onChange }: { kind: WorkbenchKind; value: number; max: number; onChange: (value: number) => void }) {
    const limit = Math.max(1, max);
    const current = Math.min(limit, Math.max(1, Math.floor(value) || 1));
    const unit = kind === "image" ? "张" : "条";
    const stepperActive = current >= 4;
    const [draft, setDraft] = useState(String(Math.max(4, current)));
    useEffect(() => {
        if (current >= 4) setDraft(String(current));
    }, [current]);
    const commit = (next: number) => {
        const clamped = Math.min(limit, Math.max(1, Math.floor(next) || 1));
        setDraft(String(Math.max(4, clamped)));
        onChange(clamped);
    };
    const base = stepperActive ? current : Number(draft) || 4;
    return (
        <div className="wb-count" role="group" aria-label={`生成数量，最多 ${limit} ${unit}`}>
            {Array.from({ length: Math.min(3, limit) }, (_, index) => index + 1).map((item) => (
                <button key={item} type="button" className={cn("wb-count-cell", current === item && "is-active")} aria-pressed={current === item} onClick={() => onChange(item)}>
                    {item}
                </button>
            ))}
            {limit >= 4 ? (
                <div className={cn("wb-count-cell wb-count-stepper", stepperActive && "is-active")} onClick={() => !stepperActive && commit(base)}>
                    <input
                        type="text"
                        inputMode="numeric"
                        aria-label={`自定义数量（4 到 ${limit} ${unit}）`}
                        value={draft}
                        onChange={(event) => setDraft(event.target.value.replace(/\D/g, "").slice(0, 2))}
                        onFocus={(event) => {
                            event.currentTarget.select();
                            if (!stepperActive) commit(base);
                        }}
                        onBlur={() => commit(Number(draft) || 4)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter") event.currentTarget.blur();
                            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                                event.preventDefault();
                                commit(base + (event.key === "ArrowUp" ? 1 : -1));
                            }
                        }}
                    />
                    <span className="wb-count-steps">
                        <button
                            type="button"
                            tabIndex={-1}
                            aria-label={`增加 1 ${unit}`}
                            disabled={stepperActive && current >= limit}
                            onClick={(event) => {
                                event.stopPropagation();
                                commit(base + 1);
                            }}
                        >
                            <ChevronUp />
                        </button>
                        <button
                            type="button"
                            tabIndex={-1}
                            aria-label={`减少 1 ${unit}`}
                            disabled={stepperActive && current <= 1}
                            onClick={(event) => {
                                event.stopPropagation();
                                commit(base - 1);
                            }}
                        >
                            <ChevronDown />
                        </button>
                    </span>
                </div>
            ) : null}
        </div>
    );
}

export function ComposerFooter({
    kind,
    count,
    taskCount,
    estimate,
    estimateDetail,
    busy,
    disabledReason,
    onSubmit,
}: {
    kind: WorkbenchKind;
    count: number;
    taskCount: number;
    estimate: string;
    estimateDetail?: string;
    busy: boolean;
    disabledReason?: string;
    onSubmit: () => void;
}) {
    const unit = kind === "image" ? "张" : "条";
    const label = count > 1 ? `生成 ${count} ${unit}` : kind === "image" ? "生成图片" : "生成视频";
    const button = (
        <Button className="wb-submit" type="primary" size="large" loading={busy} disabled={Boolean(disabledReason)} onClick={onSubmit}>
            <ArrowUp />
            <span>{label}</span>
        </Button>
    );
    return (
        <footer className="wb-footer">
            <div className="wb-estimate" aria-live="polite">
                <strong>
                    {estimate.includes("积分") ? <CreditStar className="wb-estimate-star" /> : null}
                    {estimate || `${count} ${unit}`}
                </strong>
                <span>
                    <LayoutGrid />
                    {estimate ? `${count} ${unit} · ` : ""}
                    {taskCount} 个任务{estimateDetail ? ` · ${estimateDetail}` : ""}
                </span>
            </div>
            {disabledReason ? (
                <Tooltip title={disabledReason}>
                    <span className="wb-submit-wrap">{button}</span>
                </Tooltip>
            ) : (
                button
            )}
        </footer>
    );
}
