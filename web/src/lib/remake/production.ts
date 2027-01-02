import { modelCapabilityConfigFor, referenceMediaLimitError } from "@/lib/model-capabilities";
import { modelPromptLengthError } from "@/lib/model-selection";
import { remakeRules } from "./prompt-rules";
import { digitalHumanPrompt, personaIssue } from "@/lib/digital-human/profile";
import type { ThinkingRequest } from "@/lib/text-thinking";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import type { AiConfig } from "@/stores/use-config-store";
import { canRetryRemakeJob, prepareRemakeJob, remakeImageInputs, remakeModelOptions, submitRemakeJob, waitRemakeJob, type RemakeJob, type PreparedRemakeJob } from "./generation-adapter";
import { fillTemplatePlan } from "./templates";
import type { RemakeReviewMap } from "./results";
import { prepareShotClip, shotReferenceRange, shotReferenceSettings, type VideoReferenceSettings } from "./shot-reference";
import type { RemakeDraft, RemakeKind, RemakePlan, RemakeShot, RemakeTemplate } from "./types";

export type ProductBatch = { templates: CreativeRecord<RemakeTemplate>[]; products: { resourceId: string; name: string }[] };
export type ReferenceMode = "prompt" | "source" | "references" | "first" | "pair";
export type ProductionSettings = { model: string; thinkingLevel?: ThinkingRequest; range: "shots" | "full"; mode: ReferenceMode; ratio?: string; seconds?: string; resolution?: string; useMotion?: boolean; videoReference?: VideoReferenceSettings };
type OutputVersion = { job: RemakeJob; taskId: string; operationId: string; resourceId?: string; generatedResourceId?: string; text?: string; price: number };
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
    generatedResourceId?: string;
    pendingComposite?: OutputVersion;
};
export type ProductionData = { type: "production"; draft: RemakeDraft; settings: ProductionSettings; rows: ProductionRow[]; reviews?: RemakeReviewMap };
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

function joinSections(parts: (string | undefined | false)[]) {
    return [...new Set(parts.filter((part): part is string => typeof part === "string" && !!part.trim()).map((part) => part.trim()))].join("\n");
}

// 只去掉由改编器重复写入的指令。对白和字幕可以有意跨镜重复，不能跨镜按文本去重。
function shotText(shot: RemakeShot, kind: RemakeKind, common: string) {
    const seen = new Set(common.split("\n").map((line) => line.trim()));
    function stripDirectives(value?: string) {
        return value
            ?.split("\n")
            .filter((line) => {
                const body = line.trim();
                if (!/^【(?:改编|创意增强|连续性|目标时长)/u.test(body)) return true;
                if ((shot.copy && body.startsWith("【改编文案】")) || seen.has(body)) return false;
                seen.add(body);
                return true;
            })
            .join("\n")
            .trim();
    }
    const main = stripDirectives(shot.prompt);
    const start = kind === "video" && stripDirectives(shot.firstPrompt);
    const end = kind === "video" && stripDirectives(shot.lastPrompt);
    const field = (label: string, value?: string | false) => {
        if (!value || !value.trim()) return "";
        const line = label + "：" + value.trim();
        // 同一句话可能同时是画面文案和声音，不能仅按字面重合把不同轨道合并。
        if (main?.includes(line) || (label !== "文案" && label !== "声音" && main?.includes(value.trim()))) return "";
        return line;
    };
    return joinSections([
        main,
        field("主体", shot.subject),
        field("场景", shot.scene),
        field("道具", shot.props),
        field("光影", shot.light),
        field("起始画面", start),
        field("动作", shot.action),
        field("摄影", shot.motion),
        field("节奏", shot.rhythm),
        field("结束画面", end),
        field("文案", shot.copy),
        field("声音", shot.sound),
    ]);
}

// 目标时间轴只使用本稿给出的时长。缺失时长后不再推算其余各镜的绝对位置。
function timeline(plan: RemakePlan, common: string) {
    let cursor: number | undefined = 0;
    return plan.shots
        .map((shot, index) => {
            const length = duration(shot);
            const start: number | undefined = cursor;
            cursor = length > 0 && start !== undefined ? start + length : undefined;
            const period = start !== undefined && cursor !== undefined ? start / 1000 + "–" + cursor / 1000 + " 秒" : length > 0 ? length / 1000 + " 秒" : undefined;
            return ["镜头 " + (index + 1), period, shotText(shot, "video", common)].filter(Boolean).join(" · ");
        })
        .join("\n");
}

// 逐项使用用户编写的全局约束，剔除由电商模板和反推自动拼出的分项清单。
// 整片时长与整段文案只用于整片，逐镜由各自的时长、台词决定。
export function sharedPrompt(plan: RemakePlan) {
    const local = new Set(plan.shots.flatMap((shot) => [shot.prompt, shot.copy].flatMap((value) => value?.split("\n").map((line) => line.trim()) ?? [])));
    return plan.prompt
        .split("\n")
        .filter((line) => {
            const body = line.trim();
            if (!body || body.startsWith("【目标时长】") || body.startsWith("【改编文案】")) return false;
            if (/^【(?:改编|创意增强|连续性)/u.test(body)) return true;
            const unnumbered = body.replace(/^第\d+(?:张|镜 · [\d.]+ 秒)\s+/u, "");
            return !local.has(unnumbered);
        })
        .join("\n");
}

function globalCopy(plan: RemakePlan) {
    const copy = plan.copy?.trim();
    if (!copy) return "";
    const segments = plan.shots.map((item) => item.copy?.trim() ?? "").filter(Boolean);
    // 只消除整段重复，不能因为某镜有字幕就丢掉全局结尾或其他独立文案。
    const normalize = (text: string) => text.replace(/\s+/gu, " ");
    return segments.join("") === copy || normalize(segments.join(" ")) === normalize(copy) ? "" : copy;
}

function renderHints(job: RemakeJob) {
    const image = job.kind === "image";
    const mode = image ? "renderImage" : job.videoResourceId || job.imageResourceIds?.length ? "videoRefs" : job.lastResourceId ? "videoPair" : job.firstResourceId ? "videoFirst" : "videoText";
    return { product: "", mode: remakeRules(mode), guard: remakeRules(image ? "imageGuard" : "videoGuard") };
}

// 原有正文和本次反馈优先。只在新任务和明确返修时使用，历史任务重试直接沿用定稿。
function withRenderRules(base: AiConfig, job: RemakeJob, content: string, prior?: ReturnType<typeof renderHints>) {
    if (job.kind === "text") return content;
    const hasGuard = /【(?:负面|禁止)|(?:^|\n)(?:避免|禁止|负面约束)|【连续性】[^\n]*禁止/u.test(content);
    let prompt = content;
    const marker: NonNullable<RemakeJob["renderHints"]> = { offset: content.length, mode: false, guard: false };
    const defaults = renderHints(job);
    const hints = prior ?? defaults;
    for (const key of ["product", "mode", "guard"] as const) {
        const rule = hints[key];
        if (!rule || (!prior && ((key === "guard" && hasGuard) || prompt.includes(rule)))) continue;
        const next = prompt + "\n" + rule;
        if (modelPromptLengthError(base, job.model, job.kind, next)) {
            if (key === "product") continue;
            break;
        }
        if (key !== "product") marker[key] = true;
        // 历史记录返修时仅沿用已核对的原后缀，新建任务始终使用内置规则。
        if (prior && rule !== defaults[key]) (marker.overrides ??= {})[key] = rule;
        prompt = next;
    }
    if (prompt !== content) job.renderHints = marker;
    else delete job.renderHints;
    return prompt;
}

function revisionParts(job: RemakeJob) {
    const marker = job.renderHints;
    if (marker && Number.isSafeInteger(marker.offset) && marker.offset >= 0) {
        const original = renderHints(job);
        const product = marker.overrides?.product ?? "";
        const mode = marker.mode ? (marker.overrides?.mode ?? original.mode) : "";
        const guard = marker.guard ? (marker.overrides?.guard ?? original.guard) : "";
        const suffix = [product, mode, guard].filter(Boolean).join("\n");
        if (suffix && job.prompt.slice(marker.offset) === "\n" + suffix) return { body: job.prompt.slice(0, marker.offset), hints: { product, mode, guard } };
    }
    // 旧记录无标记、用户已编辑、规则已经变化时，整份文字按用户输入保留。
    return { body: job.prompt, hints: { product: "", mode: "", guard: "" } };
}

// 仅按本次实际上传顺序标注用途，避免把案例里的商品或人物当成替换对象。
function composeJob(base: AiConfig, draft: RemakeDraft, plan: RemakePlan, shot: RemakeShot | undefined, settings: ProductionSettings, global: string, product?: { resourceId: string; name: string }) {
    const { kind } = plan;
    const { mode, model } = settings;
    const job: RemakeJob = { model, kind, prompt: "" };
    if (kind === "text" && settings.thinkingLevel) job.thinkingLevel = settings.thinkingLevel;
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
    const textOnly = mode === "prompt" || kind === "text";
    const character = persona && digitalHumanPrompt(persona, { useImage: !textOnly, replaceScene: !!changes?.sceneResourceId });
    const wanted = shot ? duration(shot) : plan.shots.reduce((sum, s) => sum + duration(s), 0);
    // 整段台词和已编号的时间表不能作为逐镜通用设定再送入模型。
    const globalText = !plan.shots.length
        ? plan.prompt?.trim() || plan.summary
        : shot && kind === "video" && plan.shots.length > 1
          ? global
                .split("\n")
                .filter((line) => !/^\s*(?:(?:镜头\s*\d+|第\s*\d+\s*镜)(?:[\s·：:、.]|$)|\d+(?:\.\d+)?\s*[-–—至]\s*\d+(?:\.\d+)?\s*(?:秒|s)|(?:整段|全片)?(?:台词|对白|旁白|文案|字幕)[：:])/iu.test(line))
                .join("\n")
          : global;
    const common = joinSections([globalText, plan.style, plan.continuity && !globalText?.includes(plan.continuity) && plan.continuity, character]);
    const detail = shot
        ? shotText(shot, kind, common)
        : kind === "video"
          ? timeline(plan, common)
          : plan.shots.map((part, index) => [kind === "text" && "第" + (index + 1) + "段（按分段修改优先）", shotText(part, kind, common)].filter(Boolean).join("\n")).join("\n");
    if (!detail?.trim() && !common && !plan.copy && !plan.shots.length) throw new Error("请先补充分镜内容或提示词");
    const bindings = remakeImageInputs(job).map(({ resourceId, role }, index) => {
        const roles = pictures.get(resourceId) ?? [];
        const anchor = role === "first_frame" ? "首帧" : role === "last_frame" ? "尾帧" : undefined;
        return "图" + (index + 1) + "用于" + [anchor, ...roles].filter(Boolean).join("、") + "。";
    });
    const originalVideo = !!job.videoResourceId && mode === "source";
    const referenceRange = originalVideo && shot && settings.videoReference?.scope === "shot" ? shotReferenceRange(shot, settings.videoReference) : undefined;
    const content = joinSections([
        kind === "text" && "基于下列分析和改编要求重写文案，直接输出成稿，不复述分析或编造事实。",
        kind === "text" && original?.text && "原文素材：" + original.text,
        ...bindings,
        originalVideo && "原片只参考节奏、景别与运镜，主体以当前方案及替换素材为准，不带入原片中的无关人物、商品或标识。",
        originalVideo &&
            shot &&
            shot.endMs > shot.startMs &&
            (referenceRange
                ? "参考片段内取材区间 " + (shot.startMs - referenceRange.startMs) / 1000 + "–" + (shot.endMs - referenceRange.startMs) / 1000 + " 秒，区间外仅供衔接参考。"
                : "原片取材区间 " + shot.startMs / 1000 + "–" + shot.endMs / 1000 + " 秒。"),
        !originalVideo && !!job.videoResourceId && "动作参考视频只提供姿态与节奏，人物身份按本次造型。",
        product && "只展示本次商品「" + product.name + "」，不用案例中的品牌、价格和功效承诺。商品细节以本次实拍图为准。",
        common,
        shot && kind === "video" && wanted > 0 && "只制作本镜，目标时长 " + wanted / 1000 + " 秒。",
        detail,
        (!shot || plan.shots.length === 1) && globalCopy(plan),
        !shot && kind === "text" && plan.hook,
    ]);
    // 改编器提供的默认图片占位语只能在实际附图时使用。无图模式沿用本稿的文字描述。
    const visible = textOnly && kind !== "text" ? content.replace(/^(?:【改编(?:主体|商品|场景|风格)】|(?:主体|场景|道具|光影|起始画面|动作|摄影|结束画面)：).*$/gmu, (line) => line.replace(/(主体|商品|场景|风格)参考图中的\1/gu, "$1")) : content;
    job.prompt = withRenderRules(base, job, visible);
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
    const sourceShots = !batch && (shotId || settings.range === "shots") && settings.mode === "source" && draft.source.kind === "video" && draft.plan.kind === "video" && draft.plan.shots.length;
    settings = { ...settings, videoReference: sourceShots ? shotReferenceSettings(draft, settings.videoReference) : undefined };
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
    if (job.regionRepair) {
        delete job.regionRepair;
        job.imageResourceIds = row.resourceId ? [row.resourceId] : [];
        job.revisionImageId = row.resourceId;
        job.prompt = "参考图 1 是当前采用的作品，保留未指定修改的部分。";
    }
    if (row.state !== "done" || !note.trim()) throw new Error("先选择已完成的作品并填写修改要求");
    if (job.kind === "text" && row.text) {
        job.prompt = ["只修订标出的问题，其余段落保留原词、顺序与语气。仅输出完整修订稿。", "本版成稿", row.text, "本次修改", note.trim()].join("\n");
        return job;
    }
    const { body, hints } = revisionParts(job);
    let previous: string | undefined;
    if (job.kind === "image" && row.resourceId) {
        const images = [...(job.imageResourceIds ?? [])];
        const cap = modelCapabilityConfigFor(base, job.model).image?.references.maxImages ?? 0;
        // 当前版本的成品只放在上轮自动附加的位置，不替换原有角色、商品及风格图。
        const prior = job.revisionImageId
            ? images.indexOf(job.revisionImageId)
            : images.findIndex((id, index) => row.versions?.some((item) => item.resourceId === id) && body.split("\n").includes("图" + (index + 1) + "是上一版成品，优先保持未标注区域。"));
        if (!images.includes(row.resourceId) && (prior >= 0 || images.length < cap)) {
            const slot = prior >= 0 ? prior : images.length;
            images[slot] = row.resourceId;
            job.imageResourceIds = images;
            job.revisionImageId = row.resourceId;
            const image = "图" + (slot + 1);
            if (!body.split("\n").some((line) => line === image + "：上一版成品。" || line === image + "是上一版成品，优先保持未标注区域。")) previous = image + "：上一版成品。";
        }
    }
    // 旧正文（包括用户手写的标签）逐字保留。后缀只在加上图号与修订要求后仍有篇幅时沿用。
    const scope = "仅修正本次标注的问题，保留未涉及的主体、构图与动作。";
    const edit = [body, previous, !body.includes(scope) && scope, "【本次修订】" + note.trim()].filter(Boolean).join("\n");
    const required = modelPromptLengthError(base, job.model, job.kind, edit) ? [body, previous, "仅改：" + note.trim()].filter(Boolean).join("\n") : edit;
    job.prompt = withRenderRules(base, job, required, hints);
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
        let job = repair ?? row.job;
        const issue = durationIssue({ ...row, job });
        if (issue) throw new Error(issue);
        progress(entries.length + 1);
        if (!job.prompt.trim() || /\{\{[^{}]+\}\}/u.test(job.prompt)) throw new Error("第 " + id + " 项提示词为空或含未填的模板字段");
        try {
            // 只准备此次核价的行。已提交过的行保留实际引用的片段，重试和返修不重裁。
            const reference = data.settings.videoReference;
            if (reference?.scope === "shot" && data.settings.mode === "source" && job.kind === "video") {
                const shot = data.draft.plan.shots.find((item) => item.id === row.shotId);
                const sourceId = data.draft.source.resourceId;
                if (!shot || !sourceId || !job.videoResourceId) throw new Error("未找到镜头对应的原片，请返回方案重新选择");
                const range = shotReferenceRange(shot, reference);
                const refs = modelCapabilityConfigFor(base, job.model).video?.references;
                const limit = refs && referenceMediaLimitError("video", refs, [range.endMs - range.startMs]);
                if (limit) throw new Error(limit);
                if (job.videoResourceId === sourceId) {
                    const clip = await prepareShotClip(sourceId, range, signal, reference.sourceDurationMs);
                    job = { ...job, videoResourceId: clip.id };
                }
            }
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
    return { job: row.job, taskId: row.taskId, operationId: row.operationId, price: row.price, resourceId: row.resourceId, generatedResourceId: row.generatedResourceId, text: row.text };
}

// 锁定选区的模型原图不可作为可交付成品。继续展示上一版，直到使用者确认合成预览。
function stageComposite(row: ProductionRow): ProductionRow {
    const protection = row.job.regionRepair?.protection;
    if (!protection) return row;
    const versions = row.versions ?? [];
    const previous = versions.at(-1);
    if (!previous || previous.resourceId !== protection.sourceResourceId || !row.resourceId) throw new Error("未找到此次局部返修的原图，请核对制作记录");
    return { ...row, ...previous, generatedResourceId: previous.generatedResourceId, versions: versions.slice(0, -1), pendingComposite: completedVersion(row) };
}

export function resolveComposite(row: ProductionRow, resourceId?: string): ProductionRow {
    const version = row.pendingComposite;
    if (!version?.resourceId || version.job.regionRepair?.protection?.sourceResourceId !== row.resourceId) throw new Error("当前版本已变化，请重新核对返修预览");
    if (!resourceId) return { ...row, pendingComposite: undefined };
    return { ...row, ...version, pendingComposite: undefined, generatedResourceId: version.resourceId, resourceId, versions: [...(row.versions ?? []), completedVersion(row)] };
}

export function adoptVersion(row: ProductionRow, taskId: string): ProductionRow {
    if (row.pendingComposite) throw new Error("请先处理本项的局部返修预览");
    const versions = [...(row.versions ?? [])];
    const chosen = versions.find((v) => v.taskId === taskId);
    if (!chosen || row.state === "pending") throw new Error("请选择可用版本");
    if (row.state === "done") versions.push(completedVersion(row));
    return { ...row, ...chosen, resourceId: chosen.resourceId, generatedResourceId: chosen.generatedResourceId, text: chosen.text, state: "done", error: undefined, versions: versions.filter((item) => item.taskId !== taskId) };
}

type RunOptions = {
    data: ProductionData;
    current?: ProductionRecord;
    quote?: ProductionQuote;
    signal: AbortSignal;
    shouldPause: () => boolean;
    onSaved: (record: ProductionRecord) => void;
    progress: (text: string) => void;
    onTextDelta?: (operationId: string, text: string) => void;
};

// 先在服务器用版本号抢占当前行，再向模型网关提交。回执不明时停在 pending，仅以操作号查询。
// 仅存可重现的任务参数，不持久化携带渠道协议的提交包，也不在刷新后自动继续付费。
export async function runProduction({ data, current, quote, signal, shouldPause, onSaved, progress, onTextDelta }: RunOptions) {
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
            const preview =
                row.job.kind === "text" && onTextDelta
                    ? (text: string) => {
                          if (!signal.aborted) onTextDelta(operationId, text);
                      }
                    : undefined;
            const result = await waitRemakeJob(operationId, row.taskId, signal, preview);
            if (result.text) preview?.(result.text);
            await save(stageComposite({ ...row, ...result, state: "done", error: undefined }));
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
            generatedResourceId: undefined,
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
