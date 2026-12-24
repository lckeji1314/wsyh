import { useRef, useState } from "react";
import { Button, Input, Popconfirm, Select } from "antd";
import { ArrowDown, ArrowUp, Plus, Smartphone } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { createClientUUID } from "@/lib/client-id";
import type { EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import type { EcommerceExportItem } from "./export";
import "./detail-workspace.css";

export type DetailScreen = {
    image: EcommercePlanImage;
    src?: string;
    delivery?: EcommerceExportItem;
    status: string;
    working: boolean;
    allowText: boolean;
};

export function DetailWorkspace({
    plan,
    screens,
    disabled,
    onChange,
    onEdit,
    onReview,
    onDownload,
    onLong,
    onClose,
}: {
    plan: EcommercePlan;
    screens: DetailScreen[];
    disabled: boolean;
    onChange?: (images: EcommercePlanImage[]) => Promise<void>;
    onEdit: (image: EcommercePlanImage) => void;
    onReview?: () => void;
    onDownload: (item: EcommerceExportItem) => void;
    onLong?: (taskIds: string[]) => void;
    onClose: () => void;
}) {
    const [activeId, setActiveId] = useState(screens[0]?.image.id);
    const [phone, setPhone] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [editor, setEditor] = useState<{ id: string; adding: boolean; goal: string; prompt: string; copy: string }>();
    const list = useRef<HTMLDivElement>(null);
    const lock = useRef(false);
    const current = screens.find((entry) => entry.image.id === activeId) ?? screens[0];
    if (!current) return null;
    const { image, delivery } = current;
    const index = screens.indexOf(current);
    const position = plan.images.indexOf(image);
    const blocked = busy || disabled || screens.some((screen) => screen.working);
    const activeSample = image.id === plan.sample?.imageId && plan.images.some((entry) => !entry.taskId);
    const ids = screens.flatMap((screen) => (screen.delivery && screen.image.taskId ? [screen.image.taskId] : []));
    const missing = screens.flatMap((screen, i) => (screen.delivery ? [] : [i + 1]));
    const title = (screen: DetailScreen, n: number) => `${String(n + 1).padStart(2, "0")} · ${screen.image.goal || screen.image.theme}`;
    const select = (id: string, scroll = true) => {
        setActiveId(id);
        setError("");
        if (scroll)
            window.requestAnimationFrame(() => {
                const container = list.current;
                const element = Array.from(container?.querySelectorAll<HTMLElement>("[data-screen-id]") ?? []).find((row) => row.dataset.screenId === id);
                if (container && element) container.scrollTop = element.offsetTop;
            });
    };
    const persist = async (images: EcommercePlanImage[], nextId: string) => {
        if (!onChange || blocked || lock.current || position < 0) return;
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            await onChange(images);
            setEditor(undefined);
            select(nextId);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "无法保存详情页，请重试");
        } finally {
            lock.current = false;
            setBusy(false);
        }
    };
    const move = (step: number) => {
        const other = plan.images.indexOf(screens[index + step]?.image);
        if (other < 0) return;
        const images = [...plan.images];
        [images[position], images[other]] = [images[other], images[position]];
        void persist(images, image.id);
    };
    const saveScreen = () => {
        if (!editor || editor.id !== image.id || !editor.prompt.trim() || !editor.goal.trim()) return;
        const prompt = editor.prompt.trim();
        const fields = { goal: editor.goal.trim(), prompt, mainVisual: prompt, copy: current.allowText ? editor.copy.trim() : "" };
        const updated: EcommercePlanImage = editor.adding
            ? {
                  id: createClientUUID(),
                  groupId: image.groupId,
                  imageType: "detail",
                  platform: image.platform,
                  language: image.language,
                  theme: fields.goal,
                  composition: "按本屏画面要求编排，延续上下屏的留白和色调",
                  lighting: image.lighting,
                  verifiedClaims: "",
                  performanceAngle: "可见设计｜以商品实拍可见的外观为准",
                  informationComponent: fields.copy ? "标题导语｜沿用本套标题与正文层次，文字与商品错开" : "无文字陈列｜商品居中展示，保留上下屏衔接空间",
                  fidelity: image.fidelity,
                  negativePrompt: "",
                  imageModel: image.imageModel,
                  ratio: image.ratio,
                  resolution: image.resolution,
                  ...fields,
              }
            : { ...image, ...fields };
        const images = [...plan.images];
        images.splice(position + (editor.adding ? 1 : 0), editor.adding ? 0 : 1, updated);
        void persist(images, updated.id);
    };
    return (
        <AppModal open centered title="详情页连续预览" width="min(1350px, calc(100vw - 20px))" footer={null} onCancel={() => !busy && onClose()}>
            <div className="ecs-detail-workspace">
                <header>
                    <span>
                        已完成 {ids.length} / {screens.length} 屏
                    </span>
                    {missing.length > 0 && <span role="status">第 {missing.join("、")} 屏未完成，拼接时跳过</span>}
                    <Button size="small" aria-pressed={phone} icon={<Smartphone size={14} />} onClick={() => setPhone(!phone)}>
                        手机预览
                    </Button>
                    <div className="ecs-detail-picker">
                        <Select aria-label="定位详情页" value={image.id} disabled={Boolean(editor)} options={screens.map((screen, i) => ({ value: screen.image.id, label: title(screen, i) }))} onChange={(id) => select(id)} />
                    </div>
                    {onLong && ids.length >= 2 && (
                        <Button size="small" disabled={blocked || Boolean(editor)} onClick={() => onLong(ids)}>
                            拼接已完成 {ids.length} 屏
                        </Button>
                    )}
                </header>
                <div className="ecs-detail-columns">
                    <nav aria-label="详情页目录">
                        {screens.map((screen, i) => (
                            <button type="button" key={screen.image.id} disabled={Boolean(editor)} aria-pressed={i === index} onClick={() => select(screen.image.id)}>
                                <span>{title(screen, i)}</span>
                                <small>{screen.status}</small>
                            </button>
                        ))}
                    </nav>
                    <div className="ecs-detail-scroll" ref={list} data-canvas-wheel-scroll>
                        <div className={phone ? "is-phone" : ""}>
                            {screens.map((screen, i) => (
                                <button type="button" key={screen.image.id} data-screen-id={screen.image.id} disabled={Boolean(editor)} aria-pressed={i === index} aria-label={`查看第 ${i + 1} 屏`} onClick={() => select(screen.image.id, false)}>
                                    {screen.src ? (
                                        <img src={screen.src} alt={title(screen, i)} />
                                    ) : (
                                        <span>
                                            {title(screen, i)} · {screen.status}
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>
                    <section className="ecs-detail-controls" aria-label="当前屏编辑">
                        <strong>{editor?.adding ? `在第 ${index + 1} 屏后添加` : `第 ${index + 1} 屏 · ${current.status}`}</strong>
                        {editor ? (
                            <>
                                <label>
                                    本屏主题
                                    <Input value={editor.goal} maxLength={120} onChange={(event) => setEditor({ ...editor, goal: event.target.value })} />
                                </label>
                                <label>
                                    画面要求
                                    <Input.TextArea value={editor.prompt} autoSize={{ minRows: 2, maxRows: 6 }} onChange={(event) => setEditor({ ...editor, prompt: event.target.value })} />
                                </label>
                                {current.allowText && (
                                    <label>
                                        成品文案
                                        <Input.TextArea value={editor.copy} autoSize={{ minRows: 2, maxRows: 5 }} onChange={(event) => setEditor({ ...editor, copy: event.target.value })} />
                                    </label>
                                )}
                                <div>
                                    <Button onClick={() => setEditor(undefined)} disabled={busy}>
                                        取消
                                    </Button>
                                    <Button type="primary" disabled={blocked || !editor.goal.trim() || !editor.prompt.trim()} loading={busy} onClick={saveScreen}>
                                        保存到方案
                                    </Button>
                                </div>
                            </>
                        ) : (
                            <>
                                <p>{image.goal}</p>
                                {image.copy && <p>{image.copy}</p>}
                                <div>
                                    {image.taskId && (
                                        <Button disabled={disabled || current.working || busy} onClick={() => onEdit(image)}>
                                            修改这一屏
                                        </Button>
                                    )}
                                    {!image.taskId && onChange && (
                                        <Button disabled={blocked} onClick={() => setEditor({ id: image.id, adding: false, goal: image.goal, prompt: image.prompt, copy: image.copy })}>
                                            编辑本屏方案
                                        </Button>
                                    )}
                                    {delivery && (
                                        <Button disabled={busy} onClick={() => onDownload(delivery)}>
                                            下载这一屏
                                        </Button>
                                    )}
                                </div>
                                {onChange ? (
                                    <>
                                        <div>
                                            <Button size="small" disabled={blocked || index === 0} onClick={() => move(-1)} icon={<ArrowUp size={14} />}>
                                                上移
                                            </Button>
                                            <Button size="small" disabled={blocked || index === screens.length - 1} onClick={() => move(1)} icon={<ArrowDown size={14} />}>
                                                下移
                                            </Button>
                                            <Button size="small" disabled={blocked || plan.images.length >= 20} onClick={() => setEditor({ id: image.id, adding: true, goal: "", prompt: "", copy: "" })} icon={<Plus size={14} />}>
                                                添加一屏
                                            </Button>
                                            <Popconfirm
                                                title="从本次编排移除这一屏？"
                                                description="已生成素材仍保留在素材库。"
                                                okText="移出编排"
                                                cancelText="取消"
                                                onConfirm={() =>
                                                    persist(
                                                        plan.images.filter((item) => item.id !== image.id),
                                                        (screens[index + 1] ?? screens[index - 1]).image.id,
                                                    )
                                                }
                                            >
                                                <Button size="small" disabled={blocked || screens.length <= 1 || activeSample}>
                                                    移出编排
                                                </Button>
                                            </Popconfirm>
                                        </div>
                                        {activeSample && <small>先取消样稿再移出本屏。</small>}
                                    </>
                                ) : (
                                    <small>当前方案仅预览，保留原屏顺序。</small>
                                )}
                                {onReview && ids.length < screens.length && (
                                    <Button disabled={blocked} onClick={onReview}>
                                        回方案勾选待制作屏幕
                                    </Button>
                                )}
                            </>
                        )}
                        {error && <p role="alert">{error}</p>}
                    </section>
                </div>
            </div>
        </AppModal>
    );
}
