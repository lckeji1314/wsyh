import { http } from "./request";
import { workspaceApiPath } from "@/lib/workspace-routes";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { Asset } from "@/stores/use-asset-store";

export type CanvasTransferMode = "internal" | "portable";
export type TransferFile = { id: string; aliases?: string[]; path: string; kind: string; mimeType: string; bytes: number; sha256?: string; width?: number; height?: number; durationMs?: number };
export type TransferSnapshot = { projects: CanvasProject[]; assets: Array<{ id: string; payload: Asset; versions?: unknown[] }>; files: TransferFile[] };
export type TransferManifest = { format: "pixelshort.canvas-transfer"; schemaVersion: 1; mode: CanvasTransferMode; exportedAt: string; snapshot?: TransferSnapshot; ticket?: { instanceId: string; exportId: string; claim: string; expiresAt: string } };
export type TransferTarget = { canvasId?: string; revision?: number; x?: number; y?: number };
export type TransferResult = { projects: CanvasProject[]; assets: Asset[]; nodeIds: string[]; connectionIds: string[] };
export type TransferImportStatus = {
    id: string;
    mode: CanvasTransferMode;
    status: "prepared" | "importing" | "committing" | "succeeded" | "failed" | "cancelled";
    expiresAt: string;
    files: TransferFile[];
    completedFiles: string[];
    projectCount: number;
    assetCount: number;
    target: TransferTarget;
    result?: TransferResult;
    error?: string;
    reason?: string;
};
export type TransferExport = { id: string; mode: CanvasTransferMode; expiresAt: string; manifest: TransferManifest; projectCount: number; assetCount: number; fileCount: number; bytes: number; title: string; enabled: boolean };

export type TransferExportApproval = { workId: string; revisions: Record<string, number>; teamId?: string };

// 个人审批页也可执行团队拥有者已确认的工作单。显式团队路径沿用工作区路由，普通入口保持当前空间。
const transferPath = (path: string, teamId?: string) => workspaceApiPath(`/canvas-transfers/${path}`, teamId);

export const createCanvasTransferExport = (canvasIds: string[], mode: CanvasTransferMode, signal?: AbortSignal, drawings?: Record<string, Record<string, unknown>>, approval?: TransferExportApproval) =>
    http.post<TransferExport>(transferPath("exports", approval?.teamId), { canvasIds, mode, drawings, workId: approval?.workId, revisions: approval?.revisions }, { signal });
export const downloadCanvasTransferExport = async (id: string, signal?: AbortSignal, onProgress?: (bytes: number) => void, teamId?: string) =>
    (await http.raw<Blob>({ method: "get", url: transferPath(`exports/${encodeURIComponent(id)}/file`, teamId), responseType: "blob", timeout: 0, signal, onDownloadProgress: (event) => onProgress?.(event.loaded) })).data;
export const closeCanvasTransferExport = (id: string) => http.delete(`/canvas-transfers/exports/${encodeURIComponent(id)}`);
export const listCanvasTransferExports = () => http.get<{ items: TransferExport[] }>("/canvas-transfers/exports");
export const prepareCanvasTransferImport = (manifest: TransferManifest, target: TransferTarget, requestId: string, signal?: AbortSignal, teamId?: string) =>
    http.post<TransferImportStatus>(transferPath("imports", teamId), { manifest, target, requestId }, { signal });
export const getCanvasTransferImport = (id: string, signal?: AbortSignal, teamId?: string) => http.get<TransferImportStatus>(transferPath(`imports/${encodeURIComponent(id)}`, teamId), { signal });
export const listCanvasTransferImports = () => http.get<{ items: TransferImportStatus[] }>("/canvas-transfers/imports");
export const commitCanvasTransferImport = (id: string, signal?: AbortSignal, teamId?: string) => http.post<TransferImportStatus>(transferPath(`imports/${encodeURIComponent(id)}/commit`, teamId), undefined, { signal, timeout: 0 });
export const cancelCanvasTransferImport = (id: string) => http.post<TransferImportStatus>(`/canvas-transfers/imports/${encodeURIComponent(id)}/cancel`);
export const refreshCanvasTransferTarget = (id: string, target: TransferTarget, signal?: AbortSignal) => http.patch<TransferImportStatus>(`/canvas-transfers/imports/${encodeURIComponent(id)}/target`, target, { signal });
export const uploadCanvasTransferFile = (id: string, fileId: string, blob: Blob, signal?: AbortSignal, onProgress?: (bytes: number) => void, teamId?: string) => {
    const data = new FormData();
    data.append("file", blob, fileId);
    return http.post<TransferImportStatus>(transferPath(`imports/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`, teamId), data, { signal, timeout: 0, onUploadProgress: (event) => onProgress?.(event.loaded) });
};
