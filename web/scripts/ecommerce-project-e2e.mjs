// Disposable, in-memory HTTP fixture for the real ecommerce route. No network or database access.
// Its synthetic reports exercise user interactions only. Backend concurrency and model accuracy
// are verified independently, never inferred from this fixture.
import { randomUUID } from "node:crypto";

const stamp = () => new Date().toISOString();
const fail = (status, msg) => Response.json({ code: status, msg, data: null }, { status });
const conflict = (msg = "版本已变化，请重新核对") => fail(409, msg);
const versionChecks = ["shape", "color", "packaging", "logo", "brand", "parts", "proportion", "specification", "quantity", "styleContamination", "sku", "occlusion", "copy"];

function sourceFor(ctx, project, target) {
    const roundId = target.roundId || project.activeRoundId;
    const archive = roundId !== project.activeRoundId && ctx.rounds.get(project.id)?.find((r) => r.id === roundId);
    if (roundId !== project.activeRoundId && !archive) return;
    const plan = archive ? archive.plan : JSON.parse(project.planJson || "{}");
    const draft = archive ? archive.draft : JSON.parse(project.draftJson || "{}");
    const image = plan?.images?.find((entry) => (!target.imageId || entry.id === target.imageId) && (entry.taskId === target.taskId || entry.versions?.some((v) => v.taskId === target.taskId)));
    const task = ctx.tasks.get(target.taskId);
    const outputIndex = target.outputIndex ?? 0;
    if (!image || task?.status !== "succeeded" || task.type !== "canvas_image" || (task.userId && task.userId !== ctx.userId) || task.projectId !== project.id || !Number.isInteger(outputIndex) || outputIndex < 0) return;
    const output = JSON.parse(task.resultJson || "{}").images?.[outputIndex];
    const original = output?.resourceId || output?.storageKey?.replace(/^resource:/, "") || image.resourceId;
    if (!original || ctx.resources.get(original)?.userId !== ctx.userId || (target.sourceResourceId && target.sourceResourceId !== original)) return;
    const rows = Array.from(ctx.deliverables.values()).filter((v) => v.projectId === project.id && v.roundId === roundId && v.imageId === image.id && v.taskId === task.id && v.outputIndex === outputIndex);
    const selectionRevision = rows[0]?.selectionRevision ?? 0;
    const selected = rows.find((v) => v.adopted);
    return { roundId, image, task, draft: image.sourceDraft || draft, outputIndex, original, rows, selectionRevision, selected };
}

function deliverables(ctx, project, req, action) {
    const { method, query, body } = req;
    if (method === "GET" && !action) {
        const before = query.get("before");
        return Array.from(ctx.deliverables.values())
            .filter((v) => v.projectId === project.id && (!before || v.id < before))
            .sort((a, b) => b.id.localeCompare(a.id))
            .slice(0, 100);
    }
    if (method !== "POST" || !body) return fail(400, "缺少成品请求");
    if (action === "verify") {
        if (!Array.isArray(body.items) || !body.items.length || body.items.length > 500) return fail(400, "请指定成品");
        for (const item of body.items) {
            if (!item.imageId || typeof item.deliverableId !== "string" || (!item.sourceResourceId && (item.deliverableId || item.expectedSelectionRevision !== 0))) return fail(400, "请指定原图和采用版本");
            const src = sourceFor(ctx, project, item);
            if (!src || (src.selected?.id || "") !== (item.deliverableId || "") || item.expectedSelectionRevision !== src.selectionRevision) return conflict();
        }
        return { valid: true };
    }
    const src = sourceFor(ctx, project, body);
    if (!src) return conflict("未找到对应的作品版本");
    const { roundId, image, task, outputIndex, original, rows, selectionRevision, selected } = src;
    if (!body.imageId || !Number.isSafeInteger(body.expectedSelectionRevision) || typeof body.previousDeliverableId !== "string" || (!action && !body.operationId)) return fail(400, "缺少成品图位或操作版本");
    const prior = body.operationId && ctx.deliveryOperations.get(body.operationId);
    if (prior && !action) return prior.body === JSON.stringify(body) ? ctx.deliverables.get(prior.id) : conflict("操作编号已使用");
    if (body.projectRevision != null && body.projectRevision !== project.revision) return conflict();
    if ((body.previousDeliverableId || "") !== (selected?.id || "") || body.expectedVersion !== Math.max(0, ...rows.map((v) => v.version)) || body.expectedSelectionRevision !== selectionRevision) return conflict();
    let next;
    if (action === "adopt") {
        if (typeof body.deliverableId !== "string") return fail(400, "请指定成品或原图");
        next = body.deliverableId ? rows.find((v) => v.id === body.deliverableId) : null;
        if (next === undefined) return conflict();
    } else if (!action) {
        const asset = ctx.assets.get(body.assetId);
        if (!body.layout?.copy || ctx.resources.get(body.resourceId)?.userId !== ctx.userId || !asset || asset.data?.storageKey !== "resource:" + body.resourceId) return fail(400, "成品文件未登记");
        const version =
            Math.max(
                0,
                ...Array.from(ctx.deliverables.values())
                    .filter((v) => v.taskId === task.id)
                    .map((v) => v.version),
            ) + 1;
        next = {
            id: randomUUID(),
            projectId: project.id,
            roundId,
            imageId: image.id,
            taskId: task.id,
            outputIndex,
            sourceResourceId: original,
            operationId: body.operationId,
            assetId: body.assetId,
            resourceId: body.resourceId,
            layout: body.layout,
            version,
            createdAt: stamp(),
            selectionRevision: selectionRevision + 1,
            adopted: true,
        };
        ctx.deliverables.set(next.id, next);
        if (ctx.failFirstDeliveryCheck) {
            ctx.failFirstDeliveryCheck = false;
            ctx.failNextAsset = next.assetId;
        }
        if (body.operationId) ctx.deliveryOperations.set(body.operationId, { body: JSON.stringify(body), id: next.id });
    } else return fail(404, "未知成品操作");
    if (selected?.id !== next?.id) {
        for (const row of rows) {
            row.adopted = row.id === next?.id;
            row.selectionRevision = selectionRevision + 1;
        }
    }
    return next;
}

export function quality(ctx, project, body, action) {
    const src = sourceFor(ctx, project, body);
    if (!src) return conflict("未找到待检查版本");
    const { task, draft, image, outputIndex, roundId, original, rows } = src;
    const final = body.deliverableId ? rows.find((row) => row.id === body.deliverableId) : null;
    if ((body.deliverableId && !final) || (src.selected?.id || "") !== (body.deliverableId || "") || (body.selectionRevision ?? 0) !== src.selectionRevision) return conflict("成品版本已变化");
    if (!["standard", "deep"].includes(body.mode)) return fail(400, "检查模式无效");
    const sku = draft.skus?.find((v) => v.id === image.skuId);
    const references = [...(draft.references || []), ...(draft.layoutReferences || [])].filter((r) => r.role !== "model" && (r.role !== "sku" || r.resourceId === sku?.resourceId));
    const inputs = [{ role: "result", resourceId: final?.resourceId || original, label: final ? "排版成品" : "生成结果" }];
    for (const ref of references) {
        if (!ref.resourceId || inputs.some((item) => item.resourceId === ref.resourceId)) continue;
        inputs.push({ role: ref.role, label: ref.name || "商品参考", resourceId: ref.resourceId });
    }
    const id = JSON.stringify([ctx.userId, project.id, roundId, image.id, task.id, task.attempts, outputIndex, final?.id, body.mode, draft, image.language, image.skuId, image.copy, inputs]);
    let view = ctx.reviews.get(id);
    const staleQuote = view?.status === "quoted" && (Date.parse(view.expiresAt) <= Date.now() || view.selectionRevision !== src.selectionRevision);
    if (action === "status" && staleQuote) return { status: "idle", inputs, decisionRevision: 0 };
    if (action === "quote" && (!view || view.status === "failed" || staleQuote)) {
        const available = inputs.some((r) => ["primary", "detail", "sku", "package"].includes(r.role)) && (!image.skuId || inputs.some((r) => r.role === "sku" && r.resourceId === sku?.resourceId));
        view = {
            inputs,
            decision: "pending",
            decisionRevision: 0,
            selectionRevision: src.selectionRevision,
            reviewId: randomUUID(),
            ...(available ? { status: "quoted", quoteKey: randomUUID(), amountMicrocredits: 0, estimated: false, model: "qa-vision", expiresAt: new Date(Date.now() + 600000).toISOString() } : { status: "unavailable", message: "缺少实物图，无法判断" }),
        };
        ctx.reviews.set(id, view);
    }
    if (action === "submit") {
        if (!view || staleQuote || !body.quoteKey || view.quoteKey !== body.quoteKey) return conflict();
        if (view.taskId) return view;
        view.taskId = randomUUID();
        view.status = "queued";
        ctx.counters.qualitySubmissions = (ctx.counters.qualitySubmissions ?? 0) + 1;
        const failed = Boolean(ctx.failNextQuality);
        ctx.failNextQuality = false;
        const verdict = ctx.qualityVerdict || "pass";
        const finish = () => {
            view.actualMicrocredits = 0;
            view.elapsedMs = ctx.qualityDelayMs ?? 0;
            if (failed) {
                Object.assign(view, { status: "failed", message: "受控失败，请重新核价" });
                return;
            }
            view.status = "succeeded";
            const evidence = inputs.map((item, i) => ({ input: i + 1, description: item.label + "（模拟）", box: [0.22, 0.16, 0.52, 0.64] }));
            view.report = {
                verdict,
                summary: "受控验收回执，仅用于界面流程验证",
                checks: versionChecks.map((code) => ({
                    code,
                    verdict: code === "color" ? verdict : "pass",
                    description: "检查项模拟回执",
                    evidence,
                })),
            };
        };
        if (ctx.qualityDelayMs > 0) setTimeout(finish, ctx.qualityDelayMs);
        else finish();
    }
    if (action === "decision") {
        if (!view || !["succeeded", "unavailable"].includes(view.status) || body.reviewId !== view.reviewId || !["pending", "approved", "rejected"].includes(body.decision)) return conflict();
        const rev = body.expectedDecisionRevision;
        const note = (body.note || "").trim();
        if (!Number.isSafeInteger(rev) || rev < 0 || Array.from(note).length > 500) return fail(400, "决定版本或备注无效");
        if (view.decision === body.decision && (view.note || "") === note && (rev === view.decisionRevision || rev === view.decisionRevision - 1)) return view;
        if (rev !== view.decisionRevision) return conflict("其他设备已修改人工决定");
        Object.assign(view, { decision: body.decision, note, decisionRevision: rev + 1 });
    }
    return view || { inputs, status: "idle", decisionRevision: 0 };
}

export async function projectResponse(req, ctx) {
    const { path, method, body, query } = req;
    if (path !== "/ecommerce/projects" && !path.startsWith("/ecommerce/projects/")) return;
    ctx.rounds ??= new Map();
    ctx.reviews ??= new Map();
    ctx.deliverables ??= new Map();
    ctx.deliveryOperations ??= new Map();
    ctx.scripts ??= new Map();
    ctx.counters ??= {};
    if (path === "/ecommerce/projects") {
        const projects = [...ctx.projects.values()].filter((p) => !p.userId || p.userId === ctx.userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        if (method === "GET") {
            const page = Number(query.get("page") || 1);
            const pageSize = Number(query.get("pageSize") || 100);
            return { projects: projects.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: projects.length };
        }
        if (method === "POST") {
            let n = ctx.projects.size + 1;
            while (ctx.projects.has("qa-project-" + n)) n++;
            const project = { id: "qa-project-" + n, userId: ctx.userId, name: "未命名商品", revision: 1, activeRoundId: randomUUID(), roundCount: 0, draftJson: "{}", planJson: "{}", status: "draft", createdAt: stamp(), updatedAt: stamp() };
            ctx.projects.set(project.id, project);
            return project;
        }
        if (method === "DELETE") {
            const list = projects.filter((row) => body?.all || body?.ids?.includes(row.id));
            if (body?.expectedTotal !== projects.length) return conflict();
            for (const row of list) ctx.projects.delete(row.id);
            return { deleted: list.length };
        }
        return;
    }
    const [id, resource, action, sub, imageId] = path.slice("/ecommerce/projects/".length).split("/").map(decodeURIComponent);
    const project = ctx.projects.get(id);
    if (!project || (project.userId && project.userId !== ctx.userId)) return fail(404, "商品项目不存在");
    const rounds = ctx.rounds.get(id) ?? [];
    if (!resource) {
        if (method === "GET") return project;
        if (method !== "PUT") return;
        if (body.revision !== project.revision || (body.activeRoundId && body.activeRoundId !== project.activeRoundId)) return conflict();
        const previous = JSON.parse(project.planJson);
        if (body.advanceRound) {
            if (previous?.images?.length) {
                const saved = {
                    id: project.activeRoundId,
                    projectId: id,
                    draft: JSON.parse(project.draftJson),
                    ordinal: rounds.length + 1,
                    imageCount: previous.images.length,
                    version: 1,
                    createdAt: stamp(),
                    updatedAt: stamp(),
                    plan: { ...previous, images: previous.images.map((image) => ({ ...image, roundId: project.activeRoundId })) },
                };
                rounds.unshift(saved);
                ctx.rounds.set(id, rounds);
            }
            project.activeRoundId = randomUUID();
        }
        const coverTaskIds = body.plan?.images?.map((i) => i.taskId).filter(Boolean) || [];
        Object.assign(project, {
            revision: project.revision + 1,
            roundCount: rounds.length,
            updatedAt: stamp(),
            name: body.name || project.name,
            draftJson: JSON.stringify(body.draft),
            planJson: JSON.stringify(body.plan || {}),
            coverTaskIds,
            status: coverTaskIds.length ? (coverTaskIds.every((t) => ctx.tasks.get(t)?.status === "succeeded") ? "completed" : "running") : body.plan ? "awaiting_confirmation" : "draft",
        });
        return project;
    }
    if (resource === "rounds-convert" && method === "POST") {
        project.activeRoundId ||= randomUUID();
        return { project, conversion: { createdRounds: 0, totalRounds: rounds.length, totalImages: rounds.reduce((sum, r) => sum + r.imageCount, 0) } };
    }
    if (resource === "rounds") {
        if (method === "GET") {
            const before = Number(query.get("before") || Infinity),
                limit = Number(query.get("limit") || 10);
            const visible = rounds.filter((r) => r.ordinal < before);
            return { rounds: visible.slice(0, limit), total: rounds.length, hasMore: visible.length > limit };
        }
        if (method === "PATCH" && sub === "images") {
            const round = rounds.find((r) => r.id === action);
            if (!round || round.version !== body.version || !round.plan.images.some((i) => i.id === imageId)) return conflict();
            round.plan.images = round.plan.images.flatMap((i) => (i.id !== imageId ? [i] : body.remove ? [] : [{ ...body.image, roundId: round.id }]));
            round.version++;
            round.imageCount = round.plan.images.length;
            round.updatedAt = stamp();
            return round;
        }
    }
    if (resource === "mcp-script") {
        const prev = ctx.scripts.get(id) || { sharedAt: "", shots: [] };
        if (method === "GET") return prev;
        if (method === "PUT") {
            if (prev.sharedAt !== (body.expectedSharedAt || "")) return conflict();
            const next = { sharedAt: stamp(), shots: body.shots };
            ctx.scripts.set(id, next);
            return next;
        }
    }
    if (resource === "deliverables") return deliverables(ctx, project, req, action);
    if (resource === "quality" && method === "POST" && ["status", "quote", "submit", "decision"].includes(action)) return quality(ctx, project, body, action);
}
