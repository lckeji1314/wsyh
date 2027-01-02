import { useEffect, useRef, useState, type UIEvent } from "react";
import { Button, Select } from "antd";
import { saveAs } from "file-saver";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getTranslationBatch, type TranslationBatch, type TranslationImage, type TranslationTarget } from "@/services/api/ecommerce-translation";
import { getResourceBlob, resourceStorageKey } from "@/services/api/resources";
import { CommerceSpecExport } from "./spec-export";
import { numberMismatch, translationLanguage as languageName } from "./translation-draft";
import "./translation-results.css";

type Props = {
    batch: TranslationBatch;
    disabled: boolean;
    onApprove: (imageIndex: number, language: string, approved: boolean) => void;
    onEdit: (imageIndex: number, language: string) => void;
};
type Result = { image: TranslationImage; index: number; target: TranslationTarget; resourceId: string };

const filePart = (value: string) =>
    Array.from(value.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim())
        .slice(0, 52)
        .join("")
        .replace(/[ .]+$/, "") || "图片";
const imageName = ({ index, image }: Result) => String(index + 1).padStart(3, "0") + "_" + filePart(image.name.replace(/\.[^.]+$/, ""));
const extensions: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/avif": "avif", "image/bmp": "bmp", "image/gif": "gif" };

async function verifyTranslations(batch: TranslationBatch, rows: Result[], signal: AbortSignal) {
    const owner = captureUserSession();
    signal.throwIfAborted();
    const current = await getTranslationBatch(batch.id, AbortSignal.any([signal, owner.signal]));
    signal.throwIfAborted();
    assertCurrentUserSession(owner);
    if (
        current.id !== batch.id ||
        current.revision !== batch.revision ||
        rows.some(({ image, index, target, resourceId }) => {
            const source = current.images[index];
            const result = source?.targets?.find((item) => item.language === target.language && item.resultResourceId === resourceId);
            return !result || source.resourceId !== image.resourceId || Boolean(result.approved) !== Boolean(target.approved) || JSON.stringify(result.texts) !== JSON.stringify(target.texts) || JSON.stringify(source.lines) !== JSON.stringify(image.lines);
        })
    )
        throw new Error("译图已更新，请重新打开批次再下载");
}

async function downloadTranslations(batch: TranslationBatch, rows: Result[], controller: AbortController, progress: (status: string) => void) {
    const owner = captureUserSession();
    const signal = AbortSignal.any([controller.signal, owner.signal]);
    const check = () => {
        signal.throwIfAborted();
        assertCurrentUserSession(owner);
    };
    await verifyTranslations(batch, rows, signal);
    const [{ packageFiles }, { default: Papa }] = await Promise.all([import("@/lib/remake/results"), import("papaparse")]);
    const table = [["序号", "原图文件", "语言", "译图文件", "文字位置", "原文", "译文", "保留原文", "人工确认"]];
    const originals = new Map<number, string>();
    const zip = await packageFiles(async (add) => {
        let bytes = 0;
        async function appendImage(id: string, path: string) {
            check();
            const file = await getResourceBlob(resourceStorageKey(id), "ecommerce-export");
            check();
            const ext = file && extensions[file.type.split(";")[0].toLowerCase()];
            if (!file?.size || !ext) throw new Error("无法读取图片 " + path + "，请核对文件后重试");
            bytes += file.size;
            if (bytes > 512 * 1024 * 1024) throw new Error("本次图片超过 512 MB，请按语言或单张下载");
            const name = path + "." + ext;
            await add(name, file);
            return name;
        }
        for (const [i, row] of rows.entries()) {
            check();
            progress("正在打包 " + (i + 1) + "/" + rows.length);
            const { index, image, target, resourceId } = row;
            const name = imageName(row);
            const source = originals.get(index) ?? (await appendImage(image.resourceId, "原图/" + name));
            originals.set(index, source);
            const language = languageName(target.language);
            const result = await appendImage(resourceId, filePart(language) + "/" + name);
            const columns = [String(index + 1), source, language, result];
            const approved = target.approved ? "是" : "否";
            if (!image.lines?.length) table.push([...columns, "", "", "", "", approved]);
            image.lines?.forEach((line, j) => {
                table.push([...columns, line.location, line.original, line.locked ? line.original : (target.texts?.[j] ?? ""), line.locked ? "是" : "否", approved]);
            });
        }
        const csv = Papa.unparse(table, { escapeFormulae: /^(?:[\s\x00-\x1f\x7f-\x9f]*[=+\-@]|[\t\r\n])/ });
        await add("翻译对照表.csv", new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
    }, signal);
    await verifyTranslations(batch, rows, signal);
    check();
    saveAs(zip, filePart(batch.name) + "_翻译成品.zip");
}

function TranslationComparison({ item, disabled, onApprove, onEdit }: { item: Result } & Omit<Props, "batch">) {
    const [zoom, setZoom] = useState("100");
    const [loaded, setLoaded] = useState<string[]>([]);
    const left = useRef<HTMLDivElement>(null);
    const right = useRef<HTMLDivElement>(null);
    const mirrorScroll = (event: UIEvent<HTMLDivElement>) => {
        const from = event.currentTarget;
        const to = from === left.current ? right.current : left.current;
        if (!to) return;
        const x = (from.scrollLeft / Math.max(1, from.scrollWidth - from.clientWidth)) * (to.scrollWidth - to.clientWidth);
        const y = (from.scrollTop / Math.max(1, from.scrollHeight - from.clientHeight)) * (to.scrollHeight - to.clientHeight);
        if (Math.abs(to.scrollLeft - x) > 1) to.scrollLeft = x;
        if (Math.abs(to.scrollTop - y) > 1) to.scrollTop = y;
    };
    const pair = [
        { id: item.image.resourceId, ref: left, label: "原图" },
        { id: item.resourceId, ref: right, label: languageName(item.target.language) + "译图" },
    ];
    const lines = item.image.lines ?? [];
    const warnings = lines.flatMap((line, i) => (!line.locked && (!item.target.texts?.[i] || numberMismatch(line.original, item.target.texts[i])) ? [i + 1] : []));
    const ready = pair.every(({ id }) => loaded.includes(id));
    return (
        <>
            <div className="ecs-translation-pair" key={item.resourceId}>
                {pair.map(({ id, label, ref }) => (
                    <figure key={label}>
                        <figcaption>{label}</figcaption>
                        <div ref={ref} onScroll={mirrorScroll} tabIndex={0} aria-label={label} data-canvas-wheel-scroll>
                            <div style={{ width: zoom + "%" }}>
                                <CachedResourceImage
                                    eager
                                    storageKey={resourceStorageKey(id)}
                                    alt={item.image.name + " · " + label}
                                    fallback="图片读取失败"
                                    loadingFallback="正在读取图片…"
                                    onLoad={() => setLoaded((ids) => (ids.includes(id) ? ids : [...ids, id]))}
                                    onError={() => setLoaded((ids) => ids.filter((value) => value !== id))}
                                />
                            </div>
                        </div>
                    </figure>
                ))}
            </div>
            <div className="ecs-translation-result-actions">
                <span>同步缩放</span>
                <SegmentedControl size="sm" ariaLabel="原图与译图同步缩放" value={zoom} onChange={setZoom} options={["100", "150", "200", "300"].map((value) => ({ value, label: value + "%" }))} />
                <Button disabled={disabled} onClick={() => onEdit(item.index, item.target.language)}>
                    修改译文
                </Button>
                <Button type={item.target.approved ? "default" : "primary"} disabled={disabled || (!item.target.approved && !ready)} onClick={() => onApprove(item.index, item.target.language, !item.target.approved)}>
                    {item.target.approved ? "撤销确认" : "确认此译图"}
                </Button>
            </div>
            {warnings.length > 0 && <span role="alert">第 {warnings.join("、")} 行译稿缺失或数值、单位有变化，请核对成图。</span>}
            {lines.length > 0 && (
                <details>
                    <summary>对照已保存的译稿 · {lines.length} 行</summary>
                    <ol>
                        {lines.map((line, i) => (
                            <li key={i}>
                                <small>{line.location}</small> {line.original} {line.locked ? "（保留原文）" : " → " + (item.target.texts?.[i] || "缺少译文")}
                            </li>
                        ))}
                    </ol>
                </details>
            )}
        </>
    );
}

export function TranslationResults({ batch, disabled, onApprove, onEdit }: Props) {
    const [index, setIndex] = useState(0);
    const [language, setLanguage] = useState("");
    const [range, setRange] = useState("all");
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const active = useRef<AbortController | null>(null);
    useEffect(() => () => active.current?.abort(), [batch.id, batch.revision]);
    const results = batch.images.flatMap((image, index) => (image.targets ?? []).flatMap((target): Result[] => (target.resultResourceId ? [{ image, index, target, resourceId: target.resultResourceId }] : [])));
    if (!results.length) return null;
    const item = results.find((r) => r.index === index && r.target.language === language) ?? results.find((r) => r.index === index) ?? results[0];
    const approved = results.filter((r) => r.target.approved);
    const selected = range === "approved" ? approved : range === "language" ? results.filter((r) => r.target.language === item.target.language) : range === "single" ? [item] : results;
    const blocked = disabled || Boolean(progress);
    const download = async () => {
        if (!selected.length || active.current || disabled) return;
        const controller = new AbortController();
        active.current = controller;
        setProgress("正在核对译图…");
        setError("");
        try {
            await downloadTranslations(batch, selected, controller, setProgress);
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "打包失败，请重试");
        } finally {
            active.current = null;
            setProgress("");
        }
    };
    return (
        <section className="ecs-translation-results" aria-label="翻译成品">
            <div className="ecs-translation-result-actions">
                <strong>
                    译图 {results.length} 张 · 已确认 {approved.length} 张
                </strong>
                <Select
                    className="ecs-translation-result-source"
                    aria-label="选择对照原图"
                    value={item.index}
                    disabled={blocked}
                    onChange={setIndex}
                    options={Array.from(new Map(results.map(({ image, index }) => [index, { value: index, label: index + 1 + ". " + image.name }])).values())}
                />
                <Select
                    aria-label="选择对照语言"
                    value={item.target.language}
                    disabled={blocked}
                    onChange={setLanguage}
                    options={results.filter((r) => r.index === item.index).map(({ target }) => ({ value: target.language, label: languageName(target.language) + (target.approved ? " · 已确认" : " · 待核对") }))}
                />
            </div>
            <TranslationComparison key={item.resourceId} item={item} disabled={blocked} onEdit={onEdit} onApprove={onApprove} />
            <div className="ecs-translation-result-actions">
                <Select
                    aria-label="译图导出范围"
                    value={range}
                    onChange={setRange}
                    disabled={blocked}
                    options={[
                        { value: "all", label: "全部译图" },
                        { value: "approved", label: "已确认译图" },
                        { value: "language", label: languageName(item.target.language) + "译图" },
                        { value: "single", label: "当前译图" },
                    ]}
                />
                <Button disabled={blocked || !selected.length} onClick={download}>
                    下载 ZIP · {selected.length} 张
                </Button>
                <CommerceSpecExport
                    assets={selected.map((row) => ({ resourceId: row.resourceId, name: imageName(row), language: row.target.language }))}
                    verify={(signal: AbortSignal) => verifyTranslations(batch, selected, signal)}
                    disabled={blocked || !selected.length}
                />
                {progress && (
                    <Button size="small" onClick={() => active.current?.abort()}>
                        取消打包
                    </Button>
                )}
            </div>
            <small role="status">{progress || "ZIP 包含原图、按语言分组的译图和翻译对照表。"}</small>
            {error && <span role="alert">{error}</span>}
        </section>
    );
}
