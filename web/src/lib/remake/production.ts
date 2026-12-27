import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { digitalHumanPrompt, personaIssue } from "@/lib/digital-human/profile";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import type { AiConfig } from "@/stores/use-config-store";
import { canRetryRemakeJob, prepareRemakeJob, remakeModelOptions, submitRemakeJob, waitRemakeJob, type RemakeJob, type PreparedRemakeJob } from "./generation-adapter";
import { fillTemplatePlan } from "./templates";
import type { RemakeDraft, RemakeKind, RemakePlan, RemakeShot, RemakeTemplate } from "./types";

export type ProductBatch = { templates: CreativeRecord<RemakeTemplate>[]; products: { resourceId: string; name: string }[] };
export type ReferenceMode = "prompt" | "source" | "references" | "first" | "pair";
export type ProductionSettings = { model: string; range: "shots" | "full"; mode: ReferenceMode; ratio?: string; seconds?: string; resolution?: string; useMotion?: boolean };
type OutputVersion = { job: RemakeJob; taskId: string; operationId: string; resourceId?: string; text?: string; price: number };
export type ProductionRow = {
    id: string;
    title: string;
    job: RemakeJob;
    state: "ready" | "pending" | "done" | "failed";
    operationId?: string;
    taskId?: string;
    resourceId?: string;
    text?: string;
    error?: string;
    price?: number;
    shotId?: string;
    sourceResourceId?: string;
    template?: { id: string; version: number };
    expectedDurationMs?: number;
    versions?: OutputVersion[];
};
export type ProductionData = { type: "production"; draft: RemakeDraft; settings: ProductionSettings; rows: ProductionRow[] };
export type ProductionRecord = CreativeRecord<ProductionData>;
export type ProductionQuote = { entries: { id: string; job: RemakeJob; price: number; repair?: boolean; prepared: PreparedRemakeJob }[]; total: number };

export function isProductionRecord(record: CreativeRecord<unknown>): record is ProductionRecord {
    const value = record.data as ProductionData | undefined;
    if (value?.type !== "production" || !value.draft?.source || !Array.isArray(value.draft.plan?.shots) || !value.settings?.model || !Array.isArray(value.rows) || !value.rows.length) return false;
    const kind = value.draft.plan.kind;
    return (
        ["image", "text", "video"].includes(kind) &&
        value.rows.every((row, i) => row?.job?.kind === kind && row.job.model === value.settings.model && typeof row.job.prompt === "string" && row.id === String(i + 1) && ["ready", "pending", "done", "failed"].includes(row.state))
    );
}

export function productionKind(draft: RemakeDraft, batch?: ProductBatch): RemakeKind {
    return batch?.templates[0]?.data.kind ?? draft.plan.kind;
}

function duration(shot: RemakeShot) {
    return Math.max(0, shot.durationMs ?? shot.endMs - shot.startMs);
}

function shotText(shot: RemakeShot) {
    return [
        shot.prompt?.trim(),
        shot.subject && "主体：" + shot.subject,
        shot.scene && "场景：" + shot.scene,
        shot.props && "道具：" + shot.props,
        shot.action && "动作：" + shot.action,
        shot.motion && "摄影：" + shot.motion,
        shot.light && "光影：" + shot.light,
        shot.copy && "文案：" + shot.copy,
        shot.rhythm && "节奏：" + shot.rhythm,
        shot.sound && "声音：" + shot.sound,
    ]
        .filter(Boolean)
        .join("\n");
}

function timeline(plan: RemakePlan) {
    return plan.shots.map((shot, i) => ["镜头 " + (i + 1), duration(shot) > 0 && duration(shot) / 1000 + " 秒", shotText(shot)].filter(Boolean).join(" · ")).join("\n");
}

// 逐项使用用户编写的全局约束，剔除由电商模板和反推自动拼出的分项清单。
// 整片时长与整段文案只用于整片，逐镜由各自的时长、台词决定。
export function sharedPrompt(plan: RemakePlan) {
    const local = new Set(plan.shots.flatMap((shot) => shot.prompt.split("\n").map((line) => line.trim())));
    return plan.prompt
        .split("\n")
        .filter((line) => {
            const body = line.trim();
            if (!body || body.startsWith("【目标时长】") || body.startsWith("【改编文案】")) return false;
            const unnumbered = body.replace(/^第\d+(?:张|镜 · [\d.]+ 秒)\s+/u, "");
            return !local.has(unnumbered);
        })
        .join("\n");
}

// 仅按本次实际上传顺序标注用途，避免把案例里的商品或人物当成替换对象。
function composeJob(base: AiConfig, draft: RemakeDraft, plan: RemakePlan, shot: RemakeShot | undefined, settings: ProductionSettings, global: string, product?: { resourceId: string; name: string }) {
    const { kind } = plan;
    const { mode, model } = settings;
    const job: RemakeJob = { model, kind, prompt: "" };
    const persona = draft.persona;
    if (persona) {
        const issue = personaIssue(persona);
        if (issue) throw new Error(issue);
    }
    const original = product ? undefined : draft.source;
    const changes: RemakeDraft["replacements"] = product ? { productResourceId: product.resourceId } : draft.replacements;
    const frame = shot ?? plan.shots[0];
    const last = shot ?? plan.shots[plan.shots.length - 1];
    const pictures = new Map<string, string[]>();
    const add = (id: string | undefined, role: string) => {
        if (id) pictures.set(id, [...(pictures.get(id) ?? []), role]);
    };
    if (kind !== "text" && mode !== "prompt") {
        add(persona?.imageResourceId, "数字人身份和造型");
        add(changes?.subjectResourceId, "替换主体");
        add(changes?.productResourceId, "目标商品外观、比例和包装");
        add(changes?.sceneResourceId, "目标场景");
        add(changes?.styleResourceId, "色彩与视觉风格");
        if (mode === "source") {
            if (original?.kind === "video" && kind === "video") job.videoResourceId = original.resourceId;
            else add(original?.kind === "image" ? original.resourceId : (frame?.middleResourceId ?? frame?.firstResourceId), "参考构图、空间与光影");
            if (!job.videoResourceId && !(original?.kind === "image" ? original.resourceId : frame?.middleResourceId || frame?.firstResourceId)) throw new Error("没有可用的原始素材，请切换生成方式");
        }
        if (mode === "first" || mode === "pair") {
            if (pictures.size > 1 || (pictures.size && mode === "pair")) throw new Error("首尾帧模式无法同时引用多张替换素材，请选择多图参考");
            job.firstResourceId = [...pictures.keys()][0] ?? frame?.firstResourceId ?? (original?.kind === "image" ? original.resourceId : undefined);
            if (!job.firstResourceId) throw new Error("缺少首帧，请更换生成方式");
            if (mode === "pair") {
                job.lastResourceId = last?.lastResourceId;
                if (!job.lastResourceId || job.lastResourceId === job.firstResourceId) throw new Error("首尾帧需两张不同的图片，请更换生成方式");
            }
        } else if (pictures.size) job.imageResourceIds = [...pictures.keys()];
        if (kind === "video" && mode === "references" && settings.useMotion && persona?.motionResourceId) job.videoResourceId = persona.motionResourceId;
        if (!job.videoResourceId && !job.imageResourceIds?.length && !job.firstResourceId) throw new Error("没有可用的参考图或动作素材，请选择提示词生成");
    }
    const character = persona && digitalHumanPrompt({ ...persona, imageResourceId: mode === "prompt" || kind === "text" ? undefined : persona.imageResourceId, lockBackground: !changes?.sceneResourceId && persona.lockBackground });
    const detail = shot ? shotText(shot) : plan.prompt?.trim() || plan.summary;
    if (!detail?.trim() && !(plan.copy || plan.shots.length)) throw new Error("请先补充分镜内容或提示词");
    const content = [
        kind === "text" && "基于下列分析和改编要求重写文案，直接输出成稿，不复述分析或编造事实。",
        kind === "text" && original?.text && "原文素材：" + original.text,
        shot && global && "全局要求（只制作当前画面）\n" + global,
        detail,
        !shot && kind === "video" && timeline(plan),
        !shot && kind === "image" && plan.shots.map(shotText).filter(Boolean).join("\n"),
        !shot && kind === "text" && plan.shots.map((part, index) => "第" + (index + 1) + "段（按分段修改优先）\n" + shotText(part)).join("\n"),
        shot && shot.firstPrompt && "起始画面：" + shot.firstPrompt,
        shot && shot.lastPrompt && "结束画面：" + shot.lastPrompt,
        !shot && plan.copy,
        !shot && plan.hook,
        plan.style,
        plan.continuity,
        character,
        ...[...pictures.values()].map((roles, index) => "图" + (index + 1) + "用于" + roles.join("、") + "。"),
        job.videoResourceId && (mode === "source" ? "参考原片节奏、景别变化和运镜，优先保留指定替换素材。" : "动作视频只参考姿态和运动节奏，保持数字人身份。"),
        job.videoResourceId && mode === "source" && shot && shot.endMs > shot.startMs && "仅参考原片 " + shot.startMs / 1000 + " 至 " + shot.endMs / 1000 + " 秒的内容。",
        job.firstResourceId && "从指定首帧开始，保持人物和空间朝向连续。",
        job.lastResourceId && "让动作自然衔接至指定尾帧。",
        product && "只展示本次商品「" + product.name + "」，不用案例中的品牌、价格和功效承诺。商品细节以本次实拍图为准。",
    ].filter((part): part is string => typeof part === "string" && !!part.trim());
    job.prompt = [...new Set(content)].join("\n");
    const wanted = shot ? duration(shot) : plan.shots.reduce((sum, s) => sum + duration(s), 0);
    if (kind !== "text") {
        const options = remakeModelOptions(base, kind, model, job);
        job.ratio = settings.ratio || options.ratios[0];
        job.resolution = settings.resolution || options.resolutions[0];
        if (kind === "video") {
            const seconds = options.seconds.filter((v) => Number(v) > 0 && Number.isFinite(Number(v))).sort((a, b) => Number(a) - Number(b));
            job.seconds = settings.seconds || options.seconds[0];
            if (!settings.seconds && wanted && seconds.length) {
                // 整片优先选能容纳时间表的最短档。逐镜保留最接近的档位，供用户核对节奏。
                job.seconds = shot
                    ? seconds.reduce((best, value) => (Math.abs(Number(value) * 1000 - wanted) < Math.abs(Number(best) * 1000 - wanted) ? value : best))
                    : (seconds.find((value) => Number(value) * 1000 >= wanted) ?? seconds[seconds.length - 1]);
            }
        }
    }
    // 质检以创作目标为准。无时间表时，仅用户明确指定的时长才是目标。
    return { job, expectedDurationMs: kind === "video" ? wanted || Number(settings.seconds) * 1000 || undefined : undefined };
}

export function durationIssue(row: ProductionRow) {
    const actual = Number(row.job.seconds) * 1000;
    const target = row.expectedDurationMs;
    if (row.job.kind !== "video" || row.shotId || !target || !Number.isFinite(actual) || actual <= 0 || actual >= target) return "";
    return "整段目标 " + target / 1000 + " 秒，模型档位仅 " + actual / 1000 + " 秒，无法容纳完整时间表。请选择更长档位、切换逐镜制作，或返回改编调整目标时长。";
}

export function buildProduction(base: AiConfig, draft: RemakeDraft, settings: ProductionSettings, batch?: ProductBatch, shotId?: string): ProductionData {
    const rows: ProductionRow[] = [];
    const append = (plan: RemakePlan, template?: CreativeRecord<RemakeTemplate>, product?: { resourceId: string; name: string }) => {
        const selected = shotId && !batch ? plan.shots.filter((s) => s.id === shotId) : settings.range === "shots" && plan.shots.length ? plan.shots : [undefined];
        if (!selected.length) throw new Error("所选分镜已变更，请重新选择");
        const global = sharedPrompt(plan);
        for (const shot of selected) {
            const title = [template?.name, product?.name, shot?.title || (shot ? "镜头 " + (plan.shots.indexOf(shot) + 1) : "完整作品")].filter(Boolean).join(" · ");
            const item = composeJob(base, draft, plan, shot, settings, global, product);
            rows.push({ id: String(rows.length + 1), title, ...item, shotId: shot?.id, state: "ready", sourceResourceId: product?.resourceId, template: template ? { id: template.id, version: template.version } : undefined });
        }
    };
    if (batch) {
        if (!batch.templates.length || !batch.products.length) throw new Error("请先选择商品和模板");
        const kind = productionKind(draft, batch);
        for (const template of batch.templates) {
            if (template.data.kind !== kind || template.data.plan.kind !== kind) throw new Error("同批次请选择相同输出类型的模板");
            for (const product of batch.products) {
                if (!product.resourceId || !product.name.trim()) throw new Error("请补全商品名称与商品图");
                append(fillTemplatePlan(template.data.plan, { 商品: product.name }), template, product);
            }
        }
    } else append(draft.plan);
    // 每行已保留展开后的任务和素材。分析证据留在分析原稿中，避免长片每次进度更新都重写全部帧。
    const snapshot: RemakeDraft = { ...draft, evidence: undefined };
    if (batch) {
        const plan = batch.templates[0].data.plan;
        snapshot.source = { kind: plan.kind, name: "商品批量复刻" };
        snapshot.plan = plan;
        snapshot.original = plan;
        snapshot.replacements = undefined;
    }
    return { type: "production", draft: snapshot, settings, rows };
}

export function reviseJob(base: AiConfig, row: ProductionRow, note: string): RemakeJob {
    const job = { ...row.job };
    if (row.state !== "done" || !note.trim()) throw new Error("先选择已完成的作品并填写修改要求");
    if (job.kind === "image" && row.resourceId) {
        const images = [...(job.imageResourceIds ?? [])];
        const cap = modelCapabilityConfigFor(base, job.model).image?.references.maxImages ?? 0;
        if (!images.includes(row.resourceId) && images.length < cap) {
            images.push(row.resourceId);
            job.imageResourceIds = images;
            job.prompt += "\n图" + images.length + "是上一版成品，保留未提及的部分。";
        }
    } else if (job.kind === "text" && row.text) job.prompt += "\n上一版成稿：" + row.text;
    // 视频仍按已核准的参考及首尾帧重做单镜，不为返修自动切换模型或视频输入模式。
    job.prompt += "\n仅修正以下问题，其余画面与设定不变。\n" + note.trim();
    return job;
}

export async function quoteProduction(base: AiConfig, data: ProductionData, ids: string[], signal: AbortSignal, progress: (position: number) => void, repair?: RemakeJob): Promise<ProductionQuote> {
    if (!ids.length || new Set(ids).size !== ids.length || (repair && ids.length !== 1)) throw new Error("请选择需要生成的项目");
    if (data.rows.some((row) => row.state === "pending")) throw new Error("请先同步已提交任务");
    const entries: ProductionQuote["entries"] = [];
    let total = 0;
    for (const id of ids) {
        signal.throwIfAborted();
        const row = data.rows.find((item) => item.id === id);
        if (!row || (repair ? row.state !== "done" : !["ready", "failed"].includes(row.state))) throw new Error("项目状态已更新，请重新选择");
        const job = repair ?? row.job;
        const issue = durationIssue({ ...row, job });
        if (issue) throw new Error(issue);
        progress(entries.length + 1);
        if (!job.prompt.trim() || /\{\{[^{}]+\}\}/u.test(job.prompt)) throw new Error("第 " + id + " 项提示词为空或含未填的模板字段");
        try {
            const prepared = await prepareRemakeJob(base, job, signal);
            const { price } = prepared;
            if (!Number.isSafeInteger(price) || price < 0 || !Number.isSafeInteger(total + price)) throw new Error("报价无效");
            total += price;
            entries.push({ id, job, price, repair: !!repair, prepared });
        } catch (error) {
            signal.throwIfAborted();
            throw new Error("第 " + id + " 项 · " + (error instanceof Error ? error.message : "未取得报价"));
        }
    }
    return { entries, total };
}

function completedVersion(row: ProductionRow): OutputVersion {
    if (row.state !== "done" || !row.taskId || !row.operationId || row.price === undefined) throw new Error("作品版本信息不完整");
    return { job: row.job, taskId: row.taskId, operationId: row.operationId, price: row.price, resourceId: row.resourceId, text: row.text };
}

export function adoptVersion(row: ProductionRow, taskId: string): ProductionRow {
    const versions = [...(row.versions ?? [])];
    const chosen = versions.find((v) => v.taskId === taskId);
    if (!chosen || row.state === "pending") throw new Error("请选择可用版本");
    if (row.state === "done") versions.push(completedVersion(row));
    return { ...row, ...chosen, resourceId: chosen.resourceId, text: chosen.text, state: "done", error: undefined, versions: versions.filter((item) => item.taskId !== taskId) };
}

type RunOptions = {
    data: ProductionData;
    current?: ProductionRecord;
    quote?: ProductionQuote;
    signal: AbortSignal;
    shouldPause: () => boolean;
    onSaved: (record: ProductionRecord) => void;
    progress: (text: string) => void;
};

// 先在服务器用版本号抢占当前行，再向模型网关提交。回执不明时停在 pending，仅以操作号查询。
// 仅存可重现的任务参数，不持久化携带渠道协议的提交包，也不在刷新后自动继续付费。
export async function runProduction({ data, current, quote, signal, shouldPause, onSaved, progress }: RunOptions) {
    const session = captureUserSession();
    let record = current;
    let rows = data.rows;
    async function save(row: ProductionRow) {
        assertCurrentUserSession(session);
        rows = rows.map((item) => (item.id === row.id ? row : item));
        record = await saveCreativeRecord({
            kind: "remake",
            id: record?.id,
            version: record?.version,
            name: record?.name ?? (data.draft.source.name || "复刻生成").slice(0, 100),
            data: { ...data, rows },
        });
        assertCurrentUserSession(session);
        if (!signal.aborted) onSaved(record);
    }
    async function settle(row: ProductionRow, submit?: Awaited<ReturnType<typeof prepareRemakeJob>>) {
        if (!row.operationId) throw new Error("缺少任务操作号，请核对任务中心");
        const operationId = row.operationId;
        if (submit) {
            progress("正在提交第 " + row.id + " 项");
            let id: string;
            try {
                id = await submitRemakeJob(submit, signal);
                if (!id) throw new Error("任务编号未返回，请先同步进度");
            } catch (error) {
                if (canRetryRemakeJob(error)) {
                    await save({ ...row, state: "failed", error: "提交未受理，请核对模型、报价和额度" });
                }
                throw error;
            }
            row = { ...row, taskId: id };
            await save(row);
        }
        signal.throwIfAborted();
        progress("正在同步第 " + row.id + " 项");
        try {
            const result = await waitRemakeJob(operationId, row.taskId, signal);
            await save({ ...row, ...result, state: "done", error: undefined });
        } catch (error) {
            if (!canRetryRemakeJob(error)) throw error;
            await save({ ...row, state: "failed", error: "任务已终止，可修改后重新核价" });
        }
    }
    if (!quote) {
        for (const row of rows) if (row.state === "pending") await settle(row);
        return;
    }
    if (rows.some((row) => row.state === "pending")) throw new Error("请先同步未完成的任务");
    for (const entry of quote.entries) {
        if (shouldPause()) break;
        signal.throwIfAborted();
        assertCurrentUserSession(session);
        const old = rows.find((row) => row.id === entry.id);
        if (!old || (entry.repair ? old.state !== "done" : !["ready", "failed"].includes(old.state))) throw new Error("当前任务已变更，请重新报价");
        const prepared = entry.prepared;
        const row: ProductionRow = {
            ...old,
            job: entry.job,
            state: "pending",
            operationId: prepared.operationId,
            taskId: undefined,
            resourceId: undefined,
            text: undefined,
            error: undefined,
            price: entry.price,
            versions: entry.repair ? [...(old.versions ?? []), completedVersion(old)] : old.versions,
        };
        await save(row);
        if (signal.aborted || shouldPause()) {
            await save(old);
            break;
        }
        await settle(row, prepared);
    }
}
