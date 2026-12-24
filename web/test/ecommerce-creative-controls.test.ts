import { describe, expect, test } from "bun:test";
import { emptyEcommerceDraft, projectDraft, type EcommerceProject, type EcommercePlan } from "../src/services/api/ecommerce";
import { commerceAllowsText, creativeControlFields, defaultCreativeOptions, normalizeCreativeOptions } from "../src/pages/ecommerce/creative-controls";
import { assertCommerceClaimsGrounded, assertCommercePlanCurrent, commerceInputSignature, groundCommerceClaims, parsePlannerOutput, reviseCommerceFacts } from "../src/pages/ecommerce/planner";
import { readScriptShots, readVideoRemake, scriptPrompt, shotClaimIssue, shotFrame, shotPrompt, shotTimeline, videoSources, voiceoverSeconds } from "../src/pages/ecommerce/video-script-plan";
import { commerceImagePrompt, commercePlanningPayload, commercePlanningSource } from "../src/pages/ecommerce/workflow";
import { directCommercePlan } from "../src/pages/ecommerce/direct-plan";
import { typeValidation } from "../src/pages/ecommerce/type-config";
import type { GenerationTask } from "../src/services/api/task-center";

const draft = { ...emptyEcommerceDraft(), productName: "头戴式耳机", imageType: "detail", count: 1, imageModel: "image-model", agentModel: "vision-model", references: [{ resourceId: "headphones", role: "primary" as const }] };
const creativeOptions = { textMode: "rich", copyTone: "lifestyle", fontStyle: "editorial-serif", colorRhythm: "alternating", informationDensity: "detailed", layoutStyle: "feature-cards" } as const;
const planned = (): EcommercePlan => ({
    productSummary: "黑色头戴式耳机，可见弧形头梁与圆形耳罩",
    confirmedFacts: [],
    uncertainFacts: [],
    visualStrategy: "暖灰与炭黑深浅交替，宋体标题，黑体说明，局部细节模块",
    qualityChecks: ["核对可见轮廓"],
    images: [
        {
            id: "image-1",
            imageType: "detail",
            platform: "taobao",
            language: "zh-CN",
            goal: "居家听歌情境",
            theme: "给日常配一首喜欢的歌",
            composition: "偏轴耳机主体与右侧三项说明",
            mainVisual: "黑色头戴式耳机",
            verifiedClaims: "",
            performanceAngle: "场景体验｜围绕可见佩戴结构说明日常使用情境，不推断性能结果",
            informationComponent: "标题导语｜左上标题、两级字号、24px边距，手机端保持高对比",
            copy: "给日常配一首喜欢的歌\n把桌边片刻，留给音乐\n头戴轮廓 · 黑色外观 · 圆形耳罩",
            lighting: "柔和窗光",
            fidelity: "保持可见轮廓",
            prompt: "以耳机为主体，背景为家中书桌",
            negativePrompt: "不改变产品颜色",
            imageModel: draft.imageModel,
            ratio: "1:1",
            resolution: "1k",
        },
    ],
});

describe("commerce creative controls reach every execution path", () => {
    test("single and marketing type choices reach generation with their own purpose", () => {
        const single = { ...draft, imageType: "single", typeOptions: { purpose: "Banner" } };
        expect(typeValidation(single)).toBeNull();
        expect(directCommercePlan(single).images[0].prompt).toContain("Banner");
        const marketing = { ...draft, imageType: "marketing", typeOptions: { materialPlan: JSON.stringify([{ id: "social-post", count: 1, ratio: "3:4" }]) } };
        expect(typeValidation(marketing)).toBeNull();
        expect(directCommercePlan(marketing).images[0].prompt).toContain("图文帖子");
        expect(directCommercePlan(marketing).images[0].ratio).toBe("3:4");
        expect(commercePlanningPayload(marketing, 1, "").prompt).toContain("活动、价格和权益只使用用户明确提供的真实资料");
    });
    test("all six user choices are part of backend planning text and task recovery", () => {
        const selected = { ...draft, imageType: "scene", creativeOptions };
        const payload = commercePlanningPayload(selected, 1, "用户上传的技能方法：标题先说场景，再用真实细节支撑。");
        expect(payload.referenceImages.map((ref) => ref.id)).toEqual(["headphones"]);
        expect(payload.prompt).toContain(JSON.stringify(creativeOptions));
        for (const field of creativeControlFields) {
            expect(payload.prompt).toContain(field.options.find((option) => option.value === creativeOptions[field.key])!.instruction);
        }
        expect(payload.prompt).toContain("用户上传的技能方法");
        expect(payload.prompt).toContain("禁止把内部镜头说明或结构点名当营销标题");
        expect(payload.prompt).toContain("没有实际提供的市场资料或检索结果");
        const task = { inputJson: JSON.stringify({ metadata: { ecommerceDraft: selected } }) } as GenerationTask;
        expect(commercePlanningSource(task).creativeOptions).toEqual(creativeOptions);
    });

    test("changing any creative control invalidates the previous plan", () => {
        const plan = { ...planned(), inputSignature: commerceInputSignature(draft) };
        for (const field of creativeControlFields) {
            const next = field.options.find((option) => option.value !== defaultCreativeOptions[field.key])!;
            expect(() => assertCommercePlanCurrent(plan, { ...draft, creativeOptions: { ...defaultCreativeOptions, [field.key]: next.value } })).toThrow("重新策划");
        }
    });

    test("direct generation and image submission carry the same selected visual controls", () => {
        const selected = { ...draft, imageType: "scene", creativeOptions };
        const direct = directCommercePlan(selected);
        const prompt = commerceImagePrompt(selected, planned().images[0]);
        expect(direct.images[0].prompt).toContain(JSON.stringify(creativeOptions));
        expect(direct.visualStrategy).toContain("浅底/深底交替");
        for (const field of creativeControlFields) expect(prompt).toContain(field.options.find((option) => option.value === creativeOptions[field.key])!.instruction);
        expect(prompt).toContain("标题采用清晰的宋体/衬线字形");
        expect(prompt).toContain(planned().images[0].copy);
        expect(prompt).not.toContain("全套固定光线方向、色温");
    });

    test("detail pages cannot bypass Agent-authored copy through direct generation", () => {
        expect(() => directCommercePlan(draft)).toThrow("详情页必须先由 Agent");
    });

    test("manual prompt remains intact while global controls and no-text choice still apply", () => {
        const selected = { ...draft, creativeOptions: { ...creativeOptions, textMode: "none" as const } };
        const edited = "用新的俯视构图，耳机置于桌面中央";
        const prompt = commerceImagePrompt(selected, { ...planned().images[0], prompt: edited, manualPrompt: true }, "可见黑色耳罩", "旧的金色背景");
        expect(prompt.startsWith(edited)).toBe(true);
        expect(prompt).not.toContain("宋体/衬线");
        expect(prompt).toContain("纯图规则仍优先");
        expect(prompt).not.toContain(planned().images[0].copy);
        expect(prompt).not.toContain("旧的金色背景");
    });

    test("legacy noText and fixed no-copy types win over rich text everywhere", () => {
        for (const override of [{ noText: true }, { imageType: "white" }, { imageType: "three-view" }, { creativeOptions: { ...creativeOptions, textMode: "none" as const } }]) {
            const selected = { ...draft, creativeOptions, ...override };
            expect(commerceAllowsText(selected)).toBe(false);
            const source = planned();
            source.images[0].imageType = selected.imageType;
            const plan = parsePlannerOutput(JSON.stringify(source), selected);
            expect(plan.images[0].copy).toBe("");
            expect(commerceImagePrompt(selected, source.images[0])).not.toContain(source.images[0].copy);
        }
    });

    test("old saved projects get defaults and invalid values cannot reach a model", () => {
        const saved = projectDraft({ draftJson: JSON.stringify({ ...draft, creativeOptions: undefined }) } as EcommerceProject);
        expect(saved.creativeOptions).toEqual(defaultCreativeOptions);
        expect(normalizeCreativeOptions({ creativeOptions: { ...creativeOptions, fontStyle: "invalid" as never } }).fontStyle).toBe("auto");
        expect(commerceInputSignature({ ...draft, creativeOptions: undefined })).toBe(commerceInputSignature(draft));
    });

    test("missing marketing copy never falls back to an internal image goal", () => {
        const result = planned();
        result.images[0].copy = "";
        expect(() => parsePlannerOutput(JSON.stringify(result), draft)).toThrow("缺少可直接上图的文案");
    });

    test("production instructions are rejected in new plans and saved plans before generation", () => {
        for (const copy of ["握在手里的小小日常\n手持画面呈现瓶与成人手部的相对关系，正面装饰仍清晰可见。", "标题：奶油色里的喂养日常", "主体居中，安全边距 7%", "Composition: place the bottle on the left"]) {
            const result = planned();
            result.images[0].copy = copy;
            expect(() => parsePlannerOutput(JSON.stringify(result), draft)).toThrow("画面说明");
            expect(() => commerceImagePrompt(draft, result.images[0])).toThrow("画面说明");
        }
        const result = planned();
        const parsed = parsePlannerOutput(JSON.stringify(result), draft);
        expect(parsed.images[0].copy).toBe(result.images[0].copy);
        const prompt = commerceImagePrompt(draft, parsed.images[0]);
        expect(prompt).toContain("四边各内缩至少 8%");
        expect(prompt).toContain("长标题主动分为两行");
        expect(prompt).toContain("绝不能作为可见文字");
    });

    test("inferred measurements, capabilities, certification and offers stay out of unconfirmed artwork", () => {
        for (const claim of ["续航24小时", "主动降噪", "500ml", "20W", "长25cm", "不锈钢", "防水", "CE认证", "限时99元", "买一送一"]) {
            const source = planned();
            source.images[0].copy = "给日常配一首喜欢的歌\n" + claim;
            source.qualityChecks = ["发布前核对" + claim];
            const result = parsePlannerOutput(JSON.stringify(source), draft);
            expect(result.uncertainFacts.length).toBeGreaterThan(0);
            expect(result.images[0].copy).toBe("给日常配一首喜欢的歌");
            expect(groundCommerceClaims(source, draft).images[0].copy).toBe(result.images[0].copy);
            const confirmed = { ...draft, specifications: claim };
            expect(groundCommerceClaims(source, confirmed).images[0].copy).toBe(source.images[0].copy);
            expect(() => assertCommerceClaimsGrounded(source, confirmed)).not.toThrow();
        }
        const source = planned();
        source.images[0].copy = "容量500ml";
        expect(() => assertCommerceClaimsGrounded(source, { ...draft, specifications: "1500ml" })).toThrow();
        source.images[0].copy = "居家日常";
        source.images[0].prompt = "85mm微距镜头，背景为玻璃台面";
        expect(() => assertCommerceClaimsGrounded(source, draft)).not.toThrow();
    });

    test("视频策划按选择的版本和提交时顺序绑定镜头，不把备用图或已移除素材自动送给模型", () => {
        const chosen = { resourceId: "selected-v2", label: "商品主图 · 版本 2", group: "商品主图" };
        const frames = videoSources([chosen, { ...chosen, label: "旧标题" }], { ...draft, reserveReferences: [{ resourceId: "reserved", role: "primary" }] });
        expect(frames.map((item) => item.resourceId)).toEqual(["selected-v2", "headphones"]);
        expect(frames[0]?.label).toBe(chosen.label);
        const shots = readScriptShots(
            JSON.stringify({
                shots: [
                    { source: 1, seconds: 4, description: "商品特写" },
                    { source: 0, resourceId: "foreign", frameName: "模型指定首帧", seconds: 6, description: "展示收纳" },
                ],
            }),
            frames.map((item) => item.resourceId),
        );
        expect(shots[0].resourceId).toBe(chosen.resourceId);
        expect(shots[1].resourceId).toBeUndefined();
        expect(shots[1].frameName).toBeUndefined();
        expect(shots[0].id).not.toBe(shots[1].id);
        const moved = shotTimeline([shots[1], shots[0]]);
        expect(moved.map(({ shot, start, end }) => [shot.id, start, end])).toEqual([
            [shots[1].id, 0, 6],
            [shots[0].id, 6, 10],
        ]);
        expect(moved[1].shot.resourceId).toBe(chosen.resourceId);
        const prompt = scriptPrompt(draft, null, { shots, brief: "", duration: 10, goal: "产品演示", platform: "douyin", audience: "通勤人群" }, frames, 1);
        expect(prompt).toContain("产品演示");
        expect(prompt).toContain("通勤人群");
        expect(prompt).toContain("抖音电商");
        expect(shotPrompt(shots[0], draft, null, "douyin")).toContain("抖音电商");
        expect(shotPrompt(shots[0], draft, null)).not.toContain("4 秒");
    });

    test("模型返回的布尔值、数组和空白不能作为时长、素材编号或原片时间", () => {
        const shots = (seconds: unknown, source: unknown) => readScriptShots(JSON.stringify({ shots: [{ seconds, source, description: "商品特写" }] }), ["first"]);
        const video = { resourceId: "video", name: "原片", startMs: 1000, endMs: 5000, ratio: "9:16" };
        const remake = (sourceStartSeconds: unknown, sourceEndSeconds: unknown) =>
            readVideoRemake(JSON.stringify({ summary: "原片", shots: [{ seconds: 2, description: "商品特写", original: "商品", sourceStartSeconds, sourceEndSeconds }] }), [], video, { shots: [], brief: "", duration: 2 });
        for (const value of [true, [1], " ", null]) {
            expect(() => shots(value, 1)).toThrow("时长");
            expect(shots(2, value)[0].resourceId).toBeUndefined();
            expect(() => remake(value, 2)).toThrow("时间范围");
            expect(() => remake(0, value)).toThrow("时间范围");
        }
        expect(shots("2", "1")[0]).toMatchObject({ seconds: 2, resourceId: "first" });
        expect(remake("0", 1.5).script.shots[0].original).toMatchObject({ startMs: 1000, endMs: 2500 });
    });

    test("手选首帧随镜头恢复，不加入商品图和重新策划的素材", () => {
        const sources = videoSources([], draft);
        const [original] = readScriptShots(JSON.stringify({ shots: [{ source: 1, seconds: 5, description: "耳机特写" }] }), ["headphones"]);
        const custom = { ...original, id: "custom", resourceId: "shot-only", frameName: "通勤场景图" };
        const script = { shots: [original, custom], duration: 10, brief: "" };
        const restored = JSON.parse(JSON.stringify(script)) as typeof script;
        expect(shotFrame(restored.shots[0], sources)).toEqual(sources[0]);
        expect(shotFrame(restored.shots[0], [])).toBeUndefined();
        expect(shotFrame(restored.shots[1], sources)).toMatchObject({ resourceId: "shot-only", label: "通勤场景图" });
        expect(shotFrame({ ...custom, resourceId: undefined, frameName: undefined }, sources)).toBeUndefined();
        expect(sources.map((item) => item.resourceId)).toEqual(["headphones"]);
        expect(scriptPrompt(draft, null, restored, sources, 1)).not.toContain("通勤场景图");
    });

    test("口播估时按字词和停顿给出提示，纯文字空口播无时长", () => {
        expect(voiceoverSeconds("")).toBe(0);
        expect(voiceoverSeconds("轻松收纳")).toBe(1);
        expect(voiceoverSeconds("轻松，收纳！")).toBeGreaterThan(1);
        expect(voiceoverSeconds("Easy to carry")).toBe(2);
    });

    test("a shot cannot import unverified claims in speech or camera instructions", () => {
        const shot = { goal: "通勤", description: "桌面特写", camera: "85mm", seconds: 5, voiceover: "续航24小时" };
        expect(shotClaimIssue(shot, draft, null)).toContain("续航24小时");
        expect(shotClaimIssue(shot, { ...draft, specifications: "24小时续航" }, null)).toBe("");
        expect(shotClaimIssue({ ...shot, voiceover: "", description: "字幕展示主动降噪" }, draft, null)).toContain("主动降噪");
    });

    test("the same product category does not authorize copied competitor specifications", () => {
        for (const copy of ["蓝牙5.3 稳定连接", "40mm动圈单元", "续航40小时", "40小时续航", "ANC主动降噪", "久戴不压耳"]) {
            const result = planned();
            result.images[0].copy = copy;
            expect(() => assertCommerceClaimsGrounded(result, draft)).toThrow();
        }
        const result = planned();
        result.images[0].copy = "蓝牙5.3\n40mm动圈单元\n续航40小时";
        expect(() => assertCommerceClaimsGrounded(result, { ...draft, specifications: "蓝牙5.2，30mm动圈单元，续航20小时" })).toThrow();
        expect(() => assertCommerceClaimsGrounded(result, { ...draft, specifications: "蓝牙5.3，40mm动圈单元，续航40小时" })).not.toThrow();
        expect(() => assertCommerceClaimsGrounded(result, { ...draft, specifications: "Bluetooth 5.3，40毫米动圈单元，40小时续航" })).not.toThrow();
    });

    test("negative prompt instructions are not treated as affirmative product claims", () => {
        const result = planned();
        result.images[0].prompt =
            "展示黑色耳机。不要写 ANC 主动降噪、蓝牙5.3、40mm动圈单元或续航40小时。不得宣称久戴不压耳。Do not add waterproof certification. Do not claim ANC or waterproof. Do not add any unsupported label or performance icons advertising waterproof.";
        expect(() => assertCommerceClaimsGrounded(result, draft)).not.toThrow();
        result.images[0].prompt = "不支持 ANC 的耳机，仅展示外观。";
        expect(() => assertCommerceClaimsGrounded(result, draft)).not.toThrow();
    });

    test("英文否定资料不能证明正面卖点，转折后的独立说明仍生效", () => {
        const result = planned();
        result.images[0].prompt = "waterproof";
        const check = (specifications: string) => () => assertCommerceClaimsGrounded(result, { ...draft, specifications });
        for (const text of [
            "not waterproof",
            "No waterproof rating",
            "Does not support waterproof features",
            "It isn't waterproof",
            "Do not claim waterproof",
            "No proof of waterproof protection",
            "Do not add any unsupported label or performance icons advertising waterproof.",
        ]) {
            expect(check(text)).toThrow("防水");
        }
        for (const text of ["No ANC but waterproof", "not waterproof. Updated model is waterproof", "Piano waterproof", "Waterproof case with no ANC", "No ANC 但 waterproof"]) {
            expect(check(text)).not.toThrow();
        }
        result.images[0].prompt = "Not waterproof, but show waterproof";
        expect(check("")).toThrow("防水");
    });

    test("a negative clause never authorizes a positive occurrence elsewhere", () => {
        for (const prompt of [
            "不要写 ANC。标题宣传 ANC 主动降噪。",
            "不要写 ANC，但标题宣传 ANC 主动降噪。",
            "不要写 ANC，同时强调蓝牙5.3。",
            "Do not add ANC but show Bluetooth 5.3.",
            "No logo and show waterproof",
            "No logo on this waterproof speaker",
            "Not only waterproof but light",
            "A product without a logo is waterproof",
            "不要忘记标注蓝牙5.3。",
            "不得遗漏 ANC 主动降噪卖点。",
            "Do not forget to add Bluetooth 5.3.",
        ]) {
            const result = planned();
            result.images[0].prompt = prompt;
            expect(() => assertCommerceClaimsGrounded(result, draft)).toThrow();
        }
        const result = planned();
        result.images[0].prompt = "不要写 ANC 或续航40小时。";
        result.images[0].copy = "ANC 主动降噪";
        expect(() => assertCommerceClaimsGrounded(result, draft)).toThrow();
    });

    test("one confirmed benefit does not support another or a negated specification", () => {
        const result = planned();
        result.images[0].copy = "久戴不压耳";
        expect(() => assertCommerceClaimsGrounded(result, { ...draft, claims: "低延迟，久戴不夹头" })).toThrow();
        result.images[0].copy = "蓝牙5.3\nANC 主动降噪";
        expect(() => assertCommerceClaimsGrounded(result, { ...draft, specifications: "不支持蓝牙5.3。没有ANC主动降噪。" })).toThrow();
    });

    test("explicit fact review adds verified details without promoting instructions or unknown facts", () => {
        const source = { ...draft, description: "黑色头戴式耳机", instruction: "希望展示40小时续航", planningTaskId: "old-planning-task" };
        const result = planned();
        result.images[0].copy = "蓝牙5.3";
        expect(() => assertCommerceClaimsGrounded(result, source)).toThrow();
        const revised = reviseCommerceFacts(source, ["ANC主动降噪", "40小时续航"], " 蓝牙5.3 ");
        expect(revised.description).toBe("黑色头戴式耳机\n用户已核实的补充资料：蓝牙5.3");
        expect(revised.planningTaskId).toBeUndefined();
        expect(revised.instruction).toContain("希望展示40小时续航");
        expect(revised.instruction).toContain('本轮不采用以下尚未核实的商品主张：["ANC主动降噪","40小时续航"]');
        expect(() => assertCommerceClaimsGrounded(result, revised)).not.toThrow();
        result.images[0].copy = "40小时续航";
        expect(() => assertCommerceClaimsGrounded(result, revised)).toThrow();
        result.images[0].copy = "ANC主动降噪";
        expect(() => assertCommerceClaimsGrounded(result, revised)).toThrow();
        const excludedOnly = reviseCommerceFacts(source, ["蓝牙5.3"], " ");
        expect(excludedOnly.description).toBe(source.description);
        result.images[0].copy = "蓝牙5.3";
        expect(() => assertCommerceClaimsGrounded(result, excludedOnly)).toThrow();
    });
});
