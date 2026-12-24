import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { Button, ColorPicker } from "antd";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { Eraser } from "lucide-react";
import { useEffect, useState } from "react";

import { BannerAnnouncementArtwork, BannerAnnouncementContent, bannerAnnouncementBarStyle } from "@/components/layout/banner-announcement-content";
import { bannerCountdownParts, bannerPaletteContrast, bannerStylePresetMeta, recommendedBannerTitleColors, resolveBannerPalette, resolveWeeklyBannerSchedule, type BannerPalette, type BannerStylePreset } from "@/lib/announcements/banner-notice";
import type { BannerAnnouncement } from "@/services/api/announcements";
import { BannerNoticeEmojiPopover } from "./banner-notice-emoji-picker";
import { Select } from "@/components/ui/base/select";
import {
    BANNER_TITLE_DEFAULT_FONT_SIZE,
    BANNER_TITLE_FONT_FAMILIES,
    BANNER_TITLE_FONT_SIZES,
    BANNER_TITLE_FONT_WEIGHTS,
    BANNER_TITLE_MAX_CHARS,
    bannerTitleCharCount,
    lowContrastBannerTitleColors,
    type BannerTitleRun,
} from "@/lib/announcements/banner-title";
import {
    applyBannerTitleStyle,
    bannerDocToRuns,
    bannerTitleRunsToDoc,
    bannerTitleSelectionStyle,
    clearBannerTitleStyle,
    createBannerTitleExtensions,
    type BannerTitleSelectionStyle,
    type BannerTitleStylePatch,
} from "@/lib/announcements/banner-title-rich-text";

const DEFAULT_OPTION = "default";

/** 一次性读出编辑器当前的分段与光标处样式，供受控渲染和回调共用。 */
function readEditorTitle(instance: Editor) {
    const runs = bannerDocToRuns(instance.getJSON());
    return { runs, selection: bannerTitleSelectionStyle(instance) };
}

/**
 * 通知标题编辑区：文字按选区设置字号 / 字重 / 字体 / 颜色。
 * 组件只把 title 分段当初始值，切换编辑对象时由调用方通过 key 重建实例。
 */
export function BannerTitleEditor({ value, stylePreset = "graphite", palette = null, onChange }: { value: BannerTitleRun[]; stylePreset?: BannerStylePreset; palette?: BannerPalette | null; onChange: (runs: BannerTitleRun[]) => void }) {
    const [selectionStyle, setSelectionStyle] = useState<BannerTitleSelectionStyle>({});
    const [charCount, setCharCount] = useState(() => bannerTitleCharCount(value));
    const recommendedColors = recommendedBannerTitleColors({ stylePreset, palette });
    const presetMeta = bannerStylePresetMeta(stylePreset);
    const presetLabel = presetMeta.label;
    const defaultFontSize = presetMeta.group === "holiday" ? 12 : BANNER_TITLE_DEFAULT_FONT_SIZE;

    const editor = useEditor({
        immediatelyRender: false,
        extensions: createBannerTitleExtensions("输入首页顶部展示的通知标题"),
        content: bannerTitleRunsToDoc(value),
        editorProps: {
            attributes: { class: "outline-none", "aria-label": "通知标题编辑区" },
            handleKeyDown: (_view, event) => {
                // 通知条标题是单行语义，Enter 不产生新段落。
                return event.key === "Enter";
            },
        },
        onUpdate: ({ editor: instance }) => {
            const { runs, selection } = readEditorTitle(instance);
            setSelectionStyle(selection);
            setCharCount(bannerTitleCharCount(runs));
            onChange(runs);
        },
    });

    const applyStyle = (patch: BannerTitleStylePatch) => {
        if (!editor) return;
        editor.view.focus();
        applyBannerTitleStyle(editor, patch);
        const { runs, selection } = readEditorTitle(editor);
        setSelectionStyle(selection);
        setCharCount(bannerTitleCharCount(runs));
        onChange(runs);
    };

    const tooLong = charCount > BANNER_TITLE_MAX_CHARS;

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
                <Select
                    size="small"
                    className="w-[104px]"
                    aria-label="标题字号"
                    value={selectionStyle.fontSize ?? DEFAULT_OPTION}
                    onChange={(next) => applyStyle({ fontSize: next === DEFAULT_OPTION ? null : Number(next) })}
                    options={[{ value: DEFAULT_OPTION, label: `默认（${defaultFontSize}px）` }, ...BANNER_TITLE_FONT_SIZES.map((size) => ({ value: size, label: `${size}px` }))]}
                />
                <Select
                    size="small"
                    className="w-[92px]"
                    aria-label="标题字重"
                    value={selectionStyle.fontWeight ?? DEFAULT_OPTION}
                    onChange={(next) => applyStyle({ fontWeight: next === DEFAULT_OPTION ? null : Number(next) })}
                    options={[{ value: DEFAULT_OPTION, label: "默认字重" }, ...BANNER_TITLE_FONT_WEIGHTS.map((item) => ({ value: item.value, label: `${item.label} ${item.value}` }))]}
                />
                <Select
                    size="small"
                    className="w-[92px]"
                    aria-label="标题字体"
                    value={selectionStyle.fontFamily ?? DEFAULT_OPTION}
                    onChange={(next) => applyStyle({ fontFamily: next === DEFAULT_OPTION ? null : (next as BannerTitleRun["fontFamily"]) })}
                    options={[{ value: DEFAULT_OPTION, label: "默认字体" }, ...BANNER_TITLE_FONT_FAMILIES.map((item) => ({ value: item.key, label: item.label }))]}
                />
                <ColorPicker
                    size="small"
                    aria-label="标题颜色"
                    value={selectionStyle.color || recommendedColors[0]?.color || "#FFFFFF"}
                    onChange={(color) => applyStyle({ color: color.toHexString().toUpperCase() })}
                    presets={[
                        ...(recommendedColors.length ? [{ label: `${presetLabel} · 推荐高对比配色`, colors: recommendedColors.map((item) => item.color) }] : []),
                        { label: "通知条通用色", colors: ["#FFFFFF", "#FFE58F", "#FFB37B", "#FF9AA2", "#B7EB8F", "#8FD3FF", "#D3ADF7", "#1F1F1F"] },
                    ]}
                />
                {/* 不能用 Tooltip 包住 EmojiPopover：Tooltip 会向 Popover 要 ref，嵌套弹层行为不可靠。 */}
                <BannerNoticeEmojiPopover
                    onPick={(emoji) => {
                        if (!editor) return;
                        // emoji 是普通文本：插进光标处，跟随当前选区的字号 / 颜色样式，可连续插入。
                        editor.chain().focus().insertContent(emoji).run();
                    }}
                />
                <Tooltip title="清除所选文字的样式">
                    <Button
                        size="small"
                        type="text"
                        icon={<Eraser className="size-3.5" />}
                        aria-label="清除样式"
                        onClick={() => {
                            if (!editor) return;
                            clearBannerTitleStyle(editor);
                            const { runs, selection } = readEditorTitle(editor);
                            setSelectionStyle(selection);
                            setCharCount(bannerTitleCharCount(runs));
                            onChange(runs);
                        }}
                    />
                </Tooltip>
                <span className={`ml-auto font-mono text-[var(--fs-label)] ${tooLong ? "text-[var(--admin-status-error)]" : "text-foreground/45"}`}>
                    {charCount}/{BANNER_TITLE_MAX_CHARS}
                </span>
            </div>

            {recommendedColors.length ? (
                <div className="admin-banner-title-recommended-colors" role="group" aria-label="根据当前模板推荐的标题配色">
                    <span className="admin-banner-title-recommended-label">推荐配色：</span>
                    {recommendedColors.map((item) => {
                        const active = selectionStyle.color?.toUpperCase() === item.color;
                        return (
                            <Tooltip key={item.color} title={`${item.label}（${item.color} · 对比度 ${item.contrast}:1）`}>
                                <button
                                    type="button"
                                    className={`admin-banner-title-color-chip${active ? " is-active" : ""}`}
                                    aria-label={`应用推荐颜色 ${item.label} ${item.color}`}
                                    aria-pressed={active}
                                    onMouseDown={(event) => event.preventDefault()}
                                    onClick={() => applyStyle({ color: item.color })}
                                >
                                    <span className="admin-banner-title-color-dot" style={{ backgroundColor: item.color }} aria-hidden="true" />
                                    <span>{item.label}</span>
                                </button>
                            </Tooltip>
                        );
                    })}
                </div>
            ) : null}

            <div className="admin-banner-title-editor" onClick={() => editor?.view.focus()}>
                <EditorContent editor={editor} />
            </div>

            <p className="text-[var(--fs-label)] text-foreground/45">选中文字后调整样式；未选中时设置后续输入的文字样式。「图标」可在光标处插入 emoji 素材，位置与个数不限。桌面默认字号 {defaultFontSize}px，字重随模板变化。</p>
        </div>
    );
}

/**
 * 前台与后台只共享一份内容与配色；预览不响应跳转，避免编辑未保存时离开。
 */
export function BannerNoticePreview({ banner }: { banner: Pick<BannerAnnouncement, "title" | "titleRuns" | "link" | "stylePreset" | "palette" | "labelText" | "ctaLabel" | "countdownMode" | "countdownAt" | "endsAt" | "schedule"> }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (banner.countdownMode === "none") return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [banner.countdownMode, banner.countdownAt, banner.endsAt, banner.schedule]);
    const palette = resolveBannerPalette(banner);
    const lowContrast = [...new Set([palette.background, palette.gradient].flatMap((background) => lowContrastBannerTitleColors(banner.titleRuns, background)))];
    const contrast = bannerPaletteContrast(palette);
    const parts = bannerCountdownParts(banner, now);
    const weeklyState = banner.countdownMode === "weekly" ? resolveWeeklyBannerSchedule(banner.schedule, now) : null;
    const ended = (banner.countdownMode === "end" && banner.countdownAt && Date.parse(banner.countdownAt) <= now) || (banner.countdownMode === "auto" && banner.endsAt && Date.parse(banner.endsAt) <= now);
    return (
        <div className="space-y-1.5">
            <div className="announcement-banner admin-banner-live-preview" data-preset={banner.stylePreset} data-group={bannerStylePresetMeta(banner.stylePreset).group} style={bannerAnnouncementBarStyle(banner)}>
                <BannerAnnouncementArtwork preset={banner.stylePreset} />
                <div className="banner-content">
                    <BannerAnnouncementContent banner={banner} now={now} />
                </div>
            </div>
            <p className={`admin-banner-contrast !mb-0${lowContrast.length || !contrast.valid ? " is-error" : ""}`}>
                {bannerStylePresetMeta(banner.stylePreset).label} · {lowContrast.length ? `标题颜色 ${lowContrast.join("、")} 在部分背景上对比度不足 4.5:1` : contrast.valid ? "标题对比度达标" : "请先调整基础配色对比度"}
                {banner.countdownMode === "weekly"
                    ? weeklyState?.visible
                        ? ` · 当前处于周期${weeklyState.mode === "end" ? "活动进行中（显示距结束）" : "活动前预热期（显示距开始）"}`
                        : " · 当前不在周期预热或活动时段内（到预热时刻自动展示）"
                    : banner.countdownMode === "auto" && parts
                      ? ` · 当前处于自动${parts.mode === "start" ? "预热阶段（到点自动切为距结束）" : "进行阶段（到点自动下架）"}`
                      : ""}
            </p>
            {ended ? <p className="admin-banner-contrast !mb-0">活动结束时间已过，保存后前台不会展示本条公告。</p> : null}
        </div>
    );
}
