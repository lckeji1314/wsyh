import { useMemo, useState } from "react";
import { Button, Checkbox, Pagination } from "antd";
import { Download } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { resourceStorageKey } from "@/services/api/resources";
import type { CommerceSpec, CommerceSpecCheck, CommerceSpecPart, CommerceSpecPreview, CommerceSpecRequest } from "@/services/api/ecommerce-spec";
import { commerceUploadLimits } from "./quality";
import { specPlatformName, specPurposes } from "./spec-rules";

type Props = {
    request: CommerceSpecRequest;
    preview: CommerceSpecPreview;
    busy: boolean;
    download: (part: CommerceSpecPart) => void;
};

const pageSize = 10;
function fileSize(bytes: number) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1048576).toFixed(2) + " MB";
}

function SpecThumbnail({ check, spec }: { check: CommerceSpecCheck; spec?: CommerceSpec }) {
    const crop = spec?.fit === "crop" && (!!spec.kind || check.groupId !== "detail");
    const ratio = check.width / check.height;
    const scale = Math.min(1, ratio);
    const padding = spec?.fit === "pad" && !spec.allowUpscale;
    const fit = padding ? Math.min(1, Math.max(check.sourceWidth / check.width, check.sourceHeight / check.height)) : 1;
    return (
        <div className="ecs-spec-export-thumb" style={{ width: Math.max(1, 96 * scale), height: Math.max(1, (96 * scale) / ratio), background: spec?.background }}>
            <CachedResourceImage
                storageKey={resourceStorageKey(check.resourceId)}
                variant="thumbnail"
                alt={check.name}
                style={{ objectFit: crop ? "cover" : "contain", width: 100 * fit + "%", height: 100 * fit + "%" }}
                fallback={<small>暂无预览</small>}
            />
        </div>
    );
}

function CheckRow({ check, spec }: { check: CommerceSpecCheck; spec?: CommerceSpec }) {
    const { sourceWidth, sourceHeight, width, height, sourceFormat, format, sourceBytes, bytes } = check;
    const adjusted = width !== sourceWidth || height !== sourceHeight || sourceFormat !== format || (spec?.maxBytes && sourceBytes > spec.maxBytes) || check.transparent !== check.sourceTransparent;
    return (
        <li>
            <SpecThumbnail check={check} spec={spec} />
            <div>
                <strong>
                    {check.platform} · {check.kind} · {check.name}
                </strong>
                <span>
                    原图　{sourceWidth}×{sourceHeight} · {sourceFormat.toUpperCase()} · {fileSize(sourceBytes)}
                    {check.sourceTransparent ? " · 含透明区域" : ""}
                </span>
                <span>
                    成品　{width}×{height} · {format.toUpperCase()} · {fileSize(bytes)}
                    {check.transparent ? " · 含透明区域" : ""}
                </span>
                {check.warning && <span className="ecs-spec-export-note">{check.warning}</span>}
            </div>
            <span className={check.warning ? "ecs-spec-export-note" : undefined}>{check.warning ? "需核对" : adjusted ? "已处理并复验" : "规格通过"}</span>
        </li>
    );
}

function quantityHints(request: CommerceSpecRequest, checks: CommerceSpecCheck[]) {
    const hints: string[] = [];
    const tiktok = commerceUploadLimits("tiktok", "US", "listing");
    const shopify = commerceUploadLimits("shopify", "", "listing");
    for (const spec of request.specs) {
        if (spec.kind === specPurposes.poster || spec.kind === specPurposes.detail) continue;
        const rows = checks.filter((c) => c.platform === spec.platform && (spec.kind || c.groupId !== "detail"));
        const listings = new Map<string, CommerceSpecCheck[]>();
        for (const row of rows) {
            const key = row.listingId ?? "";
            const group = listings.get(key) ?? [];
            group.push(row);
            listings.set(key, group);
        }
        const groups = [...listings.values()];
        if (spec.platform === specPlatformName("tiktok") && groups.some((group) => group.length > (tiktok.maxImages ?? Infinity))) {
            hints.push("TikTok Shop 美国站每条刊登最多 9 张商品图，请核对同一商品的图片数量。");
        }
        if (spec.platform === specPlatformName("ebay") && groups.some((group) => group.every((c) => Math.max(c.width, c.height) < 500))) {
            hints.push("eBay 刊登至少需要一张长边不小于 500 像素的商品图。");
        }
        if (!spec.kind && spec.platform === specPlatformName("tiktok") && rows.some((c) => c.width !== c.height || Math.min(c.width, c.height) < (tiktok.minSide ?? 0))) {
            hints.push("混合用途包含非方图或边长不足 600 像素的文件。请改选商品图用途以执行 TikTok Shop 美国站的尺寸检查。");
        }
        if (!spec.kind && spec.platform === specPlatformName("shopify") && rows.some((c) => Math.max(c.width, c.height) > (shopify.maxSide ?? Infinity) || c.bytes > (shopify.maxBytes ?? Infinity))) {
            hints.push("混合用途中的文件可能超出 Shopify 商品媒体限制，请核对用途与规格。");
        }
    }
    return hints;
}

export function SpecResults({ request, preview, busy, download }: Props) {
    const [page, setPage] = useState(1);
    const [failedPage, setFailedPage] = useState(1);
    const [confirmed, setConfirmed] = useState(false);
    const { checks, skipped, parts } = preview;
    const crop = request.specs.some((s) => s.fit === "crop");
    const hints = useMemo(() => quantityHints(request, checks), [request, checks]);
    const manual = checks.filter((row) => row.warning).length;
    const needsConfirmation = crop || hints.length > 0 || manual > 0 || skipped.length > 0;
    const start = (page - 1) * pageSize;
    const missed = (failedPage - 1) * pageSize;
    return (
        <>
            <div role="status" className="ecs-spec-export-row">
                <strong>
                    已复验 {checks.length} 张{manual > 0 && " · " + manual + " 张需核对"}
                </strong>
                <span>
                    跳过 {skipped.length} 项 · 共 {parts.length} 卷
                </span>
            </div>
            {skipped.length > 0 && (
                <details open={!checks.length}>
                    <summary>查看未交付的项目</summary>
                    <ul>
                        {skipped.slice(missed, missed + pageSize).map((row, index) => (
                            <li key={missed + index}>
                                {row.name} · {row.reason}
                            </li>
                        ))}
                    </ul>
                    <Pagination hideOnSinglePage size="small" showSizeChanger={false} current={failedPage} onChange={setFailedPage} pageSize={pageSize} total={skipped.length} />
                </details>
            )}
            {checks.length > 0 && (
                <>
                    <p>下方以原图缩略图预览构图，文件尺寸和体积来自实际编码结果。主体占比、文字与商品外观请另行核对。</p>
                    {hints.map((hint) => (
                        <p key={hint} className="ecs-spec-export-note">
                            {hint}
                        </p>
                    ))}
                    <ol className="ecs-spec-export-list">
                        {checks.slice(start, start + pageSize).map((check, index) => (
                            <CheckRow key={start + index} check={check} spec={request.specs.find((spec) => spec.platform === check.platform)} />
                        ))}
                    </ol>
                    <Pagination hideOnSinglePage size="small" current={page} showSizeChanger={false} onChange={setPage} pageSize={pageSize} total={checks.length} />
                </>
            )}
            {parts.length > 0 && (
                <>
                    {needsConfirmation && (
                        <Checkbox checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)}>
                            我已核对{crop ? "裁切预览和" : ""}交付清单，确认下载可交付的文件
                        </Checkbox>
                    )}
                    {parts.map((part) => (
                        <div key={part.part} className="ecs-spec-export-row">
                            <strong>
                                第 {part.part} 卷 · {part.files} 张 · {fileSize(part.bytes)}
                            </strong>
                            <Button type="primary" disabled={busy || (needsConfirmation && !confirmed)} icon={<Download size={15} />} onClick={() => download(part)}>
                                下载 ZIP
                            </Button>
                        </div>
                    ))}
                    <p>每卷附交付清单与规格检查报告。原图的质检结论仅适用于原版本，文件规格通过不代表平台审核通过。</p>
                </>
            )}
        </>
    );
}
