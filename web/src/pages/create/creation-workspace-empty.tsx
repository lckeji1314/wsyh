// 创作页空态：常用技能快捷推荐与悬停封面预览。

import { ArrowUpRight, Boxes, Check, ChevronRight, Clapperboard, Megaphone, Palette, Puzzle, RefreshCw, ShoppingBag, Sparkles, type LucideIcon } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getSkill, type Skill, type SkillShowcaseMedia } from "@/services/api/skills";
import { getActiveUserScope } from "@/lib/user-scope";
import { useUserStore } from "@/stores/use-user-store";
import { Popover } from "antd";
import { useTranslation } from "react-i18next";

const SKILL_RECOMMENDATION_COUNT = 6;
const skillCategoryKeys: Record<string, string> = {
    drama: "library.skills.category.drama",
    ecommerce: "library.skills.category.ecommerce",
    creative: "library.skills.category.creative",
    social: "library.skills.category.social",
    others: "library.skills.category.others",
};

const skillCategoryIcons: Record<string, LucideIcon> = {
    drama: Clapperboard,
    ecommerce: ShoppingBag,
    creative: Palette,
    social: Megaphone,
    others: Puzzle,
};

const skillShowcaseCache = new Map<string, { scope: string; versionId: string; media: SkillShowcaseMedia[] }>();
const skillShowcaseInflight = new Map<string, Promise<SkillShowcaseMedia[]>>();

useUserStore.subscribe((state, previous) => {
    if (state.hydrated !== previous.hydrated || state.user?.id !== previous.user?.id) {
        skillShowcaseCache.clear();
        skillShowcaseInflight.clear();
    }
});

function loadSkillShowcaseMedia(skill: Skill): Promise<SkillShowcaseMedia[]> {
    if (skill.showcaseMedia?.length) return Promise.resolve(skill.showcaseMedia);
    const scope = getActiveUserScope();
    const key = `${scope}:${skill.skillId}:${skill.versionId}`;
    const cached = skillShowcaseCache.get(key);
    if (cached && cached.scope === scope) return Promise.resolve(cached.media);
    const existing = skillShowcaseInflight.get(key);
    if (existing) return existing;
    const request = getSkill(skill.skillId)
        .then(({ skill: detail }) => {
            const media = detail.showcaseMedia || [];
            if (getActiveUserScope() === scope) {
                skillShowcaseCache.set(key, { scope, versionId: skill.versionId, media });
            }
            return media;
        })
        .finally(() => {
            skillShowcaseInflight.delete(key);
        });
    skillShowcaseInflight.set(key, request);
    return request;
}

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
                        <button type="button" onClick={onOpenLibrary} disabled={disabled}>
                            <Sparkles aria-hidden="true" />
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
    const reducedMotion = useReducedMotion();
    const previewId = useId();
    const anchorRef = useRef<HTMLButtonElement>(null);
    const previewRef = useRef<HTMLElement>(null);
    const focusPreviewRef = useRef(false);
    const suppressNextFocusRef = useRef(false);
    const pointerFocusRef = useRef(false);
    const previewDismissedRef = useRef(false);
    const dismissRef = useRef(onOpenChange);
    dismissRef.current = onOpenChange;

    const scope = getActiveUserScope();
    const cacheKey = `${scope}:${skill.skillId}:${skill.versionId}`;
    const initialMedia = skill.showcaseMedia?.length ? skill.showcaseMedia : skillShowcaseCache.get(cacheKey)?.media;
    const [mediaState, setMediaState] = useState<{ key: string; status: "loading" | "ready"; media: SkillShowcaseMedia[] }>(() => (initialMedia ? { key: cacheKey, status: "ready", media: initialMedia } : { key: cacheKey, status: "loading", media: [] }));
    const [failedMediaUrl, setFailedMediaUrl] = useState("");

    const categoryKey = Object.hasOwn(skillCategoryKeys, skill.tag) ? skillCategoryKeys[skill.tag] : undefined;
    const CategoryIcon = skillCategoryIcons[skill.tag] || Boxes;

    const prefetchMedia = () => {
        if (disabled || skill.showcaseMedia?.length || skillShowcaseCache.has(cacheKey)) return;
        void loadSkillShowcaseMedia(skill).catch(() => undefined);
    };

    useEffect(() => {
        if (!open) return;
        if (skill.showcaseMedia?.length) {
            setMediaState({ key: cacheKey, status: "ready", media: skill.showcaseMedia });
            return;
        }
        const cached = skillShowcaseCache.get(cacheKey);
        if (cached && cached.scope === scope) {
            setMediaState({ key: cacheKey, status: "ready", media: cached.media });
            return;
        }
        let cancelled = false;
        setMediaState({ key: cacheKey, status: "loading", media: [] });
        loadSkillShowcaseMedia(skill)
            .then((media) => {
                if (!cancelled) setMediaState({ key: cacheKey, status: "ready", media });
            })
            .catch(() => {
                if (!cancelled) setMediaState({ key: cacheKey, status: "ready", media: [] });
            });
        return () => {
            cancelled = true;
        };
    }, [open, cacheKey, scope, skill]);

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

    const currentMedia = mediaState.key === cacheKey ? mediaState.media : initialMedia || [];
    const mediaLoading = mediaState.key === cacheKey ? mediaState.status === "loading" : !initialMedia;
    const activeMedia = currentMedia.find((item) => item.type === "video" && item.showcaseUrl && item.showcaseUrl !== failedMediaUrl) || currentMedia.find((item) => item.type === "image" && item.showcaseUrl && item.showcaseUrl !== failedMediaUrl);

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                if (disabled || (next && previewDismissedRef.current)) return;
                if (next || !previewRef.current?.contains(document.activeElement)) onOpenChange(next);
            }}
            trigger="hover"
            mouseEnterDelay={0.16}
            mouseLeaveDelay={0.15}
            placement="bottomLeft"
            arrow={false}
            destroyOnHidden
            classNames={{ root: "creation-skill-popover", container: "creation-skill-popover-surface", content: "creation-skill-popover-content" }}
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
                        <button
                            type="button"
                            className="creation-skill-preview-cover"
                            data-accent={skill.tag || "others"}
                            disabled={disabled}
                            aria-label={selected ? `${skill.skillName}，${t("create.empty.skills.selected")}` : t("create.empty.skills.use", { name: skill.skillName })}
                            onClick={useSkill}
                        >
                            {mediaLoading ? (
                                <span className="creation-skill-preview-skeleton" aria-hidden="true" />
                            ) : activeMedia?.type === "video" ? (
                                <SkillHoverVideo url={activeMedia.showcaseUrl} reducedMotion={Boolean(reducedMotion)} onError={() => setFailedMediaUrl(activeMedia.showcaseUrl)} />
                            ) : activeMedia?.type === "image" ? (
                                <img src={activeMedia.showcaseUrl} alt="" decoding="async" onError={() => setFailedMediaUrl(activeMedia.showcaseUrl)} />
                            ) : (
                                <span className="creation-skill-preview-fallback" aria-hidden="true">
                                    <CategoryIcon aria-hidden="true" />
                                    {categoryKey ? <small>{t(categoryKey)}</small> : null}
                                </span>
                            )}
                        </button>
                        <div className="creation-skill-preview-body">
                            <h3 id={`${previewId}-title`}>{skill.skillName}</h3>
                            <div className="creation-skill-preview-footer">
                                <p>{skill.description.trim() || t("create.empty.skills.descriptionMissing")}</p>
                                <button type="button" className="creation-skill-preview-more" onClick={onDetails} disabled={disabled}>
                                    <span>{t("create.empty.skills.intro")}</span>
                                    <ChevronRight aria-hidden="true" />
                                </button>
                            </div>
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
                    if (event.pointerType === "mouse") prefetchMedia();
                }}
                onPointerDown={() => {
                    pointerFocusRef.current = true;
                    previewDismissedRef.current = true;
                }}
                onFocus={() => {
                    prefetchMedia();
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

function SkillHoverVideo({ url, reducedMotion, onError }: { url: string; reducedMotion: boolean; onError: () => void }) {
    const videoRef = useRef<HTMLVideoElement>(null);
    useEffect(() => {
        const video = videoRef.current;
        if (!video || reducedMotion) return;
        void video.play().catch(() => undefined);
        return () => video.pause();
    }, [url, reducedMotion]);

    return (
        <video
            ref={videoRef}
            src={url}
            muted
            loop
            playsInline
            preload="metadata"
            aria-hidden="true"
            onLoadedMetadata={(event) => {
                const video = event.currentTarget;
                if (reducedMotion && Number.isFinite(video.duration) && video.duration > 0) {
                    video.currentTime = Math.min(0.15, video.duration / 2);
                }
            }}
            onError={onError}
        />
    );
}
