// Exercise the actual drawer, confirmation dialogs and native browser download.
// This fixture only supplies HTTP state transitions. Queue admission and debits
// are tested against the real service separately, never inferred from this mock.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { registerMedia } from "./ecommerce-media-e2e.mjs";

const base = "/ecommerce/batches";
const amount = 1_000_000;
const conflict = (msg) => Response.json({ code: 409, msg, data: null }, { status: 409 });

function quote(body, ctx) {
    const existing = ctx.qaBatch;
    const identity = JSON.stringify(body);
    if (existing && ctx.qaBatchKey === body.idempotencyKey) return identity === ctx.qaBatchRequest ? { batch: existing } : conflict("重复报价的内容已变化");
    assert.ok(body.idempotencyKey && body.items.length && body.name);
    const id = "qa-batch-" + (ctx.qaBatchSerial = (ctx.qaBatchSerial ?? 0) + 1);
    const now = new Date().toISOString();
    const seen = new Set();
    const items = body.items.map(({ projectId, revision, imageId, layoutMode, request }, index) => {
        const project = ctx.projects.get(projectId);
        assert.ok(project && project.revision === revision, "报价必须指向已保存的当前版本");
        const draft = JSON.parse(project.draftJson);
        const slot = JSON.parse(project.planJson).images.find((img) => img.id === imageId);
        assert.ok(slot && !slot.taskId && slot.layoutMode === layoutMode);
        assert.equal(request.ecommerceProjectId, projectId);
        assert.equal(request.kind, "image");
        assert.ok(request.references.some((ref) => draft.references.some((r) => r.role === "primary" && r.resourceId === ref.resourceId)));
        assert.ok(!request.references.some((ref) => draft.references.some((r) => r.resourceId === ref.resourceId && r.role === "sku" && !draft.skus.some((s) => s.resourceId === ref.resourceId && s.id === slot.skuId))));
        const isSample = body.sampleFirst && !seen.has(projectId);
        seen.add(projectId);
        return {
            id: id + "-" + index,
            projectId,
            imageId,
            projectName: draft.productName,
            imageName: "主图 " + (index + 1),
            skuId: slot.skuId,
            language: draft.language,
            groupId: "main",
            layoutMode,
            status: "pending",
            amountMicrocredits: amount,
            isSample,
        };
    });
    ctx.qaBatchKey = body.idempotencyKey;
    ctx.qaBatchRequest = identity;
    ctx.qaBatchActions = [];
    ctx.qaBatch = { id, name: body.name, sampleFirst: body.sampleFirst, approved: false, concurrency: body.concurrency, version: 1, status: "quoted", createdAt: now, updatedAt: now, items, usedMicrocredits: 0, amountMicrocredits: items.length * amount };
    return { batch: ctx.qaBatch };
}

function settle(ctx, item, failed = false) {
    const row = ctx.qaBatch;
    const project = ctx.projects.get(item.projectId);
    const plan = JSON.parse(project.planJson);
    const slot = plan.images.find((img) => img.id === item.imageId);
    assert.ok(slot && (!slot.taskId || (item.status === "failed" && slot.taskId === item.taskId)), "不能覆盖已生成的图位");
    const taskId = item.id + "-v" + (item.taskId ? 2 : 1);
    assert.ok(!ctx.tasks.has(taskId));
    const stamp = new Date().toISOString();
    const task = {
        id: taskId,
        projectId: project.id,
        type: "canvas_image",
        operation: "image",
        status: failed ? "failed" : "succeeded",
        progress: failed ? 0 : 100,
        createdAt: stamp,
        updatedAt: stamp,
        prompt: slot.prompt,
        model: slot.imageModel,
        inputJson: JSON.stringify({ metadata: { ecommerceProjectId: project.id, ecommerceBatchId: row.id, ecommerceBatchItemId: item.id } }),
    };
    slot.taskId = taskId;
    item.taskId = taskId;
    item.status = task.status;
    if (failed) {
        item.message = task.error = "受控失败，允许仅重试此项";
    } else {
        delete item.message;
        // Two logical slots intentionally reuse a resource. Their manifest rows
        // must remain separate while the ZIP contains a single copy of its bytes.
        const primary = JSON.parse(project.draftJson).references.find((ref) => ref.role === "primary").resourceId;
        const original = ctx.resources.get(primary);
        const id = row.id + "-image-" + (item.isSample ? "sample" : "rest");
        const assetId = "asset-" + id;
        if (!ctx.resources.has(id)) registerMedia(ctx, ctx.files.get(primary), { id, assetId, mimeType: original.mimeType, width: original.width, height: original.height });
        item.resourceId = id;
        task.resultJson = JSON.stringify({ images: [{ storageKey: "resource:" + id, resourceId: id, dataUrl: "", width: original.width, height: original.height }] });
        task.outputs = [{ outputIndex: 0, mediaType: "image", materializedAssetId: assetId }];
        row.usedMicrocredits += item.amountMicrocredits;
        assert.ok(row.usedMicrocredits <= row.amountMicrocredits);
    }
    ctx.tasks.set(taskId, task);
    ctx.projects.set(project.id, { ...project, revision: project.revision + 1, planJson: JSON.stringify(plan), updatedAt: stamp });
}

export async function batchResponse({ method, path, body }, ctx) {
    if (method === "GET" && path === base) {
        if (!ctx.qaBatch) return { batches: [] };
        const { items: _, ...summary } = ctx.qaBatch;
        return { batches: [summary] };
    }
    if (method === "POST" && path === base + "/quote") return quote(body, ctx);
    const row = ctx.qaBatch;
    if (!row) return;
    const route = base + "/" + row.id;
    if (method === "GET" && path === route) return { batch: row };
    if (method !== "POST" || path !== route + "/control") return;
    if (body.version !== row.version) return conflict("批次版本已变化，请重新核对");
    const { action } = body;
    const allowed = { start: "quoted", pause: "running", resume: "paused", approve: "awaiting_approval", retry_failed: "partial" };
    if (row.status !== allowed[action]) return conflict("该操作已处理或批次状态已变化");
    if (["start", "approve", "retry_failed"].includes(action)) assert.equal(body.maxChargeMicrocredits, row.amountMicrocredits);
    if (action === "start") row.status = "running";
    if (action === "pause") row.status = "paused";
    if (action === "resume") {
        for (const item of row.items.filter((i) => i.isSample)) settle(ctx, item);
        row.status = "awaiting_approval";
    }
    if (action === "approve") {
        assert.ok(row.items.every((i) => (i.isSample ? i.resourceId : !i.taskId)));
        row.approved = true;
        const remaining = row.items.filter((i) => !i.isSample);
        for (const item of remaining) settle(ctx, item, item === remaining.at(-1));
        row.status = "partial";
    }
    if (action === "retry_failed") {
        for (const item of row.items.filter((i) => i.status === "failed")) settle(ctx, item);
        row.status = "completed";
    }
    ctx.qaBatchActions.push(action);
    row.updatedAt = new Date().toISOString();
    row.version++;
    return { batch: row };
}

async function openDrawer(page, projectId, history = false) {
    await page.goto("/ecommerce?project=" + encodeURIComponent(projectId));
    const entry = 'button[aria-label="批量生产"]:not(:disabled)';
    await page.wait(`!!document.querySelector('${entry}')`, 60000);
    await page.click(entry);
    await page.wait("!!document.querySelector('.ec-batch-space')", 40000);
    await page.sleep(700);
    if (history) await page.text("批次记录", ".ec-batch-nav button");
}

async function expectState(page, text) {
    await page.wait(`document.querySelector(".ec-batch-information")?.textContent.includes(${JSON.stringify(text)}) && !!document.querySelector(".ec-batch-history button:not(:disabled)")`, 30000);
}

async function confirm(page, label, okText = label) {
    await page.text(label, ".ec-batch-progress .ec-batch-actions button", false);
    await page.sleep(600);
    await page.wait("document.querySelector('.ant-modal-footer button.ant-btn-primary:not(:disabled)')?.offsetWidth");
    const submit = await page.eval("(()=>{const b=document.querySelector('.ant-modal-footer button.ant-btn-primary:not(:disabled)');const label=b.innerText.replace(/\\s/g,'');if(label===" + JSON.stringify(okText) + ")b.click();return label})()");
    assert.equal(submit, okText);
    await page.sleep(900);
}

async function checkZip(page, ctx) {
    const names = () => readdirSync(page.downloadDir).filter((s) => /^batch-1(?: \(\d+\))?\.zip$/.test(s));
    const previous = new Set(names());
    const count = ctx.batchArchives?.length || 0;
    await page.text("批量下载", ".ec-batch-progress button");
    await page.wait("document.querySelector('.ecs-batch-delivery [role=status]')?.textContent.includes('可下载 3 项')");
    await page.sleep(600);
    await page.text("下载 ZIP", ".ecs-batch-delivery button");
    let file;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline && !(file = names().find((name) => !previous.has(name)))) await page.sleep(150);
    assert.ok(file, "未发现浏览器新下载的批量 ZIP");
    const bytes = readFileSync(join(page.downloadDir, file));
    assert.equal(ctx.batchArchives.length, count + 1);
    const receipt = ctx.batchArchives.at(-1);
    assert.equal(receipt.batchId, ctx.qaBatch.id);
    assert.equal(receipt.bytes, bytes.length);
    const files = unzipSync(bytes);
    const rows = JSON.parse(new TextDecoder().decode(files["质检报告.json"]));
    const csv = new TextDecoder().decode(files["交付清单.csv"]);
    assert.equal(csv.trim().split(/\r?\n/).length, 4);
    assert.deepEqual(
        rows.map((row) => row.itemId),
        ctx.qaBatch.items.map((item) => item.id),
    );
    assert.equal(Object.keys(files).length, 4);
    for (const [i, row] of rows.entries()) {
        assert.equal(row.resourceId, ctx.qaBatch.items[i].resourceId);
        assert.ok(csv.includes(row.itemId) && csv.includes(row.path));
        assert.deepEqual(Buffer.from(files[row.path]), ctx.files.get(row.resourceId));
    }
    page.log("批量 ZIP 已由浏览器写入并验字节", { bytes: bytes.length, files: receipt.fileCount, rows: rows.length });
}

// Two isolated browser profiles share only the controlled account/API. No page
// store injection is used. Device B reads the server receipt after A leaves.
export async function batchJourney(page, ctx, other) {
    assert.ok(other && other !== page, "请使用第二个独立浏览器配置");
    const sourceId = ctx.projectId;
    assert.ok(sourceId && ctx.projects.has(sourceId));
    const source = ctx.projects.get(sourceId);
    const sourceSnapshot = source.planJson;
    await openDrawer(page, sourceId);
    await page.sleep(750);
    await page.text("加入当前商品", ".ec-batch-setup button");
    await page.click(".ec-batch-planning summary");
    const qty = '.ec-batch-planning input[aria-label="每版张数"]';
    await page.fill(qty, "3");
    const noCopy = '.ec-batch-planning input[type="checkbox"]';
    if (!(await page.eval(`document.querySelector('${noCopy}')?.checked`))) await page.click(".ec-batch-planning .ant-checkbox-wrapper");
    await page.wait("document.querySelector('.ec-batch-planning')?.textContent.includes('共 3 张')");
    await page.text("创建并选用新方案", ".ec-batch-planning button");
    await page.wait("document.querySelector('.ec-batch-setup')?.textContent.includes('3 张待生成') && !document.querySelector('.ec-batch-planning')?.open");
    await page.fill('.ec-batch-setup input[aria-label="批次名称"]', "回归验收三张图");
    await page.text("核对整批费用", ".ec-batch-setup button");
    await expectState(page, "待确认费用");
    const row = ctx.qaBatch;
    assert.equal(row.items.length, 3);
    assert.ok(row.items.every((item) => item.projectId !== sourceId && !item.taskId));
    assert.equal(ctx.projects.get(sourceId).planJson, sourceSnapshot);
    await confirm(page, "确认费用并试做", "确认并开始");
    await expectState(page, "生产中");
    await page.text("暂停后续派发", ".ec-batch-progress button");
    await expectState(page, "已暂停");
    assert.ok(row.items.every((item) => !item.taskId));
    await page.shot("batch-paused");
    await page.goto("/ecommerce");
    await openDrawer(other, sourceId, true);
    await expectState(other, "已暂停");
    await confirm(other, "继续生产");
    await expectState(other, "待核对样稿");
    assert.equal(row.items.filter((i) => i.taskId).length, 1);
    await other.shot("batch-approval-device-b");
    await confirm(other, "确认样稿并继续");
    await expectState(other, "部分完成");
    await other.wait("document.querySelectorAll('.ec-batch-item .ec-batch-stats [data-issue=true]').length===1");
    const before = row.items.map((item) => ({ ...item }));
    assert.equal(before.filter((i) => i.status === "failed").length, 1);
    await other.shot("batch-retry");
    await confirm(other, "仅重试失败项");
    await expectState(other, "生成完成");
    assert.deepEqual(ctx.qaBatchActions, ["start", "pause", "resume", "approve", "retry_failed"]);
    for (const [i, item] of row.items.entries()) {
        assert.equal(item.status, "succeeded");
        if (before[i].status === "succeeded") assert.deepEqual([item.resourceId, item.taskId], [before[i].resourceId, before[i].taskId]);
        else assert.notEqual(item.taskId, before[i].taskId);
    }
    assert.equal(ctx.projects.get(sourceId).planJson, sourceSnapshot);
    await other.wait("document.querySelector('.ec-batch-progress progress')?.value===3");
    await other.shot("batch-complete");
    other.log("批次状态与回执", { actions: ctx.qaBatchActions, retained: 2, retried: 1, version: row.version });
    await checkZip(other, ctx);
}

async function queueHistory(page, projectId, count) {
    await openDrawer(page, projectId);
    await page.text("策划和质检", ".ec-batch-nav button");
    await page.wait("document.querySelector('.ecs-queue')?.textContent.includes(" + JSON.stringify("完成 " + count + "/" + count) + ")", 60000);
}

async function option(page, label, value) {
    const field = 'input[aria-label="' + label + '"]';
    const selector = JSON.stringify(field);
    await page.wait("document.querySelector(" + selector + ")?.offsetWidth>0");
    await page.eval("(()=>{const el=document.querySelector(" + selector + "); for(const type of ['mousedown','mouseup','click'])el.dispatchEvent(new MouseEvent(type,{bubbles:true,button:0,cancelable:true,view:window}));})()");
    await page.sleep(500);
    await page.text(value, ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option", false);
}

// The browser process really exits while the local API still owns pending items.
// Database recovery and the billing ledger are covered by the Go tests.
export async function queueJourney(page, ctx, reopen) {
    const projectId = ctx.qaBatch?.items[0]?.projectId;
    assert(projectId);
    const before = ctx.counters.qualitySubmissions || 0;
    ctx.queueDelayMs = 5000;
    await page.goto("/ecommerce?project=" + encodeURIComponent(projectId));
    await page.wait("document.querySelectorAll('.commerce-output-card-check input').length===3", 60000);
    await page.text("全选当前结果", "button", false);
    await page.text("批量质检", ".commerce-output-delivery button");
    await page.sleep(700);
    await page.text("批量核价", ".ant-modal button");
    await page.wait("document.querySelector('.ant-modal')?.textContent.includes('确认检查 3 张')");
    await page.shot("queue-before-close");
    await page.text("确认检查 3 张", ".ant-modal button");
    await page.wait("document.querySelector('.ant-modal')?.textContent.includes('完成 0/3')");
    const find = (kind) => Array.from(ctx.queues.values()).find((x) => x.queue.kind === kind)?.queue;
    const submitted = find("quality");
    assert.equal(submitted.status, "running");
    const qid = submitted.id;
    page = await reopen();
    await queueHistory(page, projectId, 3);
    assert.equal(find("quality").id, qid);
    assert.equal(find("quality").status, "completed");
    assert.equal(ctx.counters.qualitySubmissions, before + 3);
    await page.shot("queue-quality-recovered");
    page.log("质检关浏览器后恢复同一队列", qid);
    await page.text("准备商品", ".ec-batch-nav button");
    await page.text("加入当前商品", ".ec-batch-setup button");
    await page.click(".ec-batch-planning summary");
    await option(page, "方案准备方式", "AI 策划");
    await option(page, "交付语言", "英文");
    if (await page.eval("document.querySelector('input[aria-label=方案分辨率]')?.closest('.ant-select')?.textContent.includes('auto')")) await option(page, "方案分辨率", "1k");
    await page.text("保存草稿并核价", ".ec-batch-planning button", false);
    await page.wait("document.querySelector('.ec-batch-planning')?.textContent.includes('确认策划 2 项')");
    await page.shot("queue-ai-preflight");
    await page.text("确认策划 2 项", ".ec-batch-planning button", false);
    await page.wait("document.querySelector('.ecs-queue')?.textContent.includes('完成 0/2')");
    const planning = find("planning");
    assert.equal(planning.status, "running");
    const pid = planning.id;
    page = await reopen();
    await queueHistory(page, projectId, 2);
    const done = find("planning");
    assert.equal(done.id, pid);
    assert.equal(done.status, "completed");
    assert.equal(new Set(done.items.map((x) => x.projectId)).size, 2);
    assert.equal(new Set(done.items.map((x) => x.taskId)).size, 2);
    const langs = done.items.map((x) => {
        const p = ctx.projects.get(x.projectId);
        const language = JSON.parse(p.draftJson).language;
        assert(JSON.parse(p.planJson).images.every((i) => i.language === language));
        return language;
    });
    assert.deepEqual(langs.sort(), ["en", "zh-CN"]);
    await page.shot("queue-ai-recovered");
    page.log("策划关浏览器后恢复同一队列", pid, langs);
}

/** Two Chrome profiles and two independent server sessions. This path is
 * permitted only for the explicit local Go fixture on the loopback proxy.
 */
export async function concurrentReview(page, other, ctx) {
    assert.equal(process.env.WSYH_QA_GO, "39173");
    const checkpoint = ctx.requests.length;
    const api = (p, name) => p.eval("fetch('/api/" + name + "',{credentials:'same-origin'}).then(r=>r.json()).then(r=>r.data)");
    const before = await api(page, "qa/counts");
    const ledger = await api(page, "wallet");
    assert.equal(ledger.account.reservedMicrocredits, 0);
    assert.equal(before?.checks, 2);
    assert.equal(before?.images, 2);
    assert.equal(before?.plans, 1);
    assert.equal((await api(page, "auth/session")).user.id, "qa-buyer");
    const id = await page.eval("new URLSearchParams(location.search).get('project')");
    assert(/^[A-Za-z0-9_-]+$/.test(id));
    const delivery = (await api(page, "ecommerce/projects/" + id + "/deliverables")).find((x) => x.adopted);
    assert(delivery && delivery.version === 1 && delivery.assetId);
    await other.goto("/api/qa/session?device=b");
    assert.equal((await api(other, "auth/session")).user.id, "qa-buyer");
    await other.goto("/ecommerce?project=" + encodeURIComponent(id));
    const pair = [page, other];
    await Promise.all(pair.map((p) => p.wait("document.querySelector('.commerce-output-card')?.innerText.includes('排版 V1')&&document.querySelector('.commerce-output-card')?.innerText.includes('未检查')", 120000)));
    for (const p of pair) {
        const row = (await api(p, "ecommerce/projects/" + id + "/deliverables")).find((x) => x.adopted);
        assert.equal(row?.id, delivery.id);
        assert.equal(row?.assetId, delivery.assetId);
    }
    await Promise.all(pair.map((p) => p.expectWallet(ledger)));
    await Promise.all(pair.map((p) => p.text("商品质检", ".commerce-output-card button", false)));
    await Promise.all(pair.map((p) => p.wait("document.querySelector('.ant-modal')?.innerText.includes('获取检查报价')")));
    await Promise.all(pair.map((p) => p.text("获取检查报价", ".ant-modal button")));
    await Promise.all(pair.map((p) => p.wait("document.querySelector('.ant-modal')?.innerText.includes('确认检查')")));
    assert.deepEqual(await api(page, "qa/counts"), before);
    await Promise.all(pair.map((p) => p.text("确认检查", ".ant-modal button", false)));
    await Promise.all(
        pair.map(async (p) => {
            await p.sleep(1500);
            if (await p.eval("document.querySelector('.ant-modal')?.innerText.includes('提交结果待核对')")) await p.text("重新读取", ".ant-modal button");
            await p.wait("document.querySelector('.ant-modal')?.innerText.includes('确认接受此版')", 70000);
        }),
    );
    const receipts = await Promise.all(pair.map((p) => p.eval("document.querySelector('.ecs-quality-meta details code')?.innerText||document.querySelector('.ecs-quality-meta details code')?.textContent")));
    assert(receipts[0] && receipts[0] === receipts[1], "两端应显示同一个已核对任务");
    const after = await api(page, "qa/counts");
    assert.deepEqual(after, { ...before, checks: before.checks + 1 });
    const receiptsAfter = await api(page, "wallet");
    const charge = ledger.account.availableMicrocredits - receiptsAfter.account.availableMicrocredits;
    assert.equal(charge, 100000);
    assert.equal(receiptsAfter.account.reservedMicrocredits, 0);
    assert.equal(receiptsAfter.total, ledger.total + 1);
    assert.equal(receiptsAfter.entries[0].chargedMicrocredits, charge);
    await Promise.all(pair.map((p) => p.expectWallet(receiptsAfter)));
    const calls = ctx.requests.slice(checkpoint);
    for (const action of ["quote", "submit"]) assert.equal(calls.filter((r) => r === "POST /ecommerce/projects/" + id + "/quality/" + action).length, 2);
    await Promise.all(pair.map((p, i) => p.shot("go-device-" + (i ? "b" : "a"))));
    page.log("PASS 两个独立浏览器并发确认同一成品质检", { before, after, task: receipts[0], sameTask: true, chargedMicrocredits: charge });
}
