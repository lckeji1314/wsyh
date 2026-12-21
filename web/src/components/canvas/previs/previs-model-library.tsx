import { OrbitControls } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Button, Input, Pagination, Select } from "antd";
import { Box, Check, Film, Rotate3d, Search, SearchX } from "lucide-react";
import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import { AnimationMixer, Box3, Vector3 } from "three";
import { GLTFLoader, type GLTF } from "three-stdlib";

import { PREVIS_MODEL_GROUPS, PREVIS_MODEL_ITEMS, createPrevisLibraryModel, previsLibraryModelUrl, previsLibraryThumbnailUrl, type PrevisLibraryItem } from "@/lib/canvas/previs/previs-model-library";
import { previsLibraryClipName, previsModelClips } from "@/lib/canvas/previs/previs-model-paths";
import { disposePrevisMixer, disposePrevisObject3D } from "@/lib/canvas/previs/previs-resources";
import type { PrevisObject } from "@/types/previs";
import "./previs-model-library.css";

const PAGE_SIZE = 24;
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

export default function PrevisModelLibrary({ onAdd, onClose }: { onAdd: (model: PrevisObject) => void; onClose: () => void }) {
    const [category, setCategory] = useState("");
    const [groupId, setGroupId] = useState("");
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState<Filter>("all");
    const [page, setPage] = useState(1);
    const [pickedId, setPickedId] = useState("");
    const [attempt, setAttempt] = useState(0);
    const [clip, setClip] = useState(-1);
    const preview = useModelPreview(pickedId, attempt);
    const groupOptions = useMemo(() => [{ label: "全部主题", value: "" }, ...PREVIS_MODEL_GROUPS.filter((group) => !category || group.category === category).map((group) => ({ label: group.name, value: group.id }))], [category]);
    const results = useMemo(() => {
        const terms = query.trim().split(/\s+/).map(normalize).filter(Boolean);
        const matched = index.filter(({ item, category: itemCategory, text }) => {
            if ((category && itemCategory !== category) || (groupId && item.group !== groupId)) return false;
            if ((filter === "scenes" && !item.scene) || (filter === "models" && item.scene) || (filter === "animated" && !item.clips)) return false;
            return terms.every((term) => text.includes(term));
        });
        if (filter === "animated") matched.sort((a, b) => b.item.clips - a.item.clips);
        if (terms.length) {
            const inTitle = (entry: (typeof matched)[number]) => terms.every((term) => entry.title.includes(term));
            matched.sort((a, b) => Number(inTitle(b)) - Number(inTitle(a)));
        }
        return matched;
    }, [category, groupId, query, filter]);

    const items = results.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((entry) => entry.item);
    const selected = items.find((item) => item.id === pickedId) ?? items[0];

    function resetPage(next = 1) {
        setPage(next);
        setPickedId("");
        setClip(-1);
    }

    function clearFilters() {
        setCategory("");
        setGroupId("");
        setQuery("");
        setFilter("all");
        resetPage();
    }

    function addSelected() {
        if (!selected) return;
        const object = createPrevisLibraryModel(selected);
        if (clip >= 0 && preview?.model?.animations[clip]) {
            object.motionClips = previsModelClips(selected.id, preview.model.animations);
            object.activeMotionClipId = object.motionClips[clip].id;
        }
        onAdd(object);
    }

    function inspect(item: PrevisLibraryItem) {
        if (pickedId === item.id && !preview?.failed) return;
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
                    {selected ? (
                        <>
                            <div className="pv-library__grid" key={[category, groupId, query, filter, page].join("|")}>
                                {items.map((item) => (
                                    <button type="button" key={item.id} className="pv-library__card" title={item.name + " · " + item.id} aria-pressed={selected.id === item.id} onClick={() => inspect(item)}>
                                        <Thumbnail item={item} />
                                        <span className="pv-library__name">{item.name}</span>
                                        {item.clips > 0 && <Film aria-label="带动画" className="pv-library__film" size={15} />}
                                        {selected.id === item.id && <Check className="pv-library__check" aria-hidden size={18} />}
                                    </button>
                                ))}
                            </div>
                            <Pagination size="small" simple current={page} total={results.length} pageSize={PAGE_SIZE} showSizeChanger={false} hideOnSinglePage onChange={resetPage} />
                        </>
                    ) : (
                        <div className="pv-library__empty">
                            <SearchX aria-hidden size={28} />
                            <span>没有符合条件的素材</span>
                            <Button size="small" onClick={clearFilters}>
                                清空筛选
                            </Button>
                        </div>
                    )}
                </div>
                {selected && (
                    <section className="pv-library__detail" aria-label="素材预览">
                        <div className="pv-library__stage">
                            {!pickedId || preview?.failed ? (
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
                                <PreviewBoundary>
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
                        </div>
                        <div className="pv-library__info">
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
                            <span>编号　{selected.id}</span>
                        </div>
                    </section>
                )}
            </div>
            <div className="previs-add-dialog__footer">
                <span className="previs-add-dialog__footer-hint">{selected?.scene ? "整套布景作为一个模型加入，可整体移动和缩放。" : "选中素材可旋转预览，加入后可调整位置与尺寸。"}</span>
                <button type="button" className="pv-btn" onClick={onClose}>
                    取消
                </button>
                <button type="button" className="pv-btn pv-btn--accent" disabled={!selected || Boolean(pickedId && !preview?.model)} onClick={addSelected}>
                    {selected?.scene ? "加入整套布景" : "加入场景"}
                </button>
            </div>
        </>
    );
}

function Thumbnail({ item }: { item: PrevisLibraryItem }) {
    const [failed, setFailed] = useState(false);
    return failed ? <Box aria-label="暂无缩略图" size={24} /> : <img src={previsLibraryThumbnailUrl(item.id)} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />;
}

function useModelPreview(id: string, attempt: number) {
    const [result, setResult] = useState<{ id: string; model?: GLTF; failed?: boolean }>();
    useEffect(() => {
        setResult(undefined);
        if (!id) return;
        const request = new AbortController();
        let owned: GLTF | undefined;
        async function load() {
            const url = previsLibraryModelUrl(id);
            if (!url) throw new Error("模型编号无效");
            const response = await fetch(url, { credentials: "same-origin", signal: request.signal });
            if (!response.ok) throw new Error("模型预览加载失败");
            const gltf = await new GLTFLoader().parseAsync(await response.arrayBuffer(), "");
            if (request.signal.aborted) {
                disposePrevisObject3D(gltf.scene);
                return;
            }
            owned = gltf;
            setResult({ id, model: gltf });
        }
        void load().catch(() => {
            if (!request.signal.aborted) setResult({ id, failed: true });
        });
        return () => {
            request.abort();
            disposePrevisObject3D(owned?.scene);
        };
    }, [id, attempt]);
    return result?.id === id ? result : undefined;
}

function LibraryModel({ model, clip }: { model: GLTF; clip: number }) {
    const { camera, invalidate } = useThree();
    const mixer = useMemo(() => new AnimationMixer(model.scene), [model]);
    const { offset, scale } = useMemo(() => {
        // 只缩放预览外层，原始骨骼和场景米制尺寸不变。
        const bounds = new Box3().setFromObject(model.scene, true);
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
