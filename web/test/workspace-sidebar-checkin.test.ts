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

describe("workspace sidebar checkin card", () => {
    test("collapsed offer uses a centered gift icon instead of a clipped text label", () => {
        const card = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-sidebar-checkin.tsx"), "utf8");
        const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");
        const collapsed = card.slice(card.indexOf("if (collapsed)"), card.indexOf("<aside"));
        expect(collapsed).toContain("<Gift");
        expect(collapsed).toContain("<LoaderCircle");
        expect(collapsed).toContain("aria-busy={claiming}");
        expect(collapsed).not.toContain(': "领"');
        const rule = css.match(/\.app-user-workspace \.app-workspace-sidebar-checkin\.is-collapsed \{(\s*width: 48px;[^}]+)\}/)?.[1] || "";
        expect(rule).toContain("justify-content: center;");
        expect(rule).toContain("padding: 0;");
        expect(rule).toContain("box-shadow: none;");
    });
    test("uses adaptive semantic surface tokens without a light-blue stage", () => {
        const card = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-sidebar-checkin.tsx"), "utf8");
        const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");
        const block = css.match(/[^{}]*\.app-workspace-sidebar-checkin[^{}]*\{[^}]*\}/g)?.join("\n") || "";

        expect(card).toContain('t("account.layout.checkin.claim")');
        expect(accountZh.layout.checkin.claim).toBe("立即签到");
        expect(card).toMatch(/\{t\("account\.layout\.checkin\.offerBefore"\)\}\s*<em>\{amount\}<\/em>\s*\{t\("account\.layout\.checkin\.offerAfter"\)\}/);
        expect(accountZh.layout.checkin).toMatchObject({ offerBefore: "今日", offerAfter: "积分" });
        expect(card).toContain("checkinCredits()");
        expect(block).toContain("background: var(--user-surface);");
        expect(block).toContain("background: var(--user-ink);");
        expect(block).toContain("color: var(--user-ink);");
        expect(block).not.toMatch(/#(?:dbeafe|e8f1ff|eef4ff|e6f0ff|d6e8ff|10b981)/i);
    });
});
