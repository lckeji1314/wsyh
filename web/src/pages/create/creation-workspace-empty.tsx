// 创作页空态：横幅、技能推荐与精选作品。

import { useAppearanceStore } from "@/stores/use-appearance-store";
import type { CreationMode } from "./creation-assets";
import { ArrowUp, ArrowUpRight, Bookmark, Check, ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getSkill, type Skill } from "@/services/api/skills";
import { getActiveUserScope } from "@/lib/user-scope";
import { useDismissPopupOnAnchorMove } from "@/hooks/use-dismiss-popup-on-anchor-move";
import { curatedInspirations, inspirationSourceOf, inspirationSources } from "@/lib/inspirations/catalog";
import { modeLabels } from "./creation-types";
import { Button, Popover } from "antd";
import { useTranslation } from "react-i18next";
import { translate } from "@/i18n";
import { Tooltip } from "@/components/ui/base/tooltip";

export const creationEmptyBannerFrames = [
    {
        src: "/short-drama-styles/cyberpunk-neon.jpg",
        get caption() {
            return translate("create.empty.frameNeon");
        },
    },
    {
        src: "/short-drama-styles/suspense-noir.jpg",
        get caption() {
            return translate("create.empty.frameAlley");
        },
    },
    {
        src: "/short-drama-styles/retro-hong-kong.jpg",
        get caption() {
            return translate("create.empty.frameRooftop");
        },
    },
];

export function CreationEmptyBanner() {
    const { t } = useTranslation();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    return (
        <div className="creation-empty-art" aria-hidden="true">
            {creationEmptyBannerFrames.map((frame, index) => (
                <figure key={frame.caption} className={`creation-empty-art-frame ${index === 1 ? "is-main" : index === 0 ? "is-back" : "is-front"}`}>
                    <img src={frame.src} alt="" />
                    <span>{frame.caption}</span>
                </figure>
            ))}
            <span className="creation-empty-art-caption">
                <span>{brandName}</span>
                {t("create.empty.bannerTagline")}
            </span>
        </div>
    );
}

const SKILL_RECOMMENDATION_COUNT = 6;
const SKILL_CHIP_GAP = 8;
const skillTones = ["blue", "orange", "pink", "green", "cyan"] as const;
type SkillTone = (typeof skillTones)[number];
const skillCategories: Record<string, { labelKey: string; tone: SkillTone }> = {
    drama: { labelKey: "library.skills.category.drama", tone: "blue" },
    ecommerce: { labelKey: "library.skills.category.ecommerce", tone: "orange" },
    creative: { labelKey: "library.skills.category.creative", tone: "pink" },
    social: { labelKey: "library.skills.category.social", tone: "green" },
    others: { labelKey: "library.skills.category.others", tone: "cyan" },
};

function sampleSkillIds(ids: string[], previous: string[] = []) {
    const shuffled = [...ids];
    for (let index = shuffled.length - 1; index > 0; index--) {
        const other = Math.floor(Math.random() * (index + 1));
        [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
    }
    const shown = new Set(previous);
    return [...shuffled.filter((id) => !shown.has(id)), ...shuffled.filter((id) => shown.has(id))].slice(0, SKILL_RECOMMENDATION_COUNT);
}

type CreationEmptySuggestProps = {
    skills: Skill[];
    status: "idle" | "loading" | "ready" | "error";
    signedIn: boolean;
    selectedSkillIds: string[];
    disabled?: boolean;
    onUseSkill: (skill: Skill) => void;
    onOpenSkill: (skillId: string) => void;
    onOpenLibrary: () => void;
    onRetry: () => void;
};

export function CreationEmptySuggest({ skills, status, signedIn, selectedSkillIds, disabled = false, onUseSkill, onOpenSkill, onOpenLibrary, onRetry }: CreationEmptySuggestProps) {
    const { t } = useTranslation();
    const availableSkills = useMemo(() => {
        const unique = new Map<string, Skill>();
        for (const skill of skills) {
            if (skill.isAdded && skill.skillId.trim() && !unique.has(skill.skillId)) unique.set(skill.skillId, skill);
        }
        return unique;
    }, [skills]);
    const catalogKey = signedIn && status === "ready" ? JSON.stringify([...availableSkills.keys()].sort()) : "";
    const [recommendation, setRecommendation] = useState({ catalogKey: "", ids: [] as string[], revision: 0 });
    const [previewSkillId, setPreviewSkillId] = useState("");

    useEffect(() => {
        setRecommendation((current) => (current.catalogKey === catalogKey ? current : { catalogKey, ids: catalogKey ? sampleSkillIds(JSON.parse(catalogKey) as string[]) : [], revision: 0 }));
    }, [catalogKey]);

    const loading = signedIn && (status === "idle" || status === "loading" || (status === "ready" && recommendation.catalogKey !== catalogKey));
    const recommendedSkills = recommendation.ids.flatMap((id) => {
        const skill = availableSkills.get(id);
        return skill ? [skill] : [];
    });
    const selected = new Set(selectedSkillIds);
    const shuffle = () => {
        if (disabled || loading || !signedIn || status !== "ready") return;
        setPreviewSkillId("");
        setRecommendation((current) => ({ catalogKey, ids: sampleSkillIds([...availableSkills.keys()], current.ids), revision: current.revision + 1 }));
    };
    const [visibleSkillCount, setVisibleSkillCount] = useState<number | null>(null);
    const [moreOpen, setMoreOpen] = useState(false);
    const listRef = useRef<HTMLDivElement>(null);
    const chipWidthsRef = useRef(new Map<string, number>());
    const skillsRef = useRef<Skill[]>([]);
    skillsRef.current = recommendedSkills;
    const skillsKey = recommendedSkills.map((skill) => skill.skillId).join("|");
    // 换一批推荐时先完整渲染一帧量宽度，再把放不下的收进“更多技能”。
    useLayoutEffect(() => {
        setVisibleSkillCount(recommendedSkills.length);
        setMoreOpen(false);
    }, [skillsKey, recommendedSkills.length]);
    useLayoutEffect(() => {
        const list = listRef.current;
        if (!list) return;
        for (const element of list.querySelectorAll<HTMLElement>("[data-skill-chip]")) {
            const id = element.dataset.skillChip;
            if (id) chipWidthsRef.current.set(id, element.offsetWidth);
        }
        const measure = () => {
            const target = listRef.current;
            const skills = skillsRef.current;
            if (!target || !skills.length) return;
            const available = target.clientWidth;
            if (!available) return;
            const widthOf = (skill: Skill) => chipWidthsRef.current.get(skill.skillId) ?? 120;
            const fits = (count: number) => {
                let width = 0;
                for (let index = 0; index < count; index += 1) {
                    width += (index ? SKILL_CHIP_GAP : 0) + widthOf(skills[index]);
                }
                return width <= available;
            };
            let next = skills.length;
            while (next > 0 && !fits(next)) next -= 1;
            setVisibleSkillCount((current) => (current === next ? current : next));
        };
        measure();
        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(measure);
        observer.observe(list);
        return () => observer.disconnect();
    }, [skillsKey, visibleSkillCount]);
    const shownSkills = recommendedSkills.slice(0, visibleSkillCount ?? recommendedSkills.length);
    const hiddenSkills = recommendedSkills.slice(shownSkills.length);
    const chipProps = (skill: Skill) => {
        const tag = skill.tag.trim();
        const category = Object.hasOwn(skillCategories, tag) ? skillCategories[tag] : undefined;
        const tone = category?.tone ?? skillTones[Array.from(tag || skill.skillId).reduce((hash, character) => (hash * 31 + character.charCodeAt(0)) >>> 0, 0) % skillTones.length];
        return {
            skill,
            categoryLabel: category ? t(category.labelKey) : tag,
            tone,
            selected: selected.has(skill.skillId),
            disabled,
            open: previewSkillId === skill.skillId,
            setOpen: (next: boolean) => setPreviewSkillId((current) => (next ? skill.skillId : current === skill.skillId ? "" : current)),
        };
    };
    const renderSkillChip = (skill: Skill, closeMore = false) => (
        <CreationSkillChip
            key={`${getActiveUserScope()}:${skill.skillId}`}
            {...chipProps(skill)}
            onUse={(next) => {
                onUseSkill(next);
                if (closeMore) setMoreOpen(false);
            }}
            onOpen={onOpenSkill}
        />
    );

    return (
        <section className="creation-skill-recommendations" aria-labelledby="creation-skills-title" aria-busy={loading}>
            <h2 id="creation-skills-title" className="sr-only">
                {t("create.empty.skills.title")}
            </h2>
            {!signedIn ? null : loading ? (
                <div className="creation-skill-state" role="status">
                    {t("create.empty.skills.loading")}
                </div>
            ) : status === "error" ? (
                <div className="creation-skill-state">
                    <span role="alert">{t("create.empty.skills.error")}</span>
                    <button type="button" onClick={onRetry} disabled={disabled}>
                        {t("create.empty.skills.retry")}
                    </button>
                </div>
            ) : !recommendedSkills.length ? (
                <div className="creation-skill-state">{t("create.empty.skills.empty")}</div>
            ) : (
                <div className="creation-skill-list" ref={listRef}>
                    {shownSkills.map((skill) => renderSkillChip(skill))}
                </div>
            )}
            <div className="creation-skill-actions">
                {signedIn && status === "ready" && availableSkills.size > SKILL_RECOMMENDATION_COUNT ? (
                    <Tooltip title={t("create.empty.skills.shuffle")}>
                        <button type="button" className="creation-skill-shuffle" data-icon-only aria-label={t("create.empty.skills.shuffle")} onClick={shuffle} disabled={disabled || loading}>
                            <RefreshCw aria-hidden="true" />
                        </button>
                    </Tooltip>
                ) : null}
                {hiddenSkills.length ? (
                    <Popover
                        open={moreOpen}
                        onOpenChange={setMoreOpen}
                        trigger="click"
                        placement="bottomRight"
                        arrow={false}
                        destroyOnHidden
                        classNames={{ root: "creation-skill-more-popover", container: "creation-skill-more-popover-surface", content: "creation-skill-more-popover-content" }}
                        content={
                            <div className="creation-skill-more-list" role="group" aria-label={t("create.empty.skills.library")}>
                                {hiddenSkills.map((skill) => renderSkillChip(skill, true))}
                                <button
                                    type="button"
                                    className="creation-skill-more-library"
                                    onClick={() => {
                                        setMoreOpen(false);
                                        onOpenLibrary();
                                    }}
                                >
                                    浏览全部技能
                                    <ChevronRight aria-hidden="true" />
                                </button>
                            </div>
                        }
                    >
                        <button type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={moreOpen}>
                            {t("create.empty.skills.library")}
                            <ChevronDown aria-hidden="true" />
                        </button>
                    </Popover>
                ) : (
                    <button type="button" onClick={onOpenLibrary} disabled={disabled}>
                        {t("create.empty.skills.library")}
                        <ChevronRight aria-hidden="true" />
                    </button>
                )}
            </div>
            <div className="sr-only" aria-live="polite" aria-atomic="true">
                {recommendation.revision > 0 ? <span key={recommendation.revision}>{t("create.empty.skills.refreshed")}</span> : null}
            </div>
        </section>
    );
}

function CreationSkillChip({
    skill,
    categoryLabel,
    tone,
    selected,
    disabled,
    open,
    setOpen,
    onUse,
    onOpen,
}: {
    skill: Skill;
    categoryLabel: string;
    tone: SkillTone;
    selected: boolean;
    disabled: boolean;
    open: boolean;
    setOpen: (open: boolean) => void;
    onUse: (skill: Skill) => void;
    onOpen: (skillId: string) => void;
}) {
    const { t } = useTranslation();
    const [failedMedia, setFailedMedia] = useState("");
    const anchorRef = useRef<HTMLButtonElement>(null);
    const previewRef = useRef<HTMLElement>(null);
    const restoringFocusRef = useRef(false);
    const previewDismissedRef = useRef(false);
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const previewId = useId();
    const detail = useQuery({ queryKey: ["creation-skill-preview", getActiveUserScope(), skill.skillId, skill.versionId], queryFn: () => getSkill(skill.skillId), enabled: open && !disabled, staleTime: 60_000, retry: false });
    const previewSkill = detail.data?.skill ?? skill;
    const media = previewSkill.showcaseMedia?.find((item) => (item.type === "image" || item.type === "video") && item.showcaseUrl.trim());
    const description = previewSkill.description.trim() || t("create.empty.skills.descriptionMissing");
    const restoreTriggerFocus = () => {
        restoringFocusRef.current = true;
        anchorRef.current?.focus({ preventScroll: true });
        restoringFocusRef.current = false;
    };
    const changeOpen = (next: boolean) => {
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        if (next) {
            if (!disabled && !restoringFocusRef.current && !previewDismissedRef.current) setOpen(true);
            return;
        }
        // AntD 的 trigger blur 先于焦点进入 portal；保留浮层内部的键盘操作。
        closeTimerRef.current = setTimeout(() => {
            const focused = document.activeElement;
            if (focused !== anchorRef.current && !previewRef.current?.contains(focused)) setOpen(false);
        }, 0);
    };
    useDismissPopupOnAnchorMove(open, anchorRef, () => setOpen(false));
    useEffect(
        () => () => {
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        },
        [],
    );
    useEffect(() => {
        if (disabled) setOpen(false);
    }, [disabled]);
    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            if (previewRef.current?.contains(document.activeElement)) restoreTriggerFocus();
            setOpen(false);
        };
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !anchorRef.current?.contains(event.target) && !previewRef.current?.contains(event.target)) setOpen(false);
        };
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown);
        return () => {
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("pointerdown", onPointerDown);
        };
    }, [open]);
    const openDetail = () => {
        setOpen(false);
        onOpen(skill.skillId);
    };
    return (
        <Popover
            open={open}
            onOpenChange={changeOpen}
            trigger={["hover", "focus"]}
            placement="bottomLeft"
            mouseEnterDelay={0.15}
            mouseLeaveDelay={0.15}
            arrow={false}
            destroyOnHidden
            fresh
            classNames={{ root: "creation-skill-popover", container: "creation-skill-popover-surface", content: "creation-skill-popover-content" }}
            content={
                open ? (
                    <article
                        ref={previewRef}
                        id={previewId}
                        className="creation-skill-preview"
                        data-tone={tone}
                        role="dialog"
                        aria-labelledby={`${previewId}-title`}
                        onBlur={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== anchorRef.current) setOpen(false);
                        }}
                        onKeyDown={(event) => {
                            if (event.key !== "Tab") return;
                            const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), video[controls]")];
                            if (event.shiftKey && event.target === controls[0]) {
                                event.preventDefault();
                                restoreTriggerFocus();
                            } else if (!event.shiftKey && event.target === controls.at(-1)) {
                                restoreTriggerFocus();
                                setOpen(false);
                            }
                        }}
                    >
                        {media && failedMedia !== media.showcaseUrl ? (
                            <div className="creation-skill-preview-media">
                                {media.type === "video" ? (
                                    <video key={media.showcaseUrl} src={media.showcaseUrl} controls muted playsInline preload="metadata" aria-label={previewSkill.skillName} onError={() => setFailedMedia(media.showcaseUrl)} />
                                ) : (
                                    <img key={media.showcaseUrl} src={media.showcaseUrl} alt={previewSkill.skillName} loading="lazy" onError={() => setFailedMedia(media.showcaseUrl)} />
                                )}
                            </div>
                        ) : null}
                        <div className="creation-skill-preview-body">
                            <h3 id={`${previewId}-title`}>{previewSkill.skillName}</h3>
                            {categoryLabel ? <span className="creation-skill-preview-tag">{categoryLabel}</span> : null}
                            <button type="button" className="creation-skill-preview-description" onClick={openDetail}>
                                {description}
                            </button>
                            {detail.isPending ? (
                                <div className="creation-skill-preview-state" role="status">
                                    {t("create.empty.skills.previewLoading")}
                                </div>
                            ) : detail.isError ? (
                                <div className="creation-skill-preview-state" role="status">
                                    <span>{t("create.empty.skills.previewError")}</span>
                                    <button type="button" onClick={() => void detail.refetch()} disabled={detail.isFetching}>
                                        {t("create.empty.skills.retry")}
                                    </button>
                                </div>
                            ) : media && failedMedia === media.showcaseUrl ? (
                                <div className="creation-skill-preview-state" role="status">
                                    {t("create.empty.skills.previewUnavailable")}
                                </div>
                            ) : null}
                        </div>
                        <div className="creation-skill-preview-actions">
                            <button type="button" onClick={openDetail}>
                                {t("create.empty.skills.details")}
                                <ArrowUpRight aria-hidden="true" />
                            </button>
                        </div>
                    </article>
                ) : (
                    <span aria-hidden="true" />
                )
            }
        >
            <button
                ref={anchorRef}
                type="button"
                className="creation-skill-chip"
                data-skill-chip={skill.skillId}
                data-tone={tone}
                data-selected={selected}
                disabled={disabled}
                aria-label={`${t("create.empty.skills.use", { name: skill.skillName })}${categoryLabel ? `，${categoryLabel}` : ""}`}
                aria-pressed={selected}
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-controls={open ? previewId : undefined}
                onMouseEnter={() => {
                    previewDismissedRef.current = false;
                }}
                onFocus={() => {
                    previewDismissedRef.current = false;
                    if (!disabled && !restoringFocusRef.current) setOpen(true);
                }}
                onClick={() => {
                    previewDismissedRef.current = true;
                    setOpen(false);
                    if (!disabled && !selected) onUse(skill);
                }}
                onKeyDown={(event) => {
                    if (event.key === "ArrowDown" || (open && event.key === "Tab" && !event.shiftKey)) {
                        event.preventDefault();
                        previewDismissedRef.current = false;
                        setOpen(true);
                        requestAnimationFrame(() => previewRef.current?.querySelector<HTMLElement>("button:not(:disabled), video[controls]")?.focus());
                    }
                }}
            >
                <strong className="creation-skill-name">{skill.skillName}</strong>
                {selected ? <Check className="creation-skill-selected" aria-hidden="true" /> : null}
            </button>
        </Popover>
    );
}

export function CreationFeaturedWorks({ onStartPrompt }: { onStartPrompt: (mode: CreationMode, prompt: string) => void }) {
    const { t } = useTranslation();
    const [filter, setFilter] = useState<"all" | CreationMode>("all");
    const [limit, setLimit] = useState(12);
    const filtered = curatedInspirations.filter((item) => filter === "all" || item.mode === filter);
    // 只列出真正用到的外部来源；原创条目不写来源声明。
    const declaredSources = Array.from(new Set(curatedInspirations.map((item) => item.sourceId ?? "original")))
        .map((id) => inspirationSources[id])
        .filter((source) => source.notice);
    return (
        <section className="creation-featured-works" aria-labelledby="creation-featured-title">
            <div className="creation-featured-heading">
                <div>
                    <h2 id="creation-featured-title">{t("create.empty.featuredTitle")}</h2>
                </div>
                <p>{t("create.empty.featuredSummary", { count: curatedInspirations.length })}</p>
            </div>
            <div className="creation-inspiration-filters" role="group" aria-label={t("create.empty.filterLabel")}>
                {(["all", "video", "image", "text"] as const).map((value) => (
                    <button
                        key={value}
                        type="button"
                        aria-pressed={filter === value}
                        onClick={() => {
                            setFilter(value);
                            setLimit(12);
                        }}
                    >
                        {value === "all" ? t("create.empty.allInspirations") : modeLabels[value]}
                        <span>{curatedInspirations.filter((item) => value === "all" || item.mode === value).length}</span>
                    </button>
                ))}
            </div>
            <div className="creation-featured-layout">
                {filtered.slice(0, limit).map((item, index) => (
                    <button key={item.title} type="button" className={`product-collection-card creation-featured-card ${index === 0 ? "is-featured-hero" : ""}`} onClick={() => onStartPrompt(item.mode, item.prompt)}>
                        <span className="creation-featured-media">
                            <img src={item.image} alt="" loading="lazy" />
                            <span className="creation-inspiration-overlay">
                                <ArrowUp />
                                {t("create.inspiration.useIdea")}
                            </span>
                        </span>
                        <span className="creation-featured-copy">
                            <strong>{item.title}</strong>
                            <span>{item.description}</span>
                            <em>
                                <Bookmark />
                                {inspirationSourceOf(item).label} · {modeLabels[item.mode]}
                            </em>
                        </span>
                    </button>
                ))}
            </div>
            <footer className="creation-inspiration-footer">
                {limit < filtered.length ? (
                    <Button onClick={() => setLimit((count) => count + 12)}>
                        {t("create.empty.showMore")}
                        <ChevronDown />
                    </Button>
                ) : (
                    <span>{t("create.empty.allShown", { count: filtered.length })}</span>
                )}
                <details>
                    <summary>{t("create.empty.sourcesSummary")}</summary>
                    {declaredSources.map((source) => (
                        <div key={source.name ?? source.label}>
                            <p>{source.notice}</p>
                            {source.repository ? (
                                <a href={source.repository} target="_blank" rel="noreferrer">
                                    {source.name} · {source.license}
                                </a>
                            ) : null}
                        </div>
                    ))}
                </details>
            </footer>
        </section>
    );
}
