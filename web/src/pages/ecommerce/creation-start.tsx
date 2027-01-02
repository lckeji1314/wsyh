import { Button } from "antd";
import { ArrowUpRight, ChevronRight, Images, PackageOpen, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { EmptyState } from "@/components/ui/product/empty-state";
import { listEcommerceProjectPage, projectDraft, type EcommerceProject } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";
import { ecommerceHistoryCovers } from "./project-history";
import "./creation-start.css";
import "./ecommerce-upload.css";

type CreationStartProps = {
    uploader: ReactNode;
    scenes: ReactNode;
    productionList?: ReactNode;
    prompt: ReactNode;
    platform: ReactNode;
    footer: ReactNode;
    productName?: string;
    onHistory: () => void;
    onOpenProject: (project: EcommerceProject) => void;
    onSettings: () => void;
    onProduct: () => void;
    disabled: boolean;
    tasks: Record<string, GenerationTask>;
};

function RecentProduct({ project, tasks, onOpenProject, disabled }: Pick<CreationStartProps, "tasks" | "onOpenProject" | "disabled"> & { project: EcommerceProject }) {
    const [failed, setFailed] = useState<string[]>([]);
    const cover = ecommerceHistoryCovers(project, tasks).find((url) => !failed.includes(url));
    const draft = projectDraft(project, "preview");
    const name = project.name?.trim() || draft?.productName?.trim() || "未命名商品";
    const category = draft?.category?.trim();
    const time = new Date(project.updatedAt);
    return (
        <button type="button" className="ecs-start-recent-item" disabled={disabled} onClick={() => onOpenProject(project)} aria-label={`继续创作：${name}`}>
            <span className="ecs-start-cover">
                {cover ? <img src={cover} alt="" loading="lazy" decoding="async" onError={() => setFailed((values) => [...values, cover])} /> : <Images aria-hidden={true} size={22} />}
                <span className="ecs-start-cover-action" aria-hidden={true}>
                    <ArrowUpRight size={14} />
                </span>
            </span>
            <span className="ecs-start-recent-meta">
                <strong title={name}>{name}</strong>
                <span className="ecs-start-recent-sub">
                    {category ? <span>{category}</span> : null}
                    {Number.isFinite(time.getTime()) && <time dateTime={project.updatedAt}>{time.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}</time>}
                </span>
            </span>
        </button>
    );
}

export function CreationStart({ uploader, scenes, productionList, prompt, platform, footer, productName, onHistory, onOpenProject, onSettings, onProduct, disabled, tasks }: CreationStartProps) {
    const [recent, setRecent] = useState<EcommerceProject[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        let current = true;
        setFailed(false);
        void listEcommerceProjectPage(1, 20)
            .then(({ projects }) => {
                if (current) setRecent(projects.slice(0, 4));
            })
            .catch(() => {
                if (current) setFailed(true);
            });
        return () => {
            current = false;
        };
    }, [revision]);

    return (
        <section className="ecs-start" aria-label="新建商品创作" data-canvas-wheel-scroll>
            <div className="ecs-start-content">
                <div className="ecs-start-hero">
                    <div className="ecs-start-hero-copy">
                        <h1>新建商品视觉</h1>
                        <p>上传商品实拍素材，设定出图用途与投放平台，生成电商主图、产品套图与详情长图。</p>
                    </div>
                </div>

                <div className="ecs-start-card">
                    <div className="ecs-start-target">
                        <div className="ecs-start-source">
                            <div className="ecs-start-pane-head">
                                <strong>商品实拍素材</strong>
                                <span>主图 · 细节 · 包装</span>
                            </div>
                            <div className="ecs-start-source-body">{uploader}</div>
                        </div>
                        <div className="ecs-start-scenes">
                            <div className="ecs-start-pane-head">
                                <strong>出图场景与需求</strong>
                                <span>按投放平台自动匹配视觉规范</span>
                            </div>
                            {scenes}
                            {productionList}
                            {prompt}
                            <div className="ecs-start-options">
                                {platform}
                                <Button htmlType="button" className={productName ? "ecs-start-pill" : "ecs-start-pill is-accent"} icon={<PackageOpen aria-hidden={true} size={14} />} onClick={onProduct} disabled={disabled}>
                                    {productName ? `商品：${productName}` : "填写商品资料"}
                                </Button>
                                <Button htmlType="button" className="ecs-start-pill" icon={<SlidersHorizontal aria-hidden={true} size={14} />} disabled={disabled} onClick={onSettings}>
                                    更多设置
                                </Button>
                            </div>
                        </div>
                    </div>
                    <div className="ecs-start-actions">{footer}</div>
                </div>

                <section className="ecs-start-recent" aria-label="最近创作">
                    <header className="ecs-start-recent-head">
                        <h2>最近创作</h2>
                        <Button htmlType="button" type="text" size="small" className="ecs-start-history-btn" disabled={disabled} onClick={onHistory}>
                            查看全部 <ChevronRight aria-hidden={true} size={14} />
                        </Button>
                    </header>
                    {failed ? (
                        <div className="ecs-start-alert" role="alert">
                            <span>未能加载最近的商品。</span>
                            <Button htmlType="button" size="small" icon={<RotateCcw aria-hidden={true} size={13} />} onClick={() => setRevision((n) => n + 1)}>
                                重试
                            </Button>
                        </div>
                    ) : !recent ? (
                        <div className="ecs-start-loading" role="status">
                            <span className="ecs-sr-only">正在读取最近的商品…</span>
                            <div className="ecs-start-recent-grid" aria-hidden>
                                {[0, 1, 2, 3].map((item) => (
                                    <div key={item} className="ecs-start-skeleton-card" />
                                ))}
                            </div>
                        </div>
                    ) : recent.length ? (
                        <div className="ecs-start-recent-grid">
                            {recent.map((project) => (
                                <RecentProduct key={project.id} project={project} tasks={tasks} onOpenProject={onOpenProject} disabled={disabled} />
                            ))}
                        </div>
                    ) : (
                        <div className="ecs-start-empty">
                            <EmptyState size="compact" icon={Images} title="暂无最近商品" description="保存商品后，可以在这里继续制作主图、套图和详情页。" />
                        </div>
                    )}
                </section>
            </div>
        </section>
    );
}
