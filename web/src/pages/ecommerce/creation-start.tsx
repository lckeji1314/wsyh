import { ArrowUpRight, ChevronRight, Images, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { listEcommerceProjectPage, projectDraft, type EcommerceProject } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";
import { ecommerceHistoryCovers } from "./project-history";
import "./creation-start.css";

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
    const name = project.name?.trim() || projectDraft(project, "preview")?.productName?.trim() || "未命名商品";
    const time = new Date(project.updatedAt);
    return (
        <button type="button" className="ecs-start-recent-item" disabled={disabled} onClick={() => onOpenProject(project)} aria-label={`继续创作：${name}`}>
            <span className="ecs-start-cover">{cover ? <img src={cover} alt="" loading="lazy" decoding="async" onError={() => setFailed((values) => [...values, cover])} /> : <Images size={21} aria-hidden />}</span>
            <span>
                <strong title={name}>{name}</strong>
                {Number.isFinite(time.getTime()) && <time dateTime={project.updatedAt}>{time.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}</time>}
            </span>
            <ArrowUpRight size={15} aria-hidden />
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
                <div className="ecs-start-input">
                    <h1>今天想为哪款商品创作？</h1>
                    <div className="ecs-start-target">
                        <div className="ecs-start-source">{uploader}</div>
                        <div className="ecs-start-scenes">
                            {scenes}
                            {productionList}
                            {prompt}
                            <div className="ecs-start-options">
                                {platform}
                                <button type="button" className={productName ? undefined : "is-accent"} onClick={onProduct} disabled={disabled}>
                                    {productName ? `商品：${productName}` : "填写商品资料"}
                                </button>
                                <button type="button" disabled={disabled} onClick={onSettings}>
                                    <SlidersHorizontal size={15} aria-hidden />
                                    更多设置
                                </button>
                            </div>
                        </div>
                    </div>
                    <div className="ecs-start-actions">{footer}</div>
                </div>
                <section className="ecs-start-recent" aria-label="最近创作">
                    <header>
                        <h2>最近创作</h2>
                        <button type="button" disabled={disabled} onClick={onHistory}>
                            查看全部 <ChevronRight size={15} aria-hidden />
                        </button>
                    </header>
                    {failed ? (
                        <p role="alert">
                            未能加载最近的商品。
                            <button type="button" onClick={() => setRevision((n) => n + 1)}>
                                <RotateCcw size={14} aria-hidden />
                                重试
                            </button>
                        </p>
                    ) : !recent ? (
                        <p role="status">正在读取最近的商品…</p>
                    ) : recent.length ? (
                        <div className="ecs-start-recent-grid">
                            {recent.map((project) => (
                                <RecentProduct key={project.id} project={project} tasks={tasks} onOpenProject={onOpenProject} disabled={disabled} />
                            ))}
                        </div>
                    ) : (
                        <p>保存商品后，可以在这里继续制作主图、套图和详情页。</p>
                    )}
                </section>
            </div>
        </section>
    );
}
