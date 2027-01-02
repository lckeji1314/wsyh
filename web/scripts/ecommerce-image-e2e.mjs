/** Browser-only actions for the real ecommerce UI, no store injection. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

async function verifyPreview(page) {
    const approval = "Array.from(document.querySelectorAll('.ecs-precise-controls label')).find(e=>e.innerText.includes('我已核对文字'))?.querySelector('input[type=checkbox]')";
    await page.wait("document.querySelector('.ecs-precise-canvas canvas')?.width>0 && " + approval + "?.disabled===false", 75000);
    assert.equal(await page.eval(approval + "?.checked"), false, "重新打开的排版必须由用户重新核对");
    await page.text("我已核对文字", ".ecs-precise-controls label", false);
    await page.wait(approval + "?.checked===true");
    page.log("PASS 恢复排版后按可用状态重新核对");
}

export async function imageJourney(page, ctx, step = "all") {
    if (step === "go-check") {
        await page.click(".ant-modal-close");
        await page.wait("document.querySelector('.ecs-head-btn[aria-label=新建项目]')&&!document.querySelector('.ecs-head-btn[aria-label=新建项目]').disabled", 60000);
        await page.click('.ecs-head-btn[aria-label="新建项目"]');
        await page.wait("document.querySelector('.ecs-start')?.offsetWidth>0", 30000);
        const temp = { photos: ctx.photos, projects: new Map() };
        for (const stage of ["create", "profile", "scene"]) await imageJourney(page, temp, stage);
        await page.text("开始策划");
        await page.text("确认并策划", ".commerce-confirm-footer button");
        await page.wait("document.body.innerText.includes('按方案生成')", 80000);
        await page.shot("go-plan");
    }
    if (step === "go-check" || step === "go-resume") {
        const read = (api) => page.eval("fetch(" + JSON.stringify("/api/" + api) + ",{credentials:'same-origin'}).then(r=>r.json()).then(r=>r.data)");
        const before = await read("qa/counts");
        assert.deepEqual(before, { checks: 1, images: 1, plans: 1 }, "ensure accepted planning is not repeated");
        assert.equal((await read("auth/session")).user.id, "qa-buyer");
        const projectId = await page.eval("new URLSearchParams(location.search).get('project')");
        assert(projectId);
        const project = await read("ecommerce/projects/" + encodeURIComponent(projectId));
        const draft = JSON.parse(project.draftJson);
        assert.equal(draft.productName, "海岚随行水瓶");
        assert.equal(draft.references.length, 3);
        assert.equal(draft.skus.length, 1);
        assert(draft.references.some((r) => r.role === "sku" && r.resourceId === draft.skus[0].resourceId));
        assert.equal(JSON.parse(project.planJson).images[0].taskId, undefined, "never resubmit an accepted item");
        await page.text("按方案生成", ".ecs-plan-order button", false);
        await page.wait("document.body.innerText.includes('商品质检')", 95000);
        await page.text("商品质检", ".commerce-output-card button", false);
        await page.text("获取检查报价", "button", false);
        await page.wait("document.querySelector('.ant-modal')?.innerText.includes('确认检查')");
        await page.shot("go-quote");
        await page.text("确认检查", "button", false);
        await page.wait("document.body.innerText.includes('确认接受此版')", 70000);
        await page.shot("go-acceptance");
        const after = await read("qa/counts");
        assert.deepEqual(after, { checks: 2, images: 2, plans: 1 });
        await page.expectWallet(await read("wallet"));
        await page.text("确认接受此版", ".ant-modal button", false);
        await page.wait("document.querySelector('.ant-modal')?.innerText.includes('人工已接受')");
        await page.click(".ant-modal-close");
        return;
    }
    if (step === "go-layout") {
        const read = (api) => page.eval("fetch(" + JSON.stringify("/api/" + api) + ",{credentials:'same-origin'}).then(r=>r.json()).then(r=>r.data)");
        const after = await read("qa/counts");
        assert.deepEqual(after, { checks: 2, images: 2, plans: 1 });
        await page.wait("document.querySelector('.commerce-output-card')?.innerText.includes('人工已接受')", 120000);
        await page.text("精确排版", ".commerce-output-card button", false);
        await page.wait("document.querySelector('.ecs-precise-canvas canvas')?.width>0", 30000);
        const layoutText = "海岚随行水瓶\n可见的瓶身细节";
        await page.fill(".ecs-precise-controls textarea", layoutText);
        await page.wait("document.body.innerText.includes('本机草稿已保存')");
        await page.reload();
        await page.wait("document.querySelector('.commerce-output-card')?.innerText.includes('人工已接受')", 120000);
        await page.text("精确排版", ".commerce-output-card button", false);
        await page.wait("document.body.innerText.includes('已恢复本机排版草稿')", 30000);
        assert.equal(await page.eval("document.querySelector('.ecs-precise-controls textarea').value"), layoutText);
        await verifyPreview(page);
        await page.text("保存并采用成品", "button", false);
        await page.wait("document.querySelector('.commerce-output-card')?.innerText.includes('排版 V1') && document.querySelector('.commerce-output-card')?.innerText.includes('未检查')", 95000);
        assert.deepEqual(await read("qa/counts"), after);
        page.log("PASS Go controlled project UI", after);
        return;
    }
    const all = step === "all",
        visit = (name) => all || step === name;
    const visible = (selector) => "Array.from(document.querySelectorAll(" + JSON.stringify(selector) + ")).filter(e=>e.offsetWidth&&!e.closest('[hidden],[inert],[aria-hidden=true]'))";
    const text = (s, timeout) => page.wait("document.body.innerText.includes(" + JSON.stringify(s) + ")", timeout);
    const press = (s, scope = "button") => page.text(s, scope, false);

    const skuInput = '.ecs-product-drawer input[placeholder="如黑色 500ml"]';
    const pause = async (label) => {
        await page.sleep(430);
        page.log("PASS", label);
    };
    if (visit("create")) {
        await text("新建商品视觉", 130000);
        await page.sleep(1050);
        await page.shot("01-product");
        await page.upload('.ecs-start input[aria-label="添加商品参考图"]', ctx.photos);
        await page.wait("document.querySelectorAll('.commerce-reference-role-select').length===3 && !!document.querySelector('.ecs-product-bar-edit:not(:disabled)')", 35000);
        assert.equal(await page.eval("document.body.innerText.includes('status code 403')"), false, "文件未通过受控端点");
        if (ctx.resources) assert.equal(ctx.resources.size, 3);
        await pause("三张实际 PNG 经文件选择上传");
    }
    if (visit("profile")) {
        await page.click(".ecs-product-bar-edit");
        await page.fill('.ecs-product-drawer input[placeholder="例如：便携式香薰机"]', "海岚随行水瓶");
        await page.fill('.ecs-product-drawer input[placeholder="如蓝牙耳机"]', "水瓶");
        await page.fill('.ecs-product-drawer input[placeholder="功能、用途与使用场景"]', "深蓝色水瓶，白色圆形标记，日常随行。");
        await page.fill('.ecs-product-drawer input[placeholder="有依据的参数或使用优势"]', "圆形瓶身，蓝色瓶盖");
        await press("商品一致性", ".ecs-product-drawer summary");
        await page.fill('.ecs-product-drawer input[placeholder="如 A102 Pro"]', "QA100");
        await page.click(".ecs-product-drawer .ecs-identity-ref:nth-of-type(2) .ant-select");
        await page.sleep(550);
        await page.text("SKU 参考", ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option", false);
        await page.wait("document.querySelectorAll('.ecs-product-drawer .ecs-identity-ref')[1]?.innerText.includes('SKU 参考')");
        await press("SKU 与规格", ".ecs-product-drawer summary");
        await press("添加 SKU", ".ecs-product-drawer button");
        await page.fill(skuInput, "海蓝 500ml");
        await page.fill('.ecs-product-drawer input[placeholder="如曜石黑"]', "海蓝");
        await page.fill('.ecs-product-drawer input[placeholder="如 500 ml"]', "500ml");

        await page.click(".ecs-product-drawer .ecs-sku-binding .ant-select");
        await page.sleep(480);
        await page.text("专图 1", ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option", false);
        await page.wait("!!document.querySelector('.ecs-product-drawer .ecs-sku-binding .ecs-sku-preview')");
        await page.shot("02-sku");
        await page.click(".ecs-product-drawer .ant-drawer-close");
        await pause("SKU 实物参考绑定");
    }
    if (visit("scene")) {
        await press("详情图", ".ecs-scene");
        await page.wait(visible('button[aria-label="减少一张"]').concat(".length"));
        for (let i = 0; i < 30 && (await page.eval(visible('button[aria-label="减少一张"]').concat(".some(e=>!e.disabled)"))); i++) await page.click('.ecs-stepper button[aria-label="减少一张"]');
        await page.fill('.ecs-prompt textarea[aria-label="电商创作输入"]', "明亮浅色背景，保持瓶身原貌和图案，突出外观细节");
        if (await page.eval("document.querySelector('.ecs-model-picker')?.innerText.includes('选择图片模型')")) {
            await page.click(".ecs-model-picker");
            await page.sleep(480);
            await page.click(".canvas-model-picker-brand");
            await page.sleep(480);
            await page.click(".canvas-model-picker-option:not(:disabled)");
        }
        await page.wait("!document.querySelector('.ecs-model-picker')?.innerText.includes('选择图片模型') && document.querySelector('.ecommerce-plan-button')?.disabled===false", 30000);
        await page.text("保存草稿");
        await text("草稿已保存到服务端", 30000);
        if (ctx.resources) {
            const project = [...ctx.projects.values()].find((p) => p.draftJson && JSON.parse(p.draftJson).productName === "海岚随行水瓶");
            assert(project);
            const draft = JSON.parse(project.draftJson);
            ctx.projectId = project.id;
            ctx.primaryId = draft.references.find((r) => r.role === "primary")?.resourceId;
            assert.equal(draft.skus.length, 1);
            assert(draft.skus[0].resourceId);
            assert.equal(draft.references.length, 3);
            assert.equal(draft.count, 1);
            assert.equal(draft.imageType, "detail");
            page.log("PASS 保存项目", ctx.projectId, ctx.primaryId);
        }
    }
    if (visit("plan")) {
        await press("开始策划");
        await press("确认并策划", ".commerce-confirm-footer button");
        await text("按方案生成", 40000);

        await page.click('button[aria-label="第 1 张精确排版"]');
        await text("精确排版已开启");
        await page.shot("03-plan");
        await pause("真实方案与文字测量预检");
    }
    if (visit("render")) {
        ctx.failNextImage = true;
        await press("按方案生成", ".ecs-plan-order button");
        await text("重试", 40000);
        await page.shot("04-failed");
        await page.text("重试", ".commerce-output-card button");
        await text("待排版", 40000);
        await pause("受控失败后单项重试成功");
    }
    if (visit("layout")) {
        await press("精确排版", ".commerce-output-card button");
        await page.wait("document.querySelector('.ecs-precise-canvas canvas')?.width>0", 20000);
        await page.fill(".ecs-precise-controls textarea", "海岚随行水瓶\n温润的深蓝色");
        await text("本机草稿已保存");
        await page.shot("05-layout");
        await page.reload();
        await text("待排版", 45000);
        await page.wait("[...document.querySelectorAll('.commerce-output-delivery button')].some(e=>e.disabled&&e.innerText.includes('请先完成排版'))", 25000);
        await page.wait("document.body.innerText.includes('需确认排版后交付')&&!document.body.innerText.includes('全部完成，已保存到素材库，可导出')", 25000);
        await page.shot("layout-held");
        await pause("待排版作品重新加载后，整套交付仍禁用");
        await press("精确排版", ".commerce-output-card button");
        await text("已恢复本机排版草稿", 30000);
        assert.equal(await page.eval("document.querySelector('.ecs-precise-controls textarea').value"), "海岚随行水瓶\n温润的深蓝色");
        await pause("重新加载保留未保存排版");
    }
    if (visit("save")) {
        ctx.failFirstDeliveryCheck = true;
        await verifyPreview(page);
        await press("保存并采用成品");
        await text("重试检查", 35000);
        await page.text("重试检查");
        await text("文件检查通过");
        await text("商品质检");
        await page.shot("06-delivery");
        await pause("排版保存及技术检查单次重试");
    }
    if (visit("quality")) {
        await press("商品质检");

        await page.sleep(700);
        await press("获取检查报价");
        await page.sleep(530);
        await press("确认检查");
        await text("确认接受此版", 30000);
        await page.shot("07-visual");
        await press("确认接受此版");
        await text("人工已接受");
        await page.click(".ant-modal-close");
        await pause("质检报价和人工决定");
    }
    if (visit("versions")) {
        await page.click(".commerce-output-card .commerce-output-actions .ant-select");
        await page.sleep(500);
        await page.click('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option[title="生成原图"]');
        await text("待排版");
        await page.click(".commerce-output-card .commerce-output-actions .ant-select");
        await page.sleep(500);
        await page.click('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option[title="排版 V1"]');
        await text("人工已接受");
        await pause("切回底图后恢复已确认成品");
    }
    if (visit("download")) {
        const previous = new Set(readdirSync(page.downloadDir));
        await page.click('.commerce-output-card button[aria-label^="下载第"]');
        let name;
        for (let i = 0; i < 100 && !name; i++) {
            await page.sleep(160);
            name = readdirSync(page.downloadDir).find((n) => !previous.has(n) && n.endsWith(".png"));
        }
        assert(name, "未下载 PNG");
        const downloaded = readFileSync(join(page.downloadDir, name));
        const item = [...ctx.deliverables.values()].find((x) => x.adopted);
        assert(item && downloaded.equals(ctx.files.get(item.resourceId)), "下载应与采用的成品逐字节一致");
        page.log("PASS 原尺寸下载", name, downloaded.length);
    }
}

export async function responsive(page) {
    const change = async (dark) => {
        await page.click(".app-workspace-sidebar-account");
        await page.wait("!!document.querySelector('.workspace-topbar-account-theme [role=switch]')");
        await page.click(".workspace-topbar-account-theme [role=switch]");
        await page.wait("document.documentElement.classList.contains('dark')===" + dark);
        await page.click(".app-workspace-sidebar-account");
        await page.sleep(620);
    };
    const viewport = async (width, height) => page.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await change(false);
    await page.shot("08-light");
    try {
        await viewport(390, 844);
        await page.sleep(920);
        const bounds = await page.eval(
            "({window:innerWidth,root:document.documentElement.scrollWidth,card:document.querySelector('.commerce-output-card')?.getBoundingClientRect().width,overflow:document.querySelector('.commerce-output-card')?.scrollWidth})",
        );
        page.log("窄屏测量", bounds);
        assert(bounds.card > 0 && bounds.root <= bounds.window + 1);
        await page.shot("09-mobile");
        await page.text("商品质检", ".commerce-output-card button", false);
        await page.wait("document.querySelector('.ecs-quality-review')?.offsetWidth>0");
        await page.sleep(700);
        await page.shot("10-mobile-review");
        await page.click(".ant-modal-close");
    } finally {
        await viewport(1520, 1000);
        await page.sleep(700);
    }
    await change(true);
    page.log("PASS 深浅切换及窄屏质检");
}
