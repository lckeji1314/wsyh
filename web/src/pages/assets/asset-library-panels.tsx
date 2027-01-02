// 素材库的批量操作条、详情抽屉与图片放大。

import { Button, Dropdown, Tag } from "antd";
import { Box, CheckCheck, Clapperboard, Copy, Download, FileText, Maximize2, Mic, MoreHorizontal, RotateCcw, ShieldCheck, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AudioPlayButton, CharacterAssetCover } from "@/components/assets/asset-rich-cover";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { StatusBadge } from "@/components/ui/base/badges";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { useCopyText } from "@/hooks/use-copy-text";
import { currentLocale } from "@/i18n";
import { arkAssetStatusTone, arkCertificationBadgeKey, arkCertificationExpired, formatArkDate, type ArkLibraryProgress } from "@/lib/ark-assets";
import { cn } from "@/lib/utils";
import { assetCategoryLabel } from "@/lib/asset-category";
import { formatBytes } from "@/lib/image-utils";
import { audioAverageBitrateKbps, formatAudioSampleRate, imageResolutionTierLabel, isLosslessAudioMimeType, mediaAspectRatioLabel, mediaFormatLabel, RECOMMENDED_MIN_AUDIO_SAMPLE_RATE, videoResolutionTierLabel } from "@/lib/media-spec";
import { useAudioSampleRate } from "@/hooks/use-audio-sample-rate";
import { useRef, useState } from "react";
import { resourceStorageLabel, resourceStorageLocation, resourceStorageTitle } from "@/lib/canvas/resource-storage-status";
import { type LibraryAsset, assetKindIcons } from "./asset-library-format";
import { isKnownAssetKind } from "./asset-library-cards";
import { assetDownloadLabel, assetKindLabel, assetProjectLabel, assetSizeLabel, formatAssetClock, formatAssetDateTime } from "./asset-library-format";
import "./assets.css";

export function AssetsBatchBar({
    count,
    isTrash = false,
    allSelected,
    busy = false,
    pageLoading = false,
    onSelectAll,
    onClear,
    onDownloadOriginal,
    onExport,
    onRestore,
    onArchive,
    onShareTeam,
    onDelete,
}: {
    count: number;
    isTrash?: boolean;
    allSelected: boolean;
    busy?: boolean;
    pageLoading?: boolean;
    onSelectAll: () => void;
    onClear: () => void;
    onDownloadOriginal?: () => void;
    onExport: () => void;
    onRestore?: () => void;
    onArchive?: () => void;
    onShareTeam?: () => void;
    onDelete: () => void;
}) {
    return (
        <div className="assets-batch-bar asset-browser-batch" role="toolbar" aria-label="批量操作">
            <span className="assets-batch-count">
                <span role="status" aria-live="polite">
                    已选择 <strong>{count}</strong> 个素材
                </span>
                <span className="asset-browser-batch-hint">Shift 连选</span>
            </span>
            <div className="assets-batch-actions">
                <Button size="small" icon={<CheckCheck className="size-3.5" />} disabled={allSelected || busy || pageLoading} onClick={onSelectAll}>
                    全选本页
                </Button>
                <Button size="small" disabled={busy} onClick={onClear}>
                    取消选择
                </Button>
                {isTrash ? (
                    <>
                        <Button size="small" type="primary" disabled={!count || busy} icon={<RotateCcw className="size-3.5" />} onClick={onRestore}>
                            还原已选
                        </Button>
                    </>
                ) : (
                    <>
                        {onShareTeam ? (
                            <Button size="small" disabled={!count || busy} onClick={onShareTeam}>
                                共享到团队
                            </Button>
                        ) : null}
                        {onDownloadOriginal ? (
                            <Button size="small" disabled={!count || busy} icon={<Download className="size-3.5" />} onClick={onDownloadOriginal}>
                                下载原片
                            </Button>
                        ) : null}
                        <Button size="small" disabled={!count || busy} icon={<Download className="size-3.5" />} onClick={onExport}>
                            导出
                        </Button>
                        <Button size="small" disabled={!count || busy} icon={<Trash2 className="size-3.5" />} onClick={onArchive}>
                            移入回收站
                        </Button>
                    </>
                )}
                <Dropdown trigger={["click"]} menu={{ items: [{ key: "delete", label: isTrash ? "彻底删除已选" : "彻底删除", icon: <Trash2 className="size-3.5" />, danger: true, disabled: !count || busy, onClick: onDelete }] }}>
                    <Button size="small" type="text" aria-label="更多批量操作" disabled={!count || busy} icon={<MoreHorizontal className="size-4" />} />
                </Dropdown>
            </div>
        </div>
    );
}

const CHARACTER_PROFILE_FIELDS: Array<[string, string]> = [
    ["role", "剧情身份"],
    ["appearance", "外貌特征"],
    ["physique", "体型姿态"],
    ["clothing", "服装造型"],
    ["personality", "性格气质"],
    ["props", "标志道具"],
    ["consistencyPrompt", "一致性要求"],
    ["voiceLanguage", "语言口音"],
    ["voiceAge", "声音年龄感"],
    ["voiceTimbre", "音色气质"],
];

/** 角色声音与已填写的设定，只读；编辑在画布角色卡里完成。 */
function CharacterArchive({ asset }: { asset: Extract<LibraryAsset, { kind: "entity" }> }) {
    const definition = asset.data.definition;
    const rows = CHARACTER_PROFILE_FIELDS.map(([key, label]) => [label, typeof definition[key] === "string" ? (definition[key] as string).trim() : ""] as const).filter(([, value]) => value);
    const voiceAsset = asset.data.voiceSampleStorageKey
        ? ({
              id: `${asset.id}:voice`,
              kind: "audio",
              title: asset.data.voiceName || "角色声音",
              coverUrl: "",
              tags: [],
              createdAt: asset.createdAt,
              updatedAt: asset.updatedAt,
              data: { url: "", storageKey: asset.data.voiceSampleStorageKey, bytes: 0, mimeType: "audio/mpeg" },
          } satisfies Extract<LibraryAsset, { kind: "audio" }>)
        : null;
    return (
        <section className="asset-inspector-character" aria-label="角色设定">
            <div className="flex items-center gap-3 rounded-[var(--r-lg)] bg-foreground/[.04] px-4 py-3">
                {voiceAsset ? (
                    <AudioPlayButton asset={voiceAsset} className="shrink-0" />
                ) : (
                    <span className="grid size-9 shrink-0 place-items-center rounded-full bg-foreground/[.06] text-foreground/40">
                        <Mic className="size-4" />
                    </span>
                )}
                <span className="min-w-0">
                    <span className="block text-[var(--fs-label)] text-foreground/45">声音</span>
                    <span className="block truncate text-sm font-medium">{asset.data.voiceName || "未绑定声音"}</span>
                </span>
                <span className={`ml-auto shrink-0 text-xs ${asset.data.visualStatus === "ready" ? "text-emerald-600 dark:text-emerald-400" : "text-foreground/45"}`}>{asset.data.visualStatus === "ready" ? "形象就绪" : "形象待完善"}</span>
            </div>
            {rows.length ? (
                <dl className="divide-y divide-border/60 border-y border-border/60">
                    {rows.map(([label, value]) => (
                        <div key={label} className="grid grid-cols-[84px_minmax(0,1fr)] gap-3 py-3 text-sm leading-6">
                            <dt className="text-foreground/45">{label}</dt>
                            <dd className="whitespace-pre-wrap text-foreground/85">{value}</dd>
                        </div>
                    ))}
                </dl>
            ) : (
                <p className="text-sm text-foreground/45">还没有填写角色设定，可在画布上打开角色卡补充。</p>
            )}
        </section>
    );
}

export function AssetDrawer({
    asset,
    onClose,
    onCopy,
    onDownload,
    ark,
}: {
    asset: LibraryAsset | null;
    onClose: () => void;
    onCopy: (asset: LibraryAsset) => void;
    onDownload: (asset: LibraryAsset) => void;
    /** 方舟素材库已开放时传入：认证进度与提交、管理入口。 */
    ark?: { progress?: ArkLibraryProgress; onCertify: (asset: Extract<LibraryAsset, { kind: "image" }>) => void; onManage: () => void };
}) {
    const audio = asset?.kind === "audio" ? asset : null;
    const sampleRate = useAudioSampleRate(audio?.data.storageKey, audio?.data.url || "");
    const facts = asset ? assetArchiveFacts(asset, sampleRate) : [];
    const kind = asset && isKnownAssetKind(asset.kind) ? asset.kind : undefined;
    const KindIcon = asset ? (kind ? assetKindIcons[kind] : FileText) : Clapperboard;
    const character = asset?.kind === "entity" && asset.category !== "environment" && asset.category !== "prop" ? asset : null;
    const aliases = character && Array.isArray(character.data.definition.aliases) ? character.data.definition.aliases.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
    const archiveLabels = new Set(["来源", "创建", "更新"]);
    const factGroups = [
        { title: "素材规格", items: facts.filter((fact) => !archiveLabels.has(fact.label)) },
        { title: "归档信息", items: [...facts.filter((fact) => archiveLabels.has(fact.label)), ...(asset ? [{ label: "所属项目", value: assetProjectLabel(asset) }] : [])] },
    ];
    return (
        <AppDrawer className="asset-inspector" rootClassName="asset-inspector-root" title="素材档案" open={Boolean(asset)} size={480} onClose={onClose}>
            {asset ? (
                <div className="asset-inspector-content">
                    {asset.kind === "entity" && (asset.category === "environment" || asset.category === "prop") ? (
                        <div className="asset-archive-preview-note">
                            <p>{String(asset.data.definition.description || "待生成图片")}</p>
                            <p>{String(asset.data.definition.prompt || "")}</p>
                        </div>
                    ) : asset.kind === "entity" ? (
                        <div className="asset-inspector-character-cover">
                            <CharacterAssetCover asset={asset} size="hero" />
                        </div>
                    ) : (
                        <div className="asset-archive-preview asset-inspector-preview">
                            {asset.kind === "text" ? (
                                <div className="asset-archive-preview-note">{asset.data.content}</div>
                            ) : asset.kind === "audio" ? (
                                <div className="asset-archive-audio">
                                    <audio src={asset.data.url} controls />
                                </div>
                            ) : asset.kind === "model" ? (
                                <div className="asset-archive-preview-model">
                                    <Box />
                                    <span>
                                        {asset.data.fileName} · {formatBytes(asset.data.bytes)}
                                    </span>
                                </div>
                            ) : asset.kind === "video" ? (
                                <video src={asset.data.url} controls className="asset-archive-preview-media" />
                            ) : (
                                <AssetImageZoom key={asset.id} asset={asset} />
                            )}
                        </div>
                    )}
                    <header className="asset-archive-header">
                        <span className="asset-archive-header-icon" aria-hidden="true">
                            <KindIcon />
                        </span>
                        <div className="min-w-0">
                            <h2 className="asset-archive-title">{asset.title}</h2>
                            <p className="asset-archive-subtitle">
                                {assetKindLabel(asset.kind, asset.category)} · {assetCategoryLabel(asset.category)}
                                {character?.data.version ? ` · v${character.data.version}` : ""}
                            </p>
                            {aliases.length ? <p className="asset-archive-subtitle">又名 {aliases.join("、")}</p> : null}
                        </div>
                    </header>
                    <div className="asset-inspector-tags">
                        {(asset.tags || []).map((tag) => (
                            <Tag key={tag} className="asset-archive-tag m-0">
                                {tag}
                            </Tag>
                        ))}
                        {asset.arkAssetId && !ark ? (
                            <Tag className="m-0" color="geekblue" title="火山方舟素材 ID，生成视频时可直接 asset:// 引用">
                                方舟 {asset.arkAssetId}
                            </Tag>
                        ) : null}
                        <StorageTag asset={asset} />
                    </div>
                    {asset.kind !== "entity" ? (
                        <div className="asset-archive-actions">
                            {asset.kind === "text" ? (
                                <Button type="primary" icon={<Copy className="size-4" />} onClick={() => onCopy(asset)}>
                                    复制文本
                                </Button>
                            ) : (
                                <Button type="primary" icon={<Download className="size-4" />} onClick={() => onDownload(asset)}>
                                    {assetDownloadLabel(asset)}
                                </Button>
                            )}
                        </div>
                    ) : null}
                    {character ? <CharacterArchive asset={character} /> : null}
                    {ark && (asset.kind === "image" || asset.arkAssetId) ? <ArkArchiveSection asset={asset} progress={ark.progress} onCertify={ark.onCertify} onManage={ark.onManage} /> : null}
                    {factGroups.map((group) => (
                        <section key={group.title} className="asset-inspector-section" aria-label={group.title}>
                            <h3 className="asset-inspector-section-title">{group.title}</h3>
                            <dl className="asset-archive-facts">
                                {group.items.map((fact) => (
                                    <div key={fact.label} className="asset-archive-fact">
                                        <dt className="asset-archive-fact-label">{fact.label}</dt>
                                        <dd className="asset-archive-fact-value" title={fact.value}>
                                            {fact.value}
                                        </dd>
                                    </div>
                                ))}
                            </dl>
                        </section>
                    ))}
                    {asset.note ? (
                        <div className="asset-archive-section">
                            <span className="asset-archive-section-title">备注</span>
                            <p className="asset-archive-section-body">{asset.note}</p>
                        </div>
                    ) : null}
                </div>
            ) : null}
        </AppDrawer>
    );
}

/** 素材档案里的方舟认证：已认证时列出认证类型、素材组、方舟素材 ID 与授权期限；未认证的图片可以直接提交认证。 */
function ArkArchiveSection({ asset, progress, onCertify, onManage }: { asset: LibraryAsset; progress?: ArkLibraryProgress; onCertify: (asset: Extract<LibraryAsset, { kind: "image" }>) => void; onManage: () => void }) {
    const { t } = useTranslation();
    const copyText = useCopyText();
    const certification = asset.arkCertification;
    const pending = !certification && (progress?.status === "pending_review" || progress?.status === "processing");
    const failed = !certification && (progress?.status === "rejected" || progress?.status === "failed");
    const expired = arkCertificationExpired(certification);
    return (
        <section className="asset-archive-section" aria-label={t("library.ark.detail.title")}>
            <div className="mb-3 flex items-center justify-between gap-2">
                <span className="asset-archive-section-title !mb-0 flex items-center gap-1.5">
                    <ShieldCheck aria-hidden className="size-3.5" />
                    {t("library.ark.detail.title")}
                </span>
                {certification ? (
                    <StatusBadge size="sm" tone={expired ? "warning" : "success"} label={t(arkCertificationBadgeKey(certification))} />
                ) : progress && (pending || failed) ? (
                    <StatusBadge size="sm" tone={arkAssetStatusTone(progress.status)} label={t(`library.ark.badge.${progress.status}`)} />
                ) : (
                    <StatusBadge size="sm" tone="neutral" label={t("library.ark.detail.uncertified")} />
                )}
            </div>
            {certification ? (
                <>
                    <div className="asset-archive-facts">
                        <div className="asset-archive-fact">
                            <span className="asset-archive-fact-label">{t("library.ark.detail.kind")}</span>
                            <span className="asset-archive-fact-value">{t(`library.ark.kinds.${certification.kind}`)}</span>
                        </div>
                        <div className="asset-archive-fact">
                            <span className="asset-archive-fact-label">{t("library.ark.detail.group")}</span>
                            <span className="asset-archive-fact-value" title={certification.groupName}>
                                {certification.groupName || "-"}
                            </span>
                        </div>
                        <div className="asset-archive-fact">
                            <span className="asset-archive-fact-label">{t("library.ark.detail.arkAssetId")}</span>
                            {asset.arkAssetId ? (
                                <button type="button" className="asset-archive-fact-value w-full text-left font-mono hover:text-foreground" title={asset.arkAssetId} onClick={() => copyText(asset.arkAssetId || "")}>
                                    {asset.arkAssetId}
                                </button>
                            ) : (
                                <span className="asset-archive-fact-value">-</span>
                            )}
                        </div>
                        <div className="asset-archive-fact">
                            <span className="asset-archive-fact-label">{t("library.ark.detail.expiresAt")}</span>
                            <span className={cn("asset-archive-fact-value", expired && "!text-status-warning")}>{certification.expiresAt ? formatArkDate(certification.expiresAt, currentLocale()) : t("library.ark.detail.noExpiry")}</span>
                        </div>
                    </div>
                    <p className="asset-archive-section-body mt-3">{t("library.ark.detail.hint")}</p>
                </>
            ) : (
                <div className="space-y-1">
                    {progress && (pending || failed) ? (
                        <p className="asset-archive-section-body">
                            {t("library.ark.detail.group")}：{progress.groupName}
                        </p>
                    ) : null}
                    {failed && progress?.error ? <p className="asset-archive-section-body text-status-error">{t("library.ark.detail.reason", { reason: progress.error })}</p> : null}
                    {asset.arkAssetId ? (
                        <p className="asset-archive-section-body">
                            {t("library.ark.detail.manualId")} <span className="font-mono">{asset.arkAssetId}</span>
                        </p>
                    ) : null}
                    {!progress || (!pending && !failed) ? <p className="asset-archive-section-body">{t("library.ark.detail.hint")}</p> : null}
                </div>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
                {!certification && !pending && asset.kind === "image" ? (
                    <Button size="small" icon={<ShieldCheck className="size-3.5" />} onClick={() => onCertify(asset)}>
                        {t("library.ark.detail.certify")}
                    </Button>
                ) : null}
                <Button size="small" type="text" onClick={onManage}>
                    {t("library.ark.detail.manage")}
                </Button>
            </div>
        </section>
    );
}

export function AssetImageZoom({ asset }: { asset: LibraryAsset & { kind: "image" } }) {
    const [scale, setScale] = useState(1);
    const [offset, setOffset] = useState({ x: 0, y: 0 });
    const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
    const reset = () => {
        setScale(1);
        setOffset({ x: 0, y: 0 });
    };
    return (
        <div
            className="asset-zoom-viewer"
            onWheel={(event) => {
                event.preventDefault();
                setScale((value) => Math.min(4, Math.max(0.25, value * (event.deltaY < 0 ? 1.12 : 0.89))));
            }}
            onPointerDown={(event) => {
                if (scale <= 1) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
            }}
            onPointerMove={(event) => {
                const drag = dragRef.current;
                if (!drag) return;
                setOffset({ x: drag.ox + event.clientX - drag.x, y: drag.oy + event.clientY - drag.y });
            }}
            onPointerUp={() => {
                dragRef.current = null;
            }}
            onPointerCancel={() => {
                dragRef.current = null;
            }}
        >
            <CachedResourceImage
                storageKey={asset.data.storageKey}
                src={asset.data.dataUrl || asset.coverUrl}
                alt={asset.title}
                eager
                decoding="async"
                className="asset-archive-preview-media asset-zoom-image"
                style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
            />
            <div className="asset-zoom-controls" data-canvas-no-zoom>
                <button type="button" title="缩小" aria-label="缩小" onClick={() => setScale((value) => Math.max(0.25, value / 1.25))}>
                    <ZoomOut className="size-4" />
                </button>
                <button type="button" title="恢复适应" aria-label="恢复适应" onClick={reset}>
                    {Math.round(scale * 100)}%
                </button>
                <button type="button" title="放大" aria-label="放大" onClick={() => setScale((value) => Math.min(4, value * 1.25))}>
                    <ZoomIn className="size-4" />
                </button>
                <button type="button" title="查看原图尺寸" aria-label="查看原图尺寸" onClick={() => setScale(1)}>
                    <Maximize2 className="size-4" />
                </button>
            </div>
        </div>
    );
}

export function assetArchiveFacts(asset: LibraryAsset, audioSampleRate?: number) {
    const facts: Array<{ label: string; value: string }> = [
        { label: "类型", value: assetKindLabel(asset.kind, asset.category) },
        { label: "分类", value: assetCategoryLabel(asset.category) },
    ];
    if (asset.kind === "image" || asset.kind === "video") {
        const tier = asset.kind === "video" ? videoResolutionTierLabel(asset.data.width, asset.data.height) : imageResolutionTierLabel(asset.data.width, asset.data.height);
        facts.push({ label: "清晰度", value: tier || "未知" });
        facts.push({ label: "画幅", value: mediaAspectRatioLabel(asset.data.width, asset.data.height) || "未知" });
        facts.push({ label: "尺寸", value: assetSizeLabel(asset.data.width, asset.data.height) });
    }
    if (asset.kind === "video" || asset.kind === "audio") {
        facts.push({ label: "时长", value: formatAssetClock(asset.data.durationMs) || "未知" });
    }
    if (asset.kind === "audio") {
        const sampleRate = formatAudioSampleRate(audioSampleRate);
        // Apple 播客音频规范把 44.1 kHz 作为最低采样率；低于它的素材做配乐或成片时音质会受限。
        const belowRecommended = audioSampleRate && audioSampleRate < RECOMMENDED_MIN_AUDIO_SAMPLE_RATE;
        facts.push({ label: "采样率", value: sampleRate ? `${sampleRate}${belowRecommended ? "（低于 44.1 kHz）" : ""}` : "未知" });
        const bitrate = audioAverageBitrateKbps(asset.data.bytes, asset.data.durationMs);
        if (bitrate) facts.push({ label: isLosslessAudioMimeType(asset.data.mimeType) ? "码率（无损）" : "平均码率", value: `${bitrate} kbps` });
    }
    if (asset.kind !== "text" && asset.kind !== "entity") {
        facts.push({ label: "大小", value: formatBytes(asset.data.bytes) });
        facts.push({ label: "格式", value: mediaFormatLabel(asset.data.mimeType) || "未知" });
        facts.push({ label: "存储", value: resourceStorageLabel(asset.data.storageKey) });
    }
    if (asset.kind !== "entity" || asset.source) facts.push({ label: "来源", value: asset.source || "未标注" });
    facts.push({ label: "创建", value: formatAssetDateTime(asset.createdAt) });
    facts.push({ label: "更新", value: formatAssetDateTime(asset.updatedAt) });
    return facts;
}

export function StorageTag({ asset }: { asset: LibraryAsset }) {
    if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio" && asset.kind !== "model") return null;
    const location = resourceStorageLocation(asset.data.storageKey);
    const color = location === "oss" ? "green" : location === "local" ? "gold" : "default";
    return (
        <Tag color={color} className="m-0 text-[var(--fs-label)]" title={resourceStorageTitle(asset.data.storageKey)}>
            {resourceStorageLabel(asset.data.storageKey)}
        </Tag>
    );
}
