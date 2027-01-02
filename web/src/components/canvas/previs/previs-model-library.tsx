import { OrbitControls } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Button, Checkbox, Input, Pagination, Select } from "antd";
import { Box, Check, Film, Rotate3d, Search, SearchX, Star } from "lucide-react";
import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import { AnimationMixer, InstancedMesh, Mesh, SkinnedMesh, Vector3, type Object3D } from "three";
import { planPrevisLibraryReplacement } from "@/lib/canvas/previs/previs-library-replacement";
import { getActiveUserScope, isUserSessionInvalidated, scopedLocalStorage } from "@/lib/user-scope";
import { acquirePrevisModel, type PrevisModelLease } from "@/lib/canvas/previs/previs-model-cache";
import { clonePrevisModel, type PrevisModelTemplate } from "@/lib/canvas/previs/previs-model-loader";

import { PREVIS_MODEL_GROUPS, PREVIS_MODEL_ITEMS, createPrevisLibraryModel, previsLibraryThumbnailUrl, type PrevisLibraryItem } from "@/lib/canvas/previs/previs-model-library";
import { previsLibraryClipName, previsModelClips } from "@/lib/canvas/previs/previs-model-paths";
import { disposePrevisInstanceData, disposePrevisMixer } from "@/lib/canvas/previs/previs-resources";
import type { PrevisObject } from "@/types/previs";
import "./previs-model-library.css";

const PAGE_SIZE = 24;
const SCOPE_OPTIONS = [
    { value: "catalog", label: "全部素材" },
    { value: "recent", label: "最近使用" },
    { value: "favorites", label: "我的收藏" },
    { value: "scene", label: "场景内" },
];
type Collection = "recent" | "favorites";
const catalog = new Map(PREVIS_MODEL_ITEMS.map((item) => [item.id, item]));

// 仅记录当前账号使用的内置编号，避免将场景信息或资源地址写入偏好。
function readCollection(name: Collection): string[] {
    try {
        const ids: unknown = JSON.parse(scopedLocalStorage.getItem("previs.library." + name) ?? "[]");
        return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === "string" && catalog.has(id)))] : [];
    } catch {
        return [];
    }
}

function modelMetrics(scene: Object3D) {
    const geometries = new Set();
    const materials = new Set();
    let meshes = 0;
    let triangles = 0;
    let skinned = false;
    let morphs = false;
    scene.traverse((node) => {
        if (!(node instanceof Mesh)) return;
        const instances = node instanceof InstancedMesh ? node.count : 1;
        meshes += instances;
        geometries.add(node.geometry);
        for (const material of Array.isArray(node.material) ? node.material : [node.material]) materials.add(material);
        triangles += Math.floor((node.geometry.index?.count ?? node.geometry.getAttribute("position")?.count ?? 0) / 3) * instances;
        skinned ||= node instanceof SkinnedMesh;
        morphs ||= Boolean(node.morphTargetInfluences?.length);
    });
    return { meshes, triangles, geometries: geometries.size, materials: materials.size, skinned, morphs };
}

export type PrevisLibraryContext = {
    objects: PrevisObject[];
    selectedId: string | null;
    onReplace: (apply: (current: PrevisObject[]) => PrevisObject[] | null) => boolean;
};

type LibraryProps = { context?: PrevisLibraryContext; onAdd: (model: PrevisObject) => void; onClose: () => void };
const FILTERS = [
    { value: "all", label: "全部" },
    { value: "scenes", label: "组合场景" },
    { value: "models", label: "单件模型" },
    { value: "animated", label: "带动画" },
] as const;
type Filter = (typeof FILTERS)[number]["value"];
const groups = new Map(PREVIS_MODEL_GROUPS.map((group) => [group.id, group]));
const categories = Array.from(new Set(PREVIS_MODEL_GROUPS.map((group) => group.category)));
const categoryOptions = [{ label: "全部分类", value: "" }, ...categories.map((category) => ({ value: category, label: category }))];
const dimension = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 3 });
const normalize = (value: string) =>
    value
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\s_·\-/#]+/g, "");

// 只在懒加载目录时整理一次索引；搜索和翻页都不读取模型本体。
const index = PREVIS_MODEL_ITEMS.map((item) => {
    const group = groups.get(item.group);
    const title = normalize([item.name, item.original, item.id].join(" "));
    return { item, category: group?.category, title, text: [title, normalize([item.keywords, group?.name, group?.category, item.scene ? "组合场景 整景 布景 scene" : ""].join(" "))].join(" ") };
}).sort((a, b) => Number(Boolean(b.item.scene)) - Number(Boolean(a.item.scene)));

export default function PrevisModelLibrary(props: LibraryProps) {
    const scope = getActiveUserScope();
    return <LibraryBrowser key={scope} {...props} scope={scope} />;
}

function LibraryBrowser({ context, onAdd, onClose, scope }: LibraryProps & { scope: string }) {
    const [collection, setCollection] = useState("catalog");
    const [favorites, setFavorites] = useState(() => readCollection("favorites"));
    const [recent] = useState(() => readCollection("recent"));
    const [storageError, setStorageError] = useState(false);
    const [replaceMode, setReplaceMode] = useState<"single" | "batch" | null>(null);
    const [stale, setStale] = useState(false);
    const [category, setCategory] = useState("");
    const [groupId, setGroupId] = useState("");
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState<Filter>("all");
    const [page, setPage] = useState(1);
    const [pickedId, setPickedId] = useState("");
    const [attempt, setAttempt] = useState(0);
    const [clip, setClip] = useState(-1);
    const used = useMemo(() => {
        const counts = new Map<string, number>();
        for (const item of context?.objects ?? []) {
            if (item.kind === "model" && item.libraryId) counts.set(item.libraryId, (counts.get(item.libraryId) ?? 0) + 1);
        }
        return counts;
    }, [context?.objects]);
    const groupOptions = useMemo(() => [{ label: "全部主题", value: "" }, ...PREVIS_MODEL_GROUPS.filter((group) => !category || group.category === category).map((group) => ({ label: group.name, value: group.id }))], [category]);
    const results = useMemo(() => {
        const terms = query.trim().split(/\s+/).map(normalize).filter(Boolean);
        const order = collection === "recent" || collection === "favorites" ? new Map((collection === "recent" ? recent : favorites).map((id, i) => [id, i])) : undefined;
        const matched = index.filter(({ item, category: itemCategory, text }) => {
            if ((order && !order.has(item.id)) || (collection === "scene" && !used.has(item.id))) return false;
            if ((category && itemCategory !== category) || (groupId && item.group !== groupId)) return false;
            if ((filter === "scenes" && !item.scene) || (filter === "models" && item.scene) || (filter === "animated" && !item.clips)) return false;
            return terms.every((term) => text.includes(term));
        });
        if (order) matched.sort((a, b) => order.get(a.item.id)! - order.get(b.item.id)!);
        else if (filter === "animated") matched.sort((a, b) => b.item.clips - a.item.clips);
        if (terms.length) {
            const inTitle = (entry: (typeof matched)[number]) => terms.every((term) => entry.title.includes(term));
            matched.sort((a, b) => Number(inTitle(b)) - Number(inTitle(a)));
        }
        return matched;
    }, [category, groupId, query, filter, recent, favorites, collection, used]);

    const items = results.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((entry) => entry.item);
    const selected = items.find((item) => item.id === pickedId) ?? items[0];
    const inspecting = selected && selected.id === pickedId;
    const preview = useModelPreview(inspecting ? pickedId : "", attempt);
    const metrics = useMemo(() => (preview?.model ? modelMetrics(preview.model.scene) : undefined), [preview?.model]);
    const source = context?.objects.find((object) => object.id === context.selectedId && object.kind === "model");
    const original = source?.libraryId ? catalog.get(source.libraryId) : undefined;
    const replacement = replaceMode && context && source && original && selected ? planPrevisLibraryReplacement(context.objects, source.id, original, selected, replaceMode === "batch") : null;
    const favorite = Boolean(selected && favorites.includes(selected.id));

    function persist(name: Collection, ids: string[]) {
        if (scope !== getActiveUserScope() || isUserSessionInvalidated()) return;
        try {
            scopedLocalStorage.setItem("previs.library." + name, JSON.stringify(ids));
        } catch {
            setStorageError(true);
        }
    }

    function toggleFavorite(item: PrevisLibraryItem) {
        const ids = favorite ? favorites.filter((id) => id !== item.id) : [item.id, ...favorites];
        setFavorites(ids);
        persist("favorites", ids);
        if (collection === "favorites") resetPage(Math.min(page, Math.max(1, Math.ceil((results.length - 1) / PAGE_SIZE))));
    }

    function resetPage(next = 1) {
        setPage(next);
        setPickedId("");
        setClip(-1);
        setReplaceMode(null);
        setStale(false);
    }

    function clearFilters() {
        setCollection("catalog");
        setCategory("");
        setGroupId("");
        setQuery("");
        setFilter("all");
        resetPage();
    }

    function makeModel(item: PrevisLibraryItem) {
        const object = createPrevisLibraryModel(item);
        if (clip >= 0 && preview?.model?.animations[clip]) {
            object.motionClips = previsModelClips(item.id, preview.model.animations);
            object.activeMotionClipId = object.motionClips[clip].id;
        }
        return object;
    }

    function confirm() {
        if (!selected || scope !== getActiveUserScope() || isUserSessionInvalidated()) return;
        if (replaceMode) {
            if (!context || !replacement || replacement.error || !preview?.model || stale) return;
            if (!context.onReplace((current) => replacement.apply(current, () => makeModel(selected)))) {
                setStale(true);
                return;
            }
        } else onAdd(makeModel(selected));
        persist("recent", [selected.id, ...recent.filter((id) => id !== selected.id)].slice(0, PAGE_SIZE * 2));
    }

    function inspect(item: PrevisLibraryItem) {
        if (pickedId === item.id && !preview?.failed) return;
        if (pickedId !== item.id) {
            setReplaceMode(null);
            setStale(false);
        }
        setPickedId(item.id);
        setClip(-1);
        if (preview?.failed) setAttempt((value) => value + 1);
    }

    return (
        <>
            <div className="pv-library" data-canvas-no-zoom="" data-canvas-wheel-scroll="">
                <div className="pv-library__browser">
                    <div className="pv-library__filters">
                        <Input
                            aria-label="搜索 3D 素材"
                            allowClear
                            prefix={<Search size={15} aria-hidden />}
                            placeholder="搜索名称、关键词或编号"
                            value={query}
                            onChange={(event) => {
                                setQuery(event.target.value);
                                resetPage();
                            }}
                        />
                        <Select
                            aria-label="素材分类"
                            value={category}
                            options={categoryOptions}
                            onChange={(value) => {
                                setCategory(value);
                                setGroupId("");
                                resetPage();
                            }}
                        />
                        <Select
                            aria-label="素材主题"
                            value={groupId}
                            options={groupOptions}
                            onChange={(value) => {
                                setGroupId(value);
                                resetPage();
                            }}
                        />
                    </div>
                    <div className="pv-library__types" role="group" aria-label="素材类型">
                        <Select
                            aria-label="素材范围"
                            size="small"
                            className="pv-library__scope"
                            value={collection}
                            options={SCOPE_OPTIONS}
                            onChange={(value) => {
                                setCollection(value);
                                resetPage();
                            }}
                        />
                        {FILTERS.map(({ label, value }) => (
                            <button
                                key={value}
                                type="button"
                                className={"previs-add-dialog__chip" + (value === filter ? " is-active" : "")}
                                aria-pressed={value === filter}
                                onClick={() => {
                                    setFilter(value);
                                    resetPage();
                                }}
                            >
                                {label}
                            </button>
                        ))}
                        <span role="status">{results.length.toLocaleString("zh-CN")} 项</span>
                    </div>
                    {storageError && <span role="alert">浏览器未能保存本次偏好。</span>}
                    {selected ? (
                        <>
                            <div className="pv-library__grid" key={[collection, category, groupId, query, filter, page].join("|")}>
                                {items.map((item) => (
                                    <button type="button" key={item.id} className="pv-library__card" title={item.name + " · " + item.id} aria-pressed={selected.id === item.id} onClick={() => inspect(item)}>
                                        <Thumbnail item={item} />
                                        <span className="pv-library__name">{item.name}</span>
                                        {item.clips > 0 && <Film aria-label="带动画" className="pv-library__film" size={15} />}
                                        {favorites.includes(item.id) && <Star className="pv-library__star" size={16} aria-label="已收藏" fill="currentColor" />}
                                        {selected.id === item.id && <Check className="pv-library__check" aria-hidden size={18} />}
                                    </button>
                                ))}
                            </div>
                            <Pagination size="small" simple current={page} total={results.length} pageSize={PAGE_SIZE} showSizeChanger={false} hideOnSinglePage onChange={resetPage} />
                        </>
                    ) : (
                        <div className="pv-library__empty">
                            <SearchX aria-hidden size={28} />
                            <span>
                                {collection === "favorites" && !favorites.length
                                    ? "还没有收藏，点击素材预览中的星标即可收藏。"
                                    : collection === "recent" && !recent.length
                                      ? "使用过的内置模型会显示在这里。"
                                      : collection === "scene" && !used.size
                                        ? "当前场景尚未使用内置模型。"
                                        : "没有符合条件的素材"}
                            </span>
                            <Button size="small" onClick={clearFilters}>
                                清空筛选
                            </Button>
                        </div>
                    )}
                </div>
                {selected && (
                    <section className="pv-library__detail" aria-label="素材预览">
                        <div className="pv-library__stage">
                            {!inspecting || preview?.failed ? (
                                <>
                                    <Thumbnail key={selected.id} item={selected} />
                                    <div className="pv-library__inspect">
                                        {preview?.failed && <span role="alert">模型加载失败</span>}
                                        <Button size="small" icon={<Rotate3d size={15} />} onClick={() => inspect(selected)}>
                                            {preview?.failed ? "重试预览" : "3D 预览"}
                                        </Button>
                                    </div>
                                </>
                            ) : (
                                <PreviewBoundary key={pickedId}>
                                    <Canvas frameloop="demand" dpr={[1, 1.5]} camera={{ position: [2, 1.8, 3.1], fov: 40, near: 0.01, far: 50 }} fallback={<span>当前设备无法显示 3D 预览</span>}>
                                        <hemisphereLight intensity={1.6} />
                                        <directionalLight position={[4, 6, 3]} intensity={2.1} />
                                        <directionalLight position={[-3, 2, -4]} intensity={0.9} />
                                        {preview?.model && <LibraryModel model={preview.model} clip={clip} />}
                                        <OrbitControls enablePan={false} minDistance={0.1} maxDistance={12} />
                                    </Canvas>
                                    <span className="pv-library__guide" role="status">
                                        {preview?.model ? "拖动旋转 · 滚轮缩放" : "正在载入模型…"}
                                    </span>
                                </PreviewBoundary>
                            )}
                            <Button
                                size="small"
                                className="pv-library__favorite"
                                aria-label={favorite ? "取消收藏" : "收藏模型"}
                                title={favorite ? "取消收藏" : "收藏模型"}
                                aria-pressed={favorite}
                                icon={<Star size={15} aria-hidden fill={favorite ? "currentColor" : "none"} />}
                                onClick={() => toggleFavorite(selected)}
                            />
                        </div>
                        <div className="pv-library__info" key={replaceMode ? "replace" : selected.id}>
                            {replacement && source && original && (
                                <div className="pv-library__replacement">
                                    <strong>替换预览 · {replacement.targets.length} 个对象</strong>
                                    <span>
                                        {original.name} → {selected.name}
                                    </span>
                                    <span>
                                        选中对象尺寸（米）　{(source.modelSize ?? original.size).map((value, axis) => dimension.format(value * Math.abs(source.transform.scale[axis]))).join(" × ")}
                                        {" → "}
                                        {selected.size.map((value, axis) => dimension.format(value * Math.abs(source.transform.scale[axis]))).join(" × ")}
                                    </span>
                                    {replacement.count > 1 && (
                                        <Checkbox checked={replaceMode === "batch"} onChange={(event) => setReplaceMode(event.target.checked ? "batch" : "single")}>
                                            同时替换场景内全部 {replacement.count} 个同源模型
                                        </Checkbox>
                                    )}
                                    {stale || replacement.error ? (
                                        <span role="alert">{stale ? "场景已变化，请返回并重新预览。" : replacement.error}</span>
                                    ) : (
                                        <>
                                            <span>保留对象编号、自定义名称、变换与关键帧，可一次撤销。</span>
                                            <details>
                                                <summary>查看受影响对象</summary>
                                                <ul>
                                                    {replacement.targets.map((item) => (
                                                        <li key={item.id}>
                                                            {item.name} · {item.id}
                                                            {!item.visible && "（已隐藏）"}
                                                        </li>
                                                    ))}
                                                </ul>
                                            </details>
                                        </>
                                    )}
                                </div>
                            )}
                            <span>
                                {groups.get(selected.group)?.name} · {selected.scene ? "组合场景" : "模型"}
                                {selected.clips > 0 ? " · " + selected.clips + " 段动画" : ""}
                            </span>
                            <strong>{selected.name}</strong>
                            {preview?.model?.animations.length ? (
                                <Select
                                    aria-label="预览模型内置动画"
                                    size="small"
                                    value={clip}
                                    options={[{ value: -1, label: "静态预览" }, ...preview.model.animations.map((animation, value) => ({ value, label: previsLibraryClipName(selected.id, animation.name) }))]}
                                    onChange={setClip}
                                />
                            ) : null}
                            {selected.original && !selected.name.includes(selected.original) && <span>{selected.original}</span>}
                            <span>宽 × 高 × 深　{selected.size.map((value) => dimension.format(value)).join(" × ")} 米</span>
                            <span>
                                编号　{selected.id} · 场景内 {used.get(selected.id) ?? 0} 个
                            </span>
                            {metrics && (
                                <span title="按模型节点展开统计，三角面数为裁剪前估算">
                                    {metrics.meshes.toLocaleString("zh-CN")} 个网格 · {metrics.geometries} 份几何体 · {metrics.materials} 种材质 · 约 {metrics.triangles.toLocaleString("zh-CN")} 个三角面
                                    {metrics.skinned && " · 骨骼蒙皮"}
                                    {metrics.morphs && " · 形变"}
                                </span>
                            )}
                        </div>
                    </section>
                )}
            </div>
            <div className="previs-add-dialog__footer">
                <span className="previs-add-dialog__footer-hint">{replacement ? "确认后应用到当前场景，请核对替换范围和尺寸。" : selected?.scene ? "整套布景作为一个模型加入，可整体移动和缩放。" : "选中素材可旋转预览，加入后可调整位置与尺寸。"}</span>
                {!replaceMode && source && original && selected && (
                    <button
                        type="button"
                        className="pv-btn"
                        onClick={() => {
                            inspect(selected);
                            setStale(false);
                            setReplaceMode("single");
                        }}
                    >
                        替换预览
                    </button>
                )}
                <button type="button" className="pv-btn" onClick={() => (replaceMode ? setReplaceMode(null) : onClose())}>
                    {replaceMode ? "返回" : "取消"}
                </button>
                <button type="button" className="pv-btn pv-btn--accent" disabled={!selected || Boolean(inspecting && !preview?.model) || Boolean(replaceMode && (!replacement || replacement.error || !preview?.model || stale))} onClick={confirm}>
                    {replaceMode ? "确认替换" : selected?.scene ? "加入整套布景" : "加入场景"}
                </button>
            </div>
        </>
    );
}

function Thumbnail({ item }: { item: PrevisLibraryItem }) {
    const [failed, setFailed] = useState(false);
    return failed ? <Box aria-label="暂无缩略图" size={24} /> : <img src={previsLibraryThumbnailUrl(item.id)} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />;
}

type PreviewModel = Pick<PrevisModelTemplate, "scene" | "bounds" | "animations">;

function useModelPreview(id: string, attempt: number) {
    const [result, setResult] = useState<{ id: string; model?: PreviewModel; failed?: boolean }>();
    useEffect(() => {
        setResult(undefined);
        if (!id) return;
        let active = true;
        let lease: PrevisModelLease | undefined;
        let model: PreviewModel | undefined;
        async function load() {
            lease = acquirePrevisModel({ libraryId: id });
            const template = await lease.promise;
            if (!active) return;
            model = { scene: clonePrevisModel(template), bounds: template.bounds, animations: template.animations };
            setResult({ id, model });
        }
        void load().catch(() => {
            lease?.release();
            if (active) setResult({ id, failed: true });
        });
        return () => {
            active = false;
            if (model) disposePrevisInstanceData(model.scene);
            lease?.release();
        };
    }, [id, attempt]);
    return result?.id === id ? result : undefined;
}

function LibraryModel({ model, clip }: { model: PreviewModel; clip: number }) {
    const { camera, invalidate } = useThree();
    const mixer = useMemo(() => new AnimationMixer(model.scene), [model]);
    const { offset, scale } = useMemo(() => {
        // 只缩放预览外层，原始骨骼和场景米制尺寸不变。
        const bounds = model.bounds;
        const scale = 2 / Math.max(bounds.getSize(new Vector3()).length(), 0.001);
        return { offset: bounds.getCenter(new Vector3()).multiplyScalar(-scale), scale };
    }, [model]);
    useEffect(() => {
        camera.position.set(2, 1.8, 3.1);
        camera.lookAt(0, 0, 0);
        invalidate();
        return () => disposePrevisMixer(mixer, model.scene);
    }, [mixer, model, camera, invalidate]);
    useEffect(() => {
        const animation = model.animations[clip];
        if (animation) mixer.clipAction(animation).reset().play();
        invalidate();
        return () => {
            mixer.stopAllAction();
        };
    }, [clip, model, mixer, invalidate]);
    useFrame((state, delta) => {
        if (clip < 0) return;
        mixer.update(Math.min(delta, 0.1));
        state.invalidate();
    });
    return (
        <group position={offset} scale={scale}>
            <primitive object={model.scene} />
        </group>
    );
}

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    render() {
        if (!this.state.failed) return this.props.children;
        return (
            <div className="pv-library__empty">
                <span role="alert">3D 预览暂时不可用</span>
                <Button size="small" onClick={() => this.setState({ failed: false })}>
                    重试预览
                </Button>
            </div>
        );
    }
}
