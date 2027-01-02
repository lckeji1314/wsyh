import { Button, Checkbox, Dropdown, Input, Popconfirm, Select } from "antd";
import { ChevronDown, ChevronLeft, ChevronRight, FileSpreadsheet, FolderOpen, Images, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createClientUUID } from "@/lib/client-id";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import type { EcommerceDraft, EcommerceProject } from "@/services/api/ecommerce";
import { batchGroupIssue, batchGroupWarning, groupBatchImages, type BatchImportGroup, type BatchPhoto, type ImportGrouping } from "./batch-import-files";
import { batchUploadState, saveBatchGroup } from "./batch-import-save";
import { localPicture, matchSheetImages, type LocalPicture, type ProductSheet } from "./batch-import-sheet";
import { LocalPreview, SheetReview } from "./batch-import-sheet-review";
import { COMMERCE_IMAGE_ACCEPT } from "./image-transfer";
import { referenceViewOptions } from "./product-identity";
import { referenceRoleOptions } from "./reference-uploader";
import "./batch-import.css";

type ImportProps = {
    baseDraft: EcommerceDraft;
    onImported: (projects: EcommerceProject[]) => void;
    disabled?: boolean;
    onBusyChange?: (busy: boolean) => void;
    remaining?: number;
};

const viewOptions = [{ value: "", label: "未标角度" }, ...referenceViewOptions];
const describeError = (error: unknown) => (error instanceof Error ? error.message : "导入失败，请稍后重试");

export function CommerceBatchImport({ baseDraft, onImported, onBusyChange, disabled, remaining = 100 }: ImportProps) {
    const directory = useRef<HTMLInputElement>(null);
    const files = useRef<HTMLInputElement>(null);
    const spreadsheet = useRef<HTMLInputElement>(null);
    const [reading, setReading] = useState(false);
    const [sheet, setSheet] = useState<ProductSheet>();
    const [pictures, setPictures] = useState<LocalPicture[]>([]);
    const [overrides, setOverrides] = useState(new Map<string, string>());
    const preview = useMemo(() => matchSheetImages(sheet?.products ?? [], pictures, overrides), [sheet, pictures, overrides]);
    const valid = preview.filter((entry) => !entry.issues.length).map((entry) => entry.group);
    const [separate, setSeparate] = useState(false);
    const [groups, setGroups] = useState<BatchImportGroup[]>([]);
    const [skipped, setSkipped] = useState<string[]>([]);
    const [active, setActive] = useState("");
    const [confirmed, setConfirmed] = useState(false);
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [summary, setSummary] = useState("");
    const [busy, setBusy] = useState(false);
    const [stopping, setStopping] = useState(false);
    const running = useRef(false);
    const stop = useRef(false);
    const mounted = useRef(false);
    const session = useRef<UserSessionSnapshot | null>(null);
    const checkpoint = useRef(batchUploadState());
    useEffect(() => {
        mounted.current = true;
        directory.current?.setAttribute("webkitdirectory", "");
        return () => {
            mounted.current = false;
            stop.current = true;
        };
    }, []);

    const index = Math.max(
        0,
        groups.findIndex((group) => group.id === active),
    );
    const current = groups[index];
    const locked = disabled || busy || reading;
    const issues = groups.map(batchGroupIssue);
    const warnings = groups.map(batchGroupWarning);
    const firstIssue = issues.findIndex(Boolean);
    const nextWarning = warnings.findIndex((message, i) => message && i > index);
    const warningCount = warnings.filter(Boolean).length;
    const list = groups.map((group, i) => ({ value: group.id, label: [i + 1 + ".", group.name || "未命名", "·", group.photos.length + " 张", errors[group.id] ? "· 导入失败" : issues[i] ? "· 待修正" : warnings[i] ? "· 请核对" : ""].join(" ") }));
    const others = list.filter((entry) => entry.value !== current?.id);

    function change(next: BatchImportGroup[]) {
        setGroups(next);
        setConfirmed(false);
        setSummary("");
    }
    function replaceCurrent(patch: Partial<BatchImportGroup>) {
        change(groups.map((group) => (group === current ? { ...group, ...patch } : group)));
    }
    function ownerSession() {
        const owner = captureUserSession();
        if (!owner.userId || owner.userId === "guest" || (session.current && (owner.version !== session.current.version || owner.scope !== session.current.scope))) throw new Error("账号已变化，请重新打开批量导入");
        return owner;
    }
    function clearSheet() {
        setSheet(undefined);
        setPictures([]);
        setOverrides(new Map());
        setConfirmed(false);
        setErrors({});
        checkpoint.current = batchUploadState();
        session.current = null;
    }
    useEffect(() => {
        const signal = session.current?.signal;
        if (!sheet || !signal) return;
        const reset = () => {
            clearSheet();
            setSkipped([]);
            setSummary("账号已切换，表格资料已清空");
        };
        if (signal.aborted) reset();
        else signal.addEventListener("abort", reset);
        return () => signal.removeEventListener("abort", reset);
    }, [sheet]);
    async function loadSheet(input: HTMLInputElement) {
        const file = input.files?.[0];
        input.value = "";
        if (!file || locked || running.current) return;
        setReading(true);
        setSummary("正在浏览器中解析商品资料…");
        try {
            const owner = ownerSession();
            const { readProductSheet } = await import("./batch-import-workbook");
            const next = await readProductSheet(file);
            assertCurrentUserSession(owner);
            if (!mounted.current) return;
            session.current = owner;
            setSheet(next);
            setPictures(groups.flatMap((group) => group.photos.map(({ file }) => localPicture(file))));
            change([]);
            setSkipped([]);
            setErrors({});
        } catch (error) {
            if (mounted.current) setSummary(describeError(error));
        } finally {
            if (mounted.current) setReading(false);
        }
    }
    function add(input: HTMLInputElement, mode: ImportGrouping) {
        const selected = Array.from(input.files || []);
        input.value = "";
        if (!selected.length || locked) return;
        try {
            const owner = ownerSession();
            if (mode === "directory" && !selected.some((file) => file.webkitRelativePath)) throw new Error("当前浏览器不支持目录选择，请改用添加图片");
            if (sheet) {
                const local = selected.filter((file) => !/\.(xls[xmb]?|csv)$/i.test(file.name)).map(localPicture);
                setSkipped(local.flatMap(({ issue }) => (issue ? [issue] : [])));
                setPictures((before) => [...before, ...local]);
                setConfirmed(false);
                setSummary("");
                return;
            }
            const result = groupBatchImages(selected, mode);
            setSkipped(result.skipped);
            if (!result.groups.length) return;
            session.current = owner;
            change([...groups, ...result.groups]);
            setActive(result.groups[0].id);
        } catch (error) {
            setSummary(describeError(error));
        }
    }

    function move(photos: BatchPhoto[], dest?: string) {
        const ids = new Set(photos.map((photo) => photo.id));
        let next = groups
            .map((group) => {
                if (group.id === dest) return { ...group, photos: [...group.photos, ...photos] };
                return group === current ? { ...group, photos: group.photos.filter((photo) => !ids.has(photo.id)) } : group;
            })
            .filter((group) => group.photos.length);
        if (dest === "new") {
            const newGroup = { id: createClientUUID(), name: photos[0].file.name.replace(/\.[^.]+$/, ""), photos };
            next = [...next, newGroup];
            setActive(newGroup.id);
        } else if (dest) setActive(dest);
        else for (const photo of photos) checkpoint.current.uploads.delete(photo.id);
        change(next);
    }

    async function submit() {
        const owner = session.current;
        const targets = sheet ? valid.slice(0, remaining) : groups;
        if (!owner || !targets.length || targets.length > remaining || !confirmed || firstIssue >= 0 || locked || running.current) return;
        running.current = true;
        stop.current = false;
        setBusy(true);
        setStopping(false);
        onBusyChange?.(true);
        const saved: EcommerceProject[] = [];
        const complete = new Set<string>();
        const failures: Record<string, string> = {};
        try {
            for (const [offset, group] of targets.entries()) {
                if (stop.current || owner.signal.aborted) break;
                try {
                    const result = await saveBatchGroup(group, baseDraft, {
                        session: owner,
                        checkpoint: checkpoint.current,
                        stopped: () => stop.current,
                        progress: (message) => setSummary(offset + 1 + "/" + targets.length + " · " + group.name + " · " + message),
                    });
                    complete.add(group.id);
                    saved.push(result);
                    checkpoint.current.projects.delete(group.id);
                    if (!sheet) for (const photo of group.photos) checkpoint.current.uploads.delete(photo.id);
                } catch (error) {
                    if (stop.current || owner.signal.aborted) break;
                    failures[group.id] = describeError(error);
                }
            }
            if (!mounted.current) return;
            if (owner.signal.aborted) {
                if (sheet) clearSheet();
                setSummary("账号已切换，导入已停止，请重新打开批量生产");
                return;
            }
            if (sheet) {
                const products = sheet.products.filter((product) => !complete.has(product.id));
                if (products.length) setSheet({ ...sheet, products });
                else clearSheet();
                setSummary("已保存 " + saved.length + " 个商品" + (products.length ? "，剩余 " + products.length + " 个待处理" : ""));
            } else {
                const pending = groups.filter((group) => !complete.has(group.id));
                setGroups(pending);
                setActive(pending[0]?.id || "");
                setSummary("已保存 " + saved.length + " 个商品" + (pending.length ? "，剩余 " + pending.length + " 个可继续导入" : ""));
            }
            setErrors(failures);
            setConfirmed(false);
            if (saved.length) onImported(saved);
        } finally {
            running.current = false;
            if (mounted.current) {
                setBusy(false);
                setStopping(false);
                onBusyChange?.(false);
            }
        }
    }

    const importAction = (count: number) =>
        busy ? (
            <Button
                disabled={stopping}
                onClick={() => {
                    stop.current = true;
                    setStopping(true);
                }}
            >
                {stopping ? "正在暂停" : "暂停导入"}
            </Button>
        ) : (
            <Button type="primary" disabled={locked || !confirmed || !count || firstIssue >= 0 || count > remaining} onClick={() => void submit()}>
                上传并保存 {count} 个商品
            </Button>
        );
    return (
        <section className="ecs-batch-import" aria-label="导入本地商品">
            <div className="ecs-batch-import-actions">
                <input hidden type="file" accept={COMMERCE_IMAGE_ACCEPT} multiple ref={directory} onChange={(event) => add(event.currentTarget, "directory")} />
                <input hidden type="file" accept={COMMERCE_IMAGE_ACCEPT} multiple ref={files} onChange={(event) => add(event.currentTarget, separate ? "separate" : "product")} />
                <input hidden type="file" accept=".csv,.xlsx" ref={spreadsheet} onChange={(event) => void loadSheet(event.currentTarget)} />
                <Button disabled={locked || remaining <= 0} icon={<FolderOpen size={15} />} onClick={() => directory.current?.click()}>
                    导入文件夹
                </Button>
                <Button disabled={locked || remaining <= 0} icon={<Images size={15} />} onClick={() => files.current?.click()}>
                    添加图片
                </Button>
                {!sheet && (
                    <Popconfirm title="按表格重新分组已选图片？手动分组和用途将由表格替换。" disabled={!groups.length || locked} onConfirm={() => spreadsheet.current?.click()}>
                        <Button
                            disabled={locked || remaining <= 0 || (!!groups.length && (checkpoint.current.projects.size > 0 || checkpoint.current.uploads.size > 0))}
                            icon={<FileSpreadsheet size={15} />}
                            onClick={() => {
                                if (!groups.length) spreadsheet.current?.click();
                            }}
                        >
                            导入商品表格
                        </Button>
                    </Popconfirm>
                )}
                <Dropdown
                    trigger={["click"]}
                    disabled={locked}
                    menu={{
                        items: [
                            { key: "xlsx", label: "Excel 模板（含示例和说明）" },
                            { key: "csv", label: "CSV 模板（UTF-8）" },
                        ],
                        onClick: ({ key }) => void import("./batch-import-template").then(({ downloadProductTemplate }) => downloadProductTemplate(key)).catch((error) => setSummary(describeError(error))),
                    }}
                >
                    <Button disabled={locked}>
                        下载模板 <ChevronDown size={14} />
                    </Button>
                </Dropdown>
                {sheet ? (
                    <Popconfirm
                        title="退出本次表格导入？仅清空待导入资料，已保存的项目保留。"
                        disabled={locked}
                        onConfirm={() => {
                            clearSheet();
                            setSummary("");
                            setSkipped([]);
                        }}
                    >
                        <Button type="text" disabled={locked}>
                            退出表格导入
                        </Button>
                    </Popconfirm>
                ) : (
                    <Checkbox checked={separate} disabled={locked} onChange={(event) => setSeparate(event.target.checked)}>
                        添加图片时每张单独成组
                    </Checkbox>
                )}
            </div>
            {sheet ? (
                <>
                    <p>表格仅在浏览器解析，选择图片后核对每个货号。确认后仅上传匹配的图片并保存商品资料，不会启动生成。</p>
                    {sheet.ignored.length > 0 && <div role="alert">以下列未识别，不会保存：{sheet.ignored.join("、")}</div>}
                    <SheetReview
                        rows={preview}
                        pictures={pictures}
                        failures={errors}
                        disabled={locked}
                        onSelect={(id, selection) => {
                            const next = new Map(overrides);
                            if (selection) next.set(id, selection);
                            else next.delete(id);
                            setOverrides(next);
                            setConfirmed(false);
                        }}
                        onError={(error) => setSummary(describeError(error))}
                    />
                    {valid.length > remaining && (
                        <div role="alert">
                            本批还可添加 {remaining} 个商品，将按表格顺序导入前 {remaining} 个通过检查的商品。请分批处理剩余商品。
                        </div>
                    )}
                    <div className="ecs-batch-import-actions">
                        <Checkbox checked={confirmed} disabled={locked || !valid.length || !remaining} onChange={(event) => setConfirmed(event.target.checked)}>
                            已核对商品和 SKU，仅导入通过检查的商品
                        </Checkbox>
                        {importAction(Math.min(valid.length, remaining))}
                    </div>
                </>
            ) : (
                <p>每个一级子目录对应一个商品，根目录散图单独成组。表格支持 Excel (.xlsx) 和 UTF-8 CSV，仅在浏览器解析。</p>
            )}
            {skipped.length > 0 && (
                <details>
                    <summary>已跳过 {skipped.length} 个文件</summary>
                    {skipped.slice(0, 10).map((reason, i) => (
                        <p key={i}>{reason}</p>
                    ))}
                    {skipped.length > 10 && <p>仅显示前 10 个</p>}
                </details>
            )}
            {summary && <div role="status">{summary}</div>}
            {current && (
                <>
                    <div className="ecs-batch-import-actions">
                        <strong>核对 {groups.length} 个商品</strong>
                        <Button disabled={locked || !index} aria-label="上一个商品" icon={<ChevronLeft size={15} />} onClick={() => setActive(groups[index - 1].id)} />
                        <Select aria-label="待导入商品" className="ecs-batch-import-picker" disabled={locked} options={list} value={current.id} onChange={setActive} />
                        <Button disabled={locked || index === groups.length - 1} aria-label="下一个商品" icon={<ChevronRight size={15} />} onClick={() => setActive(groups[index + 1].id)} />
                        <Popconfirm title="移除此组待导入图片？" onConfirm={() => move(current.photos)} disabled={locked}>
                            <Button disabled={locked}>移除本组</Button>
                        </Popconfirm>
                        {groups.length > 1 && (
                            <Popconfirm
                                title="清空全部待导入分组？已保存的项目和素材会保留。"
                                disabled={locked}
                                onConfirm={() => {
                                    change([]);
                                    setSkipped([]);
                                    setErrors({});
                                    checkpoint.current = batchUploadState();
                                    session.current = null;
                                }}
                            >
                                <Button type="text" disabled={locked}>
                                    清空待导入
                                </Button>
                            </Popconfirm>
                        )}
                    </div>
                    <div className="ecs-batch-import-actions">
                        <Input aria-label="待导入商品名称" className="ecs-batch-import-picker" disabled={locked} value={current.name} placeholder="商品名称" onChange={(event) => replaceCurrent({ name: event.target.value })} />
                        {others.length > 0 && (
                            <Select aria-label="将本组合并到另一商品" disabled={locked} className="ecs-batch-import-picker" options={others} value={undefined} placeholder="本组合并至…" onChange={(id: string) => move(current.photos, id)} />
                        )}
                    </div>
                    {errors[current.id] && <div role="alert">{errors[current.id]}</div>}
                    {(issues[index] || warnings[index]) && <div role="alert">{issues[index] || warnings[index]}</div>}
                    <div className="ecs-batch-import-files">
                        {current.photos.map((photo) => {
                            const name = photo.file.name;
                            const update = (patch: Partial<BatchPhoto>) => replaceCurrent({ photos: current.photos.map((p) => (p === photo ? { ...p, ...patch } : p)) });
                            return (
                                <div className="ecs-batch-import-photo" key={photo.id}>
                                    <LocalPreview file={photo.file} />
                                    <div>
                                        <span title={name}>{name}</span>
                                        <div className="ecs-batch-import-controls">
                                            <Select<BatchPhoto["role"]> disabled={locked} aria-label={name + " 用途"} value={photo.role} options={referenceRoleOptions} onChange={(role) => update({ role })} />
                                            <Select disabled={locked} aria-label={name + " 角度"} value={photo.view} options={viewOptions} onChange={(view) => update({ view })} />
                                            {(current.photos.length > 1 || others.length > 0) && (
                                                <Select
                                                    aria-label={name + " 移至商品"}
                                                    disabled={locked}
                                                    placeholder="移至…"
                                                    value={undefined}
                                                    options={current.photos.length > 1 ? [{ value: "new", label: "拆为新商品" }, ...others] : others}
                                                    onChange={(id: string) => move([photo], id)}
                                                />
                                            )}
                                            {photo.role === "sku" && (
                                                <>
                                                    <Input disabled={locked} aria-label={name + " SKU 名称"} value={photo.skuName} placeholder="SKU 名称" onChange={(event) => update({ skuName: event.target.value })} />
                                                    <Input disabled={locked} aria-label={name + " 颜色"} value={photo.color} placeholder="颜色" onChange={(event) => update({ color: event.target.value })} />
                                                    <Input disabled={locked} aria-label={name + " 规格"} value={photo.spec} placeholder="规格" onChange={(event) => update({ spec: event.target.value })} />
                                                </>
                                            )}
                                        </div>
                                    </div>
                                    <Button type="text" disabled={locked} aria-label={"移除 " + name} icon={<X size={14} />} onClick={() => move([photo])} />
                                </div>
                            );
                        })}
                    </div>
                    {groups.length > remaining && <div role="alert">此批还可添加 {remaining} 个商品，请先合并或移出多余分组。</div>}
                    {warningCount > 0 && (
                        <div role="alert">
                            有 {warningCount} 组疑似混入不同商品。
                            <Button type="link" disabled={locked} onClick={() => setActive(groups[nextWarning < 0 ? warnings.findIndex(Boolean) : nextWarning].id)}>
                                查看可疑分组
                            </Button>
                        </div>
                    )}
                    <div className="ecs-batch-import-actions">
                        {firstIssue >= 0 ? (
                            <Button disabled={locked} onClick={() => setActive(groups[firstIssue].id)}>
                                查看待修正的第 {firstIssue + 1} 组
                            </Button>
                        ) : (
                            <Checkbox checked={confirmed} disabled={locked} onChange={(event) => setConfirmed(event.target.checked)}>
                                已核对全部商品分组、图片用途和 SKU
                            </Checkbox>
                        )}
                        {importAction(groups.length)}
                    </div>
                </>
            )}
        </section>
    );
}
