// Local-only backing records for the real /canvas, /remake and /digital-human routes.
// No provider, user store, React state or application module is replaced on the page.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerMedia } from "./ecommerce-media-e2e.mjs";

const now = () => new Date().toISOString();
const record = (id, kind, name, data) => ({ id, kind, name, data, version: 1, createdAt: now(), updatedAt: now() });
const recordId = () => randomUUID().replaceAll("-", "");
const demoVoice = "请看这件商品的正面和细节。";
const demoPerson = "演示讲解员";
const videoTemplate = "演示商品展示";
const imageTemplate = "演示构图";
const saveName = "影棚验收构图";
const error = (status, msg) => Response.json({ code: status, data: null, msg }, { status });

function template(id, kind, name, view) {
    const prompt = "按主图还原{{商品}}的外观与包装。" + view;
    const shot = { id: "one", title: view, prompt, startMs: 0, endMs: 0, ...(kind === "video" ? { durationMs: 4000, motion: "固定机位" } : {}) };
    return record(id, "template", name, { kind, origin: "commerce", slots: ["商品"], plan: { kind, summary: name, prompt, shots: [shot] } });
}

function fixture(ctx) {
    ctx.associationAccounts ??= new Map();
    let data = ctx.associationAccounts.get(ctx.userId);
    if (!data) {
        data = {
            canvases: new Map(),
            mutations: new Map(),
            records: [template("qa-goods-hero", "image", imageTemplate, "正面居中"), template("qa-goods-detail", "image", "演示细节", "侧面近景"), template("qa-goods-scene", "video", videoTemplate, "居中展示商品")],
        };
        ctx.associationAccounts.set(ctx.userId, data);
    }
    return data;
}

function ensurePersona(ctx, data) {
    if (data.records.some((item) => item.kind === "persona")) return;
    const image = ctx.files.get(ctx.primaryId) || ctx.files.values().next().value;
    if (!image) return;
    const photo = registerMedia(ctx, image, { name: "验收占位图.png" }).id;
    data.records.push(
        record("qa-presenter", "persona", demoPerson, {
            source: "original",
            consent: true,
            identity: "原创虚拟讲解员",
            appearance: "演示造型",
            performance: "正面讲解",
            background: "",
            lockBackground: true,
            camera: "",
            speed: "1",
            voiceInstructions: "",
            imageResourceId: photo,
            outfits: [{ id: "outfit", name: "验收造型", imageResourceId: photo }],
        }),
    );
}

function writeCanvas(data, id, request) {
    if (!request?.mutationId || !Array.isArray(request.operations)) return error(400, "缺少画布操作");
    const key = id + ":" + request.mutationId;
    if (data.mutations.has(key)) return data.mutations.get(key);
    const prior = data.canvases.get(id);
    if (prior && request.baseRevision !== undefined && request.baseRevision !== prior.revision) return error(409, "画布版本冲突");
    const canvas = structuredClone(prior || { id, title: "验收画布", revision: 0, nodes: [], connections: [], createdAt: now() });
    for (const op of request.operations) {
        if (op.type === "create_canvas" && op.id === id && !prior) Object.assign(canvas, op.patch);
        else if (op.type === "create_node") {
            if (canvas.nodes.some((n) => n.id === op.node.id)) return error(409, "重复插入节点");
            canvas.nodes.push(op.node);
        } else if (op.type === "set_field") canvas[op.field] = op.value;
        else if (op.type === "patch_node") {
            const node = canvas.nodes.find((n) => n.id === op.id);
            if (!node) return error(404, "找不到节点");
            for (const [path, value] of Object.entries(op.patch)) {
                const parts = path.split(".");
                if (parts.some((k) => ["__proto__", "constructor", "prototype"].includes(k))) return error(400, "属性不合法");
                const leaf = parts.pop();
                const obj = parts.reduce((cursor, part) => (cursor[part] ??= {}), node);
                obj[leaf] = value;
            }
        } else return error(400, "验收只接受实际移交所需的画布操作");
    }
    canvas.updatedAt = now();
    canvas.revision++;
    data.canvases.set(id, canvas);
    const receipt = { project: { id, title: canvas.title, revision: canvas.revision, createdAt: canvas.createdAt, updatedAt: canvas.updatedAt }, mutationId: request.mutationId };
    data.mutations.set(key, receipt);
    return receipt;
}

export async function associationsResponse({ method, path, body, query }, ctx) {
    const data = fixture(ctx);
    if (path === "/creative-library") {
        if (method === "GET") {
            if (query.get("kind") === "persona") ensurePersona(ctx, data);
            return data.records.filter((item) => item.kind === query.get("kind"));
        }
        if (method === "POST") {
            if (!["template", "performance", "remake"].includes(body?.kind) || !body.data || !body.name) return error(400, "记录格式错误");
            const row = record(recordId(), body.kind, body.name, body.data);
            data.records.unshift(row);
            return row;
        }
    }
    const versions = path.match(/^\/creative-library\/([^/]+)\/versions$/);
    if (versions && method === "GET") return data.records.filter((item) => item.id === versions[1]);
    if (path === "/user-data/snapshot" && method === "GET") return { projects: [...data.canvases.values()], assets: [...ctx.assets.values()] };
    if (path === "/canvas-projects" && method === "GET") {
        const projects = [...data.canvases.values()].map(({ nodes, ...row }) => ({ ...row, nodeCount: nodes.length, previewNodes: nodes.slice(0, 5) }));
        return { projects, total: projects.length, page: 1, pageSize: 50, hasMore: false };
    }
    const canvas = path.match(/^\/canvas-projects\/([^/]+)(?:\/([^/]+))?$/);
    if (canvas) {
        const [, id, op] = canvas;
        const item = data.canvases.get(id);
        if (method === "PATCH" && op === "operations") return writeCanvas(data, id, body);
        if (method === "GET" && op === "sync-status") return { serverTime: now(), revision: item?.revision || 0, leases: [] };
        if (method === "GET" && !op) return item ? { project: item } : error(404, "无此验收画布");
    }
    return undefined;
}

const field = JSON.stringify;
async function waitForRecord(page, read, label) {
    const stop = Date.now() + 30000;
    while (Date.now() < stop) {
        const value = read();
        if (value) return value;
        await page.sleep(120);
    }
    throw new Error("未找到受控回执：" + label);
}

async function button(page, label, parent = "") {
    const selector = (parent ? parent + " " : "") + "button";
    await page.wait("[...document.querySelectorAll(" + field(selector) + ")].some(b=>!b.disabled&&b.getClientRects().length&&!b.closest('[hidden],[inert]')&&b.textContent.replace(/\\s/g,'')===" + field(label.replaceAll(" ", "")) + ")", 45000);
    await page.text(label, selector);
}

async function choose(page, control, label, expected) {
    const expression = "document.querySelector(" + field(control) + ")?.closest('.ant-select')";
    await page.wait("!!(" + expression + ")?.getClientRects().length");
    await page.eval(
        "(()=>{const host=" +
            expression +
            ";const trigger=host.querySelector('.ant-select-selector,.ant-select-content,.ant-select-input,input')||host;for(const type of ['mousedown','mouseup','click'])trigger.dispatchEvent(new MouseEvent(type,{bubbles:true,button:0,cancelable:true,view:window}));return true})()",
    );
    const options = ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option:not(.ant-select-item-option-disabled)";
    await page.wait("[...document.querySelectorAll(" + field(options) + ")].some(b=>b.getClientRects().length&&b.textContent.includes(" + field(label) + "))");
    await page.sleep(480);
    await page.text(label, options, false);
    await page.wait("(" + expression + ")?.textContent.includes(" + field(expected || label) + ")");
}

async function productPage(page, id, mode = "") {
    await page.goto("/ecommerce?project=" + encodeURIComponent(id) + mode);
    await page.wait("document.querySelector('.ecommerce-mode-panel:not([hidden]) .ecs-composer-head') && !document.body.innerText.includes('正在恢复商品创作')", 60000);
}

async function canvasJourney(page, ctx, project, plan, other) {
    const data = fixture(ctx);
    await productPage(page, project.id);
    await button(page, "作品", '[aria-label="切换商品创作视图"]');
    const preferred = Array.from(ctx.deliverables?.values() || []).find((row) => row.projectId === project.id && row.adopted && plan.images.some((image) => image.taskId === row.taskId));
    const image = (preferred && plan.images.find((image) => image.taskId === preferred.taskId)) || plan.images.find((image) => image.taskId && ctx.tasks.get(image.taskId)?.status === "succeeded");
    assert.ok(image, "成品转画布需要本轮已保存作品");
    const source = ctx.tasks.get(image.taskId)?.outputs?.find((row) => row.materializedAssetId);
    const expected = preferred?.assetId || source?.materializedAssetId;
    assert.ok(expected && ctx.assets.has(expected), "需使用已登记的真实资产");
    const checkbox = '.commerce-output-card[data-ecommerce-image-id="' + image.id + '"] .commerce-output-card-check';
    await page.wait("!!document.querySelector(" + field(checkbox) + ")?.getClientRects().length", 35000);
    if (!(await page.eval("document.querySelector(" + field(checkbox + " input") + ")?.checked"))) await page.click(checkbox + " .ant-checkbox-wrapper");
    await button(page, "转到画布", ".commerce-output-delivery");
    await page.wait("location.pathname.startsWith('/canvas/')&&!location.search.includes('handoff')&&document.querySelector('[data-node-id]')!==null", 60000);
    const pathname = await page.eval("location.pathname");
    const id = pathname.split("/").at(-1);
    const canvas = await waitForRecord(
        page,
        () => {
            const row = data.canvases.get(id);
            if (row?.nodes.some((n) => n.metadata?.assetId === expected)) return row;
        },
        "目标画布创建节点",
    );
    const inserted = canvas.nodes.filter((n) => n.metadata?.assetId === expected);
    assert.equal(inserted.length, 1);
    if (preferred && source?.materializedAssetId !== preferred.assetId) assert.ok(!canvas.nodes.some((n) => n.metadata?.assetId === source?.materializedAssetId), "不应带入未采用的底图");
    const nodeSelector = '[data-node-id="' + inserted[0].id + '"]';
    await page.wait("document.querySelectorAll(" + field(nodeSelector) + ").length===1", 30000);
    await other.goto(pathname);
    await other.wait("document.querySelectorAll(" + field(nodeSelector) + ").length===1", 60000);
    assert.equal(data.canvases.get(id).nodes.filter((n) => n.metadata?.assetId === expected).length, 1);
    await other.shot("commerce-canvas-reload");
    page.log("已采用商品作品转入画布并重新加载，仅持久化一个目标节点", { adopted: !!preferred, asset: expected, revision: canvas.revision });
}

async function presenterJourney(page, ctx, project, primary) {
    const data = fixture(ctx);
    ensurePersona(ctx, data);
    assert.ok(
        data.records.some((row) => row.kind === "persona"),
        "缺少本地演示数字人",
    );
    await productPage(page, project.id, "&mode=video");
    await button(page, "使用模板", '[aria-label="商品视频创作来源"]');
    const editor = ".ecs-video-studio .ecs-template-shots";
    const voice = editor + ' input[aria-label="第1镜旁白"]';
    await page.wait("document.querySelector(" + field(voice) + ")?.getClientRects().length>0", 30000);
    const draft = JSON.parse(project.draftJson);
    const preview = await page.eval("document.querySelector(" + field(editor + ' textarea[aria-label="第1镜画面说明"]') + ").value");
    assert.ok(preview.includes(draft.productName) && !preview.includes("{{商品}}"), "视频模板需绑定当前商品");
    await page.fill(voice, demoVoice);
    await button(page, "采用并编辑分镜", ".ecs-video-studio");
    await button(page, "确认采用", ".ant-modal");
    await button(page, "数字人讲解", ".ecs-video-script");
    const dialog = ".ant-modal";
    await choose(page, dialog + ' [aria-label="选择数字人"]', demoPerson);
    await choose(page, dialog + ' [aria-label="讲解商品图"]', "商品主图");
    await page.wait("document.querySelector('.ant-modal .ant-modal-footer .ant-btn-primary')?.disabled===true");
    await page.click(".ant-modal .ant-checkbox-wrapper");
    await page.shot("commerce-human-consent");
    const previousCount = data.records.filter((r) => r.kind === "performance").length;
    await button(page, "保存草稿并打开数字人", dialog);
    await page.wait("location.pathname==='/digital-human'&&[...document.querySelectorAll('.dh-shot-script')].some(s=>s.textContent.includes(" + field(demoVoice) + "))", 60000);
    const id = await page.eval("new URLSearchParams(location.search).get('recordId')");
    const row = data.records.find((item) => item.kind === "performance" && item.id === id);
    assert.equal(data.records.filter((r) => r.kind === "performance").length, previousCount + 1);
    assert.equal(row?.data?.person?.id, "qa-presenter");
    assert.equal(row?.data?.segments?.length, 1);
    const segment = row.data.segments[0];
    assert.deepEqual([segment.text, segment.state, segment.productResourceId, segment.productConsent], [demoVoice, "ready", primary, true]);
    await page.shot("commerce-human-draft");
    page.log("视频模板关联本品，授权前锁定，数字人页面读取待制作讲解草稿", { segments: 1, consent: true });
}

async function remakeJourney(page, ctx, project, primary) {
    await productPage(page, project.id);
    await button(page, "方案", '[aria-label="切换商品创作视图"]');
    await button(page, "保存为模板", ".ecs-plan-zone");
    await page.fill('input[aria-label="模板名称"]', saveName);
    const current = fixture(ctx);
    const before = current.records.length;
    await button(page, "保存模板", ".ant-modal");
    const saved = await waitForRecord(page, () => current.records.length > before && current.records.find((item) => item.kind === "template" && item.name === saveName), "保存图片模板");
    assert.deepEqual(saved.data.slots, ["商品"]);
    assert.ok(saved.data.plan.shots.length > 0 && saved.data.plan.prompt.includes("{{商品}}"));
    assert.ok(!JSON.stringify(saved.data).includes(primary), "通用模板不得继承原商品图片编号");
    await button(page, "创作", '[aria-label="切换商品创作视图"]');
    await button(page, "使用模板", '[aria-label="商品图片创作来源"]');
    const editor = '.ecs-template-shots textarea[aria-label="第1张画面说明"]';
    await page.wait("document.querySelector(" + field(editor) + ")?.getClientRects().length>0", 35000);
    const draft = JSON.parse(project.draftJson);
    const text = await page.eval("document.querySelector(" + field(editor) + ").value");
    assert.ok(text.includes(draft.productName) && !text.includes("{{商品}}"), "模板未正确装入当前商品");
    await page.shot("commerce-template-preview");
    await button(page, "批量套用", '[aria-label="模板设置"]');
    await button(page, "一个商品 · 多套模板", '[aria-label="批量组合"]');
    await choose(page, '.ant-modal [aria-label="添加其他模板"]', "演示细节");
    await button(page, "去智能复刻核对", ".ant-modal");
    await page.wait("location.pathname==='/remake' && document.querySelector('.rm-template-note[role=status]') && document.body.innerText.includes('2 个模板 × 1 件商品')", 60000);
    const picked = await page.eval("Object.fromEntries(new URLSearchParams(location.search))");
    assert.equal(picked.productResourceId, primary);
    assert.ok(current.records.some((item) => item.kind === "template" && item.id === picked.templateId));
    await page.wait("[...document.querySelectorAll('input')].some(item=>item.value===" + field(draft.productName) + ")", 30000);
    await page.shot("commerce-remake-transfer");
    page.log("已保存通用模板，真实复刻工作台收到两套模板及一件当前商品", { templates: 2, products: 1 });
}

/** Runs after a real project has produced and adopted its final image. */
export async function associations(page, ctx, other) {
    const project = ctx.projects.get(ctx.projectId);
    assert.ok(project?.id, "缺少电商项目");
    const draft = JSON.parse(project.draftJson);
    const primary = draft.references.find((r) => r.role === "primary")?.resourceId;
    assert.ok(primary && ctx.resources.has(primary), "关联检查需要已保存的本商品主图");
    const plan = JSON.parse(project.planJson);
    const taskIds = [...ctx.tasks.keys()];
    const counters = ctx.counters.qualitySubmissions;
    const original = plan.images.map((image) => image.taskId);
    await presenterJourney(page, ctx, project, primary);
    await remakeJourney(page, ctx, project, primary);
    await canvasJourney(page, ctx, project, plan, other);
    assert.deepEqual([...ctx.tasks.keys()], taskIds, "跨工作台移交不应自动提交模型任务");
    assert.equal(ctx.counters.qualitySubmissions, counters, "移交不应触发自动质检");
    assert.deepEqual(
        JSON.parse(project.planJson).images.map((i) => i.taskId),
        original,
        "移交不得覆盖商品已有结果",
    );
    page.log("画布、讲解、模板与复刻移交完成，未新建生成或收费记录", { tasks: taskIds.length });
}
