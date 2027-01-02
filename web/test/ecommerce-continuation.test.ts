import { expect, test } from "bun:test";
import { archiveCommercePlan, commerceCanvasImages, commerceDeliveryImages, commerceSlotKey, continueCommercePlan } from "../src/pages/ecommerce/continuation";
import { emptyEcommerceDraft, type EcommercePlan } from "../src/services/api/ecommerce";
import { draftWithImageCounts, nextCommerceProductRound, resizedCommercePlan } from "../src/pages/ecommerce/continuation";
import { commerceVersionImage, commerceVersionTasks, versionedCommerceImage } from "../src/pages/ecommerce/image-versions";

test("a candidate never displaces the adopted version and can be restored without moving the slot", () => {
    const image = { id: "screen3", groupId: "detail", roundId: "r1", taskId: "original", copy: "原版", prompt: "原图", assetId: "a", resourceId: "r" } as EcommercePlan["images"][number];
    const edited = { ...image, copy: "改稿", prompt: "浅色背景" };
    const candidate = versionedCommerceImage(image, edited, "candidate", "修改背景");
    expect(candidate.taskId).toBe("original");
    expect(candidate.assetId).toBe("a");
    expect(candidate.versions?.[1].editRequest).toBe("修改背景");
    expect(commerceVersionTasks([candidate])).toEqual(["original", "candidate"]);
    const adopted = commerceVersionImage(candidate, "candidate");
    expect(adopted).toMatchObject({ id: "screen3", groupId: "detail", roundId: "r1", taskId: "candidate", copy: "改稿" });
    expect(adopted.resourceId).toBeUndefined();
    expect(commerceVersionImage(adopted, "original").copy).toBe("原版");
    expect(() => commerceVersionImage(adopted, "another-project")).toThrow();
    expect(versionedCommerceImage(candidate, edited, "candidate").versions).toHaveLength(2);
});

test("reused main image is delivered once and removing a sample cancels the reference", () => {
    const draft = emptyEcommerceDraft();
    draft.productionGroups = [
        { id: "main", count: 1, ratio: "1:1" },
        { id: "detail", count: 2, ratio: "3:4" },
    ];
    const images = [
        { id: "hero", taskId: "a", groupId: "main", reused: true },
        { id: "s1", groupId: "detail", taskId: "b" },
        { id: "s2", groupId: "detail" },
    ] as EcommercePlan["images"];
    const plan = { images, previousImages: [{ id: "prev", taskId: "a" }], sample: { imageId: "s1", resourceId: "r", taskId: "b", description: "白底" }, trialImageId: "s1" } as EcommercePlan;
    expect(commerceDeliveryImages(plan, new Set([commerceSlotKey(images[0])]))).toEqual([images[0]]);
    expect(archiveCommercePlan(plan)?.previousImages?.map((image) => image.id)).toEqual(["prev", "hero", "s1"]);
    const remaining = [images[0], images[2]];
    const next = draftWithImageCounts(draft, remaining);
    expect(next.productionGroups?.map((group) => group.count)).toEqual([1, 1]);
    expect(resizedCommercePlan(plan, next, remaining).sample).toBeUndefined();
    expect(archiveCommercePlan(plan)?.trialImageId).toBeUndefined();
});

test("same task in different rounds has independent delivery slots, including reused images", () => {
    const active = { id: "main", taskId: "source", reused: true } as EcommercePlan["images"][number];
    const history = { ...active, roundId: "old", reused: false };
    const plan = { images: [active], previousImages: [history] } as EcommercePlan;
    const key = (item: EcommercePlan["images"][number]) => commerceSlotKey(item, "current", 2);
    expect(commerceDeliveryImages(plan, new Set([key(history)]), key)).toEqual([history]);
    expect(commerceDeliveryImages(plan, new Set([key(active), key(history)]), key)).toEqual([history, active]);
    expect(commerceDeliveryImages(plan, new Set([commerceSlotKey(active, "current", 1)]), key)).toEqual([]);
    expect(commerceDeliveryImages(plan, new Set(["source"]), key)).toEqual([]);
});

test("a new round keeps the same product and only inherits opted-in preferences", () => {
    const draft = { ...emptyEcommerceDraft(), productName: "手提包", claims: "真皮", pricePosition: "今日限时", stylePrompt: "自然光", instruction: "活动价", modelEnabled: true };
    expect(nextCommerceProductRound(draft, null)).toMatchObject({ productName: "手提包", claims: "真皮", instruction: "", pricePosition: "", modelEnabled: false, stylePrompt: "" });
    expect(nextCommerceProductRound({ ...draft, productProfile: { keepStyle: true, keepModel: true, keepInstruction: false } }, null)).toMatchObject({ stylePrompt: "自然光", modelEnabled: true, instruction: "" });
});

test("nine-image rounds append without duplicating or resubmitting previous images", () => {
    const first = { productSummary: "product", images: Array.from({ length: 9 }, (_, i) => ({ id: `first-${i}`, taskId: `task-${i}`, ratio: "9:16" })) } as EcommercePlan;
    const archive = archiveCommercePlan(first)!;
    const second = { ...first, images: Array.from({ length: 9 }, (_, i) => ({ ...first.images[i], id: `second-${i}`, taskId: undefined })) };
    const continued = continueCommercePlan(second, archive);
    expect(continued.images).toHaveLength(9);
    expect(commerceCanvasImages(continued)).toHaveLength(18);
    expect(continued.previousImages).toEqual(first.images);
    expect(archiveCommercePlan(archive)).toEqual(archive);
    expect(JSON.parse(JSON.stringify(continued)).previousImages[0].taskId).toBe("task-0");
    expect(first.images).toHaveLength(9);
    const repeatedIds = continueCommercePlan({ ...second, images: first.images.map((image) => ({ ...image, taskId: undefined })) }, archive);
    expect(new Set(commerceCanvasImages(repeatedIds).map((image) => image.id)).size).toBe(18);
});

test("delivery follows the current round or selected task versions even when slot ids repeat", () => {
    const plan = {
        images: [{ id: "image-1", taskId: "new" }],
        previousImages: [{ id: "image-1", taskId: "old" }],
    } as EcommercePlan;
    expect(commerceDeliveryImages(plan, new Set())).toEqual(plan.images);
    expect(commerceDeliveryImages(plan, new Set([commerceSlotKey(plan.previousImages![0])]))).toEqual(plan.previousImages);
    expect(commerceDeliveryImages(plan, new Set(["removed"]))).toEqual([]);
    plan.previousImages!.unshift({ ...plan.images[0], taskId: "older" });
    expect(commerceDeliveryImages(plan, new Set())).toEqual(plan.images);
    expect(commerceDeliveryImages(plan, new Set([commerceSlotKey(plan.images[0]), commerceSlotKey(plan.previousImages![1])])).map((image) => image.taskId)).toEqual(["old", "new"]);
    expect(archiveCommercePlan(plan)?.previousImages).toHaveLength(3);
});
