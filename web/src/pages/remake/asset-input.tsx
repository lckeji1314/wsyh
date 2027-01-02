// 复刻参考与商品素材共用上传区。复用素材库和资源服务，工作区颜色随主题切换。
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Input } from "antd";
import { FileVideo, FolderOpen, ImagePlus, Upload, X } from "lucide-react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { IconButton } from "@/components/ui/base/buttons";
import { ASSET_CATEGORY_LABELS } from "@/lib/asset-category";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { refreshResource, resourceIdFromStorageKey, resourceStorageKey, resolveResourceVariantUrl, uploadResourceFile } from "@/services/api/resources";
import type { Asset } from "@/stores/use-asset-store";
import "./asset-input.css";

const Library = lazy(() => import("@/components/assets/asset-library-picker-modal").then(({ AssetLibraryPickerModal }) => ({ default: AssetLibraryPickerModal })));
const categories = { all: "全部素材", ...ASSET_CATEGORY_LABELS };
type Media = { resourceId: string; name: string };
type Kind = "image" | "video";
type Control = { disabled?: boolean; onBusyChange?: (busy: boolean) => void };
type Single = Control & { fromLink?: boolean; kind: Kind; value?: Media; onChange: (value: Media | undefined) => void; compact?: boolean; label?: string };
type Multiple = Control & { value: Media[]; onChange: (value: Media[]) => void; maxCount?: number };
type InputProps = Multiple & { fromLink?: boolean; kind: Kind; multiple?: boolean; compact?: boolean; label: string };

function storedId(asset: Asset | undefined, kind: Kind) {
    return asset && asset.kind === kind ? resourceIdFromStorageKey(asset.data.storageKey) : "";
}

function transferFiles(data: DataTransfer) {
    const files = Array.from(data.files ?? []);
    if (files.length) return files;
    return Array.from(data.items ?? []).flatMap((item) => (item.kind === "file" ? (item.getAsFile() ?? []) : []));
}

function Preview({ kind, item, small }: { kind: Kind; item: Media; small: boolean }) {
    const [failed, setFailed] = useState(false);
    const storageKey = resourceStorageKey(item.resourceId);
    const fallback = (
        <span className="rm-asset-muted" role="status">
            无法预览，请重新选择
        </span>
    );
    if (kind === "image")
        return <CachedResourceImage storageKey={storageKey} alt={item.name} draggable={false} variant={small ? "thumbnail" : "original"} eager={!small} loadingFallback={<span className="rm-asset-muted">加载中…</span>} fallback={fallback} />;
    return failed ? fallback : <video controls playsInline preload="metadata" aria-label={item.name} src={resolveResourceVariantUrl(storageKey, "playback")} onError={() => setFailed(true)} />;
}

function AssetArea({ kind, value, onChange, label, fromLink = false, compact = false, multiple = false, maxCount, disabled, onBusyChange }: InputProps) {
    const fileId = useId();
    const fileRef = useRef<HTMLInputElement>(null);
    const active = useRef<AbortController | null>(null);
    const [picker, setPicker] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const current = !multiple ? value[0] : undefined;
    const limit = multiple ? (maxCount == null ? Infinity : Math.max(0, maxCount - value.length)) : 1;
    const locked = !!disabled || !!progress;
    const blocked = locked || !limit || fromLink;
    const mediaName = kind === "image" ? "图片" : "视频";
    const Icon = kind === "image" ? ImagePlus : FileVideo;
    const notify = useRef(onBusyChange);
    useLayoutEffect(() => {
        notify.current = onBusyChange;
    }, [onBusyChange]);
    useLayoutEffect(
        () => () => {
            if (active.current) {
                active.current.abort();
                active.current = null;
                notify.current?.(false);
            }
        },
        [],
    );

    // 先核验服务端资源，全部失败或取消时保留原参考。批量按选择顺序添加，单项失败不覆盖成功项。
    async function add(sources: (File | Media)[]) {
        if (blocked || active.current || !sources.length) return;
        if (sources.length > limit) {
            setError(multiple ? `还能添加 ${limit} 个商品，请调整选择。` : `一次只能使用一份参考${mediaName}。`);
            return;
        }
        const controller = new AbortController();
        const { signal } = controller;
        active.current = controller;
        const added: Media[] = [];
        const issues: string[] = [];
        const seen = new Set(multiple ? value.map((item) => item.resourceId) : []);
        setError("");
        setProgress("正在读取素材…");
        notify.current?.(true);
        try {
            const session = captureUserSession();
            if (workspaceTeamId || !session.userId || session.userId === "guest") throw new Error("请先登录个人工作区");
            for (const [index, source] of sources.entries()) {
                assertCurrentUserSession(session);
                if (signal.aborted) break;
                const prefix = `${source instanceof File ? "上传" : "读取"}${multiple ? ` ${index + 1}/${sources.length}` : ""}`;
                setProgress(prefix + "…");
                try {
                    if (source instanceof File) {
                        if (!source.size || !source.type.startsWith(kind + "/")) throw new Error(`请使用非空的${mediaName}文件`);
                        if (kind === "video" && source.size > 512 * 1024 * 1024) throw new Error("文件超过 512 MB，请先压缩视频");
                    }
                    const resource =
                        source instanceof File
                            ? await uploadResourceFile(source, kind, { fileName: source.name, expectedUserId: session.scope, signal }, (loaded, total) => {
                                  if (total && !signal.aborted) setProgress(`${prefix} · ${Math.round((loaded / total) * 100)}%`);
                              })
                            : await refreshResource(source.resourceId);
                    assertCurrentUserSession(session);
                    if (signal.aborted) break;
                    if (!resource.id || (!(source instanceof File) && source.resourceId !== resource.id) || resource.userId !== session.userId || resource.status !== "ready" || resource.kind !== kind) throw new Error("素材不可用，请重新选择");
                    if (kind === "video" && (resource.size > 512 * 1024 * 1024 || (resource.durationMs ?? 0) > 600000)) throw new Error("请使用不超过 10 分钟且不超过 512 MB 的视频");
                    if (seen.has(resource.id)) throw new Error("已添加");
                    seen.add(resource.id);
                    const name = multiple ? source.name.replace(/\.(?:png|jpe?g|webp|bmp|avif|gif|heic|heif|tiff?)$/i, "").trim() : source.name;
                    added.push({ resourceId: resource.id, name: name || label });
                } catch (cause) {
                    assertCurrentUserSession(session);
                    if (signal.aborted) break;
                    issues.push(`${source.name} · ${cause instanceof Error ? cause.message : "添加失败"}`);
                }
            }
            assertCurrentUserSession(session);
            // 用户停止后语义为“停止余下项”，保留已完成的上传。切页卸载则不回写旧状态。
            if (active.current !== controller) return;
            if (added.length) onChange(multiple ? [...value, ...added] : added);
            setError(issues.join("、"));
        } catch (cause) {
            if (active.current === controller && !signal.aborted) setError(cause instanceof Error ? cause.message : "添加素材失败，请重试");
        } finally {
            if (active.current === controller) {
                active.current = null;
                setProgress("");
                notify.current?.(false);
            }
        }
    }

    // 主参考支持打开页面后直接粘贴。改编区可能同时有多个槽位，只消费焦点所在槽位的粘贴。
    useEffect(() => {
        if (compact || multiple || blocked || picker) return;
        function paste(event: ClipboardEvent) {
            if (event.defaultPrevented || event.target !== document.body || !event.clipboardData || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
            const files = transferFiles(event.clipboardData);
            if (files.length) {
                event.preventDefault();
                void add(files);
            }
        }
        document.addEventListener("paste", paste);
        return () => document.removeEventListener("paste", paste);
    });

    const symbol = (
        <span className="rm-asset-symbol">
            <Icon aria-hidden="true" strokeWidth={1.6} />
        </span>
    );
    return (
        <section className="rm-asset-area" aria-label={label} data-compact={compact}>
            <input
                id={fileId}
                hidden
                type="file"
                ref={fileRef}
                disabled={blocked}
                accept={kind + "/*"}
                multiple={multiple && limit > 1}
                onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? []);
                    event.currentTarget.value = "";
                    void add(files);
                }}
            />
            <div
                className="rm-asset-drop"
                data-over={dragging && !blocked}
                data-selected={!!current}
                aria-busy={!!progress}
                onDragOver={(event) => {
                    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = blocked ? "none" : "copy";
                    if (!blocked) setDragging(true);
                }}
                onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
                }}
                onDrop={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setDragging(false);
                    if (!blocked) void add(transferFiles(event.dataTransfer));
                }}
                onPaste={(event) => {
                    if (blocked) return;
                    const files = transferFiles(event.clipboardData);
                    if (files.length) {
                        event.preventDefault();
                        event.stopPropagation();
                        void add(files);
                    }
                }}
            >
                {current ? (
                    <div className="rm-asset-preview">
                        <Preview key={current.resourceId} kind={kind} item={current} small={compact} />
                    </div>
                ) : compact ? (
                    <button type="button" className="rm-asset-choose" disabled={blocked} onClick={() => fileRef.current?.click()}>
                        {symbol}
                        <span>
                            <strong>{dragging ? "松开即可上传" : multiple ? "添加商品图" : `上传${label}`}</strong>
                            {multiple && <span className="rm-asset-muted">{!limit ? "已达到当前可选数量" : limit === 1 ? "点击、拖放或粘贴一张商品图" : "支持多选、拖放或粘贴"}</span>}
                        </span>
                    </button>
                ) : (
                    <label htmlFor={fileId} className="rm-asset-choose" data-disabled={blocked}>
                        {symbol}
                        <span className="rm-asset-copy">
                            <strong>{dragging ? "松开即可上传" : `拖放或粘贴参考${mediaName}`}</strong>
                            <span className="rm-asset-muted">{kind === "video" ? "支持本地上传或从素材库选择 · 最长 10 分钟 / 512 MB" : "支持点击上传、Ctrl/⌘+V 粘贴或从个人素材库选取"}</span>
                        </span>
                    </label>
                )}
                {current && (
                    <div className="rm-asset-bar">
                        <span className="rm-asset-name" title={current.name}>
                            {compact ? label : current.name}
                        </span>
                        {progress ? (
                            <div className="rm-asset-actions">
                                <span role="status">{progress}</span>
                                <Button size="small" type="text" onClick={() => active.current?.abort()}>
                                    {multiple ? "停止添加" : "取消"}
                                </Button>
                            </div>
                        ) : (
                            <div className="rm-asset-actions">
                                {!fromLink && (
                                    <Button type="text" size="small" icon={<Upload size={14} />} disabled={blocked} aria-label={`替换${label}`} onClick={() => fileRef.current?.click()}>
                                        替换
                                    </Button>
                                )}
                                {!fromLink && (
                                    <Button size="small" type="text" icon={<FolderOpen size={14} />} disabled={blocked} onClick={() => setPicker(true)}>
                                        素材库
                                    </Button>
                                )}
                                <IconButton
                                    icon={X}
                                    aria-label={`移除${label}`}
                                    title="移除"
                                    disabled={disabled}
                                    onClick={() => {
                                        setError("");
                                        onChange([]);
                                    }}
                                />
                            </div>
                        )}
                    </div>
                )}
                {!current &&
                    (progress ? (
                        <div className="rm-asset-actions">
                            <span role="status">{progress}</span>
                            <Button size="small" type="text" onClick={() => active.current?.abort()}>
                                {multiple ? "停止添加" : "取消"}
                            </Button>
                        </div>
                    ) : (
                        <div className="rm-asset-actions">
                            {!fromLink && !compact && (
                                <Button type="default" size="middle" icon={<Upload size={15} />} disabled={blocked} onClick={() => fileRef.current?.click()}>
                                    本地上传
                                </Button>
                            )}
                            {!fromLink && (
                                <Button size={compact ? "small" : "middle"} type={compact ? "text" : "default"} icon={<FolderOpen size={15} />} disabled={blocked} onClick={() => setPicker(true)}>
                                    素材库
                                </Button>
                            )}
                        </div>
                    ))}
            </div>
            {error && (
                <div role="alert" className="rm-asset-error">
                    {error}
                </div>
            )}
            {multiple && !!value.length && (
                <ol className="rm-asset-products">
                    {value.map((item, i) => (
                        <li key={item.resourceId}>
                            <span className="rm-asset-product">
                                <Preview kind="image" item={item} small />
                            </span>
                            <Input
                                value={item.name}
                                placeholder="填写商品名称"
                                aria-label={`商品 ${i + 1} 名称`}
                                disabled={locked}
                                onChange={(event) => onChange(value.map((entry, index) => (index === i ? { ...entry, name: event.target.value } : entry)))}
                            />
                            <IconButton disabled={locked} icon={X} aria-label={`移除商品 ${i + 1}`} title="移除" onClick={() => onChange(value.filter((_, index) => index !== i))} />
                        </li>
                    ))}
                </ol>
            )}
            {picker && !blocked && (
                <Suspense fallback={<span role="status">正在打开素材库…</span>}>
                    <Library
                        open
                        remoteLibrary
                        acceptRemoteItems
                        remoteKind={kind}
                        mediaKinds={[kind]}
                        multiple={multiple && limit > 1}
                        items={[]}
                        categoryLabels={categories}
                        title={`选择${label}`}
                        eyebrow="个人素材库"
                        emptyDescription={`这里还没有${mediaName}，可以返回上传本地文件。`}
                        footerNote={multiple && limit > 1 ? "可多选，每张图对应一件商品" : "选择一份已同步的素材"}
                        confirmLabel={(count) => (count ? `使用所选素材（${count}）` : "使用所选素材")}
                        remoteItemDisabledReason={(asset) => {
                            const id = storedId(asset, kind);
                            if (!id) return "素材尚未同步";
                            return multiple && value.some((item) => item.resourceId === id) ? "已添加" : undefined;
                        }}
                        onClose={() => setPicker(false)}
                        onConfirm={(ids, items) => {
                            if (ids.length > limit) throw new Error(`还能添加 ${limit} 份素材`);
                            const selected = ids.map((id) => {
                                const item = items?.find((entry) => entry.id === id);
                                const resourceId = storedId(item?.asset, kind);
                                if (!resourceId || !item || item.disabledReason) throw new Error(`请选择个人素材库中已同步的${mediaName}`);
                                return { resourceId, name: item.title };
                            });
                            setPicker(false);
                            void add(selected);
                        }}
                    />
                </Suspense>
            )}
        </section>
    );
}

export function AssetInput({ kind, value, onChange, label, ...rest }: Single) {
    return <AssetArea key={getActiveUserScope() + kind} {...rest} kind={kind} value={value ? [value] : []} label={label ?? (kind === "image" ? "参考图片" : "参考视频")} onChange={(items) => onChange(items[0])} />;
}

export function ProductInputs(props: Multiple) {
    return <AssetArea key={getActiveUserScope()} {...props} kind="image" label="商品图" compact multiple />;
}
