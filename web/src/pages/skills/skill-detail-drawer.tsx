import { Button, Input, Skeleton, Tree } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { GitHubSkillSource } from "@/components/skills/github-skill-source";
import { Tooltip } from "@/components/ui/base/tooltip";

import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { CreditStar } from "@/components/ui/credit-star";
import { formatCredits } from "@/constant/credits";
import type { DataNode } from "antd/es/tree";
import { Check, ChevronRight, Code2, ExternalLink, File, FileArchive, FileCode2, FileImage, FileText, Folder, FolderOpen, Heart, Info, Lock, Pencil, Plus, RefreshCw, ShieldCheck, Sparkles, Users } from "lucide-react";
import { Fragment, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useTranslation } from "react-i18next";

import { formatSkillCount, formatSkillDate, skillCategoryLabel } from "@/pages/skills/skill-catalog";
import { useSkillAdministrationAccess } from "@/lib/skill-access";
import { splitSkillFrontmatter, type SkillFrontmatter } from "@/pages/skills/skill-frontmatter";
import { SkillShowcaseCover } from "@/pages/skills/skill-showcase-cover";
import { getSkillFile, isSkillPaid, isSkillUnlocked, listSkillFiles, skillFileRawURL, skillPriceMicrocredits, type Skill, type SkillCategory, type SkillPackageFile, type SkillPackageFileContent } from "@/services/api/skills";

type PreviewMode = "preview" | "source";

export function SkillDetailModal({
    skill,
    loading,
    mutating,
    categories,
    onClose,
    onAdd,
    onUnlock,
    onLike,
    onEdit,
    onOpenWorkbench,
    onSync,
}: {
    skill: Skill | null;
    loading: boolean;
    mutating: boolean;
    categories: SkillCategory[];
    onClose: () => void;
    onAdd: (skill: Skill) => void;
    onUnlock?: (skill: Skill) => void;
    onLike: (skill: Skill) => void;
    onEdit: (skill: Skill) => void;
    onOpenWorkbench: (skill: Skill) => void;
    onSync: (skill: Skill) => void;
}) {
    const isAdmin = useSkillAdministrationAccess();
    const canManage = isAdmin && skill?.isOwner;
    const canSync = isAdmin && skill?.sourceType === "github" && (skill.isOwner || (skill.source === 3 && skill.ownerUid === "yingce-system"));
    const paid = isSkillPaid(skill);
    const priceMicrocredits = skillPriceMicrocredits(skill);
    const unlocked = isSkillUnlocked(skill, isAdmin);
    const locked = Boolean(skill && paid && !unlocked && !canManage);
    const listingKey = JSON.stringify([skill?.skillId, skill?.readRef, skill?.versionId, isAdmin]);
    const [listing, setListing] = useState<{ key: string; files: SkillPackageFile[] } | null>(null);
    const files = listing?.key === listingKey ? listing.files : [];
    const [filesLoading, setFilesLoading] = useState(false);
    const [filesError, setFilesError] = useState("");
    const [activePath, setActivePath] = useState("SKILL.md");
    const [content, setContent] = useState<SkillPackageFileContent | null>(null);
    const [contentLoading, setContentLoading] = useState(false);
    const [contentError, setContentError] = useState("");
    const [previewMode, setPreviewMode] = useState<PreviewMode>("preview");
    const [pathFilter, setPathFilter] = useState("");
    const selectedFile = files.find((file) => file.path === activePath);

    useEffect(() => {
        setListing(null);
        setContent(null);
        if (!skill || locked) {
            setFilesLoading(false);
            setFilesError("");
            return;
        }
        let cancelled = false;
        setFilesLoading(true);
        setFilesError("");
        setPathFilter("");
        listSkillFiles(skill.skillId)
            .then((result) => {
                if (cancelled) return;
                const available = isAdmin ? result.files : result.files.filter((file) => ["markdown", "text", "image", "video", "audio"].includes(file.kind) && !/(^|\/)(scripts|tests)\//i.test(file.path));
                setListing({ key: listingKey, files: available });
                const first = available.find((file) => file.path === "SKILL.md")?.path || available[0]?.path || "";
                setActivePath(first);
            })
            .catch((error) => {
                if (cancelled) return;
                setListing(null);
                setFilesError(error instanceof Error ? error.message : "技能文件加载失败");
            })
            .finally(() => {
                if (!cancelled) setFilesLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [isAdmin, listingKey, locked, skill?.skillId]);

    useEffect(() => {
        if (!skill || !selectedFile || locked) {
            setContent(null);
            setContentLoading(false);
            setContentError("");
            return;
        }
        let cancelled = false;
        setContentLoading(true);
        setContentError("");
        getSkillFile(skill.skillId, activePath)
            .then((result) => {
                if (!cancelled) setContent(result.file);
            })
            .catch((error) => {
                if (cancelled) return;
                setContent(null);
                setContentError(error instanceof Error ? error.message : "文件读取失败");
            })
            .finally(() => {
                if (!cancelled) setContentLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [activePath, locked, skill?.skillId, selectedFile]);

    useEffect(() => {
        setPreviewMode("preview");
    }, [activePath, listingKey]);

    const visibleFiles = useMemo(() => {
        const needle = pathFilter.trim().toLowerCase();
        return needle ? files.filter((file) => file.path.toLowerCase().includes(needle)) : files;
    }, [files, pathFilter]);
    const treeData = useMemo(() => buildSkillTree(visibleFiles), [visibleFiles]);
    const filePaths = useMemo(() => new Set(files.map((file) => file.path)), [files]);
    const canPreviewMarkdown = selectedFile?.kind === "markdown" && !content?.binary;
    const likeLabel = skill?.isLike ? "已收藏" : "收藏";
    const priceText = formatCredits(priceMicrocredits, 2);
    const addLabel = skill?.isOwner ? "我的技能" : skill?.isAdded ? "已加入" : locked ? `${priceText} 积分解锁` : paid ? "免费安装" : "加入技能";
    const workbenchLabel = skill?.sourceType === "github" ? "作者工作台" : "编辑";

    return (
        <AppModal className="skill-package-modal" open={Boolean(skill)} width="82vw" footer={null} destroyOnHidden onCancel={onClose} flush styles={{ container: { height: "82vh" }, body: { height: "100%" } }}>
            {skill ? (
                <div className="skill-package-shell">
                    <header className="skill-package-header">
                        <div className="w-full min-w-0 flex-1">
                            <SkillShowcaseCover media={skill.showcaseMedia} variant="detail" />
                            <div className="flex flex-wrap items-center gap-2 text-[var(--fs-label)] text-foreground/45">
                                <span>{skillCategoryLabel(skill.tag, categories)}</span>
                                {isAdmin && skill.sourceType && (
                                    <>
                                        <span aria-hidden="true">/</span>
                                        <span>{sourceLabel(skill.sourceType)}</span>
                                    </>
                                )}
                                {isAdmin && skill.version && (
                                    <>
                                        <span aria-hidden="true">/</span>
                                        <span>v{skill.version}</span>
                                    </>
                                )}
                                <span aria-hidden="true">/</span>
                                <span>更新于 {formatSkillDate(skill.updatedAt)}</span>
                                {paid ? (
                                    <>
                                        <span aria-hidden="true">/</span>
                                        <span className="inline-flex items-center gap-1 font-medium text-[var(--user-studio-accent)]">
                                            <CreditStar className="size-3.5" aria-hidden="true" />
                                            {unlocked && !skill.isOwner ? `已解锁（${priceText} 积分）` : `${priceText} 积分买断`}
                                        </span>
                                    </>
                                ) : null}
                                {isAdmin && !locked && skill.sourceType === "github" && skill.sourceUrl ? (
                                    <>
                                        <span aria-hidden="true">/</span>
                                        <GitHubSkillSource skill={skill} />
                                        <span>{skill.autoUpdate ? "自动检查更新" : "手动检查更新"}</span>
                                        {skill.lastCheckedAt ? <span>最近检查 {formatSkillDate(skill.lastCheckedAt)}</span> : null}
                                        {skill.syncStatus === "update_available" ? <span>发现新版本，等待管理员审核</span> : null}
                                        {skill.syncStatus === "failed" ? <span>检查失败，当前版本仍可使用</span> : null}
                                    </>
                                ) : null}
                            </div>
                            <h1 className="mt-1 truncate text-[var(--fs-heading-lg)] font-semibold text-foreground">{skill.skillName}</h1>
                            <p className="mt-1 line-clamp-2 max-w-4xl text-sm leading-5 text-foreground/58">{skill.description}</p>
                        </div>
                        <div className="skill-package-actions">
                            {canSync ? (
                                <Tooltip title={skill.syncError || "从 GitHub 检查新版本，管理员审核后生效"}>
                                    <Button aria-label="检查更新" loading={mutating} icon={<RefreshCw className="size-4" />} onClick={() => onSync(skill)}>
                                        检查更新
                                    </Button>
                                </Tooltip>
                            ) : null}
                            {canManage ? (
                                <Tooltip title="编辑名称、简介、分类和展示信息">
                                    <Button aria-label="技能信息" icon={<Info className="size-4" />} onClick={() => onEdit(skill)}>
                                        技能信息
                                    </Button>
                                </Tooltip>
                            ) : null}
                            {canManage ? (
                                <Button aria-label={workbenchLabel} icon={<Pencil className="size-4" />} onClick={() => onOpenWorkbench(skill)}>
                                    {workbenchLabel}
                                </Button>
                            ) : null}
                            <Button aria-label={likeLabel} aria-pressed={skill.isLike} loading={mutating} icon={<Heart className={`size-4 ${skill.isLike ? "fill-current text-rose-500" : ""}`} />} onClick={() => onLike(skill)}>
                                {likeLabel}
                            </Button>
                            <Button
                                aria-label={addLabel}
                                aria-pressed={locked ? undefined : skill.isAdded}
                                type={skill.isAdded ? "default" : "primary"}
                                loading={mutating}
                                disabled={skill.isOwner}
                                icon={skill.isAdded ? <Check className="size-4" /> : locked ? <Lock className="size-4" /> : <Plus className="size-4" />}
                                onClick={() => (locked && onUnlock ? onUnlock(skill) : onAdd(skill))}
                            >
                                {addLabel}
                            </Button>
                        </div>
                    </header>

                    {locked ? (
                        <LockedSkillPreviewStage skill={skill} priceText={priceText} mutating={mutating} onUnlock={() => (onUnlock ? onUnlock(skill) : onAdd(skill))} />
                    ) : (
                        <div className="skill-package-workspace">
                            <aside className="skill-package-sidebar" aria-label="技能文件">
                                <div className="skill-package-sidebar-summary">
                                    <span>
                                        <FileArchive className="size-3.5" />
                                        {files.length} 个文件
                                    </span>
                                    {isAdmin && skill.totalBytes != null && <span>{formatBytes(skill.totalBytes)}</span>}
                                </div>
                                <Input allowClear size="small" value={pathFilter} onChange={(event) => setPathFilter(event.target.value)} placeholder="筛选文件…" prefix={<File className="size-3.5 text-foreground/30" />} />
                                <div className="skill-package-tree thin-scrollbar">
                                    {filesLoading || loading ? (
                                        <Skeleton active title={false} paragraph={{ rows: 10 }} />
                                    ) : filesError ? (
                                        <div className="skill-package-empty">{filesError}</div>
                                    ) : treeData.length ? (
                                        <Tree
                                            blockNode
                                            showIcon
                                            showLine={false}
                                            defaultExpandAll
                                            expandAction="click"
                                            selectedKeys={activePath ? [activePath] : []}
                                            treeData={treeData}
                                            switcherIcon={({ expanded, isLeaf }) => (isLeaf ? null : <ChevronRight aria-hidden="true" className={`skill-package-tree-chevron size-3.5 ${expanded ? "is-expanded" : ""}`} />)}
                                            onSelect={(keys, info) => {
                                                if (!info.node.children?.length && keys[0]) setActivePath(String(keys[0]));
                                            }}
                                        />
                                    ) : (
                                        <div className="skill-package-empty">没有匹配文件</div>
                                    )}
                                </div>
                                <div className="skill-package-sidebar-footer">
                                    <span className="inline-flex items-center gap-1">
                                        <Users className="size-3.5" />
                                        {formatSkillCount(skill.addedCount)} 人加入
                                    </span>
                                    <span>{skill.isPrivate ? "仅自己可见" : "公开"}</span>
                                </div>
                            </aside>

                            <main className="skill-package-preview">
                                <div className="skill-package-preview-toolbar">
                                    <div className="min-w-0 flex-1 truncate font-mono text-xs text-foreground/58">{selectedFile?.path || "请选择文件"}</div>
                                    {isAdmin && canPreviewMarkdown ? (
                                        <SegmentedControl
                                            size="sm"
                                            value={previewMode}
                                            onChange={(value) => setPreviewMode(value as PreviewMode)}
                                            options={[
                                                {
                                                    value: "preview",
                                                    label: (
                                                        <span className="inline-flex items-center gap-1">
                                                            <FileText className="size-3.5" />
                                                            预览
                                                        </span>
                                                    ),
                                                },
                                                {
                                                    value: "source",
                                                    label: (
                                                        <span className="inline-flex items-center gap-1">
                                                            <Code2 className="size-3.5" />
                                                            源码
                                                        </span>
                                                    ),
                                                },
                                            ]}
                                        />
                                    ) : null}
                                    {isAdmin && selectedFile ? (
                                        <Tooltip title="打开原始文件">
                                            <a className="skill-package-raw-link" href={skillFileRawURL(skill.skillId, activePath)} target="_blank" rel="noreferrer" aria-label="打开原始文件">
                                                <ExternalLink className="size-4" />
                                            </a>
                                        </Tooltip>
                                    ) : null}
                                </div>
                                <div className="skill-package-preview-body thin-scrollbar">
                                    {contentLoading ? (
                                        <Skeleton active paragraph={{ rows: 18 }} />
                                    ) : contentError ? (
                                        <div className="skill-package-empty">{contentError}</div>
                                    ) : content && selectedFile && content.file.path === selectedFile.path ? (
                                        <SkillFilePreview skill={skill} file={selectedFile} content={content} mode={isAdmin ? previewMode : "preview"} filePaths={filePaths} onNavigate={setActivePath} />
                                    ) : (
                                        <div className="skill-package-empty">从左侧选择一个文件</div>
                                    )}
                                </div>
                            </main>
                        </div>
                    )}
                </div>
            ) : null}
        </AppModal>
    );
}

function LockedSkillPreviewStage({ skill, priceText, mutating, onUnlock }: { skill: Skill; priceText: string; mutating: boolean; onUnlock: () => void }) {
    const { t } = useTranslation();
    const mediaItems = useMemo(() => skill.showcaseMedia.filter((item) => Boolean(item.showcaseUrl)), [skill.showcaseMedia]);
    const [activeIndex, setActiveIndex] = useState(0);
    useEffect(() => {
        setActiveIndex(0);
    }, [skill.skillId]);
    const currentMedia = mediaItems[activeIndex] ?? mediaItems[0];

    return (
        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto bg-[var(--user-page-bg)] lg:grid-cols-[minmax(0,1.28fr)_minmax(300px,0.72fr)]">
            <section className="flex min-h-[280px] flex-col justify-between gap-4 border-b border-[var(--user-border)] p-6 lg:border-r lg:border-b-0">
                {currentMedia ? (
                    <div className="flex flex-1 flex-col gap-3">
                        <div className="relative flex flex-1 items-center justify-center overflow-hidden rounded-[var(--r-lg)] border border-[var(--user-border)] bg-[var(--user-surface)]">
                            {currentMedia.type === "video" ? (
                                <video key={currentMedia.showcaseUrl} src={currentMedia.showcaseUrl} controls playsInline preload="metadata" className="max-h-[46vh] w-full object-contain" />
                            ) : (
                                <img src={currentMedia.showcaseUrl} alt={`${skill.skillName} 效果案例`} className="max-h-[46vh] w-full object-contain" />
                            )}
                        </div>
                        {mediaItems.length > 1 ? (
                            <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="展示案例切换">
                                {mediaItems.map((item, index) => (
                                    <button
                                        key={`${item.showcaseUrl}-${index}`}
                                        type="button"
                                        role="tab"
                                        aria-selected={index === activeIndex}
                                        onClick={() => setActiveIndex(index)}
                                        className={`h-12 w-20 overflow-hidden rounded-[var(--r-sm)] border transition-colors ${
                                            index === activeIndex ? "border-[var(--user-ink)] ring-1 ring-[var(--user-ink)]" : "border-[var(--user-border)] opacity-75 hover:opacity-100"
                                        }`}
                                    >
                                        {item.type === "video" ? <video src={item.showcaseUrl} muted playsInline preload="metadata" className="size-full object-cover" /> : <img src={item.showcaseUrl} alt="" className="size-full object-cover" />}
                                    </button>
                                ))}
                            </div>
                        ) : null}
                    </div>
                ) : (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-[var(--r-lg)] border border-[var(--user-border)] bg-[var(--user-surface)] p-8 text-center">
                        <span className="grid size-11 place-items-center rounded-[var(--r-md)] border border-[var(--user-border)] bg-[var(--user-surface-muted)] text-[var(--user-studio-accent)]">
                            <Sparkles className="size-5" aria-hidden="true" />
                        </span>
                        <div className="max-w-md space-y-1.5">
                            <h2 className="m-0 text-[15px] font-semibold text-[var(--user-ink)]">精品专业技能包</h2>
                            <p className="m-0 text-[13px] leading-6 text-[var(--user-ink-muted)]">{skill.description || "该技能包含经过实战验证的提示词结构与工作流规范，解锁后即可查看完整正文并在全工作区调用。"}</p>
                        </div>
                    </div>
                )}
            </section>

            <aside className="flex flex-col justify-between gap-6 bg-[var(--user-surface)] p-6">
                <div className="space-y-5">
                    <div className="rounded-[var(--r-lg)] border border-[var(--user-border)] bg-[var(--user-surface-muted)] p-4">
                        <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--user-ink)]">
                            <Lock className="size-4 text-[var(--user-studio-accent)]" aria-hidden="true" />
                            {t("canvasC.skillLibrary.unlockHeading")}
                        </div>
                        <p className="mt-1.5 mb-0 text-[12.5px] leading-5 text-[var(--user-ink-muted)]">{t("canvasC.skillLibrary.unlockDescription")}</p>
                    </div>

                    <dl className="m-0 grid grid-cols-2 gap-3 text-[12.5px]">
                        <div className="rounded-[var(--r-md)] border border-[var(--user-border)] px-3 py-2.5">
                            <dt className="text-[var(--user-ink-soft)]">解锁价格</dt>
                            <dd className="mt-1 mb-0 inline-flex items-center gap-1 text-[14px] font-semibold tabular-nums text-[var(--user-ink)]">
                                <CreditStar className="size-3.5 text-[var(--user-studio-accent)]" aria-hidden="true" />
                                {priceText} 积分
                            </dd>
                        </div>
                        <div className="rounded-[var(--r-md)] border border-[var(--user-border)] px-3 py-2.5">
                            <dt className="text-[var(--user-ink-soft)]">{t("canvasC.skillLibrary.usage")}</dt>
                            <dd className="mt-1 mb-0 text-[14px] font-semibold text-[var(--user-ink)]">{t("canvasC.skillLibrary.permanent")}</dd>
                        </div>
                    </dl>

                    {skill.extraInfo?.trim() ? (
                        <div className="space-y-1.5">
                            <h3 className="m-0 text-[13px] font-semibold text-[var(--user-ink)]">适用场景与效果说明</h3>
                            <div className="whitespace-pre-wrap rounded-[var(--r-md)] border border-[var(--user-border)] bg-[var(--user-surface-muted)] px-3.5 py-3 text-[12.5px] leading-6 text-[var(--user-ink-muted)]">{skill.extraInfo.trim()}</div>
                        </div>
                    ) : null}
                </div>

                <div className="space-y-3 border-t border-[var(--user-border)] pt-4">
                    <div className="flex items-center gap-2 text-[12px] text-[var(--user-ink-soft)]">
                        <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
                        <span>仅支持实付充值积分购买，卸载后可随时免费重装</span>
                    </div>
                    <Button type="primary" block size="large" loading={mutating} icon={<Lock className="size-4" />} onClick={onUnlock}>
                        {priceText} 积分解锁并安装
                    </Button>
                </div>
            </aside>
        </div>
    );
}

function SkillFilePreview({ skill, file, content, mode, filePaths, onNavigate }: { skill: Skill; file: SkillPackageFile; content: SkillPackageFileContent; mode: PreviewMode; filePaths: Set<string>; onNavigate: (path: string) => void }) {
    const rawURL = skillFileRawURL(skill.skillId, file.path);
    if (content.binary) {
        if (file.kind === "image")
            return (
                <div className="skill-package-media-stage">
                    <img src={rawURL} alt={file.path} />
                </div>
            );
        if (file.kind === "video")
            return (
                <div className="skill-package-media-stage">
                    <video src={rawURL} controls playsInline preload="metadata" />
                </div>
            );
        if (file.kind === "audio")
            return (
                <div className="skill-package-media-stage">
                    <audio src={rawURL} controls preload="metadata" />
                </div>
            );
        return (
            <div className="skill-package-empty">
                <FileArchive className="mb-3 size-9" />
                <div>该文件不支持在线预览</div>
                <a className="mt-3 inline-flex items-center gap-1 text-foreground underline" href={rawURL} target="_blank" rel="noreferrer">
                    打开原始文件
                    <ExternalLink className="size-3.5" />
                </a>
            </div>
        );
    }
    if (file.kind === "markdown" && mode === "preview") {
        return <SkillMarkdown source={content.content} currentPath={file.path} filePaths={filePaths} onNavigate={onNavigate} />;
    }
    return (
        <pre className="skill-package-source">
            <code>{content.content}</code>
        </pre>
    );
}

const FRONTMATTER_PRIMARY_LABELS: Record<string, string> = { name: "名称", description: "描述", version: "版本" };

function SkillFrontmatterPanel({ frontmatter }: { frontmatter: SkillFrontmatter }) {
    if (!frontmatter.entries) {
        return (
            <section className="mb-6" aria-label="技能元数据">
                <div className="mb-1 text-[var(--fs-caption)] text-foreground/45">元数据（无法解析，显示原文）</div>
                <pre>
                    <code>{frontmatter.raw}</code>
                </pre>
            </section>
        );
    }
    const primary = Object.keys(FRONTMATTER_PRIMARY_LABELS).flatMap((key) => frontmatter.entries!.filter((entry) => entry.key === key));
    const others = frontmatter.entries.filter((entry) => !(entry.key in FRONTMATTER_PRIMARY_LABELS));
    if (!primary.length && !others.length) return null;
    return (
        <section className="mb-6 rounded-[var(--r-md)] border border-foreground/10 bg-foreground/[0.03] px-4 py-3 text-[var(--fs-caption)] leading-5" aria-label="技能元数据">
            {primary.length ? (
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
                    {primary.map((entry) => (
                        <Fragment key={entry.key}>
                            <dt className="text-foreground/45">{FRONTMATTER_PRIMARY_LABELS[entry.key]}</dt>
                            <dd className="m-0 whitespace-pre-wrap break-words text-foreground/80">{entry.value || "—"}</dd>
                        </Fragment>
                    ))}
                </dl>
            ) : null}
            {others.length ? (
                <details className={primary.length ? "mt-2" : undefined}>
                    <summary className="cursor-pointer select-none text-foreground/45">其他字段（{others.length}）</summary>
                    <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
                        {others.map((entry, index) => (
                            <Fragment key={`${entry.key}-${index}`}>
                                <dt className="font-mono text-foreground/45">{entry.key}</dt>
                                <dd className="m-0 whitespace-pre-wrap break-words text-foreground/80">{entry.value || "—"}</dd>
                            </Fragment>
                        ))}
                    </dl>
                </details>
            ) : null}
        </section>
    );
}

export function SkillMarkdown({ source, currentPath, filePaths, onNavigate }: { source: string; currentPath: string; filePaths: Set<string>; onNavigate: (path: string) => void }) {
    const isAdmin = useSkillAdministrationAccess();
    const { frontmatter, body } = useMemo(() => splitSkillFrontmatter(source), [source]);
    const navigate = (event: MouseEvent<HTMLAnchorElement>, href?: string) => {
        const target = resolveSkillPath(currentPath, href || "");
        if (!target || !filePaths.has(target)) return;
        event.preventDefault();
        onNavigate(target);
    };
    return (
        <article className="skill-package-markdown">
            {isAdmin && frontmatter ? <SkillFrontmatterPanel frontmatter={frontmatter} /> : null}
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    a: ({ children, href }) => (
                        <a href={href} target={isExternalURL(href) ? "_blank" : undefined} rel={isExternalURL(href) ? "noreferrer" : undefined} onClick={(event) => navigate(event, href)}>
                            {children}
                        </a>
                    ),
                    table: ({ children }) => (
                        <div className="skill-package-table-wrap">
                            <table>{children}</table>
                        </div>
                    ),
                    img: ({ src, alt }) => {
                        if (isExternalURL(src)) return <img src={src} alt={alt || ""} loading="lazy" />;
                        const target = resolveSkillPath(currentPath, src || "");
                        if (target && filePaths.has(target))
                            return (
                                <button type="button" className="skill-package-inline-file" onClick={() => onNavigate(target)}>
                                    <FileImage className="size-4" />
                                    {alt || target}
                                </button>
                            );
                        return <span className="skill-package-inline-missing">{alt || src || "图片"}</span>;
                    },
                }}
            >
                {body}
            </ReactMarkdown>
        </article>
    );
}

function buildSkillTree(files: SkillPackageFile[]): DataNode[] {
    type MutableNode = DataNode & { children?: MutableNode[]; file?: SkillPackageFile };
    const roots: MutableNode[] = [];
    const folders = new Map<string, MutableNode>();
    for (const file of files) {
        const parts = file.path.split("/");
        let children = roots;
        let prefix = "";
        parts.forEach((part, index) => {
            const isLeaf = index === parts.length - 1;
            prefix = prefix ? `${prefix}/${part}` : part;
            if (isLeaf) {
                children.push({ key: file.path, title: treeTitle(part, file), icon: fileIcon(file), isLeaf: true, file });
                return;
            }
            let folder = folders.get(prefix);
            if (!folder) {
                folder = {
                    key: `folder:${prefix}`,
                    title: <span className="skill-package-folder-title">{part}</span>,
                    icon: ({ expanded }) => (expanded ? <FolderOpen aria-hidden="true" className="size-4" /> : <Folder aria-hidden="true" className="size-4" />),
                    children: [],
                };
                folders.set(prefix, folder);
                children.push(folder);
            }
            children = folder.children || [];
        });
    }
    return roots;
}

function treeTitle(name: string, file: SkillPackageFile): ReactNode {
    return (
        <span className="skill-package-tree-title">
            <span>{name}</span>
            <span>{formatBytes(file.size)}</span>
        </span>
    );
}

function fileIcon(file: SkillPackageFile) {
    if (file.kind === "markdown" || file.kind === "text") return <FileText aria-hidden="true" className="size-3.5" />;
    if (file.kind === "code") return <FileCode2 aria-hidden="true" className="size-3.5" />;
    if (file.kind === "image") return <FileImage aria-hidden="true" className="size-3.5" />;
    return <File aria-hidden="true" className="size-3.5" />;
}

function resolveSkillPath(currentPath: string, href: string) {
    const cleanHref = href.split("#", 1)[0]?.split("?", 1)[0] || "";
    if (!cleanHref || isExternalURL(cleanHref) || cleanHref.startsWith("/")) return "";
    const base = currentPath.split("/").slice(0, -1);
    let decoded = cleanHref;
    try {
        decoded = decodeURIComponent(cleanHref);
    } catch {
        return "";
    }
    for (const segment of decoded.replaceAll("\\", "/").split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") base.pop();
        else base.push(segment);
    }
    return base.join("/");
}

function isExternalURL(value?: string) {
    return Boolean(value && /^(https?:|mailto:|data:)/i.test(value));
}

function sourceLabel(source: string) {
    if (source === "github") return "GitHub";
    if (source === "zip") return "ZIP 技能包";
    if (source === "builtin") return "内置技能";
    return "Markdown";
}

function formatBytes(value: number) {
    if (!value) return "0 B";
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
    return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
