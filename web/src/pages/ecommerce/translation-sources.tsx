import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, Select, Spin } from "antd";
import { FileImage, FolderOpen, Images, X } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { createClientUUID } from "@/lib/client-id";
import { refreshResource, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import type { TranslationImage, TranslationInput } from "@/services/api/ecommerce-translation";
import { COMMERCE_IMAGE_ACCEPT, normalizeCommerceImageFile } from "./image-transfer";
import type { EcommerceExportItem } from "./export";
import { translationLanguages } from "./translation-draft";
import { messageOf, type RunContext } from "./translation-run";

const AssetPicker = lazy(() => import("../workbench/workbench-asset-picker").then((module) => ({ default: module.WorkbenchAssetPicker })));
const maxImages = 50;
type Source = { id: string; name: string; resourceId?: string; file?: File; deliverableId?: string; projectId?: string };

type Props = {
    initialItems?: EcommerceExportItem[];
    projectId?: string;
    verify?: () => Promise<void>;
    disabled: boolean;
    create: (key: string, prepare: (ctx: RunContext) => Promise<TranslationInput>) => void;
};

function SourceThumbnail({ source }: { source: Source }) {
    const [blob, setBlob] = useState("");
    useEffect(() => {
        if (!source.file) return;
        const url = URL.createObjectURL(source.file);
        setBlob(url);
        return () => URL.revokeObjectURL(url);
    }, [source.file]);
    return source.resourceId ? <CachedResourceImage alt="" storageKey={resourceStorageKey(source.resourceId)} variant="thumbnail" /> : blob ? <img src={blob} alt="" /> : null;
}

function selectedSources(items: EcommerceExportItem[], projectId?: string) {
    return items.map((item, index) => ({
        id: createClientUUID(),
        resourceId: item.resourceId,
        deliverableId: item.deliverableId,
        projectId,
        name: [index + 1, item.image.goal || item.image.theme || "商品图"].join(" · ").slice(0, 200),
    }));
}

export function TranslationSources({ initialItems, projectId, verify, disabled, create }: Props) {
    const [sources, setSources] = useState<Source[]>(() => selectedSources(initialItems ?? [], projectId));
    const [error, setError] = useState("");
    const [picker, setPicker] = useState(false);
    const [name, setName] = useState("");
    const [sourceLanguage, setSourceLanguage] = useState("auto");
    const [targets, setTargets] = useState<string[]>(["en"]);
    const [key, setKey] = useState(() => createClientUUID());
    const checkpoint = useRef(new Map<string, TranslationImage>());
    const files = useRef<HTMLInputElement>(null);
    const folder = useRef<HTMLInputElement>(null);
    useEffect(() => folder.current?.setAttribute("webkitdirectory", ""), []);
    const capacity = maxImages - sources.length;
    const duplicates = sources.some((source, index) => source.resourceId && sources.findIndex((row) => row.resourceId === source.resourceId) !== index);
    const locked = disabled || capacity <= 0;

    function changeSources(next: Source[]) {
        setSources(next);
        setKey(createClientUUID());
        setError("");
    }

    function choose(input: HTMLInputElement) {
        const sorted = Array.from(input.files ?? []).sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, "zh-CN", { numeric: true }));
        input.value = "";
        if (locked || !sorted.length) return;
        const issues: string[] = [];
        const next: Source[] = [];
        for (const source of sorted) {
            if ((source.webkitRelativePath || source.name).split("/").some((part) => part.startsWith(".") || part === "__MACOSX")) continue;
            try {
                const file = normalizeCommerceImageFile(source);
                next.push({ id: createClientUUID(), name: file.name, file });
            } catch (cause) {
                issues.push(messageOf(cause));
            }
        }
        if (next.length > capacity) {
            setError("本次选择了 " + next.length + " 张图片，最多还能添加 " + capacity + " 张，请分批选择");
            return;
        }
        changeSources([...sources, ...next]);
        if (issues.length) setError("已跳过 " + issues.length + " 个文件。" + issues[0]);
    }

    const block = capacity < 0 ? "每批最多 50 张，请移出多余图片" : duplicates ? "选择中包含重复原图，请只保留一份" : sources.some((s) => !s.file && !s.resourceId) ? "有作品尚未保存，请重新选择" : "";
    const submit = () =>
        create(key, async (ctx) => {
            if (!sources.length || block || !targets.length) throw new Error(block || "请先选图和目标语言");
            if (initialItems?.length) await verify?.();
            const images: TranslationImage[] = [];
            for (const [i, source] of sources.entries()) {
                ctx.check();
                ctx.progress("准备图片 " + (i + 1) + " / " + sources.length + " · " + source.name);
                let item = checkpoint.current.get(source.id);
                if (!item) {
                    const resource = source.resourceId ? await refreshResource(source.resourceId) : await uploadResourceFile(source.file!, "image", { fileName: source.name });
                    ctx.check();
                    if (!resource.id || (source.resourceId && resource.id !== source.resourceId) || resource.kind !== "image" || resource.status !== "ready") throw new Error(source.name + " 尚未保存为可用图片，请重新选择");
                    item = { resourceId: resource.id, name: source.name.slice(0, 240), width: resource.width, height: resource.height, projectId: source.projectId, deliverableId: source.deliverableId };
                    checkpoint.current.set(source.id, item);
                }
                if (images.some((old) => old.resourceId === item.resourceId)) throw new Error("同一原图请只添加一次，请核对 " + source.name);
                images.push(item);
            }
            return { images, name: name.trim() || sources[0].name.slice(0, 80) + " · " + sources.length + " 张译图", sourceLanguage, languages: targets };
        });

    return (
        <div className="ec-trans-grid">
            <div className="ec-trans-actions">
                <input type="file" hidden multiple accept={COMMERCE_IMAGE_ACCEPT} ref={files} onChange={(event) => choose(event.currentTarget)} />
                <input type="file" hidden multiple accept={COMMERCE_IMAGE_ACCEPT} ref={folder} onChange={(event) => choose(event.currentTarget)} />
                <Button icon={<FileImage size={15} />} disabled={locked} onClick={() => files.current?.click()}>
                    选择图片
                </Button>
                <Button icon={<FolderOpen size={15} />} disabled={locked} onClick={() => folder.current?.click()}>
                    选择文件夹
                </Button>
                <Button icon={<Images size={15} />} disabled={locked} onClick={() => setPicker(true)}>
                    素材库
                </Button>
                <small>
                    已选 {sources.length} / {maxImages} 张
                </small>
            </div>
            {!!sources.length && (
                <div className="ec-trans-sources" data-canvas-wheel-scroll>
                    {sources.map((source) => (
                        <div key={source.id} className="ec-trans-source">
                            <SourceThumbnail source={source} />
                            <span title={source.name}>{source.name}</span>
                            {source.deliverableId && <small>精排</small>}
                            <Button aria-label={"移出 " + source.name} size="small" type="text" disabled={disabled} icon={<X size={14} />} onClick={() => changeSources(sources.filter((item) => item.id !== source.id))} />
                        </div>
                    ))}
                </div>
            )}
            {picker && (
                <Suspense fallback={<Spin size="small" />}>
                    <AssetPicker
                        open
                        accept={["image"]}
                        maxCount={capacity}
                        slotName="待翻译商品图片"
                        excludeResourceIds={sources.flatMap((s) => (s.resourceId ? [s.resourceId] : []))}
                        onClose={() => setPicker(false)}
                        onPick={(items) => changeSources([...sources, ...items.map((item) => ({ id: createClientUUID(), name: item.name || "商品图", resourceId: item.resourceId }))])}
                    />
                </Suspense>
            )}
            {(error || block) && <p role="alert">{block || error}</p>}
            <div className="ec-trans-fields">
                <label>
                    批次名称
                    <Input
                        maxLength={100}
                        value={name}
                        disabled={disabled}
                        placeholder="默认使用首张图片名称"
                        onChange={(e) => {
                            setName(e.target.value);
                            setKey(createClientUUID());
                        }}
                    />
                </label>
                <label>
                    原始语言
                    <Select
                        aria-label="图片原始语言"
                        value={sourceLanguage}
                        disabled={disabled}
                        options={[{ value: "auto", label: "自动识别" }, ...translationLanguages]}
                        onChange={(lang) => {
                            setSourceLanguage(lang);
                            setTargets(targets.filter((t) => t !== lang));
                            setKey(createClientUUID());
                        }}
                    />
                </label>
            </div>
            <fieldset disabled={disabled}>
                <legend>目标语言</legend>
                <Checkbox.Group
                    options={translationLanguages.map((item) => ({ ...item, disabled: disabled || item.value === sourceLanguage }))}
                    value={targets}
                    onChange={(values) => {
                        setTargets(values.map(String));
                        setKey(createClientUUID());
                    }}
                />
            </fieldset>
            <div className="ec-trans-actions">
                <Button disabled={disabled || !sources.length || !!block || !targets.length} type="primary" onClick={submit}>
                    保存批次，准备识别
                </Button>
                <small>保存后固定原图和目标语言，不会自动调用模型。</small>
            </div>
            <small>本地原图在保存批次时上传。已有素材和作品直接复用。请只选择有权处理的图片。</small>
        </div>
    );
}
