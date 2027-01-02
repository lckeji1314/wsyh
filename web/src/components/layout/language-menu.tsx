import { Dropdown } from "antd";
import { useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronRight, Languages } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useMediaQuery } from "@/hooks/use-media-query";
import { switchLocale } from "@/i18n";
import { SUPPORTED_LOCALES, type AppLocale } from "@/i18n/locales";
import { cn } from "@/lib/utils";
import { useLocaleStore } from "@/stores/use-locale-store";

import "./language-menu.css";

/**
 * 顶栏和访客侧栏使用图标，账户菜单内显示当前语言。
 * 选项显示各语言自称 + 英文名，切换后整页刷新（见 switchLocale）。
 */
export function LanguageMenu({ variant = "topbar" }: { variant?: "topbar" | "auth" | "account" | "sidebar" }) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const locale = useLocaleStore((state) => state.locale);
    const narrow = useMediaQuery("(max-width: 479px)");
    const cascade = variant === "account" && !narrow;
    const current = SUPPORTED_LOCALES.find((item) => item.code === locale) ?? SUPPORTED_LOCALES[0];
    // 语言菜单在账户弹层或移动抽屉内时，Escape 只关闭正在操作的一层。
    const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
    };
    return (
        <Dropdown
            trigger={["click"]}
            open={open}
            onOpenChange={setOpen}
            autoFocus
            placement={cascade ? "rightBottom" : variant === "sidebar" ? "topLeft" : "bottomRight"}
            align={cascade ? { offset: [12, 0], overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } } : undefined}
            rootClassName="language-menu-dropdown"
            menu={{
                selectedKeys: [locale],
                onKeyDown: closeOnEscape,
                items: SUPPORTED_LOCALES.map((item) => ({
                    key: item.code,
                    label: (
                        <span className="language-menu-option" lang={item.code}>
                            <span className="language-menu-option-copy">
                                <strong>{item.label}</strong>
                                <small>{item.english}</small>
                            </span>
                            {item.code === locale ? <Check aria-hidden className="language-menu-option-check" /> : null}
                        </span>
                    ),
                })),
                onClick: ({ key }) => {
                    if (key === locale) trigger.current?.focus({ preventScroll: true });
                    switchLocale(key as AppLocale);
                },
            }}
        >
            <button
                ref={trigger}
                type="button"
                className={cn(
                    "language-menu-trigger",
                    variant === "topbar" && "app-workspace-topbar-icon-button",
                    variant === "auth" && "auth-scene-return language-menu-auth-trigger",
                    variant === "sidebar" && "app-workspace-sidebar-language",
                    variant === "account" && "workspace-account-menu-row language-menu-account-trigger",
                )}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-label={variant === "account" ? `${t("language.label")} · ${current.label}` : t("language.selectLabel")}
                title={t("language.selectLabel")}
                onKeyDown={(event) => {
                    if ((event.key === "ArrowDown" || (cascade && event.key === "ArrowRight")) && !open) {
                        event.preventDefault();
                        setOpen(true);
                    } else closeOnEscape(event);
                }}
            >
                <Languages aria-hidden />
                {variant === "account" && (
                    <>
                        <span className="workspace-account-menu-label">{t("language.label")}</span>
                        <span className="language-menu-current" lang={locale}>
                            {current.label}
                        </span>
                        {cascade ? <ChevronRight aria-hidden className="language-menu-chevron" /> : <ChevronDown aria-hidden className="language-menu-chevron" />}
                    </>
                )}
                {variant === "auth" ? (
                    <>
                        <span>{current.short}</span>
                        <ChevronDown aria-hidden className="language-menu-chevron" />
                    </>
                ) : null}
            </button>
        </Dropdown>
    );
}

/** 设置页使用的语言卡片组：一眼看到全部语言，当前语言用 aria-pressed 标出。 */
export function LanguageOptionGrid() {
    const locale = useLocaleStore((state) => state.locale);
    return (
        <div className="language-option-grid" role="group">
            {SUPPORTED_LOCALES.map((item) => (
                <button key={item.code} type="button" lang={item.code} className="language-option-card" aria-pressed={item.code === locale} onClick={() => switchLocale(item.code)}>
                    <span>
                        <strong>{item.label}</strong>
                        <small>{item.english}</small>
                    </span>
                    {item.code === locale ? <Check aria-hidden /> : null}
                </button>
            ))}
        </div>
    );
}
