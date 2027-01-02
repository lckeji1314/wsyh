import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { http } from "./request";
import type { RemakeAnalysisMode, RemakeMediaFrame } from "./remake-media";
import type { EcommerceVideoQualityTarget } from "./ecommerce-video-quality";

export type EvidenceSource = {
    resourceId: string;
    context: "remake" | "ecommerce" | "canvas";
    kind: "image" | "video";
    canvasId?: string;
    projectId?: string;
    skuId?: string;
    frame?: RemakeMediaFrame & { shotIndex: number; analysisMode?: RemakeAnalysisMode; renderedResourceId?: string };
    product?: Pick<EcommerceVideoQualityTarget, "projectRevision" | "roundId" | "taskId" | "outputIndex" | "script">;
};
type Box = [number, number, number, number];
export type EvidenceEdit = { revision: string; layerId: string; text: string };
export type EvidenceResult = {
    status: "review" | "unavailable";
    reason?: string;
    revision?: string;
    width: number;
    height: number;
    layout?: Box[];
    lines?: { layerId: string; box: Box; text: string; editable: boolean }[];
    product?: {
        identity: "unknown" | "consistent" | "wrong_variant" | "wrong_color";
        reason: string;
        frameIndex?: number;
        roi?: Box;
        referenceId: string;
        sides: number;
        alternatives: number;
        differences?: { field: string; before: string; after: string; referenceBox: Box; box: Box }[];
    };
    preview?: { png: string; sha256: string; readback: string };
};

export async function inspectRemakeEvidence(source: EvidenceSource, signal: AbortSignal, edit?: EvidenceEdit) {
    const session = captureUserSession();
    assertCurrentUserSession(session);
    if (workspaceTeamId || !session.userId || session.userId === "guest" || !source.resourceId.trim()) throw new Error("请先在个人空间保存素材");
    if (source.kind === "video" && !source.frame) throw new Error("请选择已取证的画面");
    const requestSignal = AbortSignal.any([signal, session.signal]);
    const result = await http.post<EvidenceResult>("/remake/product-evidence", { ...source, edit }, { signal: requestSignal, timeout: 150000 });
    requestSignal.throwIfAborted();
    assertCurrentUserSession(session);
    if (!result || !["review", "unavailable"].includes(result.status)) throw new Error("未收到完整的复核结果");
    if (result.preview && (!edit || result.revision !== edit.revision || result.preview.readback !== edit.text || !result.preview.png || !result.preview.sha256)) throw new Error("回读内容与当前修改不符，请重新预览");
    return result;
}
