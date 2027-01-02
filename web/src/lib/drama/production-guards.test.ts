import { test } from "node:test";
import assert from "node:assert/strict";
import type { DramaEpisode } from "@/services/api/drama";
import { dramaBudget, dramaReviewInput, initialDramaBudget } from "./production-guards";

const quote = { quoteRevision: "price-1", quoteStatus: "priced", maxMicrocredits: 13_200_000 } as const;

test("报价失效、零上限与主动不限预算分开处理", () => {
    assert.ok(dramaBudget(undefined, null, false).issue);
    assert.ok(dramaBudget({ ...quote, quoteRevision: "" }, null, false).issue);
    assert.ok(dramaBudget({ ...quote, quoteStatus: "free" }, null, false).issue);
    assert.ok(dramaBudget(quote, 0, false).issue);
    assert.ok(dramaBudget(quote, Number.MAX_SAFE_INTEGER, false).issue);
    assert.deepEqual(dramaBudget(quote, null, true), { budgetMode: "unlimited", credits: null, budgetMicrocredits: 0, issue: "" });
    assert.equal(dramaBudget(quote, null, false).budgetMicrocredits, 14_000_000);
    assert.equal(dramaBudget({ ...quote, maxMicrocredits: 0, quoteStatus: "free" }, null, false).issue, "");
    for (const quoteStatus of ["partial", "unavailable"] as const) {
        assert.ok(dramaBudget({ ...quote, quoteStatus }, null, false).issue);
        assert.equal(dramaBudget({ ...quote, quoteStatus }, 8, false).issue, "");
        assert.equal(dramaBudget({ ...quote, quoteStatus }, 8, false).budgetMicrocredits, 8_000_000);
    }
});

test("草稿报价未知时不会在恢复后变成不限预算", () => {
    const draft = { form: { sourceText: "正文" }, budgetMicrocredits: 0 };
    assert.deepEqual(initialDramaBudget(draft), { custom: null, unlimited: false });
    assert.deepEqual(initialDramaBudget({ ...draft, budgetMicrocredits: 15_000_000 }), { custom: 15, unlimited: false });
    assert.deepEqual(initialDramaBudget({ ...draft, form: { ...draft.form, budgetMode: "unlimited" } }), { custom: null, unlimited: true });
});

test("逐集审批和样片审批只提交屏幕上实际加载的版本，缺少快照禁止批准", () => {
    const episode = { revision: 8, finalResourceId: "film-8", finalStale: false } as DramaEpisode;
    const detail = { episode, reviewSnapshot: "shot-and-assets-8" };
    assert.deepEqual(dramaReviewInput(detail, true), { revision: 8, finalResourceId: "film-8", reviewSnapshot: "shot-and-assets-8" });
    assert.deepEqual(dramaReviewInput(detail, false), { revision: 8, reviewSnapshot: "shot-and-assets-8" });
    assert.equal(dramaReviewInput({ episode }, false), null);
    assert.equal(dramaReviewInput({ ...detail, episode: { ...episode, finalStale: true } }, true), null);
    assert.equal(dramaReviewInput({ ...detail, episode: { ...episode, finalResourceId: "" } }, true), null);
    assert.deepEqual(dramaReviewInput({ episode: { ...episode, rewriteReviewRequired: true } }, false), { revision: 8 });
});
