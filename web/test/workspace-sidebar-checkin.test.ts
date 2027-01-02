import { describe, expect, test } from "bun:test";
import { zhCN as accountZh } from "../src/i18n/messages/areas/account/zh-CN";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { shouldShowSidebarCheckin } from "../src/lib/sidebar-checkin";

describe("sidebar checkin offer", () => {
    test("shows only when credits and a checkin bonus are enabled and today is unclaimed", () => {
        expect(shouldShowSidebarCheckin({ creditsEnabled: true, checkinBonusMicrocredits: 100_000_000, checkedInToday: false })).toBe(true);
        expect(shouldShowSidebarCheckin({ creditsEnabled: false, checkinBonusMicrocredits: 100_000_000, checkedInToday: false })).toBe(false);
        expect(shouldShowSidebarCheckin({ creditsEnabled: true, checkinBonusMicrocredits: 0, checkedInToday: false })).toBe(false);
        expect(shouldShowSidebarCheckin({ creditsEnabled: true, checkinBonusMicrocredits: 100_000_000, checkedInToday: true })).toBe(false);
    });

    test("uses a fixed daily credits title independent of the site brand", () => {
        const card = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-sidebar-checkin.tsx"), "utf8");
        expect(accountZh.layout.checkin.title).toBe("每日积分");
        expect(card).toContain('t("account.layout.checkin.title")');
        expect(card).not.toContain("useAppearanceStore");
    });
});

describe("workspace sidebar credit strip", () => {
    const card = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-sidebar-checkin.tsx"), "utf8");
    const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");
    const style = (suffix: string) =>
        css
            .split(`.app-user-workspace .app-workspace-sidebar-checkin${suffix} {`)
            .slice(1)
            .map((rule) => rule.split("}")[0])
            .join("\n");

    test("collapsed entry keeps a centered star and a distinct unclaimed indicator", () => {
        const collapsed = card.slice(card.indexOf("if (collapsed)"), card.indexOf("<aside"));
        expect(collapsed).toContain("<CreditStar");
        expect(collapsed).toContain("<LoaderCircle");
        expect(collapsed).toContain("aria-busy={claiming}");
        expect(collapsed).toContain('canClaim && "has-bonus"');
        expect(collapsed).not.toContain(': "领"');
        const rule = style(".is-collapsed");
        expect(rule).toContain("width: var(--workspace-footer-size);");
        expect(rule).toContain("justify-content: center;");
        expect(rule).toContain("padding: 0;");
        expect(rule).toContain("background: transparent;");
        expect(style(".is-collapsed.has-bonus::after")).toContain("var(--user-studio-accent)");
    });

    test("claim and top-up actions share one fixed 36px surface, with no high-contrast primary fill", () => {
        expect(card).toContain('t("account.layout.checkin.shortClaim", { amount })');
        expect(accountZh.layout.checkin.shortClaim).toBe("签到");
        expect(card).toContain('t("account.wallet.topupShort")');
        expect(card).toContain("checkinCredits()");
        expect(css).toContain("--workspace-footer-size: 36px;");
        expect(style("")).toContain("height: var(--workspace-footer-size);");
        expect(style("")).toContain("background: var(--user-surface);");
        expect(style("")).toContain("color: var(--user-ink);");
        const claim = style("-claim");
        expect(claim).toContain("var(--user-studio-accent)");
        expect(claim).not.toContain("background: var(--user-ink);");
        expect(css.match(/[^{}]*\.app-workspace-sidebar-checkin[^{}]*\{[^}]*\}/g)?.join("\n")).not.toMatch(/#(?:dbeafe|e8f1ff|eef4ff|e6f0ff|d6e8ff|10b981)/i);
    });
});
