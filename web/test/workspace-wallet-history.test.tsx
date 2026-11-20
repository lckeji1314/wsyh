import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import { WalletHistoryRow } from "@/components/layout/workspace-wallet-history-row";
import type { WalletEntry } from "@/services/api/wallet";

const settled: WalletEntry = {
    id: "order-1",
    type: "billing",
    billingOrderId: "order-1",
    amountMicrocredits: -3_904,
    billing: {
        status: "settled",
        reservedMicrocredits: 11_666,
        chargedMicrocredits: 3_904,
        refundedMicrocredits: 7_762,
        supplementMicrocredits: 0,
    },
    model: "deepseek-v4.1-flash-1017",
    scene: "text",
    createdAt: "2026-11-17T10:47:32+08:00",
};

describe("wallet order history", () => {
    test("shows the actual charge and released reservation in one real row", () => {
        const html = renderToStaticMarkup(<WalletHistoryRow entry={settled} />);
        expect(html).toContain("<strong>模型调用</strong>");
        expect(html).toContain("<dt>实际消费</dt><dd>0.003904</dd>");
        expect(html).toContain("<dt>预授权</dt><dd>0.011666</dd>");
        expect(html).toContain("<dt>预授权退回</dt><dd>0.007762</dd>");
        expect(html).toContain(settled.model!);
        expect(html).not.toContain("消费退款");
        expect(html).not.toContain("+0.007762");
        expect(html.match(/<details/g)).toHaveLength(1);
    });

    test("keeps microcredit precision and zero-cost settlements", () => {
        const tiny = renderToStaticMarkup(<WalletHistoryRow entry={{ ...settled, amountMicrocredits: -5, billing: { ...settled.billing!, reservedMicrocredits: 55, chargedMicrocredits: 5, refundedMicrocredits: 50 } }} />);
        expect(tiny).toContain("<dt>实际消费</dt><dd>0.000005</dd>");
        expect(tiny).toContain("<dt>预授权退回</dt><dd>0.00005</dd>");
        const free = renderToStaticMarkup(<WalletHistoryRow entry={{ ...settled, amountMicrocredits: 0, billing: { ...settled.billing!, reservedMicrocredits: 0, chargedMicrocredits: 0, refundedMicrocredits: 0 } }} />);
        expect(free).toContain("<dt>实际消费</dt><dd>0</dd>");
        expect(free).not.toContain("待结算");
    });

    test("shows supplemental charges without treating the reservation as final cost", () => {
        const html = renderToStaticMarkup(<WalletHistoryRow entry={{ ...settled, amountMicrocredits: -25, billing: { ...settled.billing!, reservedMicrocredits: 10, chargedMicrocredits: 25, refundedMicrocredits: 0, supplementMicrocredits: 15 } }} />);
        expect(html).toContain("<dt>实际消费</dt><dd>0.000025</dd>");
        expect(html).toContain("<dt>预授权</dt><dd>0.00001</dd>");
        expect(html).toContain("<dt>补扣</dt><dd>0.000015</dd>");
    });

    test("distinguishes full returns, pending settlement and review", () => {
        const refunded = renderToStaticMarkup(<WalletHistoryRow entry={{ ...settled, amountMicrocredits: 0, billing: { ...settled.billing!, status: "refunded", chargedMicrocredits: 0, refundedMicrocredits: 11_666 }, note: "任务取消" }} />);
        expect(refunded).toContain("<span>已退回</span>");
        expect(refunded).toContain("<dt>预授权退回</dt><dd>0.011666</dd>");
        expect(refunded).toContain("<dt>实际消费</dt><dd>0</dd>");
        for (const billingStatus of ["reserved", "running", "uncertain"] as const) {
            const html = renderToStaticMarkup(<WalletHistoryRow entry={{ ...settled, amountMicrocredits: 0, billing: { ...settled.billing!, status: billingStatus, chargedMicrocredits: 0, refundedMicrocredits: 0 } }} />);
            expect(html).toContain(billingStatus === "uncertain" ? "待核对" : "冻结中");
            expect(html).toContain("<dt>预授权</dt><dd>0.011666</dd>");
            expect(html).toContain("<dt>实际消费</dt><dd>待结算</dd>");
            expect(html).not.toContain("<dt>预授权退回</dt>");
        }
    });

    test("preserves standalone income and scene-specific titles", () => {
        const income = renderToStaticMarkup(<WalletHistoryRow entry={{ id: "topup", type: "payment_topup", amountMicrocredits: 1_000_000, createdAt: settled.createdAt }} />);
        expect(income).toContain("在线充值");
        expect(income).toContain("+1");
        expect(income).not.toContain("原预留");
        const ark = renderToStaticMarkup(<WalletHistoryRow entry={{ ...settled, scene: "ark_asset_group", note: "角色素材组" }} />);
        expect(ark).toContain("<strong>方舟素材组</strong>");
        expect(ark).toContain("角色素材组");
        expect(ark).not.toContain("模型调用");
    });

    test("identifies payment channels, redemption and signed admin adjustments from the actual API fields", () => {
        const base = { id: "income", createdAt: settled.createdAt, amountMicrocredits: 1_000_000 };
        const topup = renderToStaticMarkup(<WalletHistoryRow entry={{ ...base, type: "payment_topup", paymentProviderId: "wechat-native", paymentProviderName: "微信支付" }} />);
        expect(topup).toContain("在线充值");
        expect(topup).toContain("充值渠道：微信支付");
        expect(topup).toContain("+1");
        const retired = renderToStaticMarkup(<WalletHistoryRow entry={{ ...base, type: "payment_topup", paymentProviderId: "retired-channel" }} />);
        expect(retired).toContain("充值渠道：retired-channel");
        const missing = renderToStaticMarkup(<WalletHistoryRow entry={{ ...base, type: "payment_topup" }} />);
        expect(missing).toContain("在线充值");
        expect(missing).not.toContain("充值渠道：");
        const redeem = renderToStaticMarkup(<WalletHistoryRow entry={{ ...base, type: "redeem" }} />);
        expect(redeem).toContain("兑换码充值");
        const transfer = renderToStaticMarkup(<WalletHistoryRow entry={{ ...base, type: "team_transfer", amountMicrocredits: -1_000_000, note: "fund" }} />);
        expect(transfer).toContain("团队积分划转");
        expect(transfer).not.toContain(">fund<");
        for (const type of ["admin_grant", "admin_adjustment"] as const) {
            const amountMicrocredits = type === "admin_grant" ? 1_000_000 : -1_000_000;
            const adjustment = renderToStaticMarkup(<WalletHistoryRow entry={{ ...base, type, amountMicrocredits, note: "人工调整原因" }} />);
            expect(adjustment).toContain("<strong>后台调整</strong>");
            expect(adjustment).toContain("人工调整原因");
            expect(adjustment).toContain(type === "admin_grant" ? "+1" : "-1");
        }
    });
});

test("the real wallet modal separates income, all history and payment orders", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/workspace-wallet-modal.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 30000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("3 pass");
    expect(output).toContain("0 fail");
}, 30000);
