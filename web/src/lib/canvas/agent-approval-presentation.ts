import { translate } from "@/i18n";
import type { AgentApprovalPreview, AgentApprovalPreviewItem, AgentApprovalPreviewOperation } from "@/services/api/agent";

type RecordValue = Record<string, unknown>;

export type AgentApprovalPresentation = AgentApprovalPreview & { source: "server" | "fallback"; blockedReason?: string; rejectOnly?: boolean };

function record(value: unknown): RecordValue | null {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : null;
}

function text(value: unknown, max = 240): string {
    if (typeof value !== "string") return "";
    const compact = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
    return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function approvalArguments(value: unknown): RecordValue | null {
    if (typeof value !== "string") return record(value);
    try {
        return record(JSON.parse(value));
    } catch {
        return null;
    }
}

function shortReference(value: unknown): string {
    const id = text(value, 80);
    if (!id) return "未知目标";
    return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`;
}

const nodeTypeLabels: Record<string, string> = { text: "文本", markdown: "Markdown", image: "图片", video: "视频", audio: "音频", frame: "画框", script: "脚本", character: "角色卡" };

function fieldLabel(key: string, nodeType: string): string {
    if (key === "title") return "节点名称";
    if (key === "content") return ["image", "video", "audio"].includes(nodeType.toLowerCase()) ? "下一版提示词" : "正文";
    return key === "composerContent" ? "下一版提示词" : "已配置字段";
}

export const approvalOperationLabels: Record<AgentApprovalPreviewOperation, string> = {
    add_node: "新增",
    update_node: "修改",
    connect_nodes: "连线",
    remove_node: "删除节点",
    disconnect_nodes: "断开连线",
    ecommerce_quality_check: "商品一致性检查",
    arrange_nodes: "整理",
    generate_media: "生成",
    generate_media_item: "生成",
    build_board: "搭建看板",
    create_storyboard: "创建分镜",
    edit_storyboard: "修改分镜",
    bind_assets: "绑定素材",
    bind_outputs: "绑定产出",
    edit_batch_table: "修改批量创作表",
    skill_script: "运行技能脚本",
    mcp_call: "调用外部工具",
    create_character: "创建角色卡",
    plan_step: "计划",
    production_control: "专业制作",
    adopt_drama_media: "采用到短剧",
    update_drama_shot: "修改分镜",
    update_drama_settings: "修改制作参数",
    create_drama_project: "创建短剧",
    create_drama_episode: "新增剧集",
    update_drama_chapter: "修改章节",
    update_channel: "修改渠道",
    page_control: "操作页面",
    create_canvas: "新建画布",
    previs_scene_create: "创建场景",
    previs_apply_patch: "修改场景",
};

function isApprovalOperation(value: unknown): value is AgentApprovalPreviewOperation {
    return typeof value === "string" && Object.hasOwn(approvalOperationLabels, value);
}

/** 世界引擎审批项的 nodeId 是场景 ID，不是画布节点：不能当成「定位到画布节点」的目标。 */
function isPrevisOperation(value: AgentApprovalPreviewOperation) {
    return value === "previs_scene_create" || value === "previs_apply_patch";
}

function normalizeServerPreview(value: unknown): AgentApprovalPresentation | null {
    const source = record(value);
    if (!source || !Array.isArray(source.items)) return null;
    const rawItems = source.items;
    const items: AgentApprovalPreviewItem[] = [];
    for (const raw of rawItems) {
        const item = record(raw);
        const op = item?.operation;
        const summary = text(item?.summary, op === "ecommerce_quality_check" || op === "production_control" ? 1800 : 240);
        if (!item || !isApprovalOperation(op) || !summary) continue;
        items.push({
            operation: op,
            nodeId: isPrevisOperation(op) || op === "ecommerce_quality_check" || op === "production_control" ? undefined : text(item.nodeId, 120) || undefined,
            nodeTitle: text(item.nodeTitle, 120) || undefined,
            resultTitle: text(item.resultTitle, 120) || undefined,
            nodeType: text(item.nodeType, 32) || undefined,
            nodeTypeLabel: text(item.nodeTypeLabel, 48) || undefined,
            targetNodeId: text(item.targetNodeId, 120) || undefined,
            targetNodeTitle: text(item.targetNodeTitle, 120) || undefined,
            targetNodeType: text(item.targetNodeType, 32) || undefined,
            fields: Array.isArray(item.fields)
                ? item.fields
                      .map((field) => text(field, 64))
                      .filter(Boolean)
                      .slice(0, 12)
                : undefined,
            details: Array.isArray(item.details)
                ? item.details
                      .map((detail) => text(detail, op === "update_drama_shot" ? 8400 : op === "production_control" ? 1800 : op === "ecommerce_quality_check" ? 500 : 180))
                      .filter(Boolean)
                      .slice(0, 12)
                : undefined,
            summary,
        });
    }
    const title = text(source.title, 120);
    const description = text(source.description, source.kind === "ecommerce_quality" || source.kind === "production" ? 1800 : 500);
    if (!title || !description || !items.length) return null;
    const blockedReason = items.length !== rawItems.length ? "部分操作缺少可识别的预览，请重新核对后再申请审批。" : undefined;
    return { kind: text(source.kind, 64) || "agent_approval", title, description, items, source: "server", blockedReason };
}

function canvasFallback(args: RecordValue | null): AgentApprovalPresentation {
    const rawOps = Array.isArray(args?.ops) ? args.ops : [];
    const items: AgentApprovalPreviewItem[] = [];
    for (const raw of rawOps) {
        const op = record(raw);
        if (!op) continue;
        const kind = op.type;
        const type = text(op.nodeType, 32).toLowerCase();
        const label = Object.hasOwn(nodeTypeLabels, type) ? nodeTypeLabels[type] : "节点";
        if (kind === "add_node") {
            const title = text(op.title, 120) || `未命名${label}`;
            items.push({
                operation: kind,
                nodeTitle: title,
                nodeType: type || undefined,
                nodeTypeLabel: type ? label : undefined,
                fields: ["节点名称", label === "文本" || label === "Markdown" ? "正文" : "初始内容"],
                summary: `新增${label}《${title}》`,
            });
            continue;
        }
        if (kind === "update_node") {
            const patch = record(op.patch);
            const id = shortReference(op.id);
            const fields = [...new Set(Object.keys(patch || {}).map((key) => fieldLabel(key, type)))];
            if (!fields.length) fields.push("已配置字段");
            const resultTitle = text(patch?.title, 120);
            const target = `目标节点（引用 ${id}）`;
            items.push({
                operation: kind,
                nodeTitle: target,
                nodeType: type || undefined,
                nodeTypeLabel: type ? label : undefined,
                resultTitle: resultTitle || undefined,
                fields,
                summary: `修改${label}《${target}》的${fields.join("、")}${resultTitle ? `，名称改为《${resultTitle}》` : ""}`,
            });
            continue;
        }
        if (kind !== "connect_nodes") continue;
        const from = shortReference(op.fromNodeId);
        const to = shortReference(op.toNodeId);
        items.push({ operation: kind, nodeTitle: `来源（引用 ${from}）`, targetNodeTitle: `目标（引用 ${to}）`, summary: `建立来源（引用 ${from}）→目标（引用 ${to}）的引用连线` });
    }
    const counts = items.reduce<Record<string, number>>((out, item) => {
        out[item.operation] = (out[item.operation] || 0) + 1;
        return out;
    }, {});
    const parts = [counts.add_node ? `新增 ${counts.add_node} 个节点` : "", counts.update_node ? `修改 ${counts.update_node} 个节点` : "", counts.connect_nodes ? `建立 ${counts.connect_nodes} 条引用连线` : ""].filter(Boolean);
    return {
        source: "fallback",
        kind: "canvas_mutation",
        title: "确认画布修改",
        description: parts.length ? `Agent 准备${parts.join("，")}。历史审批缺少画布快照，以下目标使用安全引用标识；无法确认具体目标时不会代替当前画布。` : "审批参数不完整，无法确认具体修改目标，请重新读取画布后再申请审批。",
        items,
    };
}

function mediaFallback(args: RecordValue | null, payload: RecordValue | null): AgentApprovalPresentation {
    const mode = text(args?.mode, 32).toLowerCase();
    const type = ["image", "video", "audio"].includes(mode) ? nodeTypeLabels[mode] : mode === "model" ? "3D 模型" : "媒体";
    const model = text(payload?.modelName) || text(args?.channelModelKey) || text(args?.logicalModelId);
    const references = Array.isArray(args?.referenceNodeIds) ? args.referenceNodeIds.filter((id) => typeof id === "string") : [];
    const title = text(args?.title, 120) || `未命名${type}`;
    const details = [
        model ? `模型：${model}` : "",
        references.length ? `引用 ${references.length} 个画布资产，并建立连线` : "不引用画布媒体资产",
        typeof args?.durationSeconds === "number" && args.durationSeconds > 0 ? `时长：${args.durationSeconds} 秒` : "",
        text(args?.size) ? `画幅：${text(args?.size, 40)}` : "",
        text(args?.quality) ? `质量：${text(args?.quality, 40)}` : "",
        typeof args?.videoGenerateAudio === "boolean" ? `音频：${args.videoGenerateAudio ? "开启" : "关闭"}` : "",
    ].filter(Boolean);
    return {
        source: "fallback",
        kind: "media_generation",
        title: `确认生成${type}`,
        description: `${type}草稿节点和引用连线已创建，尚未提交生成。确认规格后批准才会提交收费任务；拒绝则保留草稿，结果自动回写画布。`,
        items: [{ operation: "generate_media", nodeTitle: title, nodeType: mode || undefined, nodeTypeLabel: type, details, summary: `生成${type}《${title}》` }],
    };
}

// Production approval preserves the native diff for canvas and previs.
// Allow only the exact shapes emitted by requestProductionApproval.
function completeProductionPreview(preview: AgentApprovalPresentation | null) {
    if (preview?.kind !== "production" || preview.blockedReason) return false;
    const [first] = preview.items;
    if (!first) return false;
    if (first.operation === "production_control" || isPrevisOperation(first.operation)) return preview.items.length === 1;
    const createsFrame = first.operation === "add_node";
    if (createsFrame && first.nodeType !== "frame") return false;
    const frameId = createsFrame ? first.nodeId : first.targetNodeId;
    if (!frameId) return false;
    const members = createsFrame ? preview.items.slice(1) : preview.items;
    return (
        members.length > 0 &&
        new Set(members.map((item) => item.nodeId)).size === members.length &&
        members.every((item) => item.operation === "update_node" && !!item.nodeId && item.nodeId !== frameId && item.targetNodeId === frameId && item.fields?.length === 1 && item.fields[0] === "parentId")
    );
}

export function agentApprovalPresentation(detail: unknown): AgentApprovalPresentation {
    const payload = record(detail);
    const call = record(payload?.call);
    const fn = record(call?.function);
    const name = (text(fn?.name) || text(payload?.toolName)).replace(/^functions\./u, "");
    const preview = record(payload?.preview);
    const args = approvalArguments(fn?.arguments ?? payload?.arguments);
    const shell = (value: unknown) => value === "shell.exec" || value === "shell.preset";
    // 旧会话可能只有预览或只剩待处理调用，任一路径识别到已停用的操作都只能拒绝。
    const suspendedItem =
        Array.isArray(preview?.items) &&
        preview.items.some((item) => {
            const operation = record(item)?.operation;
            return operation === "skill_script" || shell(operation);
        });
    if (name === "skill_script" || preview?.kind === "skill_script" || preview?.skillScript !== undefined || suspendedItem || (name === "bridge_submit_job" && shell(args?.command))) {
        const blockedReason = translate("canvasC.skillScript.paused");
        return { source: "fallback", kind: "execution_paused", title: translate("canvasC.skillScript.blockedTitle"), description: blockedReason, blockedReason, rejectOnly: true, items: [] };
    }
    const serverPreview = normalizeServerPreview(payload?.preview);
    // 不从模型参数推断待删除的对象或质检报价，操作数量也必须与审批单一致。
    const operations = Array.isArray(args?.ops) ? args.ops : [];
    const missingSensitivePreview =
        (name === "production_control" && !completeProductionPreview(serverPreview)) ||
        (name === "ecommerce_quality_check" && !serverPreview?.items.some((item) => item.operation === name)) ||
        (name === "canvas_apply_ops" &&
            ["remove_node", "disconnect_nodes"].some((kind) => {
                const expected = operations.filter((op) => record(op)?.type === kind).length;
                return expected > 0 && expected !== serverPreview?.items.filter((item) => item.operation === kind).length;
            }));
    if (missingSensitivePreview) {
        const blockedReason = "操作明细不完整，请刷新后重新申请审批。";
        return { source: "fallback", kind: "agent_approval", title: "暂不能确认此操作", description: blockedReason, blockedReason, items: [] };
    }
    if (serverPreview) return serverPreview;
    if (name === "canvas_apply_ops") return canvasFallback(args);
    if (name === "generate_media") return mediaFallback(args, payload);
    return { source: "fallback", kind: "agent_approval", title: "确认执行操作", description: "Agent 请求执行一项操作，但审批参数无法识别；请重新读取画布后再申请审批。", items: [] };
}
