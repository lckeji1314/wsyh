import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Input, Select } from "antd";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChartNoAxesCombined, Check, LoaderCircle, Lock, Plus, RefreshCw, Search, Users, Blocks, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { currentLocale } from "@/i18n";

import { SkillUnlockModal } from "@/components/skills/skill-unlock-modal";
import { CreditStar } from "@/components/ui/credit-star";
import { AppModal } from "@/components/ui/product/app-modal";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { useSkillAdministrationAccess } from "@/lib/skill-access";
import { getActiveUserScope, isUserSessionInvalidated, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import { getAgentSkillUsage, type AgentSkillEvaluation, type AgentSkillUsage } from "@/services/api/agent";
import { isSkillPaid, resolveSkillInstallState, skillPriceMicrocredits, type Skill, type SkillCategory, type SkillLibraryCategory } from "@/services/api/skills";
import { useUserStore } from "@/stores/use-user-store";
import { curationIcon, matchesCuration, effectiveCurationRoot, type useSkillCuration } from "@/components/skills/skill-curation-browser";
import { AGENT_PINNED_SKILL_LIMIT } from "./canvas-agent-skill-options";

type SkillLibraryTab = "enabled" | "installed" | "market";

type CanvasAgentSkillLibraryModalProps = {
    userId?: string;
    usageRunId?: string;
    curationState: ReturnType<typeof useSkillCuration>;
    platformCategory: string;
    onPlatformCategoryChange: (value: string) => void;
    open: boolean;
    theme: CanvasTheme;
    installedSkills: Skill[];
    marketSkills: Skill[];
    selectedSkillIds: string[];
    categories: SkillCategory[];
    libraryCategories: SkillLibraryCategory[];
    category: string;
    search: string;
    loading: boolean;
    hasMore: boolean;
    presets?: ReactNode;
    onClose: () => void;
    onCategoryChange: (value: string) => void;
    onSearch: (value: string) => void;
    onToggle: (skillId: string) => void;
    onInstall: (skill: Skill) => Promise<void>;
    onUnlocked?: (skill: Skill) => void;
    onLoadMore: () => Promise<void>;
};

export function CanvasAgentSkillLibraryModal({
    userId,
    usageRunId,
    curationState,
    platformCategory,
    onPlatformCategoryChange,
    open,
    theme,
    installedSkills,
    marketSkills,
    selectedSkillIds,
    categories,
    libraryCategories,
    category,
    search,
    loading,
    hasMore,
    presets,
    onClose,
    onCategoryChange,
    onSearch,
    onToggle,
    onInstall,
    onUnlocked,
    onLoadMore,
}: CanvasAgentSkillLibraryModalProps) {
    const { t } = useTranslation();
    const isAdmin = useSkillAdministrationAccess();
    const [tab, setTab] = useState<SkillLibraryTab>("market");
    const [report, setReport] = useState(false);
    const [unlockingSkill, setUnlockingSkill] = useState<Skill | null>(null);
    const currentUser = useUserStore((state) => state.user?.id);
    const [libraryCategoryId, setLibraryCategoryId] = useState("all");
    const listRef = useRef<HTMLDivElement>(null);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const wasOpenRef = useRef(false);
    const selectedCount = selectedSkillIds.length;

    useEffect(() => {
        if (open && !wasOpenRef.current) {
            setTab("market");
            setLibraryCategoryId("all");
            onCategoryChange("all");
        }
        wasOpenRef.current = open;
    }, [onCategoryChange, open]);

    useEffect(() => {
        if (!report) return;
        if (!open) {
            setReport(false);
            return;
        }
        const unsubscribe = subscribeUserSessionInvalidation(onClose);
        return () => {
            unsubscribe();
        };
    }, [onClose, open, report]);

    useEffect(() => {
        listRef.current?.scrollTo({ top: 0 });
    }, [category, libraryCategoryId, search, tab]);

    useEffect(() => {
        const data = curationState.curation;
        const valid = platformCategory.startsWith("root:") ? data?.roots?.some((root) => root.id === platformCategory.slice(5)) : data?.categories.some((item) => item.id === platformCategory);
        if ((!data?.enabled || (platformCategory && platformCategory !== "__uncategorized__" && !valid)) && platformCategory) onPlatformCategoryChange("");
    }, [curationState.curation, onPlatformCategoryChange, platformCategory]);

    const librarySource = useMemo(() => (tab === "enabled" ? installedSkills.filter((skill) => selectedSkillIds.includes(skill.skillId)) : installedSkills), [installedSkills, selectedSkillIds, tab]);

    const libraryCategoryCounts = useMemo(() => {
        const counts = new Map<string, number>();
        librarySource.forEach((skill) => {
            const categoryId = skill.libraryCategoryId || "__uncategorized__";
            counts.set(categoryId, (counts.get(categoryId) || 0) + 1);
        });
        return counts;
    }, [librarySource]);

    const visibleSkills = useMemo(() => {
        const keyword = search.trim().toLocaleLowerCase("zh-CN");
        const source = tab === "market" ? marketSkills : librarySource;
        return source.filter((skill) => {
            if (!matchesCuration(skill, curationState.curation, platformCategory)) return false;
            if (tab === "market" && category !== "all" && skill.tag !== category) return false;
            if (tab !== "market") {
                if (libraryCategoryId === "__uncategorized__" && skill.libraryCategoryId) return false;
                if (libraryCategoryId !== "all" && libraryCategoryId !== "__uncategorized__" && skill.libraryCategoryId !== libraryCategoryId) return false;
            }
            if (!keyword) return true;
            return `${skill.skillName} ${skill.description || ""} ${skill.instruction || ""} ${skill.extraInfo || ""} ${skill.effectiveUser?.name || ""} ${categories.find((item) => item.value === skill.tag)?.label || ""}`
                .toLocaleLowerCase("zh-CN")
                .includes(keyword);
        });
    }, [categories, category, libraryCategoryId, librarySource, marketSkills, search, tab, curationState.curation, platformCategory]);

    useEffect(() => {
        const target = loadMoreRef.current;
        if (!open || report || tab !== "market" || !target || !hasMore || loading || typeof IntersectionObserver === "undefined") return;
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) void onLoadMore();
            },
            { root: listRef.current, rootMargin: "180px 0px" },
        );
        observer.observe(target);
        return () => observer.disconnect();
    }, [hasMore, loading, onLoadMore, open, report, tab, visibleSkills.length]);

    const categoryItems = useMemo(() => {
        const unique = new Map<string, SkillCategory>();
        categories.forEach((item) => {
            if (item.value && item.value !== "all" && item.label) unique.set(item.value, item);
        });
        return [...unique.values()];
    }, [categories]);

    const marketplaceCategoryTotal = useMemo(() => categoryItems.reduce((total, item) => total + (item.count || 0), 0), [categoryItems]);

    const emptyText = tab === "enabled" ? (selectedCount === 0 ? t("canvasA.skillLibrary.emptyPinned") : t("canvasA.skillLibrary.noPinnedMatch")) : tab === "installed" ? t("canvasA.skillLibrary.noInstalledMatch") : t("canvasA.skillLibrary.noMarketMatch");

    const changeTab = (value: SkillLibraryTab) => {
        setTab(value);
        setLibraryCategoryId("all");
        onCategoryChange("all");
        onPlatformCategoryChange("");
    };

    const selectMarketplaceCategory = (value: string) => {
        setTab("market");
        setLibraryCategoryId("all");
        onCategoryChange(value);
    };

    const selectLibraryCategory = (value: string) => {
        setTab((current) => (current === "enabled" ? "enabled" : "installed"));
        setLibraryCategoryId(value);
        onCategoryChange("all");
    };

    if (report && open) {
        const validScope = userId && userId === currentUser && userId === getActiveUserScope() && !isUserSessionInvalidated();
        return (
            <AppModal
                open
                centered
                title={
                    <div className="flex items-center gap-2">
                        <Button type="text" size="small" icon={<ArrowLeft className="size-4" />} aria-label="返回技能库" onClick={() => setReport(false)} />
                        技能评测
                    </div>
                }
                footer={null}
                width="min(880px, calc(100vw - 32px))"
                onCancel={onClose}
            >
                <div data-canvas-no-zoom data-canvas-wheel-scroll className="thin-scrollbar max-h-[68dvh] overflow-y-auto overscroll-contain">
                    {validScope && userId && usageRunId ? (
                        <SkillReport key={JSON.stringify([userId, usageRunId, isAdmin])} userId={userId} runId={usageRunId} installedSkills={installedSkills} isAdmin={isAdmin} />
                    ) : (
                        <EmptyState icon={ChartNoAxesCombined} title="请先选择一个已有对话" description="打开对话后，可查看该创作范围的技能评测。" />
                    )}
                </div>
            </AppModal>
        );
    }

    return (
        <AppModal rootClassName="canvas-agent-skill-library-modal" open={open} title={null} footer={null} centered width="min(1120px, calc(100vw - 48px))" closable={false} onCancel={onClose} flush>
            <section className="canvas-agent-skill-library-shell" style={{ color: theme.node.text, background: theme.node.panel }} data-canvas-no-zoom data-canvas-wheel-scroll aria-label={t("canvasA.skillLibrary.label")}>
                <aside className="canvas-agent-skill-library-sidebar">
                    <Input
                        allowClear
                        prefix={<Search className="size-4" style={{ color: theme.node.muted }} aria-hidden="true" />}
                        value={search}
                        onChange={(event) => onSearch(event.target.value)}
                        placeholder={t("canvasA.skillLibrary.searchPlaceholder")}
                        aria-label={t("canvasA.skillLibrary.searchLabel")}
                        className="canvas-agent-skill-library-search"
                    />
                    <nav className="canvas-agent-skill-library-categories thin-scrollbar" aria-label={t("canvasA.skillLibrary.navLabel")}>
                        <SkillTab active={false} icon={<ChartNoAxesCombined className="size-4" aria-hidden="true" />} label="技能评测" onClick={() => setReport(true)} />
                        {curationState.error ? <Alert type="warning" title={curationState.error} action={<Button onClick={curationState.retry}>{t("common.retry")}</Button>} /> : null}
                        {curationState.curation?.enabled ? (
                            <div className="canvas-agent-skill-library-category-group" role="group" aria-label={t("canvasA.skillLibrary.platformCategories")}>
                                <div className="canvas-agent-skill-library-category-heading">{t("canvasA.skillLibrary.platformCategories")}</div>
                                <SkillTab active={!platformCategory} label={t("canvasA.skillLibrary.allCategories")} onClick={() => onPlatformCategoryChange("")} />
                                <SkillTab active={platformCategory === "__uncategorized__"} label={t("canvasA.skillLibrary.unsubdivided")} onClick={() => onPlatformCategoryChange("__uncategorized__")} />
                                {(curationState.curation.roots || []).map((root) => {
                                    const Icon = curationIcon(root.iconKey);
                                    const children = curationState.curation?.categories.filter((item) => item.rootTag === root.id) || [];
                                    return (
                                        <div key={root.id} className="canvas-agent-skill-library-platform-branch">
                                            <SkillTab active={platformCategory === `root:${root.id}`} icon={<Icon className="size-4" aria-hidden="true" />} label={root.name} onClick={() => onPlatformCategoryChange(`root:${root.id}`)} />
                                            {children.map((item) => (
                                                <SkillTab key={item.id} active={platformCategory === item.id} label={item.name} onClick={() => onPlatformCategoryChange(item.id)} />
                                            ))}
                                        </div>
                                    );
                                })}
                                {(curationState.curation.categories || [])
                                    .filter((item) => !(curationState.curation?.roots || []).some((root) => root.id === item.rootTag))
                                    .map((item) => (
                                        <SkillTab key={item.id} active={platformCategory === item.id} label={item.name} onClick={() => onPlatformCategoryChange(item.id)} />
                                    ))}
                            </div>
                        ) : null}
                        <div className="canvas-agent-skill-library-category-group">
                            <div className="canvas-agent-skill-library-category-heading">{t("canvasA.skillLibrary.myCategories")}</div>
                            <SkillTab active={tab !== "market" && libraryCategoryId === "all"} label={t("canvasA.skillLibrary.allCategories")} count={librarySource.length} onClick={() => selectLibraryCategory("all")} />
                            <SkillTab
                                active={tab !== "market" && libraryCategoryId === "__uncategorized__"}
                                label={t("canvasA.skillLibrary.uncategorized")}
                                count={libraryCategoryCounts.get("__uncategorized__") || 0}
                                onClick={() => selectLibraryCategory("__uncategorized__")}
                            />
                            {libraryCategories.map((item) => (
                                <SkillTab key={item.id} active={tab !== "market" && libraryCategoryId === item.id} label={item.name} count={libraryCategoryCounts.get(item.id) || 0} onClick={() => selectLibraryCategory(item.id)} />
                            ))}
                        </div>

                        <div className="canvas-agent-skill-library-category-group">
                            <div className="canvas-agent-skill-library-category-heading">{t("canvasA.skillLibrary.marketCategories")}</div>
                            <SkillTab active={tab === "market" && category === "all"} label={t("canvasA.skillLibrary.allSkills")} count={marketplaceCategoryTotal} onClick={() => changeTab("market")} />
                            {!curationState.curation?.enabled &&
                                categoryItems.map((item) => <SkillTab key={item.value} active={tab === "market" && category === item.value} label={item.label} count={item.count} onClick={() => selectMarketplaceCategory(item.value)} />)}
                        </div>
                    </nav>
                </aside>

                <div className="canvas-agent-skill-library-content">
                    <header className="canvas-agent-skill-library-header">
                        <h2>{t("canvasA.skillLibrary.title")}</h2>
                        <div className="canvas-agent-skill-library-header-actions">
                            <button type="button" className="canvas-agent-skill-library-count" onClick={() => changeTab("enabled")} aria-label={t("canvasA.skillLibrary.pinnedCountLabel", { count: selectedCount, limit: AGENT_PINNED_SKILL_LIMIT })}>
                                {t("canvasA.skillLibrary.pinned")} <strong>{selectedCount}</strong>
                                <span> / {AGENT_PINNED_SKILL_LIMIT}</span>
                            </button>
                            <button type="button" className="canvas-agent-skill-library-close" aria-label={t("canvasA.skillLibrary.close")} onClick={onClose}>
                                <kbd>ESC</kbd>
                                <X className="size-4" aria-hidden="true" />
                            </button>
                        </div>
                    </header>

                    {presets}

                    <div ref={listRef} className="canvas-agent-skill-library-list thin-scrollbar" aria-label={t("canvasA.skillLibrary.list")} aria-busy={loading}>
                        {visibleSkills.map((skill) => (
                            <SkillLibraryCard
                                key={skill.skillId}
                                skill={skill}
                                rootLabel={curationState.curation?.enabled ? curationState.curation.roots?.find((root) => root.id === effectiveCurationRoot(skill, curationState.curation!))?.name : undefined}
                                theme={theme}
                                categories={categories}
                                selected={selectedSkillIds.includes(skill.skillId)}
                                canSelect={selectedCount < AGENT_PINNED_SKILL_LIMIT || selectedSkillIds.includes(skill.skillId)}
                                isAdmin={isAdmin}
                                onToggle={() => onToggle(skill.skillId)}
                                onInstall={() => onInstall(skill)}
                                onUnlock={() => setUnlockingSkill(skill)}
                            />
                        ))}
                        {loading && visibleSkills.length === 0 ? (
                            <div className="canvas-agent-skill-library-state" style={{ color: theme.node.muted }}>
                                <LoaderCircle className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                                {t("canvasA.skillLibrary.loading")}
                            </div>
                        ) : null}
                        {!loading && visibleSkills.length === 0 ? (
                            <div className="canvas-agent-skill-library-state" style={{ color: theme.node.muted }}>
                                <Blocks className="size-6" aria-hidden="true" />
                                <span>{emptyText}</span>
                                {tab !== "market" ? (
                                    <Button size="small" onClick={() => changeTab("market")}>
                                        {t("canvasA.skillLibrary.browseMarket")}
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                        {tab === "market" && hasMore ? <div ref={loadMoreRef} className="col-span-full h-px" aria-hidden="true" /> : null}
                    </div>

                    <footer className="canvas-agent-skill-library-footer" style={{ color: theme.node.muted, borderColor: theme.node.stroke }}>
                        <span>
                            {tab === "enabled"
                                ? t("canvasA.skillLibrary.footerPinned", { count: visibleSkills.length })
                                : tab === "installed"
                                  ? t("canvasA.skillLibrary.footerInstalled", { count: visibleSkills.length })
                                  : t("canvasA.skillLibrary.footerMarket", { count: marketSkills.length })}
                        </span>
                        {tab === "market" && hasMore ? (
                            <Button size="small" disabled={loading} loading={loading} onClick={() => void onLoadMore()}>
                                {loading ? t("canvasA.skillLibrary.loadingShort") : t("canvasA.toolPicker.loadMore")}
                            </Button>
                        ) : (
                            <span>{tab === "market" ? t("canvasA.skillLibrary.allLoaded") : t("canvasA.skillLibrary.pinLimit", { limit: AGENT_PINNED_SKILL_LIMIT })}</span>
                        )}
                    </footer>
                </div>
            </section>
            {unlockingSkill ? (
                <SkillUnlockModal
                    skill={unlockingSkill}
                    onClose={() => setUnlockingSkill(null)}
                    onUnlocked={(result) => {
                        onUnlocked?.(result.skill);
                        setUnlockingSkill(null);
                    }}
                />
            ) : null}
        </AppModal>
    );
}

function SkillTab({ active, icon, label, count, onClick }: { active: boolean; icon?: ReactNode; label: string; count?: number; onClick: () => void }) {
    return (
        <button type="button" aria-pressed={active} className={`canvas-agent-skill-library-tab${icon ? " has-icon" : ""}${active ? " is-active" : ""}`} onClick={onClick}>
            {icon}
            {label}
            {typeof count === "number" ? <span>{count}</span> : null}
        </button>
    );
}

function SkillLibraryCard({
    skill,
    rootLabel,
    theme,
    categories,
    selected,
    canSelect,
    isAdmin,
    onToggle,
    onInstall,
    onUnlock,
}: {
    skill: Skill;
    rootLabel?: string;
    theme: CanvasTheme;
    categories: SkillCategory[];
    selected: boolean;
    canSelect: boolean;
    isAdmin: boolean;
    onToggle: () => void;
    onInstall: () => Promise<void>;
    onUnlock: () => void;
}) {
    const { t } = useTranslation();
    const [installing, setInstalling] = useState(false);
    const [coverFailed, setCoverFailed] = useState(false);
    const cover = skill.showcaseMedia?.find((item) => item.type === "image" && item.showcaseUrl) || skill.showcaseMedia?.find((item) => item.showcaseUrl);
    const coverUrl = cover?.showcaseUrl;
    const hasCover = Boolean(coverUrl && !coverFailed);
    const categoryLabel = rootLabel || categories.find((item) => item.value === skill.tag)?.label || t("canvasA.skillLibrary.other");
    const author = skill.effectiveUser?.name || t("canvasA.skillLibrary.defaultAuthor");
    const addedCount = formatSkillCount(skill.addedCount || 0);
    const installState = resolveSkillInstallState(skill, isAdmin);
    const paid = isSkillPaid(skill);
    const priceText = paid ? formatCredits(skillPriceMicrocredits(skill), 2) : "";

    useEffect(() => setCoverFailed(false), [coverUrl]);

    const install = async () => {
        if (installing) return;
        setInstalling(true);
        try {
            await onInstall();
        } finally {
            setInstalling(false);
        }
    };

    return (
        <article className={`canvas-agent-skill-card ${hasCover ? "" : "is-text-only"} ${selected ? "is-selected" : ""}`}>
            {hasCover ? (
                <div className="canvas-agent-skill-card-cover">
                    {cover?.type === "video" ? <video src={coverUrl} muted playsInline preload="metadata" onError={() => setCoverFailed(true)} /> : <img src={coverUrl} alt="" loading="lazy" onError={() => setCoverFailed(true)} />}
                    <span className="canvas-agent-skill-card-category">{categoryLabel}</span>
                    {selected ? (
                        <span className="canvas-agent-skill-card-selected" aria-label={t("canvasA.skillLibrary.pinnedHere")}>
                            <Check className="size-4" aria-hidden="true" />
                        </span>
                    ) : null}
                </div>
            ) : null}
            <div className={`canvas-agent-skill-card-body ${hasCover ? "" : "is-text-only"}`}>
                {!hasCover ? <span className="canvas-agent-skill-card-category is-inline">{categoryLabel}</span> : null}
                <div className="canvas-agent-skill-card-title-row">
                    <h3 title={skill.skillName}>{skill.skillName}</h3>
                    <div className="canvas-agent-skill-card-action">
                        {skill.isAdded ? (
                            <Button
                                size="small"
                                type="default"
                                className={selected ? "is-selected" : ""}
                                disabled={!canSelect}
                                aria-pressed={selected}
                                title={!canSelect ? t("canvasA.skillLibrary.pinLimitTitle", { limit: AGENT_PINNED_SKILL_LIMIT }) : t("canvasA.skillLibrary.pinHint")}
                                onClick={onToggle}
                            >
                                {selected ? t("canvasA.skillLibrary.pinned") : t("canvasA.skillLibrary.pin")}
                            </Button>
                        ) : installState === "paid_locked" ? (
                            <Button size="small" icon={<Lock className="size-3.5 text-[var(--user-studio-accent)]" />} onClick={onUnlock}>
                                {t("canvasA.skillLibrary.unlockWithCredits", { price: priceText })}
                            </Button>
                        ) : (
                            <Button size="small" icon={<Plus className="size-3.5" />} loading={installing} disabled={installing} onClick={() => void install()}>
                                {installState === "paid_unlocked_uninstalled" ? t("canvasA.skillLibrary.installFree") : t("canvasA.skillLibrary.add")}
                            </Button>
                        )}
                    </div>
                </div>
                <div className="canvas-agent-skill-card-meta" style={{ color: theme.node.muted }}>
                    <span className="min-w-0 truncate">{author}</span>
                    {isAdmin && skill.version ? (
                        <>
                            <span aria-hidden="true">·</span>
                            <span className="canvas-agent-skill-card-version">v{skill.version}</span>
                        </>
                    ) : null}
                    <span className="inline-flex shrink-0 items-center gap-1">
                        <Users className="size-3.5" aria-hidden="true" />
                        {addedCount}
                    </span>
                    {paid ? (
                        <span className="inline-flex shrink-0 items-center gap-1 font-medium tabular-nums">
                            <CreditStar className="size-3 text-[var(--user-studio-accent)]" aria-hidden="true" />
                            {priceText}
                        </span>
                    ) : null}
                </div>
                <p title={skill.description || t("canvasA.skillLibrary.noDescription")}>{skill.description || t("canvasA.skillLibrary.noDescription")}</p>
            </div>
        </article>
    );
}

function formatSkillCount(value: number) {
    return new Intl.NumberFormat(currentLocale(), { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

const taskNames = { drama: "短剧", commerce: "电商", visual: "视觉创作", previs: "世界引擎", writing: "写作", general: "通用" };
const sourceNames = { personal: "个人", platform: "平台", project: "项目", unknown: "来源未知" };
const evaluationFlags: Record<string, string> = {
    insufficient_samples: "样本不足",
    read_failed: "读取失败",
    low_quality: "质量待复核",
    conflict: "约束或版本冲突，待核对",
    version_unknown: "版本未知",
};

function evaluationRate(passed: number, count: number) {
    if (!Number.isSafeInteger(passed) || !Number.isSafeInteger(count) || count <= 0 || passed < 0 || passed > count) return "未知";
    return `${(passed / count).toLocaleString(currentLocale(), { style: "percent", maximumFractionDigits: 1 })}（${passed}/${count}）`;
}

// The measures belong to runs involving this skill. Never split a shared
// bill into fabricated per-skill costs or add totals across versions.
function evaluationMeasures(row: AgentSkillEvaluation, isAdmin: boolean) {
    const shared = row.sharedRuns > 0;
    const measures = [
        ["参与轮次", shared ? `${row.runs} 轮（共同参与 ${row.sharedRuns} 轮）` : `${row.runs} 轮`],
        ["技能读取成功率", evaluationRate(row.readSuccesses, row.readAttempts)],
        ["工具执行成功率", evaluationRate(row.toolSuccesses, row.toolAttempts)],
        ["结构合规率", evaluationRate(row.structurePassed, row.structureChecks)],
        ["交付核验通过率", evaluationRate(row.qualityPassed, row.qualityChecks)],
    ];
    if (!isAdmin) return measures;
    const { inputTokens, outputTokens, settledMicrocredits } = row;
    const usage = !shared && row.usageKnown && inputTokens != null && outputTokens != null && Number.isSafeInteger(inputTokens) && Number.isSafeInteger(outputTokens) && inputTokens >= 0 && outputTokens >= 0;
    const cost = !shared && row.costKnown && settledMicrocredits != null && Number.isSafeInteger(settledMicrocredits) && settledMicrocredits >= 0;
    return [
        ...measures,
        ["输入 / 输出 Token", usage ? `${inputTokens.toLocaleString(currentLocale())} / ${outputTokens.toLocaleString(currentLocale())}` : shared ? "共同参与，未分摊" : "未知"],
        ["整轮已结积分", cost ? formatCredits(settledMicrocredits) : shared ? "共同参与，未分摊" : "未知"],
        [
            "需关注",
            (row.flags ?? [])
                .map((flag) => evaluationFlags[flag])
                .filter(Boolean)
                .join("、") || "—",
        ],
    ];
}

function evaluationGroups(usage: AgentSkillUsage, filter: string, search: string, installed: ReadonlyMap<string, Skill>, isAdmin: boolean) {
    const groups = new Map<string, AgentSkillEvaluation[]>();
    for (const item of usage.evaluations) {
        if (filter && item.taskKind !== filter) continue;
        const key = JSON.stringify([item.skillId, item.source, item.taskKind]);
        const rows = groups.get(key) ?? [];
        rows.push(item);
        groups.set(key, rows);
    }
    const keyword = search.trim().toLocaleLowerCase(currentLocale());
    return Array.from(groups.entries()).filter(
        ([, rows]) =>
            !keyword ||
            rows.some((item) => {
                const current = installed.get(item.skillId);
                const version = item.versionId && current?.versionId === item.versionId && current.version ? `v${current.version}` : "";
                const labels = [item.skillName, current?.skillName, sourceNames[item.source], taskNames[item.taskKind]];
                if (isAdmin) labels.push(item.skillId, item.versionId, version);
                return labels.join(" ").toLocaleLowerCase(currentLocale()).includes(keyword);
            }),
    );
}

function SkillReport({ userId, runId, installedSkills, isAdmin }: { userId: string; runId: string; installedSkills: Skill[]; isAdmin: boolean }) {
    const { t } = useTranslation();
    const [filter, setFilter] = useState("");
    const [search, setSearch] = useState("");
    const [limit, setLimit] = useState(12);
    const query = useQuery({
        queryKey: ["agent-skill-usage", userId, runId, isAdmin],
        queryFn: ({ signal }) => getAgentSkillUsage(runId, signal),
        gcTime: 0,
        staleTime: 0,
        refetchOnWindowFocus: false,
        retry: false,
    });
    const { data } = query;
    const installed = useMemo(() => new Map(installedSkills.map((skill) => [skill.skillId, skill])), [installedSkills]);
    const groups = useMemo(() => (data ? evaluationGroups(data, filter, search, installed, isAdmin) : []), [data, filter, search, installed, isAdmin]);
    if (query.isError) return <Alert type="error" title="技能评测读取失败" description={query.error.message} action={<Button onClick={() => void query.refetch()}>重试</Button>} />;
    if (!data)
        return (
            <div className="canvas-agent-skill-library-state" role="status">
                正在读取技能评测…
            </div>
        );
    return (
        <div className="flex flex-col gap-3 text-body text-foreground" aria-busy={query.isFetching}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                    当前范围已统计 {data.scannedRuns} 轮 · 检索 {data.searchCalls} 次 · 无法归因 {data.unattributedRuns} 轮
                </span>
                <Button size="small" icon={<RefreshCw aria-hidden="true" className="size-3.5" />} loading={query.isFetching} onClick={() => void query.refetch()}>
                    刷新
                </Button>
            </div>
            {isAdmin && <p className="text-caption text-muted-foreground">按同类任务比较历史版本。费用和用量来自整轮记录。启用与关闭的对照仅在隔离样本中运行，不能从个人历史推断提升幅度。</p>}
            {data.evaluations.length === 0 ? (
                <EmptyState icon={ChartNoAxesCombined} title="暂无可核验的技能样本" description="仅有历史调用次数时，无法判断技能效果。" />
            ) : (
                <>
                    <div className="flex flex-wrap gap-2">
                        <Input
                            allowClear
                            className="min-w-0 flex-1"
                            aria-label="搜索技能评测"
                            placeholder={isAdmin ? "技能名称、来源或版本" : t("canvasC.skillLibrary.publicSearch")}
                            value={search}
                            onChange={(e) => {
                                setSearch(e.target.value);
                                setLimit(12);
                            }}
                        />
                        <Select
                            aria-label="任务类别"
                            value={filter}
                            onChange={(next) => {
                                setFilter(next);
                                setLimit(12);
                            }}
                            options={[{ value: "", label: "全部任务" }, ...Object.entries(taskNames).map(([value, label]) => ({ value, label }))]}
                        />
                    </div>
                    {!groups.length && <EmptyState size="compact" title="没有符合条件的评测记录" />}
                    {groups.slice(0, limit).map(([key, rows]) => {
                        const first = rows[0];
                        const columns = rows.map((row) => evaluationMeasures(row, isAdmin));
                        const current = installed.get(first.skillId);
                        const title = first.skillName || current?.skillName || (isAdmin ? first.skillId : t("canvasC.skillLibrary.result"));
                        return (
                            <article key={key} className="min-w-0 border-t border-border pt-3">
                                <h3 className="mb-2 flex flex-wrap items-baseline gap-2 font-medium">
                                    <span className="break-all">{title}</span>
                                    <span className="text-caption font-normal text-muted-foreground">
                                        {sourceNames[first.source]} · {taskNames[first.taskKind]}
                                        {current?.agentMode === "auto" && " · 当前允许自动发现"}
                                        {current?.agentMode === "manual" && " · 当前仅手动指定"}
                                        {isAdmin && rows.length > 1 ? " · 版本对比" : ""}
                                    </span>
                                </h3>
                                <div className="thin-scrollbar overflow-x-auto" tabIndex={0} role="region" aria-label={isAdmin ? `${title}版本对比` : `${title} ${t("canvasC.skillLibrary.result")}`}>
                                    <table className="w-full text-right text-caption tabular-nums">
                                        <thead>
                                            <tr>
                                                <th scope="col" className="sticky left-0 bg-background py-2 text-left font-medium">
                                                    {isAdmin ? "版本" : t("canvasC.skillLibrary.metric")}
                                                </th>
                                                {rows.map((item) => (
                                                    <th key={item.versionId ?? key} title={isAdmin ? item.versionId : undefined} scope="col" className="min-w-40 break-all px-2 py-2 font-medium">
                                                        {isAdmin ? (item.versionId && current?.versionId === item.versionId && current.version ? `v${current.version} · 当前版本` : item.versionId || "版本未知") : t("canvasC.skillLibrary.result")}
                                                    </th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {columns[0].map(([label], index) => (
                                                <tr key={label} className="border-t border-border">
                                                    <th scope="row" className="sticky left-0 whitespace-nowrap bg-background py-2 text-left font-normal text-muted-foreground">
                                                        {label}
                                                    </th>
                                                    {columns.map((column, col) => (
                                                        <td key={rows[col].versionId ?? key} className="px-2 py-2">
                                                            {column[index][1]}
                                                        </td>
                                                    ))}
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </article>
                        );
                    })}
                    {groups.length > limit && <Button onClick={() => setLimit(limit + 12)}>加载更多评测</Button>}
                </>
            )}
        </div>
    );
}
