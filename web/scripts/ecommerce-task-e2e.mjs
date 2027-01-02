// Only the isolated Chrome harness imports this deterministic provider.
// It never opens a network connection or uses the application's configured channels.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerMedia } from "./ecommerce-media-e2e.mjs";
import { quality } from "./ecommerce-project-e2e.mjs";

const timestamp = () => new Date().toISOString();
const fail = (status, msg) => Response.json({ code: status, data: null, msg, details: { taskCreated: false } }, { status });
const angles = ["正面居中", "侧面近景", "斜俯视角", "局部特写", "日常陈列"];
const components = ["标题导语", "细节放大窗", "卖点总览", "场景注释", "留白收束"];
const slogans = ["好物相伴", "细节有心", "随心出发", "贴近日常", "轻松随行"];

function planFor(draft) {
    const groups = draft.productionGroups?.flatMap((group) => Array(group.count).fill(group));
    const variants = draft.imageType === "sku" ? draft.skus.flatMap((sku) => Array(sku.count).fill(sku)) : [];
    const screens = draft.referenceMode === "detail" ? draft.layoutReferences : [];
    const count = screens.length || draft.count;
    const images = Array.from({ length: count }, (_, i) => {
        const group = groups?.[i];
        const purpose = group?.id || draft.imageType;
        const imageType = purpose === "set" ? (i ? "secondary" : "main") : purpose;
        const action = angles[i % angles.length];
        const view = action + "，保留商品轮廓和标识，第" + (i + 1) + "个角度";
        const source = screens[i];
        return {
            id: "image-" + (i + 1),
            imageType,
            groupId: group?.id,
            skuId: variants[i]?.id,
            goal: ["整体识别", "细节展示", "日常使用", "外观对照"][i % 4],
            theme: action,
            composition: view,
            mainVisual: action + "呈现实物外观",
            language: draft.language,
            platform: draft.platform,
            imageModel: draft.imageModel,
            ratio: group?.ratio || draft.ratio,
            resolution: draft.resolution,
            lighting: "窗边自然柔光，保留商品本色",
            fidelity: "以商品原图和本款实拍为准",
            prompt: "对照商品原图，保留商品外观，" + view + "，浅色背景与柔和侧光。",
            negativePrompt: "不加入其他商品或品牌",
            copy: draft.noText ? "" : draft.language?.startsWith("en") ? "Made for everyday" : slogans[i % slogans.length],
            performanceAngle: (i % 2 ? "场景体验" : "可见设计") + "｜以商品参考中的可见外形和展示方式为依据",
            informationComponent: (draft.noText ? "无文字陈列" : components[i % components.length]) + "｜主体居中，上方预留标题区域，保持两侧安全边距",
            referenceScreen: source && { sourceResourceId: source.resourceId, screenIndex: i + 1, top: 0, bottom: 1, content: "整体形态", layout: "主体靠中，两侧留白", visual: "自然光与浅色背景", sourceCopy: "" },
        };
    });
    return {
        productSummary: draft.productName || "受控商品样例",
        visualStrategy: "自然柔光，保持商品原色与包装",
        referenceSummary: "参考图仅提供构图和光线，商品外观以当前原图为准。",
        confirmedFacts: [draft.productName].filter(Boolean),
        uncertainFacts: [],
        qualityChecks: ["逐图核对真实商品外形和文字"],
        images,
    };
}

function textFor(ctx, task) {
    const { metadata = {}, referenceImages } = JSON.parse(task.inputJson);
    const draft = metadata.ecommerceDraft || JSON.parse(ctx.projects.get(task.projectId)?.draftJson || "{}");
    switch (metadata.stage) {
        case "planning":
            if (!draft.imageType || !draft.imageModel || !Number.isInteger(draft.count) || draft.count < 1 || draft.count > 30) throw new Error("受控策划缺少当前商品参数");
            return planFor(draft);
        case "product-understanding":
            return { category: draft.category || "日用品", visibleDescription: "日常用品，外观和颜色以商品实拍为准" };
        case "creative-directions": {
            const recommendationId = randomUUID();
            const directions = ["自然日光", "简约陈列", "细节近景", "日常场景"].map((name, index) => ({ id: "qa-direction-" + index, name, summary: name + "下展示产品原貌", tags: ["自然光", "保留本色"] }));
            ctx.directions.set(recommendationId, directions);
            return { recommendationId, directions, productCategory: draft.category || "日用品", evidence: [], retrievalStatus: "ready", styleLibrary: [] };
        }
        case "video-script":
            return { shots: [{ goal: "展示商品", description: "自然光下正面展示商品外观", camera: "缓慢推进", seconds: 5, voiceover: "轻松随行，贴近日常。", ...(referenceImages?.length ? { source: 1 } : {}) }] };
        default:
            throw new Error("受控任务不支持此阶段");
    }
}

function complete(ctx, task) {
    if (task.status !== "queued") return;
    const isImage = task.type === "canvas_image";
    const shouldFail = isImage ? ctx.failNextImage : ctx.failNextPlan;
    if (shouldFail) {
        if (isImage) ctx.failNextImage = false;
        else ctx.failNextPlan = false;
        Object.assign(task, { status: "failed", stage: "受控失败", error: "本地任务模拟失败，可重试", completedAt: timestamp(), updatedAt: timestamp() });
        return;
    }
    if (isImage) {
        const assetId = "qa-image-" + randomUUID();
        const r = registerMedia(ctx, readFileSync(ctx.photos[2]), { assetId, name: "受控商品图" });
        const dataUrl = "/api/resources/" + r.id + "/file";
        task.resultJson = JSON.stringify({ images: [{ resourceId: r.id, storageKey: "resource:" + r.id, dataUrl, width: r.width, height: r.height, mimeType: r.mimeType, bytes: r.size }] });
        Object.assign(task, { previewUrl: dataUrl, previewKind: "image", resultState: "READY", mediaStage: "completed", outputs: [{ outputIndex: 0, mediaType: "image", materializedAssetId: assetId }] });
    } else {
        task.resultJson = JSON.stringify({ text: JSON.stringify(textFor(ctx, task)) });
    }
    Object.assign(task, { status: "succeeded", progress: 100, stage: "已完成", completedAt: timestamp(), updatedAt: timestamp() });
}

function submit(ctx, request, workbench = false) {
    const type = workbench ? "canvas_" + request.kind : request.type;
    const projectId = workbench ? request.ecommerceProjectId : request.projectId;
    if (!projectId || !ownedProject(ctx, projectId)) return fail(404, "找不到当前商品");
    if (!["canvas_text", "canvas_image"].includes(type)) return fail(400, "未配置该受控任务");
    const input = workbench
        ? {
              mode: request.kind,
              prompt: request.prompt,
              config: { ...request.parameters, model: request.model, channelId: request.channelId },
              metadata: {
                  source: "workbench",
                  ecommerceProjectId: projectId,
                  ecommerceSampleTaskId: request.ecommerceSampleTaskId,
                  ecommerceRoundId: request.ecommerceRoundId,
                  ecommerceImageId: request.ecommerceImageId,
                  ecommerceSourceTaskId: request.ecommerceSourceTaskId,
              },
              referenceImages: request.references?.map((ref) => ({ storageKey: "resource:" + ref.resourceId })) || [],
          }
        : request.input;
    const id = randomUUID();
    const task = {
        id,
        userId: ctx.userId,
        projectId,
        type,
        model: request.model,
        prompt: request.prompt,
        operation: request.operation || request.kind || "text",
        workbenchKind: workbench ? request.kind : undefined,
        inputJson: JSON.stringify(input),
        status: "queued",
        progress: 0,
        stage: "等待受控任务",
        attempts: 1,
        createdAt: timestamp(),
        startedAt: timestamp(),
        updatedAt: timestamp(),
    };
    ctx.tasks.set(id, task);
    ctx.counters.taskSubmissions = (ctx.counters.taskSubmissions ?? 0) + 1;
    if (ctx.taskDelayMs > 0) setTimeout(() => complete(ctx, task), ctx.taskDelayMs);
    else complete(ctx, task);
    return task;
}

// An in-memory coordinator, owned by the fixture server and shared by independent
// Chrome profiles. Timers run after the page closes. No request can leave this fixture.
const conflict = (msg) => fail(409, msg);
const keyOf = (value) =>
    JSON.stringify(value, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.keys(v)
                      .sort()
                      .map((k) => [k, v[k]]),
              )
            : v,
    );
const ownedProject = (ctx, id) => {
    const p = ctx.projects.get(id);
    return p?.userId === ctx.userId ? p : undefined;
};

function claim(ctx, body) {
    const { sourceProjectId, sourceRevision, draft, retryTaskId } = body;
    const source = ownedProject(ctx, sourceProjectId);
    if (!source || source.revision !== sourceRevision) return conflict("商品来源版本有变化");
    const original = JSON.parse(source.draftJson);
    if (
        !draft?.productName ||
        original.productName !== draft.productName ||
        !draft.language ||
        draft.language === "auto" ||
        draft.referenceMode !== "product" ||
        !Number.isInteger(draft.count) ||
        draft.count < 1 ||
        draft.count > 30 ||
        draft.planningTaskId ||
        draft.directionsTaskId ||
        draft.layoutReferences?.length ||
        draft.cloneOptions
    )
        return fail(400, "请核对批量策划商品资料");
    const sku = draft.imageType === "sku" ? original.skus?.find((row) => row.id === draft.skus?.[0]?.id) : undefined;
    if (draft.imageType === "sku" ? !sku || draft.skus?.length !== 1 || keyOf({ ...sku, count: draft.count }) !== keyOf(draft.skus[0]) : draft.skus?.length) return conflict("SKU 或关联信息不符");
    const refs = original.references.filter((r) => !["style", "competitor"].includes(r.role) && (r.role !== "sku" || r.resourceId === sku?.resourceId));
    if (!refs.some((r) => r.role === "primary") || keyOf(refs) !== keyOf(draft.references) || refs.some((r) => ctx.resources.get(r.resourceId)?.userId !== ctx.userId)) return conflict("商品原图与策划参考不一致");
    const key = keyOf([ctx.userId, sourceProjectId, sourceRevision, source.activeRoundId, draft]);
    const previous = ctx.planningTargets.get(key);
    if (previous && (!retryTaskId || retryTaskId === previous.retryTaskId)) return previous;
    if (retryTaskId && (previous?.taskId !== retryTaskId || ctx.tasks.get(retryTaskId)?.status !== "failed")) return conflict("仅能重做已核清的原策划");
    const project = {
        id: randomUUID(),
        userId: ctx.userId,
        revision: 1,
        activeRoundId: randomUUID(),
        roundCount: 0,
        name: draft.productName,
        draftJson: JSON.stringify(draft),
        planJson: "{}",
        status: "draft",
        createdAt: timestamp(),
        updatedAt: timestamp(),
    };
    ctx.projects.set(project.id, project);
    const target = { project, operation: randomUUID(), sourceProjectId, sourceRevision, retryTaskId };
    ctx.planningTargets.set(key, target);
    ctx.targetsByProject.set(project.id, target);
    return target;
}

function preparePlanningQuote(ctx, { projectRevision, request }) {
    const project = ownedProject(ctx, request?.projectId);
    const meta = request?.input?.metadata;
    if (!project || project.revision !== projectRevision || request.type !== "canvas_text" || request.operation !== "text" || meta?.source !== "ecommerce-agent" || meta.stage !== "planning" || meta.ecommerceProjectId !== project.id)
        return conflict("策划请求与当前商品不符");
    const original = JSON.parse(project.draftJson);
    const allowed = new Set(original.references.map((ref) => "resource:" + ref.resourceId));
    if (!request.input.referenceImages?.length || request.input.referenceImages.some((ref) => !allowed.delete(ref.storageKey))) return fail(400, "策划参考必须来自当前商品");
    const quoteKey = keyOf([ctx.userId, projectRevision, request]);
    const key = ctx.planningQuotes.get(quoteKey) ?? randomUUID();
    ctx.planningQuotes.set(quoteKey, key);
    return { quoteKey: key, maxChargeMicrocredits: 0 };
}

function submitPlanning(ctx, body, queueId) {
    const p = ownedProject(ctx, body.request?.projectId);
    if (!p || !body.idempotencyKey || body.maxChargeMicrocredits !== 0 || !body.quoteKey) return conflict("缺少有效授权");
    const key = keyOf([ctx.userId, body.idempotencyKey]),
        slot = keyOf([ctx.userId, p.id, body.projectRevision]);
    const digest = keyOf([body.request, body.projectRevision, body.quoteKey, body.maxChargeMicrocredits]);
    const previous = ctx.planningReceipts.get(key) || ctx.planningReceipts.get(slot);
    if (previous) return previous.digest === digest ? ctx.tasks.get(previous.id) : conflict("策划回执已变化");
    const target = ctx.targetsByProject.get(p.id);
    if (target && (target.operation !== body.idempotencyKey || (target.queueId && target.queueId !== queueId))) return conflict("策划已由其他清单认领");
    const price = preparePlanningQuote(ctx, body);
    if (price instanceof Response || price.quoteKey !== body.quoteKey) return conflict("策划报价已变更");
    const request = structuredClone(body.request);
    request.input.metadata.ecommerceDraft = JSON.parse(p.draftJson);
    request.input.metadata.ecommercePlanningAdmission = true;
    const result = submit(ctx, request);
    if (!(result instanceof Response)) {
        const receipt = { id: result.id, digest };
        ctx.planningReceipts.set(key, receipt);
        ctx.planningReceipts.set(slot, receipt);
        if (target) target.taskId = result.id;
    }
    return result;
}

function queueItem(ctx, kind, input, requote = false) {
    const isPlan = kind === "planning";
    const request = isPlan ? input.planning : input.quality;
    const projectId = isPlan ? request?.request.projectId : request?.projectId;
    const project = ownedProject(ctx, projectId);
    if (!project) return fail(404, "没有该商品");
    const item = { id: randomUUID(), projectId, projectName: project.name, revision: project.revision, amountMicrocredits: 0, status: "pending" };
    if (isPlan) {
        const target = ctx.targetsByProject.get(projectId);
        if (!target || target.operation !== request.idempotencyKey || target.taskId || !input.planningSignature || request.maxChargeMicrocredits !== 0 || ownedProject(ctx, target.sourceProjectId)?.revision !== target.sourceRevision)
            return conflict("策划目标不匹配或已受理");
        const price = preparePlanningQuote(ctx, request);
        if (price instanceof Response) return price;
        if (requote) request.quoteKey = price.quoteKey;
        if (request.quoteKey !== price.quoteKey) return conflict("策划报价已变更");
        const variant = JSON.parse(project.draftJson);
        const label = [variant.language, variant.imageType === "sku" && variant.skus?.length === 1 && variant.skus[0].name, project.name].filter(Boolean).join(" · ");
        Object.assign(item, { projectName: label, sourceProjectId: target.sourceProjectId, sourceRevision: target.sourceRevision });
    } else {
        const view = quality(ctx, project, request, requote ? "quote" : "status");
        if (view instanceof Response) return view;
        if (requote) request.quoteKey = view.quoteKey;
        if (view.status !== "quoted" || !request.quoteKey || request.quoteKey !== view.quoteKey || Date.parse(view.expiresAt) <= Date.now()) return conflict("质检报价已过期或已受理");
        const { imageId, roundId, taskId: sourceTaskId, outputIndex, deliverableId, mode } = request;
        Object.assign(item, { imageId, roundId, sourceTaskId, outputIndex, deliverableId, mode, reviewId: view.reviewId, amountMicrocredits: view.amountMicrocredits });
    }
    return item;
}

function updateQueue(q, status, message) {
    Object.assign(q, { version: q.version + 1, updatedAt: timestamp(), status, message });
}

function tick(ctx, state) {
    const { queue: q, inputs } = state;
    if (ctx.userId !== state.owner) return;
    let changed = false;
    for (const [n, item] of q.items.entries()) {
        if (!["queued", "running"].includes(item.status)) continue;
        const p = ownedProject(ctx, item.projectId);
        const view = p && (q.kind === "planning" ? ctx.tasks.get(item.taskId) : quality(ctx, p, inputs[n].quality, "status"));
        if (view && !(view instanceof Response) && ["queued", "running"].includes(view.status)) continue;
        changed = true;
        if (!view || view instanceof Response || (q.kind === "quality" && (view.reviewId !== item.reviewId || view.taskId !== item.taskId))) {
            item.status = "blocked";
            item.message = "任务回执不匹配";
            continue;
        }
        if (view.status !== "succeeded") {
            item.status = view.status === "failed" ? "failed" : "blocked";
            item.message = "受控任务未完成，请核对回执";
        } else if (q.kind === "planning" && p.revision !== item.revision) {
            item.status = "blocked";
            item.message = "原项目已修改，保留现有内容";
        } else {
            if (q.kind === "planning") {
                const plan = JSON.parse(JSON.parse(view.resultJson).text);
                plan.inputSignature = inputs[n].planningSignature;
                Object.assign(p, { revision: p.revision + 1, planJson: JSON.stringify(plan), status: "awaiting_confirmation", updatedAt: timestamp() });
            }
            item.status = "succeeded";
            item.message = "已保存结果";
        }
    }
    const active = q.items.filter((i) => ["queued", "running"].includes(i.status)).length;
    const pending = q.items.filter((i) => i.status === "pending");
    if (!active && !pending.length) {
        const done = q.items.filter((i) => i.status === "succeeded").length;
        updateQueue(q, q.status === "cancelling" ? "cancelled" : done === q.items.length ? "completed" : done ? "partial" : "failed", "受控清单已结束");
        return;
    }
    if (q.status === "running" && pending.length) {
        if (Date.parse(q.expiresAt) <= Date.now()) updateQueue(q, "paused", "报价已过期，请重新核对");
        else
            for (const item of pending.slice(0, Math.max(0, 2 - active))) {
                const p = ownedProject(ctx, item.projectId);
                const input = inputs[q.items.indexOf(item)];
                const verified = queueItem(ctx, q.kind, input);
                if (verified instanceof Response || p.revision !== item.revision || q.usedMicrocredits + item.amountMicrocredits > q.maxChargeMicrocredits) {
                    updateQueue(q, "paused", "项目版本或费用变化，请核对原任务");
                    break;
                }
                const result = q.kind === "planning" ? submitPlanning(ctx, input.planning, q.id) : quality(ctx, p, input.quality, "submit");
                if (result instanceof Response) {
                    updateQueue(q, "paused", "未能受理");
                    break;
                }
                item.status = "queued";
                item.taskId = q.kind === "planning" ? result.id : result.taskId;
                if (q.kind === "planning") ctx.targetsByProject.get(item.projectId).taskId = item.taskId;
                q.usedMicrocredits += item.amountMicrocredits;
                changed = true;
            }
    }
    if (changed) updateQueue(q, q.status, q.message);
    if (q.status === "running" || q.items.some((i) => i.status === "queued")) schedule(ctx, state);
}
function schedule(ctx, state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => tick(ctx, state), ctx.queueDelayMs ?? 3500);
    state.timer.unref();
}

function createQueue(ctx, body, quoted = false) {
    const { kind, items, name, idempotencyKey, maxChargeMicrocredits } = body;
    if (!["planning", "quality"].includes(kind) || !Array.isArray(items) || !items.length || items.length > (kind === "planning" ? 100 : 500) || !name?.trim() || !idempotencyKey || maxChargeMicrocredits !== 0) return fail(400, "核对清单和本地零费用上限");
    const fingerprint = keyOf([ctx.userId, kind, items.map(keyOf).sort(), maxChargeMicrocredits, quoted]);
    for (const existing of ctx.queues.values()) {
        if (existing.owner !== ctx.userId) continue;
        if (existing.key === idempotencyKey && existing.fingerprint !== fingerprint) return conflict("相同操作号的内容发生变化");
        if (existing.fingerprint === fingerprint && (existing.key === idempotencyKey || existing.queue.status !== "cancelled")) return { queue: existing.queue };
    }
    const rows = items.map((input) => queueItem(ctx, kind, input));
    const issue = rows.find((row) => row instanceof Response);
    if (issue) return issue;
    const slots = rows.map((row) => row.reviewId || row.projectId);
    if (
        new Set(slots).size !== rows.length ||
        Array.from(ctx.queues.values()).some((s) => s.owner === ctx.userId && s.queue.kind === kind && s.queue.items.some((i) => ["queued", "running", "pending"].includes(i.status) && slots.includes(i.reviewId || i.projectId)))
    )
        return conflict("重复清单项已受理");
    const queue = {
        id: randomUUID(),
        name,
        kind,
        maxChargeMicrocredits,
        usedMicrocredits: 0,
        version: 1,
        status: quoted ? "quoted" : "running",
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        createdAt: timestamp(),
        updatedAt: timestamp(),
        items: rows,
    };
    const state = { owner: ctx.userId, key: idempotencyKey, fingerprint, queue, inputs: structuredClone(items) };
    ctx.queues.set(queue.id, state);
    if (kind === "planning") for (const row of rows) ctx.targetsByProject.get(row.projectId).queueId = queue.id;
    if (!quoted) schedule(ctx, state);
    return { queue };
}

function queueResponse(ctx, { method, path, body, query }) {
    const root = "/ecommerce/queues";
    if (path === root + "/planning-target" && method === "POST") return claim(ctx, body);
    if (path === root && method === "POST") return createQueue(ctx, body);
    if (path === root && method === "GET") {
        const kind = query.get("kind");
        const queues = [...ctx.queues.values()]
            .reverse()
            .filter((s) => s.owner === ctx.userId && (!kind || s.queue.kind === kind))
            .map(({ queue: { items, ...head } }) => head);
        return { queues };
    }
    const [, id, action] = path.slice(root.length).split("/");
    const state = ctx.queues.get(id);
    if (!state || state.owner !== ctx.userId) return fail(404, "清单不存在");
    const q = state.queue;
    if (method === "GET" && !action) return { queue: q };
    if (method !== "POST" || action !== "control" || body.version !== q.version) return conflict("队列版本已变更");
    const hasPending = q.items.some((i) => i.status === "pending");
    if (body.action === "pause" && q.status === "running") {
        updateQueue(q, "paused", "已暂停派发");
    } else if (body.action === "cancel" && ["running", "paused", "quoted"].includes(q.status)) {
        for (const i of q.items) if (i.status === "pending") i.status = "cancelled";
        updateQueue(q, q.items.some((i) => ["queued", "running"].includes(i.status)) ? "cancelling" : "cancelled", "已停止后续提交");
    } else if (body.action === "requote" && ["paused", "quoted"].includes(q.status) && hasPending) {
        for (const [n, i] of q.items.entries()) {
            if (i.status !== "pending") continue;
            const next = queueItem(ctx, q.kind, state.inputs[n], true);
            if (next instanceof Response) return next;
            q.items[n] = { ...next, id: i.id };
        }
        q.expiresAt = new Date(Date.now() + 600000).toISOString();
        updateQueue(q, "quoted", "余项已重新报价");
    } else if (((body.action === "resume" && q.status === "paused") || (body.action === "approve_remaining" && q.status === "quoted" && body.maxChargeMicrocredits === q.maxChargeMicrocredits)) && Date.parse(q.expiresAt) > Date.now()) {
        updateQueue(q, "running", "已恢复派发");
    } else if (body.action === "retry_failed" && ["failed", "partial"].includes(q.status)) {
        if (state.retryID) return { queue: ctx.queues.get(state.retryID).queue };
        const items = [];
        for (const [n, i] of q.items.entries()) {
            if (i.status !== "failed") continue;
            const input = structuredClone(state.inputs[n]);
            if (q.kind === "planning") {
                const target = claim(ctx, { sourceProjectId: i.sourceProjectId, sourceRevision: i.sourceRevision, draft: JSON.parse(ctx.projects.get(i.projectId).draftJson), retryTaskId: i.taskId });
                if (target instanceof Response) return target;
                const p = input.planning;
                p.request.projectId = target.project.id;
                p.request.input.metadata.ecommerceProjectId = target.project.id;
                p.projectRevision = target.project.revision;
                p.idempotencyKey = target.operation;
                const price = preparePlanningQuote(ctx, p);
                if (price instanceof Response) return price;
                p.quoteKey = price.quoteKey;
            } else {
                const row = queueItem(ctx, q.kind, input, true);
                if (row instanceof Response) return row;
            }
            items.push(input);
        }
        const result = createQueue(ctx, { name: q.name, kind: q.kind, items, idempotencyKey: "redo-" + id, maxChargeMicrocredits: 0 }, true);
        if (result.queue) state.retryID = result.queue.id;
        return result;
    } else return conflict("状态或授权不匹配");
    clearTimeout(state.timer);
    if (q.status === "running" || q.items.some((i) => i.status === "queued")) schedule(ctx, state);
    return { queue: q };
}

export async function taskResponse({ method, path, query, body }, ctx) {
    ctx.counters ??= {};
    ctx.planningQuotes ??= new Map();
    ctx.planningReceipts ??= new Map();
    ctx.directions ??= new Map();
    ctx.planningTargets ??= new Map();
    ctx.targetsByProject ??= new Map();
    ctx.queues ??= new Map();
    if (path === "/ecommerce/queues" || path.startsWith("/ecommerce/queues/")) return queueResponse(ctx, { method, path, body, query });
    if (path === "/workbench/tools" && method === "GET") return { tools: [] };
    if (path === "/tasks/quote" && method === "POST") return { maxChargeMicrocredits: 0 };
    if (path === "/ecommerce/planning/quote" && method === "POST") return preparePlanningQuote(ctx, body);
    if (path === "/ecommerce/planning/tasks" && method === "POST") return submitPlanning(ctx, body);
    const choice = path.match(/^\/ecommerce\/creative-directions\/([^/]+)\/select$/);
    if (choice && method === "POST") {
        const direction = ctx.directions.get(choice[1])?.find((d) => d.id === body.directionId);
        return direction ? { recommendationId: choice[1], directionId: direction.id, direction, status: "selected", planningContext: {} } : fail(409, "创意方向不可用");
    }
    const workbench = path === "/workbench/tasks";
    if (workbench || path === "/tasks") {
        if (method === "POST") return submit(ctx, body, workbench);
        if (method === "GET") {
            const projectId = query.get("ecommerceProjectId") || query.get("projectId"),
                kind = query.get("kind");
            return [...ctx.tasks.values()]
                .reverse()
                .filter((t) => (!t.userId || t.userId === ctx.userId) && (!projectId || t.projectId === projectId) && (!kind || t.type === "canvas_" + kind) && (!query.get("activeOnly") || ["queued", "running"].includes(t.status)))
                .slice(0, Number(query.get("pageSize") || 100));
        }
    }
    const match = path.match(/^\/tasks\/([^/]+)(?:\/([^/]+))?$/);
    if (!match) return;
    const [, id, action] = match;
    const task = ctx.tasks.get(id);
    if (!task || (task.userId && task.userId !== ctx.userId)) return fail(404, "任务不存在");
    if (method === "GET" && !action) return task;
    if (method === "GET" && action === "logs") return [];
    if (method === "POST" && action === "cancel" && task.status === "queued") {
        task.status = "cancelled";
        task.updatedAt = timestamp();
        return task;
    }
    if (method === "POST" && action === "retry") {
        if (!["failed", "cancelled"].includes(task.status) || JSON.parse(task.inputJson || "{}").metadata?.ecommercePlanningAdmission || JSON.parse(task.inputJson || "{}").metadata?.ecommerceBatchId) return fail(409, "仅可直接重试普通失败或已取消的任务");
        ctx.counters.taskRetries = (ctx.counters.taskRetries ?? 0) + 1;
        Object.assign(task, { attempts: task.attempts + 1, status: "queued", stage: "重试中", error: undefined, completedAt: undefined, startedAt: timestamp() });
        complete(ctx, task);
        return task;
    }
}
