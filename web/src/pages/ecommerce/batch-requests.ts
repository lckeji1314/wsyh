import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { projectDraft, projectPlan, saveEcommerceProject, type EcommerceDraft, type EcommercePlan, type EcommerceProject } from "@/services/api/ecommerce";
import type { CommerceBatchInputItem } from "@/services/api/ecommerce-batch";
import { queryGenerationTask } from "@/services/api/task-center";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { assertCommerceSample } from "./image-versions";
import { preflightCommerceLayouts } from "./layout-preflight";
import { prepareCommerceReferencePlan } from "./long-reference-media";
import { commerceProductReferenceIssue } from "./model-context";
import { assertCommercePlanCurrent, groundCommerceClaims } from "./planner";
import { commerceGroupDraft, productionGroupIssue } from "./production-groups";
import { validateCommerceReferencePlan } from "./reference-plan";
import { assertCommerceImageReferenceCapacity, commerceGenerationRatio, commerceImageParameters, commerceImagePrompt, commerceImageResult, commerceSampleInput, commerceScopedSample } from "./workflow";

type BatchPreparation = {
    config: AiConfig;
    assertCurrent: () => void;
    onProjectSaved?: (project: EcommerceProject) => void;
};

function checkPendingPlan(project: EcommerceProject, scope: string, draft: EcommerceDraft, plan: EcommercePlan) {
    if (draft.planningTaskId) throw new Error("策划尚未完成，请稍后再试");
    assertCommercePlanCurrent(plan, draft);
    validateCommerceReferencePlan(plan, draft);
    const issue = productionGroupIssue(draft);
    if (issue) throw new Error(issue);
    if (!Array.isArray(plan.uncertainFacts) || plan.uncertainFacts.length) throw new Error("请先在方案中核对待确认商品信息");
    const count = draft.imageType === "sku" ? draft.skus.reduce((sum, sku) => sum + sku.count, 0) : draft.count;
    if (plan.images.length !== count || new Set(plan.images.map((image) => image.id)).size !== count) throw new Error("方案数量或图位编号与商品清单不符，请重新策划");
    if (draft.imageType === "sku" && (!draft.skus.length || draft.skus.some((sku) => !sku.id || plan.images.filter((image) => image.skuId === sku.id).length !== sku.count))) {
        throw new Error("SKU 方案与各款数量不符，请重新策划");
    }
    for (const [index, image] of plan.images.entries()) {
        if (image.taskId) continue;
        const receipt = project.activeRoundId && `ecommerce-task:${scope}:${project.id}:${project.activeRoundId}:${image.id}`;
        if (receipt && window.sessionStorage.getItem(receipt)) throw new Error(`第 ${index + 1} 张有未核对的提交记录，请先回到商品项目核对`);
        if (image.roundId || image.reused || image.versions?.length) throw new Error(`第 ${index + 1} 张已有历史作品，请先核对当前版本`);
        const refIssue = commerceProductReferenceIssue(commerceGroupDraft(draft, image), image);
        if (refIssue) throw new Error(`第 ${index + 1} 张 · ${refIssue}`);
    }
}

function imageRequest(draft: EcommerceDraft, plan: EcommercePlan, index: number, config: AiConfig, available: Set<string>): CommerceBatchInputItem["request"] {
    const planned = plan.images[index];
    const profile = modelCapabilityConfigFor(config, planned.imageModel).image;
    if (!profile || !available.has(planned.imageModel)) throw new Error("图片模型已不可用，请重新选择");
    if (!profile.size.values.includes(planned.ratio) || (profile.resolution.supported && !profile.resolution.values.includes(planned.resolution))) throw new Error("模型不支持所选画幅或分辨率");
    const sku = planned.skuId ? draft.skus.find((item) => item.id === planned.skuId) : undefined;
    if ((planned.skuId || draft.imageType === "sku") && !sku) throw new Error("未找到对应的 SKU，请重新绑定");
    const group = commerceGroupDraft(draft, planned);
    // 逐屏裁片和复刻也必须隔离其他款式。样稿只在同款且同组时沿用。
    const source = { ...group, references: group.references.filter((ref) => ref.role !== "sku" || ref.resourceId === sku?.resourceId) };
    const sample = commerceScopedSample(plan.images, planned, plan.sample);
    const { refs, prompt: samplePrompt, sampleTaskId, sampleDescriptionTaskId, textOnly } = commerceSampleInput(source, planned, index, sample, profile.references.maxImages);
    if (textOnly && !sample?.description.trim()) throw new Error("样稿超出模型参考容量，请先填写样稿视觉描述");
    if (!refs.some((ref) => ["primary", "detail", "package", "sku"].includes(ref.role) && ref.resourceId)) throw new Error("请先添加实物商品图或当前 SKU 参考图");
    if (sku?.resourceId && !refs.some((ref) => ref.role === "sku" && ref.resourceId === sku.resourceId)) throw new Error("此款的 SKU 参考图未绑定到方案");
    assertCommerceImageReferenceCapacity(refs.length, profile.references.maxImages);
    const image = { ...planned, ratio: commerceGenerationRatio(config, draft, planned) };
    const parameters = commerceImageParameters(profile, image.ratio, image.resolution);
    const logicalModelId = logicalModelIDForConfig({ ...config, model: image.imageModel });
    return {
        kind: "image",
        ...(sampleTaskId ? { ecommerceSampleTaskId: sampleTaskId } : {}),
        ...(sampleDescriptionTaskId ? { ecommerceSampleTaskId: sampleDescriptionTaskId, ecommerceSampleTextOnly: true } : {}),
        model: modelOptionName(image.imageModel),
        ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, image.imageModel).id }),
        prompt: commerceImagePrompt(source, image, plan.productSummary, plan.visualStrategy, parameters) + samplePrompt,
        parameters,
        references: refs.map(({ resourceId }) => ({ resourceId, kind: "image", role: "reference" })),
    };
}

/** 仅组装当前轮待生成的真实工作台意图，批次核价和扣费由服务端负责。 */
export async function prepareBatchItems(projects: readonly EcommerceProject[], options: BatchPreparation): Promise<CommerceBatchInputItem[]> {
    const session = captureUserSession();
    const assertCurrent = () => {
        assertCurrentUserSession(session);
        options.assertCurrent();
    };
    assertCurrent();
    if (new Set(projects.map((project) => project.id)).size !== projects.length) throw new Error("批次中存在重复商品项目");
    const available = new Set(selectableModelsByCapability(options.config, "image"));
    const items: CommerceBatchInputItem[] = [];
    for (const project of projects) {
        assertCurrent();
        try {
            if (!project.id?.trim() || !Number.isSafeInteger(project.revision) || project.revision < 1) throw new Error("项目版本无效，请刷新后重试");
            const draft = projectDraft(project);
            const plan = projectPlan(project, "restore");
            if (!plan?.images.length) throw new Error("请先生成并保存图片方案");
            if (plan.images.every((image) => image.taskId)) continue;
            checkPendingPlan(project, session.scope, draft, plan);
            if (plan.sample) {
                const sample = plan.sample;
                const task = await queryGenerationTask(sample.taskId, { signal: session.signal });
                assertCurrent();
                const source = assertCommerceSample(plan, sample, { [task.id]: task });
                if (task.projectId !== project.id || commerceImageResult({ ...source, resourceId: undefined }, task).resourceId !== sample.resourceId) throw new Error("样稿版本或所属商品已变更，请重新选择样稿");
            }
            // 每次只读一个大图。保存后以服务端最新修订号核价，避免写回被裁掉的历史轮次。
            let current = project;
            if (draft.referenceMode === "detail" && !current.activeRoundId && plan.images.some((image) => !image.referenceScreen?.resourceId)) throw new Error("请先打开旧商品项目并保存本轮方案，再准备参考裁片");
            const prepared = await prepareCommerceReferencePlan(draft, plan, {
                assertCurrent,
                onSaved: async (next) => {
                    assertCurrent();
                    const saved = await saveEcommerceProject(current, draft, next, { historyMode: "rounds", activeRoundId: current.activeRoundId });
                    assertCurrent();
                    if (saved.id !== project.id || saved.activeRoundId !== project.activeRoundId || saved.revision <= current.revision) throw new Error("保存裁片后项目版本发生变化，请刷新后核对");
                    current = saved;
                    options.onProjectSaved?.(saved);
                },
            });
            assertCurrent();
            const grounded = groundCommerceClaims(prepared, draft);
            if (grounded.images.some((image) => image.layoutMode === "precise" && !image.taskId)) {
                const targets = grounded.images.map((image) => (image.layoutMode === "precise" && !image.taskId ? { ...image, ratio: commerceGenerationRatio(options.config, draft, image) } : image));
                await preflightCommerceLayouts(draft, targets);
                assertCurrent();
            }
            for (const [index, image] of grounded.images.entries()) {
                if (image.taskId) continue;
                try {
                    const request = imageRequest(draft, grounded, index, options.config, available);
                    items.push({
                        projectId: current.id,
                        revision: current.revision,
                        imageId: image.id,
                        layoutMode: image.layoutMode,
                        request: { ...request, ecommerceProjectId: current.id, ecommerceImageId: image.id, ecommerceRoundId: current.activeRoundId },
                    });
                } catch (error) {
                    throw new Error(`第 ${index + 1} 张 · ${error instanceof Error ? error.message : "无法组装生图请求"}`, { cause: error });
                }
            }
        } catch (error) {
            assertCurrent();
            if (error instanceof Error && error.name === "AbortError") throw error;
            throw new Error(`${project.name || project.id} · ${error instanceof Error ? error.message : "无法准备方案"}`, { cause: error });
        }
    }
    if (!items.length) throw new Error("所选项目没有待生成的图位，已提交的作品将保留");
    return items;
}
