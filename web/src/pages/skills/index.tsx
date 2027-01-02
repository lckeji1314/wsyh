import { AppModal } from "@/components/ui/product/app-modal";
import { App, Avatar, Button, Dropdown, Input } from "antd";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { Tooltip } from "@/components/ui/base/tooltip";

import {
    Boxes,
    Check,
    ChevronDown,
    ArrowUpRight,
    TrendingUp,
    Clapperboard,
    FolderInput,
    FolderPlus,
    Globe2,
    Heart,
    Library,
    LoaderCircle,
    Lock,
    Megaphone,
    MoreHorizontal,
    Palette,
    Pencil,
    Plus,
    Puzzle,
    ShoppingBag,
    Sparkles,
    Trash2,
    UserRound,
    Users,
    Info,
    LayoutGrid,
    Store,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";

import { PaginationBar, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceState } from "@/components/layout/workspace-state";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { cn } from "@/lib/utils";
import { fallbackSkillCategories, formatSkillCount, skillCategoryLabel } from "@/pages/skills/skill-catalog";
import { SkillDetailModal } from "@/pages/skills/skill-detail-drawer";
import { SkillEditorDrawer } from "@/pages/skills/skill-editor-drawer";
import { SkillShowcaseCover } from "@/pages/skills/skill-showcase-cover";
import {
    SKILL_PURCHASE_REQUIRED_REASON,
    addSkill,
    createSkillLibraryCategory,
    deleteSkill,
    deleteSkillLibraryCategory,
    getSkill,
    isSkillPaid,
    likeSkill,
    listSkillLibraryCategories,
    listSkills,
    removeSkill,
    resolveSkillInstallState,
    setSkillLibraryCategory,
    skillPriceMicrocredits,
    syncSkill,
    unlikeSkill,
    type Skill,
    type SkillCategory,
    type SkillLibraryCategory,
    type SkillLibraryCategoryList,
    type SkillPricingFilter,
    type SkillScope,
    type SkillSort,
} from "@/services/api/skills";
import { ApiError } from "@/services/api/request";
import { CreditStar } from "@/components/ui/credit-star";
import { formatCredits } from "@/constant/credits";
import { SkillUnlockModal } from "@/components/skills/skill-unlock-modal";
import { useSkillAdministrationAccess } from "@/lib/skill-access";
import { Select } from "@/components/ui/base/select";
import { useSkillCuration, curationQuery, curationIcon, effectiveCurationRoot } from "@/components/skills/skill-curation-browser";
import { SkillRecommendationsModal } from "@/components/skills/skill-recommendations-modal";
import { SkillShowcaseMedia } from "./skill-showcase-media";
import "./skills.css";

const scopeOptions: { label: string; value: SkillScope; icon: LucideIcon }[] = [
    { label: "技能广场", value: "public", icon: Store },
    { label: "我的技能", value: "mine", icon: Library },
    { label: "我创建的", value: "created", icon: UserRound },
    { label: "我的收藏", value: "favorites", icon: Heart },
];

/* 策展关闭时使用平台内置分类图标。 */
const categoryIcons: Record<string, LucideIcon> = {
    drama: Clapperboard,
    ecommerce: ShoppingBag,
    creative: Palette,
    social: Megaphone,
    others: Puzzle,
};
const categoryIconOf = (value: string) => categoryIcons[value] ?? Boxes;

const sortOptions: { label: string; value: SkillSort }[] = [
    { label: "最多加入", value: "popular" },
    { label: "最新发布", value: "new" },
    { label: "最近更新", value: "updated" },
];

const pricingFilterOptions: { label: string; value: SkillPricingFilter }[] = [
    { label: "全部定价", value: "all" },
    { label: "免费", value: "free" },
    { label: "精品付费", value: "paid" },
    { label: "已购解锁", value: "unlocked" },
];

/** 范围切换清空两套分类，避免隐藏筛选条件影响结果。 */
export default function SkillsPage() {
    const { curation, error: curationError, retry: retryCuration } = useSkillCuration();
    const [platformCategory, setPlatformCategory] = useState("");
    const { message, modal } = App.useApp();
    const navigate = useNavigate();
    const location = useLocation();
    const [searchParams, setSearchParams] = useSearchParams();
    const [scope, setScope] = useState<SkillScope>("public");
    const [sort, setSort] = useState<SkillSort>("popular");
    const [pricingFilter, setPricingFilter] = useState<SkillPricingFilter>("all");
    const [unlockTarget, setUnlockTarget] = useState<Skill | null>(null);
    const [search, setSearch] = useState("");
    const debouncedSearch = useDebouncedValue(search, 250);
    const [tag, setTag] = useState("all");
    useEffect(() => {
        if (curation?.enabled) setTag("all");
    }, [curation?.enabled]);
    const [libraryCategoryId, setLibraryCategoryId] = useState("all");
    const [libraryCategoryList, setLibraryCategoryList] = useState<SkillLibraryCategoryList | null>(null);
    const [libraryCategoryError, setLibraryCategoryError] = useState("");
    const [categoryEditorOpen, setCategoryEditorOpen] = useState(false);
    const [categoryName, setCategoryName] = useState("");
    const [categoryScope, setCategoryScope] = useState<"personal" | "platform">("personal");
    const [categorySaving, setCategorySaving] = useState(false);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [skills, setSkills] = useState<Skill[]>([]);
    const [discoveryResult, setDiscoveryResult] = useState(false);
    const [categories, setCategories] = useState<SkillCategory[]>(fallbackSkillCategories);
    const [total, setTotal] = useState(0);
    const [scopeCounts, setScopeCounts] = useState<Partial<Record<SkillScope, number>>>({});
    const [countsKey, setCountsKey] = useState(0);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const [activeSkill, setActiveSkill] = useState<Skill | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const detailRequest = useRef(0);
    const linkedSkillId = useRef("");
    const [mutatingID, setMutatingID] = useState("");
    const [editorOpen, setEditorOpen] = useState(false);
    const [recommendationsOpen, setRecommendationsOpen] = useState(false);
    const [editingSkill, setEditingSkill] = useState<Skill | null>(null);
    const isAdmin = useSkillAdministrationAccess();
    const isLibraryScope = scope === "mine" || scope === "created";
    const libraryCategoryScope = scope === "created" ? "created" : "mine";

    const reload = useCallback(() => setReloadKey((value) => value + 1), []);
    const refreshCounts = useCallback(() => setCountsKey((value) => value + 1), []);
    const selectScope = (next: SkillScope) => {
        setScope(next);
        setTag("all");
        setPlatformCategory("");
        setLibraryCategoryId("all");
        setPricingFilter("all");
        setPage(1);
    };
    const selectMarketplaceCategory = (categoryId: string, nextPlatformCategory = "") => {
        setTag(categoryId);
        setPlatformCategory(nextPlatformCategory);
        setPage(1);
    };
    const selectLibraryCategory = (categoryId: string) => {
        setLibraryCategoryId(categoryId);
        setPage(1);
    };

    /* 平台策展分类失效（被停用或策展关闭）时回到「全部」，原先由下拉选择器承担的校验移到这里。 */
    useEffect(() => {
        if (!platformCategory) return;
        const valid = platformCategory === "__uncategorized__" || (platformCategory.startsWith("root:") ? curation?.roots?.some((root) => root.id === platformCategory.slice(5)) : curation?.categories.some((item) => item.id === platformCategory));
        if (!curation?.enabled || !valid) {
            setPlatformCategory("");
            setPage(1);
        }
    }, [curation, platformCategory]);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setLoadError("");
        const libraryFilter = isLibraryScope ? (libraryCategoryId === "__uncategorized__" ? { libraryUncategorized: true } : libraryCategoryId !== "all" ? { libraryCategoryId } : {}) : {};
        listSkills({
            page,
            pageSize,
            scope,
            sort,
            pricingFilter: !isLibraryScope && pricingFilter !== "all" ? pricingFilter : undefined,
            search: debouncedSearch || undefined,
            tag: !isLibraryScope && tag !== "all" ? tag : undefined,
            ...libraryFilter,
            ...(isLibraryScope ? {} : curationQuery(curation, platformCategory)),
        })
            .then((result) => {
                if (cancelled) return;
                setSkills(result.skills);
                setDiscoveryResult(scope === "public" && sort === "popular" && pricingFilter === "all" && page === 1 && !debouncedSearch && tag === "all" && !platformCategory);
                setTotal(result.totalCount);
                if (result.categories.length) setCategories(result.categories);
            })
            .catch((error) => {
                if (cancelled) return;
                setSkills([]);
                setTotal(0);
                setLoadError(error instanceof Error ? error.message : "技能加载失败");
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [debouncedSearch, isLibraryScope, libraryCategoryId, page, pageSize, pricingFilter, reloadKey, scope, sort, tag, curation, platformCategory]);

    /* 范围计数：每个范围只取 1 条记录读 totalCount，与当前搜索/分类无关，写操作后刷新。 */
    useEffect(() => {
        let cancelled = false;
        void Promise.allSettled(scopeOptions.map((option) => listSkills({ scope: option.value, page: 1, pageSize: 1 }))).then((results) => {
            if (cancelled) return;
            const next: Partial<Record<SkillScope, number>> = {};
            results.forEach((result, index) => {
                if (result.status === "fulfilled") next[scopeOptions[index].value] = result.value.totalCount;
            });
            setScopeCounts(next);
        });
        return () => {
            cancelled = true;
        };
    }, [reloadKey, countsKey]);

    useEffect(() => {
        let cancelled = false;
        setLibraryCategoryError("");
        listSkillLibraryCategories(libraryCategoryScope)
            .then((result) => {
                if (!cancelled) setLibraryCategoryList(result);
            })
            .catch((error) => {
                if (!cancelled) {
                    setLibraryCategoryList(null);
                    setLibraryCategoryError(error instanceof Error ? error.message : "技能库分类加载失败");
                }
            });
        return () => {
            cancelled = true;
        };
    }, [libraryCategoryScope, reloadKey]);

    const curationRoots = curation?.enabled ? (curation.roots || []).filter((root) => root.enabled !== false) : [];
    const browseCategories: (SkillCategory & { iconKey?: string })[] = curation?.enabled ? curationRoots.map((root) => ({ value: root.id, label: root.name, iconKey: root.iconKey })) : categories;
    const activeCurationCategory = curation?.enabled && platformCategory && !platformCategory.startsWith("root:") && platformCategory !== "__uncategorized__" ? curation.categories.find((item) => item.id === platformCategory) : undefined;
    const activeCurationRootId = platformCategory.startsWith("root:") ? platformCategory.slice(5) : activeCurationCategory?.rootTag || "";
    const libraryCategories = libraryCategoryList?.categories ?? [];
    const scopeLabel = scopeOptions.find((option) => option.value === scope)?.label || "技能";
    const viewLabel = isLibraryScope
        ? libraryCategoryId === "all"
            ? scopeLabel
            : libraryCategoryId === "__uncategorized__"
              ? "未分类"
              : libraryCategories.find((category) => category.id === libraryCategoryId)?.name || "分类"
        : curation?.enabled && platformCategory
          ? platformCategory === "__uncategorized__"
              ? "未细分"
              : [curationRoots.find((root) => root.id === activeCurationRootId)?.name, activeCurationCategory?.name].filter(Boolean).join(" / ") || "分类"
          : tag !== "all"
            ? skillCategoryLabel(tag, categories)
            : scopeLabel;
    const categoryFiltered = isLibraryScope ? libraryCategoryId !== "all" : Boolean(platformCategory) || tag !== "all";
    const filtersActive = Boolean(search || categoryFiltered || sort !== "popular" || (!isLibraryScope && pricingFilter !== "all"));
    const resetFilters = useCallback(() => {
        setSearch("");
        setTag("all");
        setPlatformCategory("");
        setLibraryCategoryId("all");
        setPricingFilter("all");
        setSort("popular");
        setPage(1);
    }, []);

    const patchSkill = useCallback((next: Skill) => {
        setSkills((items) => items.map((item) => (item.skillId === next.skillId ? { ...item, ...next, instruction: next.instruction || item.instruction } : item)));
        setActiveSkill((current) => (current?.skillId === next.skillId ? { ...current, ...next, instruction: next.instruction || current.instruction } : current));
    }, []);

    const openSkill = useCallback(
        async (skill: Skill | string) => {
            const request = ++detailRequest.current;
            setActiveSkill(typeof skill === "string" ? null : skill);
            setDetailLoading(true);
            try {
                const result = await getSkill(typeof skill === "string" ? skill : skill.skillId);
                if (request !== detailRequest.current) return;
                setActiveSkill(result.skill);
                patchSkill(result.skill);
                return true;
            } catch (error) {
                if (request !== detailRequest.current) return;
                message.error(error instanceof Error ? error.message : "技能详情加载失败");
                setActiveSkill(null);
                return false;
            } finally {
                if (request === detailRequest.current) setDetailLoading(false);
            }
        },
        [message, patchSkill],
    );

    useEffect(() => {
        const skillId = searchParams.get("skillId")?.trim() ?? "";
        const previousSkillId = linkedSkillId.current;
        linkedSkillId.current = skillId;
        if (skillId) {
            void openSkill(skillId).then((opened) => {
                if (opened !== false) return;
                setSearchParams(
                    (current) => {
                        const next = new URLSearchParams(current);
                        if (next.get("skillId")?.trim() === skillId) next.delete("skillId");
                        return next;
                    },
                    { replace: true },
                );
            });
        } else if (previousSkillId) {
            setActiveSkill(null);
            setDetailLoading(false);
        }
        return () => {
            detailRequest.current += 1;
        };
    }, [location.key, openSkill, searchParams, setSearchParams]);

    const closeSkill = () => {
        detailRequest.current += 1;
        setActiveSkill(null);
        setDetailLoading(false);
        if (searchParams.has("skillId")) {
            const next = new URLSearchParams(searchParams);
            next.delete("skillId");
            setSearchParams(next, { replace: true });
        }
    };

    const openEditor = async (skill: Skill) => {
        if (!isAdmin) return;
        try {
            const result = skill.instruction ? { skill } : await getSkill(skill.skillId);
            closeSkill();
            setEditingSkill(result.skill);
            setEditorOpen(true);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "技能读取失败");
        }
    };

    const openWorkbench = (skill: Skill) => {
        if (!isAdmin || !skill.isOwner) return;
        setActiveSkill(null);
        navigate(`/skills/${encodeURIComponent(skill.skillId)}/edit`);
    };

    const toggleAdded = async (skill: Skill) => {
        if (skill.isOwner) return;
        const installState = resolveSkillInstallState(skill, isAdmin);
        if (installState === "paid_locked") {
            setUnlockTarget(skill);
            return;
        }
        setMutatingID(skill.skillId);
        try {
            const wasPaid = isSkillPaid(skill);
            const result = skill.isAdded ? await removeSkill(skill.skillId) : await addSkill(skill.skillId);
            const merged = wasPaid ? { ...result.skill, isUnlocked: true } : result.skill;
            patchSkill(merged);
            message.success(merged.isAdded ? "已加入我的技能" : wasPaid ? "已从我的技能移除（已购权益永久保留，可随时免费安装）" : "已从我的技能移除");
            if (scope === "mine") reload();
            else refreshCounts();
        } catch (error) {
            if (error instanceof ApiError && error.reason === SKILL_PURCHASE_REQUIRED_REASON) {
                setUnlockTarget(skill);
                return;
            }
            message.error(error instanceof Error ? error.message : "技能状态更新失败");
        } finally {
            setMutatingID("");
        }
    };

    const toggleLiked = async (skill: Skill) => {
        setMutatingID(skill.skillId);
        try {
            const result = skill.isLike ? await unlikeSkill(skill.skillId) : await likeSkill(skill.skillId);
            patchSkill(result.skill);
            message.success(result.skill.isLike ? "已收藏" : "已取消收藏");
            if (scope === "favorites" && !result.skill.isLike) reload();
            else refreshCounts();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "收藏状态更新失败");
        } finally {
            setMutatingID("");
        }
    };

    const synchronizeSkill = async (skill: Skill) => {
        if (!isAdmin) return;
        setMutatingID(skill.skillId);
        try {
            const result = await syncSkill(skill.skillId);
            patchSkill(result.skill);
            message.success(result.skill.syncStatus === "update_available" ? "发现新版本，已提交管理员审核" : "已是最新版本");
            reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "检查技能更新失败");
        } finally {
            setMutatingID("");
        }
    };

    const confirmDelete = (skill: Skill) => {
        if (!isAdmin) return;
        modal.confirm({
            title: `删除“${skill.skillName}”？`,
            content: "删除后，其他用户将无法继续使用该技能，已有加入和收藏关系也会一并移除。",
            okText: "删除技能",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteSkill(skill.skillId);
                    setActiveSkill(null);
                    message.success("技能已删除");
                    reload();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "技能删除失败");
                    throw error;
                }
            },
        });
    };

    const saveLibraryCategory = async () => {
        const name = categoryName.trim();
        if (!name) {
            message.error("请输入分类名称");
            return;
        }
        setCategorySaving(true);
        try {
            await createSkillLibraryCategory({ name, scope: isAdmin ? categoryScope : "personal" });
            message.success("技能库分类已创建");
            setCategoryEditorOpen(false);
            setCategoryName("");
            setLibraryCategoryId("all");
            setPage(1);
            reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "分类创建失败");
        } finally {
            setCategorySaving(false);
        }
    };

    const confirmDeleteLibraryCategory = (category: SkillLibraryCategory) => {
        modal.confirm({
            title: `删除分类“${category.name}”？`,
            content: "删除分类只会解除技能与该分类的关联，不会删除技能本身。",
            okText: "删除分类",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteSkillLibraryCategory(category.id);
                    if (libraryCategoryId === category.id) setLibraryCategoryId("all");
                    message.success("分类已删除，技能仍保留在技能库中");
                    reload();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "分类删除失败");
                    throw error;
                }
            },
        });
    };

    const assignLibraryCategory = async (skill: Skill, categoryId: string) => {
        setMutatingID(skill.skillId);
        try {
            const result = await setSkillLibraryCategory(skill.skillId, categoryId);
            patchSkill(result.skill);
            message.success(categoryId ? "技能已归类" : "已取消技能归类");
            reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "技能归类失败");
        } finally {
            setMutatingID("");
        }
    };

    const openCategoryEditor = () => {
        setCategoryName("");
        setCategoryScope("personal");
        setCategoryEditorOpen(true);
    };

    const renderSkillCard = (skill: Skill) => {
        const rootId = curation?.enabled ? effectiveCurationRoot(skill, curation) : "";
        const rootLabel = rootId ? curationRoots.find((root) => root.id === rootId)?.name : undefined;
        return (
            <SkillCard
                key={skill.skillId}
                skill={skill}
                categoryLabel={!isLibraryScope && !categoryFiltered ? rootLabel || skillCategoryLabel(skill.tag, categories) : undefined}
                libraryCategories={libraryCategories}
                canCategorize={isLibraryScope}
                canManage={isAdmin && skill.isOwner}
                isAdmin={isAdmin}
                loading={mutatingID === skill.skillId}
                onOpen={() => void openSkill(skill)}
                onAdd={() => void toggleAdded(skill)}
                onUnlock={() => setUnlockTarget(skill)}
                onLike={() => void toggleLiked(skill)}
                onEdit={() => void openEditor(skill)}
                onOpenWorkbench={() => openWorkbench(skill)}
                onDelete={() => confirmDelete(skill)}
                onSetLibraryCategory={(categoryId) => void assignLibraryCategory(skill, categoryId)}
            />
        );
    };

    const skillContent =
        loading && !skills.length ? (
            <SkillSkeleton />
        ) : loadError ? (
            <WorkspaceErrorState compact description={loadError} onRetry={reload} />
        ) : skills.length ? (
            <div className={cn("skill-card-grid", loading && "is-refreshing")} aria-busy={loading}>
                {skills.map(renderSkillCard)}
            </div>
        ) : (
            <WorkspaceState
                compact
                className="min-h-[188px]"
                icon="skills"
                title={filtersActive ? (search.trim() ? `没有找到与“${search.trim()}”相关的技能` : "没有符合筛选条件的技能") : scope === "created" ? "还没有创建技能" : scope === "public" ? "技能广场还是空的" : "这里还没有技能"}
                description={
                    filtersActive
                        ? "换一个关键词或分类，或清除筛选后查看全部。"
                        : scope === "favorites"
                          ? "收藏的公开技能会显示在这里。"
                          : scope === "mine"
                            ? "从技能广场加入后会显示在这里。"
                            : isAdmin
                              ? "创建并公开第一个技能，其他用户就能直接加入使用。"
                              : "管理员发布的公开技能会显示在这里。"
                }
                action={filtersActive ? <Button onClick={resetFilters}>清除筛选</Button> : scope === "mine" ? <Button onClick={() => selectScope("public")}>去技能广场</Button> : undefined}
            />
        );

    const filterChip = ({ key, label, icon: Icon, count, active, onClick }: { key: string; label: string; icon?: LucideIcon; count?: number; active: boolean; onClick: () => void }) => (
        <button key={key} type="button" className="skills-filter-chip" aria-pressed={active} onClick={onClick}>
            {Icon ? <Icon aria-hidden="true" /> : null}
            <span>{label}</span>
            {count !== undefined ? <small>{formatSkillCount(count)}</small> : null}
        </button>
    );
    const marketplaceAllActive = tag === "all" && !platformCategory;
    const activeCurationChildren = curation?.enabled ? curation.categories.filter((category) => category.rootTag === activeCurationRootId && category.enabled !== false) : [];
    const discoveryView = scope === "public" && page === 1 && !filtersActive && !debouncedSearch;
    const showDiscovery = discoveryView && discoveryResult && !loadError && skills.length > 0;

    return (
        <>
            <WorkspacePage className="library-page skills-library-page" grid>
                <header className="skills-page-header">
                    <h1 className="sr-only">技能库</h1>
                    <nav className="skills-scope-tabs" aria-label="技能范围">
                        {scopeOptions.map(({ value, label, icon: Icon }) => (
                            <button key={value} type="button" className="skills-scope-tab" aria-pressed={scope === value} onClick={() => selectScope(value)}>
                                <Icon aria-hidden="true" />
                                <span>{label}</span>
                                {scopeCounts[value] !== undefined ? <small>{formatSkillCount(scopeCounts[value])}</small> : null}
                            </button>
                        ))}
                    </nav>
                    <div className="skills-page-tools">
                        <ListSearchInput
                            value={search}
                            placeholder="搜索技能或作者"
                            aria-label="搜索技能或作者"
                            onValueChange={(value) => {
                                setSearch(value);
                                setPage(1);
                            }}
                        />
                        <Button icon={<Sparkles className="size-4" />} onClick={() => setRecommendationsOpen(true)}>
                            按行业推荐
                        </Button>
                    </div>
                </header>

                {showDiscovery ? (
                    <SkillsDiscovery skills={skills.slice(0, 5)} categories={categories} onOpen={(skill) => void openSkill(skill)} />
                ) : discoveryView && loading && !skills.length ? (
                    <div className="skills-discovery skills-discovery-skeleton" aria-hidden="true">
                        <div className="skills-feature">
                            <div className="skill-card-skeleton-copy">
                                <span />
                                <span />
                                <span />
                            </div>
                            <div className="skills-feature-cover" />
                        </div>
                        <div className="skills-popular">
                            <div className="skill-card-skeleton-copy">
                                <span />
                            </div>
                            {Array.from({ length: 5 }, (_, index) => (
                                <div key={index} className="skills-popular-skeleton" />
                            ))}
                        </div>
                    </div>
                ) : null}

                <section className="skills-collection" aria-labelledby="skills-results-title">
                    <div className="skills-collection-toolbar">
                        <div className="skills-collection-heading">
                            <h2 id="skills-results-title" className={scope === "public" && !categoryFiltered ? "sr-only" : undefined}>
                                {scope === "public" && !categoryFiltered ? "全部技能" : viewLabel}
                            </h2>
                        </div>
                        <div className="skills-filters">
                            {!isLibraryScope ? (
                                <>
                                    {curationError ? (
                                        <div className="skills-filter-error" role="alert">
                                            {curationError}
                                            <Button type="link" size="small" onClick={retryCuration}>
                                                重试
                                            </Button>
                                        </div>
                                    ) : null}
                                    <div className="skills-filter-bar">
                                        <div className="skills-filter-row" role="group" aria-label="技能分类">
                                            {filterChip({ key: "all", label: "全部", icon: LayoutGrid, active: marketplaceAllActive, onClick: () => selectMarketplaceCategory("all") })}
                                            {browseCategories.map((category) =>
                                                filterChip({
                                                    key: category.value,
                                                    label: category.label,
                                                    icon: curation?.enabled ? curationIcon(category.iconKey) : categoryIconOf(category.value),
                                                    count: curation?.enabled ? undefined : category.count,
                                                    active: curation?.enabled ? activeCurationRootId === category.value : tag === category.value,
                                                    onClick: () => selectMarketplaceCategory(curation?.enabled ? "all" : category.value, curation?.enabled ? `root:${category.value}` : ""),
                                                }),
                                            )}
                                            {curation?.enabled
                                                ? filterChip({ key: "__uncategorized__", label: "未细分", icon: FolderInput, active: platformCategory === "__uncategorized__", onClick: () => selectMarketplaceCategory("all", "__uncategorized__") })
                                                : null}
                                        </div>
                                        <div className="skills-collection-tools">
                                            <span className="skills-collection-count" aria-live="polite">
                                                {loading && !skills.length ? "加载中" : `${total} 个`}
                                            </span>
                                            {filtersActive ? (
                                                <Button type="text" onClick={resetFilters}>
                                                    清除筛选
                                                </Button>
                                            ) : null}
                                            <Select
                                                aria-label="收费类型"
                                                value={pricingFilter}
                                                options={pricingFilterOptions}
                                                onChange={(value) => {
                                                    setPricingFilter(value);
                                                    setPage(1);
                                                }}
                                            />
                                            <Select
                                                aria-label="技能排序"
                                                value={sort}
                                                options={sortOptions}
                                                onChange={(value) => {
                                                    setSort(value);
                                                    setPage(1);
                                                }}
                                            />
                                        </div>
                                    </div>
                                    {activeCurationChildren.length ? (
                                        <div className="skills-filter-row is-secondary" role="group" aria-label="技能细分类">
                                            {filterChip({ key: "root", label: "全部", active: platformCategory === `root:${activeCurationRootId}`, onClick: () => selectMarketplaceCategory("all", `root:${activeCurationRootId}`) })}
                                            {activeCurationChildren.map((category) => filterChip({ key: category.id, label: category.name, active: platformCategory === category.id, onClick: () => selectMarketplaceCategory("all", category.id) }))}
                                        </div>
                                    ) : null}
                                </>
                            ) : (
                                <>
                                    {libraryCategoryError ? (
                                        <div className="skills-filter-error" role="alert">
                                            {libraryCategoryError}
                                            <Button type="link" size="small" onClick={reload}>
                                                重试
                                            </Button>
                                        </div>
                                    ) : null}
                                    <div className="skills-filter-bar">
                                        <div className="skills-filter-row" role="group" aria-label="我的技能分类">
                                            {filterChip({ key: "all", label: "全部", icon: Library, count: libraryCategoryList?.totalCount, active: libraryCategoryId === "all", onClick: () => selectLibraryCategory("all") })}
                                            {filterChip({
                                                key: "__uncategorized__",
                                                label: "未分类",
                                                icon: FolderInput,
                                                count: libraryCategoryList?.uncategorizedCount,
                                                active: libraryCategoryId === "__uncategorized__",
                                                onClick: () => selectLibraryCategory("__uncategorized__"),
                                            })}
                                            {libraryCategories.map((category) => (
                                                <div key={category.id} className="skills-filter-item">
                                                    {filterChip({
                                                        key: category.id,
                                                        label: category.name,
                                                        icon: category.scope === "platform" ? Globe2 : FolderInput,
                                                        count: category.count,
                                                        active: libraryCategoryId === category.id,
                                                        onClick: () => selectLibraryCategory(category.id),
                                                    })}
                                                    {category.scope === "personal" || isAdmin ? (
                                                        <button type="button" className="skills-category-delete" aria-label={`删除分类${category.name}`} onClick={() => confirmDeleteLibraryCategory(category)}>
                                                            <Trash2 aria-hidden="true" />
                                                        </button>
                                                    ) : null}
                                                </div>
                                            ))}
                                            <button type="button" className="skills-category-add" onClick={openCategoryEditor}>
                                                <FolderPlus aria-hidden="true" />
                                                <span>新建分类</span>
                                            </button>
                                        </div>
                                        <div className="skills-collection-tools">
                                            <span className="skills-collection-count" aria-live="polite">
                                                {loading && !skills.length ? "加载中" : `${total} 个`}
                                            </span>
                                            {filtersActive ? (
                                                <Button type="text" onClick={resetFilters}>
                                                    清除筛选
                                                </Button>
                                            ) : null}
                                            <Select
                                                aria-label="收费类型"
                                                value={pricingFilter}
                                                options={pricingFilterOptions}
                                                onChange={(value) => {
                                                    setPricingFilter(value);
                                                    setPage(1);
                                                }}
                                            />
                                            <Select
                                                aria-label="技能排序"
                                                value={sort}
                                                options={sortOptions}
                                                onChange={(value) => {
                                                    setSort(value);
                                                    setPage(1);
                                                }}
                                            />
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                    {skillContent}
                    <PaginationBar
                        current={page}
                        pageSize={pageSize}
                        total={total}
                        itemLabel="个"
                        pageSizeOptions={[20, 40, 80]}
                        onChange={(nextPage, nextPageSize) => {
                            setPage(nextPageSize !== pageSize ? 1 : nextPage);
                            setPageSize(nextPageSize);
                        }}
                    />
                </section>
            </WorkspacePage>

            <AppModal
                open={categoryEditorOpen}
                title={
                    <div className="skills-library-category-title">
                        <span className="skills-library-category-title-icon">
                            <FolderPlus className="size-4" aria-hidden="true" />
                        </span>
                        <span>
                            <small>技能库整理</small>
                            <strong>新建分类</strong>
                        </span>
                    </div>
                }
                className="library-modal skills-library-category-modal"
                width="min(480px, calc(100vw - 32px))"
                centered
                okText="创建分类"
                cancelText="取消"
                okButtonProps={{ disabled: !categoryName.trim() }}
                confirmLoading={categorySaving}
                onOk={() => void saveLibraryCategory()}
                onCancel={() => setCategoryEditorOpen(false)}
                destroyOnHidden
            >
                <div className="skills-library-category-editor">
                    <div className="skills-library-category-field">
                        <label htmlFor="skills-library-category-name">分类名称</label>
                        <Input
                            id="skills-library-category-name"
                            autoFocus
                            maxLength={64}
                            showCount
                            value={categoryName}
                            onChange={(event) => setCategoryName(event.target.value)}
                            onPressEnter={() => void saveLibraryCategory()}
                            placeholder="例如：角色设定、分镜、宣发"
                        />
                        <span className="skills-library-category-field-hint">最多 64 个字符；名称不能与当前可用分类重名。</span>
                    </div>
                    {isAdmin ? (
                        <div className="skills-library-category-scope">
                            <span className="skills-library-category-field-label">分类范围</span>
                            <div className="skills-library-category-scope-options" role="group" aria-label="分类范围">
                                <button type="button" className={`skills-library-category-scope-option${categoryScope === "personal" ? " is-active" : ""}`} aria-pressed={categoryScope === "personal"} onClick={() => setCategoryScope("personal")}>
                                    <span className="skills-library-category-scope-icon">
                                        <UserRound className="size-4" aria-hidden="true" />
                                    </span>
                                    <span className="skills-library-category-scope-copy">
                                        <strong>个人分类</strong>
                                        <small>仅你自己可见和使用</small>
                                    </span>
                                    {categoryScope === "personal" ? <Check className="skills-library-category-scope-check size-4" aria-hidden="true" /> : null}
                                </button>
                                <button type="button" className={`skills-library-category-scope-option${categoryScope === "platform" ? " is-active" : ""}`} aria-pressed={categoryScope === "platform"} onClick={() => setCategoryScope("platform")}>
                                    <span className="skills-library-category-scope-icon">
                                        <Globe2 className="size-4" aria-hidden="true" />
                                    </span>
                                    <span className="skills-library-category-scope-copy">
                                        <strong>平台分类</strong>
                                        <small>所有用户可见、可分配</small>
                                    </span>
                                    {categoryScope === "platform" ? <Check className="skills-library-category-scope-check size-4" aria-hidden="true" /> : null}
                                </button>
                            </div>
                        </div>
                    ) : null}
                    <div className={`skills-library-category-note${categoryScope === "platform" && isAdmin ? " is-platform" : ""}`}>
                        <Info className="size-4" aria-hidden="true" />
                        <p>
                            {categoryScope === "platform" && isAdmin
                                ? "平台分类对所有用户可见、可分配，并可用于各自的技能库和画布 Agent；不会替换技能广场分类。"
                                : "个人分类只影响你的技能库和画布 Agent。短剧影视、电商营销是技能广场的共享分类，可在“技能广场”的分类栏中筛选。"}
                        </p>
                    </div>
                </div>
            </AppModal>
            <SkillDetailModal
                skill={activeSkill}
                loading={detailLoading}
                mutating={Boolean(activeSkill && mutatingID === activeSkill.skillId)}
                categories={categories}
                onClose={closeSkill}
                onAdd={(skill) => void toggleAdded(skill)}
                onUnlock={(skill) => setUnlockTarget(skill)}
                onLike={(skill) => void toggleLiked(skill)}
                onEdit={(skill) => void openEditor(skill)}
                onOpenWorkbench={openWorkbench}
                onSync={(skill) => void synchronizeSkill(skill)}
            />
            <SkillUnlockModal
                skill={unlockTarget}
                onClose={() => setUnlockTarget(null)}
                onUnlocked={(result) => {
                    const unlockedSkill = { ...result.skill, isUnlocked: true };
                    patchSkill(unlockedSkill);
                    if (activeSkill?.skillId === unlockedSkill.skillId) {
                        void openSkill(unlockedSkill);
                    }
                    refreshCounts();
                    if (scope === "mine" || pricingFilter === "unlocked") reload();
                }}
            />
            <SkillRecommendationsModal
                open={recommendationsOpen}
                onClose={() => setRecommendationsOpen(false)}
                onRequestUnlock={(item) => {
                    setUnlockTarget({
                        ...(skills.find((candidate) => candidate.skillId === item.skillId) ??
                            ({
                                skillId: item.skillId,
                                skillName: item.skillName,
                                description: item.description,
                                tag: item.tag,
                                isAdded: item.isAdded,
                                isPaid: item.isPaid ?? true,
                                priceMicrocredits: item.priceMicrocredits ?? 0,
                                isUnlocked: item.isUnlocked ?? false,
                            } as Skill)),
                    });
                }}
                onInstalled={(installed) => {
                    if (installed.length) {
                        reload();
                        refreshCounts();
                    }
                }}
            />
            {isAdmin ? (
                <SkillEditorDrawer
                    open={editorOpen}
                    skill={editingSkill}
                    onClose={() => setEditorOpen(false)}
                    onSaved={(skill) => {
                        setEditorOpen(false);
                        setEditingSkill(null);
                        setActiveSkill(skill);
                        reload();
                    }}
                />
            ) : null}
        </>
    );
}

/** 名称按钮的点击区覆盖卡片，收藏、加入和管理操作独立接收点击。 */
function SkillCard({
    skill,
    categoryLabel,
    libraryCategories,
    canCategorize,
    canManage,
    isAdmin,
    loading,
    onOpen,
    onAdd,
    onUnlock,
    onLike,
    onEdit,
    onOpenWorkbench,
    onDelete,
    onSetLibraryCategory,
}: {
    skill: Skill;
    categoryLabel?: string;
    libraryCategories: SkillLibraryCategory[];
    canCategorize: boolean;
    canManage: boolean;
    isAdmin: boolean;
    loading: boolean;
    onOpen: () => void;
    onAdd: () => void;
    onUnlock: () => void;
    onLike: () => void;
    onEdit: () => void;
    onOpenWorkbench: () => void;
    onDelete: () => void;
    onSetLibraryCategory: (categoryId: string) => void;
}) {
    const currentLibraryCategory = libraryCategories.find((category) => category.id === skill.libraryCategoryId);
    const libraryCategoryLabel = currentLibraryCategory?.name || (skill.libraryCategoryId ? "已归类" : "未分类");
    const author = skill.effectiveUser.name || "未知用户";
    const workbenchLabel = skill.sourceType === "github" ? "在工作台查看" : "在工作台编辑";
    const likeLabel = `${skill.isLike ? "取消收藏" : "收藏"}，${skill.likeCount} 人已收藏`;
    const installState = resolveSkillInstallState(skill, isAdmin);
    const paid = isSkillPaid(skill);
    const priceText = formatCredits(skillPriceMicrocredits(skill), 2);
    const toggleMenuLabel = installState === "installed" ? "从我的技能移除" : installState === "paid_locked" ? `${priceText} 积分解锁` : installState === "paid_unlocked_uninstalled" ? "免费安装到我的技能" : "加入我的技能";
    const menuItems = [
        { key: "detail", label: "查看详情" },
        ...(canManage
            ? [{ key: "workbench", label: workbenchLabel }, { key: "edit", label: "编辑技能信息" }, { type: "divider" as const }, { key: "delete", label: "删除技能", danger: true }]
            : skill.isOwner
              ? []
              : [{ key: "toggle-added", label: toggleMenuLabel, disabled: loading }]),
    ];
    const [preview, setPreview] = useState(false);
    return (
        <article
            className="skill-card"
            onPointerEnter={(event) => {
                if (event.pointerType === "mouse") setPreview(true);
            }}
            onPointerLeave={() => setPreview(false)}
            onFocus={() => setPreview(true)}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setPreview(false);
            }}
        >
            <div className="skill-card-media">
                {skill.showcaseMedia.some((item) => item.type === "image" && item.showcaseUrl) ? <SkillShowcaseCover media={skill.showcaseMedia} variant="card" /> : <SkillShowcaseMedia skill={skill} preview={preview} />}
            </div>
            <div className="skill-card-status">
                {skill.isOwner ? (
                    <span className="skill-card-own">我的</span>
                ) : installState === "paid_locked" ? (
                    <button type="button" className="skill-card-add is-paid-locked" aria-label={`使用 ${priceText} 积分解锁 ${skill.skillName}`} disabled={loading} onClick={onUnlock}>
                        {loading ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Lock aria-hidden="true" />}
                        <span className="tabular-nums">{priceText} 积分解锁</span>
                    </button>
                ) : (
                    <button
                        type="button"
                        className={cn("skill-card-add", installState === "paid_unlocked_uninstalled" && "is-paid-unlocked")}
                        aria-pressed={skill.isAdded}
                        aria-label={skill.isAdded ? `从我的技能移除 ${skill.skillName}` : installState === "paid_unlocked_uninstalled" ? `免费安装已购技能 ${skill.skillName}` : `加入我的技能 ${skill.skillName}`}
                        disabled={loading}
                        onClick={onAdd}
                    >
                        {loading ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : skill.isAdded ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                        <span>{skill.isAdded ? "已加入" : installState === "paid_unlocked_uninstalled" ? "免费安装" : "加入"}</span>
                    </button>
                )}
            </div>
            <div className="skill-card-content">
                <h3 className="skill-card-title">
                    <button type="button" className="skill-card-open" title={skill.skillName} onClick={onOpen}>
                        <span>{skill.skillName}</span>
                    </button>
                </h3>
                <p className="skill-card-description">{skill.description || "暂无技能简介"}</p>
                <div className="skill-card-byline">
                    <span className="skill-card-author" title={`作者：${author}`}>
                        <Avatar size="small" src={skill.effectiveUser.avatarUrl || undefined} icon={<UserRound aria-hidden="true" />} />
                        <span>{author}</span>
                    </span>
                    {canCategorize ? (
                        <Dropdown
                            trigger={["click"]}
                            menu={{
                                selectable: true,
                                selectedKeys: [skill.libraryCategoryId || "__uncategorized__"],
                                items: [{ key: "__uncategorized__", label: "未分类" }, ...libraryCategories.map((category) => ({ key: category.id, label: category.name }))],
                                onClick: ({ key }) => onSetLibraryCategory(key === "__uncategorized__" ? "" : key),
                            }}
                        >
                            <button type="button" className="skill-card-category" aria-label={`设置技能分类，当前为${libraryCategoryLabel}`} disabled={loading}>
                                <span>{libraryCategoryLabel}</span>
                                <ChevronDown aria-hidden="true" />
                            </button>
                        </Dropdown>
                    ) : categoryLabel ? (
                        <span className="skill-card-category">{categoryLabel}</span>
                    ) : null}
                    {paid ? (
                        <span className="skill-card-price-tag" title={installState === "paid_locked" ? `精品技能 · ${priceText} 积分买断` : `已解锁精品技能（原价 ${priceText} 积分）`}>
                            <CreditStar aria-hidden="true" />
                            <span className="tabular-nums">{installState === "paid_locked" ? priceText : "已购"}</span>
                        </span>
                    ) : null}
                    {skill.isPrivate ? (
                        <Tooltip title="仅自己可见">
                            <span className="skill-card-private" role="img" aria-label="仅自己可见">
                                <Lock aria-hidden="true" />
                            </span>
                        </Tooltip>
                    ) : null}
                </div>
                <div className="skill-card-footer">
                    <Tooltip title={likeLabel}>
                        <button type="button" disabled={loading} className="skill-card-like" aria-pressed={skill.isLike} aria-label={likeLabel} onClick={onLike}>
                            <Heart aria-hidden="true" />
                            <span>{formatSkillCount(skill.likeCount)}</span>
                        </button>
                    </Tooltip>
                    <span className="skill-card-count" title={`${skill.addedCount} 人已加入技能库`}>
                        <Users aria-hidden="true" />
                        <span>{formatSkillCount(skill.addedCount)} 人加入</span>
                    </span>
                    <div className="skill-card-actions">
                        {canManage ? (
                            <Tooltip title={workbenchLabel}>
                                <button type="button" className="product-icon-button" aria-label={`${workbenchLabel}：${skill.skillName}`} onClick={onOpenWorkbench}>
                                    <Pencil />
                                </button>
                            </Tooltip>
                        ) : null}
                        <Dropdown
                            trigger={["click"]}
                            placement="bottomRight"
                            menu={{
                                items: menuItems,
                                onClick: ({ key }) => (key === "detail" ? onOpen() : key === "workbench" ? onOpenWorkbench() : key === "edit" ? onEdit() : key === "delete" ? onDelete() : installState === "paid_locked" ? onUnlock() : onAdd()),
                            }}
                        >
                            <button type="button" className="product-icon-button" aria-label={`${skill.skillName} 更多操作`}>
                                <MoreHorizontal />
                            </button>
                        </Dropdown>
                    </div>
                </div>
            </div>
        </article>
    );
}

function SkillsDiscovery({ skills, categories, onOpen }: { skills: Skill[]; categories: SkillCategory[]; onOpen: (skill: Skill) => void }) {
    const [selectedId, setSelectedId] = useState(() => (skills.find((skill) => skill.showcaseMedia.some((media) => media.type === "image" && media.showcaseUrl)) ?? skills[0]).skillId);
    const [preview, setPreview] = useState(false);
    const selected = skills.find((skill) => skill.skillId === selectedId) ?? skills[0];
    return (
        <section className="skills-discovery" aria-label="发现热门技能">
            <div className="skills-feature">
                <div className="skills-feature-copy">
                    <h2 className="skills-feature-title">{selected.skillName}</h2>
                    <p className="skills-feature-description">{selected.description}</p>
                    <div className="skills-feature-meta">
                        <span>{skillCategoryLabel(selected.tag, categories)}</span>
                        <span>{selected.effectiveUser.name}</span>
                        {isSkillPaid(selected) ? (
                            <span className="inline-flex items-center gap-1 font-medium tabular-nums text-[var(--user-studio-accent)]">
                                <CreditStar className="size-3.5" aria-hidden="true" />
                                {formatCredits(skillPriceMicrocredits(selected), 2)} 积分
                            </span>
                        ) : null}
                    </div>
                    <div className="skills-feature-actions">
                        <Button onClick={() => onOpen(selected)}>
                            查看技能
                            <ArrowUpRight className="size-4" aria-hidden="true" />
                        </Button>
                        <span>{formatSkillCount(selected.addedCount)} 人已加入</span>
                    </div>
                </div>
                <button
                    type="button"
                    className="skills-feature-cover"
                    aria-label={`查看技能：${selected.skillName}`}
                    onClick={() => onOpen(selected)}
                    onPointerEnter={(event) => {
                        if (event.pointerType === "mouse") setPreview(true);
                    }}
                    onPointerLeave={() => setPreview(false)}
                    onFocus={() => setPreview(true)}
                    onBlur={() => setPreview(false)}
                >
                    <SkillShowcaseMedia key={selected.skillId} skill={selected} eager preview={preview} />
                </button>
            </div>
            <div className="skills-popular">
                <header>
                    <h2>
                        <TrendingUp aria-hidden="true" />
                        热门技能
                    </h2>
                    <small>按加入人数</small>
                </header>
                <ol>
                    {skills.map((skill, index) => (
                        <li key={skill.skillId}>
                            <button type="button" className="skills-popular-item" aria-pressed={selected.skillId === skill.skillId} aria-label={`预览热门技能：${skill.skillName}`} onClick={() => setSelectedId(skill.skillId)}>
                                <span className="skills-popular-number" aria-hidden="true">
                                    {index + 1}
                                </span>
                                <span className="skills-popular-thumbnail">
                                    <SkillShowcaseMedia skill={skill} compact />
                                </span>
                                <span className="skills-popular-copy">
                                    <strong>{skill.skillName}</strong>
                                    <small>{skill.effectiveUser.name}</small>
                                </span>
                                <span className="skills-popular-count">{formatSkillCount(skill.addedCount)} 人</span>
                            </button>
                        </li>
                    ))}
                </ol>
            </div>
        </section>
    );
}

function SkillSkeleton() {
    return (
        <div className="skill-card-grid" aria-busy="true" aria-label="正在加载技能">
            {Array.from({ length: 8 }, (_, index) => (
                <div key={index} className="skill-card-skeleton">
                    <div className="skills-media" />
                    <div className="skill-card-skeleton-copy">
                        <span />
                        <span />
                        <span />
                    </div>
                </div>
            ))}
        </div>
    );
}
