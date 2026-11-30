// 创作页空态：横幅、已安装技能与精选作品。

import { useAppearanceStore } from "@/stores/use-appearance-store";
import type { CreationMode } from "./creation-assets";
import { ArrowUp, ArrowUpRight, Bookmark, Check, ChevronDown, ChevronRight, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Skill } from "@/services/api/skills";
import { curatedInspirations, inspirationSourceOf, inspirationSources } from "@/lib/inspirations/catalog";
import { modeLabels } from "./creation-types";
import { Button, Popover } from "antd";
import { useTranslation } from "react-i18next";
import { translate } from "@/i18n";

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
const skillCategoryKeys: Record<string, string> = {
    drama: "library.skills.category.drama",
    ecommerce: "library.skills.category.ecommerce",
    creative: "library.skills.category.creative",
    social: "library.skills.category.social",
    others: "library.skills.category.others",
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
    selectedSkillIds: string[];
    disabled?: boolean;
    onUseSkill: (skill: Skill) => void;
    onOpenSkill: (skillId: string) => void;
    onOpenLibrary: () => void;
    onRetry: () => void;
};

export function CreationEmptySuggest({ skills, status, selectedSkillIds, disabled = false, onUseSkill, onOpenSkill, onOpenLibrary, onRetry }: CreationEmptySuggestProps) {
    const { t } = useTranslation();
    const availableSkills = useMemo(() => {
        const unique = new Map<string, Skill>();
        for (const skill of skills) {
            if (skill.isAdded && skill.skillId.trim() && !unique.has(skill.skillId)) unique.set(skill.skillId, skill);
        }
        return unique;
    }, [skills]);
    const catalogKey = useMemo(() => JSON.stringify([...availableSkills.keys()].sort()), [availableSkills]);
    const [recommendation, setRecommendation] = useState({ catalogKey: "", ids: [] as string[], revision: 0 });
    const [previewSkillId, setPreviewSkillId] = useState("");

    useEffect(() => {
        if (status !== "ready" || recommendation.catalogKey === catalogKey) return;
        setRecommendation({ catalogKey, ids: sampleSkillIds(JSON.parse(catalogKey) as string[]), revision: 0 });
        setPreviewSkillId("");
    }, [catalogKey, recommendation.catalogKey, status]);

    useEffect(() => {
        if (disabled || status !== "ready") setPreviewSkillId("");
    }, [disabled, status]);

    const loading = status === "idle" || status === "loading" || (status === "ready" && recommendation.catalogKey !== catalogKey);
    const recommended = recommendation.ids.flatMap((id) => {
        const skill = availableSkills.get(id);
        return skill ? [skill] : [];
    });
    const selected = new Set(selectedSkillIds);
    const useSkill = (skill: Skill) => {
        setPreviewSkillId("");
        if (!disabled) onUseSkill(skill);
    };
    const shuffle = () => {
        if (disabled || loading || status !== "ready") return;
        setPreviewSkillId("");
        setRecommendation({ catalogKey, ids: sampleSkillIds([...availableSkills.keys()], recommendation.ids), revision: recommendation.revision + 1 });
    };

    return (
        <section className="creation-skill-recommendations" aria-label={t("create.empty.skills.title")} aria-busy={loading}>
            <div className="creation-skill-content">
                {loading ? (
                    <div className="creation-skill-loading" role="status" aria-label={t("create.empty.skills.loading")}>
                        {Array.from({ length: 4 }, (_, index) => (
                            <span className="creation-skill-skeleton" key={index} aria-hidden="true" />
                        ))}
                    </div>
                ) : status === "error" ? (
                    <div className="creation-skill-state">
                        <button type="button" onClick={onRetry} disabled={disabled}>
                            {t("create.empty.skills.retry")}
                        </button>
                    </div>
                ) : !recommended.length ? (
                    <div className="creation-skill-state">
                        <span>{t("create.empty.skills.empty")}</span>
                        <button type="button" onClick={onOpenLibrary} disabled={disabled}>
                            {t("create.empty.skills.add")}
                            <ArrowUpRight aria-hidden="true" />
                        </button>
                    </div>
                ) : (
                    <div className="creation-skill-list">
                        {recommended.map((skill) => (
                            <CreationSkillChip
                                key={skill.skillId}
                                skill={skill}
                                selected={selected.has(skill.skillId)}
                                disabled={disabled}
                                open={!disabled && previewSkillId === skill.skillId}
                                onOpenChange={(open) => setPreviewSkillId((current) => (open ? skill.skillId : current === skill.skillId ? "" : current))}
                                onUse={() => useSkill(skill)}
                                onDetails={() => {
                                    setPreviewSkillId("");
                                    onOpenSkill(skill.skillId);
                                }}
                            />
                        ))}
                    </div>
                )}
            </div>
            <div className="creation-skill-actions">
                {status === "ready" && availableSkills.size > SKILL_RECOMMENDATION_COUNT ? (
                    <button type="button" onClick={shuffle} disabled={disabled || loading}>
                        <RefreshCw aria-hidden="true" />
                        {t("create.empty.skills.shuffle")}
                    </button>
                ) : null}
                <button type="button" onClick={onOpenLibrary} disabled={disabled}>
                    {t("create.empty.skills.library")}
                    <ChevronRight aria-hidden="true" />
                </button>
            </div>
            <span className="sr-only" aria-live="polite" aria-atomic="true">
                {recommendation.revision > 0 ? <span key={recommendation.revision}>{t("create.empty.skills.refreshed")}</span> : null}
            </span>
        </section>
    );
}

function CreationSkillChip({ skill, selected, disabled, open, onOpenChange, onUse, onDetails }: { skill: Skill; selected: boolean; disabled: boolean; open: boolean; onOpenChange: (open: boolean) => void; onUse: () => void; onDetails: () => void }) {
    const { t } = useTranslation();
    const previewId = useId();
    const anchorRef = useRef<HTMLButtonElement>(null);
    const previewRef = useRef<HTMLElement>(null);
    const focusPreviewRef = useRef(false);
    const suppressNextFocusRef = useRef(false);
    const pointerFocusRef = useRef(false);
    const previewDismissedRef = useRef(false);
    const dismissRef = useRef(onOpenChange);
    dismissRef.current = onOpenChange;
    const categoryKey = Object.hasOwn(skillCategoryKeys, skill.tag) ? skillCategoryKeys[skill.tag] : undefined;
    const useSkill = () => {
        previewDismissedRef.current = true;
        focusPreviewRef.current = false;
        onUse();
    };

    useEffect(() => {
        if (!open) return;
        if (focusPreviewRef.current) {
            focusPreviewRef.current = false;
            previewRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
        }
        const dismiss = () => {
            previewDismissedRef.current = true;
            dismissRef.current(false);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            if (document.activeElement === anchorRef.current || previewRef.current?.contains(document.activeElement)) event.preventDefault();
            if (previewRef.current?.contains(document.activeElement)) {
                suppressNextFocusRef.current = true;
                anchorRef.current?.focus({ preventScroll: true });
            }
            dismiss();
        };
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !previewRef.current?.contains(event.target) && !anchorRef.current?.contains(event.target)) dismiss();
        };
        const onScroll = (event: Event) => {
            if (!(event.target instanceof Node) || !previewRef.current?.contains(event.target)) dismiss();
        };
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("scroll", onScroll, true);
        window.addEventListener("resize", dismiss);
        return () => {
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("pointerdown", onPointerDown);
            document.removeEventListener("scroll", onScroll, true);
            window.removeEventListener("resize", dismiss);
        };
    }, [open]);

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                if (disabled || (next && previewDismissedRef.current)) return;
                if (next || !previewRef.current?.contains(document.activeElement)) onOpenChange(next);
            }}
            trigger="hover"
            mouseEnterDelay={0.2}
            mouseLeaveDelay={0.15}
            placement="bottomLeft"
            arrow={false}
            destroyOnHidden
            classNames={{ root: "creation-skill-popover", container: "creation-skill-popover-surface" }}
            content={
                open ? (
                    <article
                        className="creation-skill-preview"
                        ref={previewRef}
                        id={previewId}
                        role="dialog"
                        aria-labelledby={`${previewId}-title`}
                        onBlur={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== anchorRef.current) onOpenChange(false);
                        }}
                    >
                        <h3 id={`${previewId}-title`}>{skill.skillName}</h3>
                        {skill.tag ? <span className="creation-skill-preview-tag">{categoryKey ? t(categoryKey) : skill.tag}</span> : null}
                        <p>{skill.description.trim() || t("create.empty.skills.descriptionMissing")}</p>
                        <div className="creation-skill-preview-actions">
                            <button type="button" onClick={useSkill} disabled={disabled || selected}>
                                {selected ? t("create.empty.skills.selected") : t("create.empty.skills.useAction")}
                            </button>
                            <button type="button" onClick={onDetails} disabled={disabled}>
                                {t("create.empty.skills.details")}
                                <ArrowUpRight aria-hidden="true" />
                            </button>
                        </div>
                    </article>
                ) : null
            }
        >
            <button
                ref={anchorRef}
                type="button"
                className="creation-skill-chip creation-skill-use"
                data-selected={selected}
                data-disabled={disabled || undefined}
                disabled={disabled}
                aria-pressed={selected}
                aria-label={`${t("create.empty.skills.use", { name: skill.skillName })}${selected ? `，${t("create.empty.skills.selected")}` : ""}`}
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-controls={open ? previewId : undefined}
                onPointerEnter={(event) => {
                    previewDismissedRef.current = event.pointerType !== "mouse";
                }}
                onPointerDown={() => {
                    pointerFocusRef.current = true;
                    previewDismissedRef.current = true;
                }}
                onFocus={() => {
                    if (suppressNextFocusRef.current || pointerFocusRef.current) {
                        suppressNextFocusRef.current = false;
                        pointerFocusRef.current = false;
                        return;
                    }
                    previewDismissedRef.current = false;
                    if (!disabled) onOpenChange(true);
                }}
                onBlur={(event) => {
                    pointerFocusRef.current = false;
                    if (!previewRef.current?.contains(event.relatedTarget)) onOpenChange(false);
                }}
                onClick={useSkill}
                onKeyDown={(event) => {
                    if (event.key !== "ArrowDown") return;
                    event.preventDefault();
                    previewDismissedRef.current = false;
                    if (open) previewRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
                    else {
                        focusPreviewRef.current = true;
                        onOpenChange(true);
                    }
                }}
            >
                {selected ? <Check aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
                <span>{skill.skillName}</span>
            </button>
        </Popover>
    );
}

export function CreationFeaturedWorks({ onStartPrompt }: { onStartPrompt: (mode: CreationMode, prompt: string) => void }) {
    const { t } = useTranslation();
    const [filter, setFilter] = useState<"all" | CreationMode>("all");
    const [limit, setLimit] = useState(12);
    const filtered = curatedInspirations.filter((item): item is (typeof curatedInspirations)[number] & { mode: CreationMode } => item.mode !== "canvas" && (filter === "all" || item.mode === filter));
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
