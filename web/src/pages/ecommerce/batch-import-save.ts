import { assertCurrentUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { createEcommerceProject, getEcommerceProject, projectDraft, saveEcommerceProject, type EcommerceDraft, type EcommerceProject, type EcommerceReference } from "@/services/api/ecommerce";
import { batchGroupIssue, importedProductDraft, type BatchImportGroup } from "./batch-import-files";
import { importCommerceImageTransfer } from "./image-transfer";

export function batchUploadState() {
    return { uploads: new Map<string, EcommerceReference>(), projects: new Map<string, EcommerceProject>() };
}

type UploadOptions = {
    session: UserSessionSnapshot;
    checkpoint: ReturnType<typeof batchUploadState>;
    stopped: () => boolean;
    progress: (text: string) => void;
};

// Equal names or sizes are only candidates. Compare actual bytes in bounded slices even on LAN HTTP.
async function rejectDuplicatePhotos(group: BatchImportGroup, check: () => void) {
    const seen = new Map<number, File[]>();
    const chunk = 256 * 1024;
    for (const { file } of group.photos) {
        const candidates = seen.get(file.size) || [];
        for (const other of candidates) {
            let identical = true;
            for (let start = 0; start < file.size; start += chunk) {
                check();
                const bytes = new Uint8Array(await file.slice(start, start + chunk).arrayBuffer());
                const prior = new Uint8Array(await other.slice(start, start + chunk).arrayBuffer());
                if (bytes.length !== prior.length || bytes.some((value, i) => value !== prior[i])) {
                    identical = false;
                    break;
                }
            }
            if (identical) throw new Error("“" + file.name + "”与“" + other.name + "”内容相同，请移除重复图片");
        }
        candidates.push(file);
        seen.set(file.size, candidates);
    }
}

export async function saveBatchGroup(group: BatchImportGroup, baseDraft: EcommerceDraft, { session, checkpoint, stopped, progress }: UploadOptions) {
    const check = () => {
        assertCurrentUserSession(session);
        if (stopped()) throw new DOMException("导入已暂停", "AbortError");
    };
    check();
    const issue = batchGroupIssue(group);
    if (issue) throw new Error(issue);
    await rejectDuplicatePhotos(group, check);
    for (const [index, photo] of group.photos.entries()) {
        check();
        if (checkpoint.uploads.has(photo.id)) continue;
        progress("上传图片 " + (index + 1) + "/" + group.photos.length);
        const { references, errors } = await importCommerceImageTransfer({ files: [photo.file] }, photo.role);
        assertCurrentUserSession(session);
        if (!references[0]?.resourceId || errors.length) throw new Error(errors[0] || "未收到上传回执");
        checkpoint.uploads.set(photo.id, references[0]);
    }
    check();
    const draft = importedProductDraft(group, baseDraft, checkpoint.uploads);
    let project = checkpoint.projects.get(group.id);
    progress("保存商品项目");
    if (project) {
        const current = await getEcommerceProject(project.id, { history: "active" });
        check();
        // A lost response may already have committed the draft. Never overwrite a newer revision.
        if (current.revision !== project.revision) {
            const saved = projectDraft(current);
            const identity = (value: EcommerceDraft) =>
                JSON.stringify([
                    value.productName,
                    Object.keys(group.sheet?.fields ?? {}).map((field) => value[field as keyof EcommerceDraft]),
                    value.references.map((p) => [p.resourceId, p.role, p.view]),
                    value.skus.map((s) => [s.id, s.resourceId, s.name, s.color, s.spec, s.skuCode, s.modelNumber, s.expectedQuantity, s.packaging, s.claims, s.price, s.count]),
                ]);
            if (current.revision === project.revision + 1 && identity(saved) === identity(draft)) return current;
            throw new Error("商品项目已在其他页面更新，请从已有项目中核对并选择");
        }
    } else {
        project = await createEcommerceProject();
        assertCurrentUserSession(session);
        if (!project.id || !project.revision) throw new Error("创建回执不完整，请在历史项目中核对");
        checkpoint.projects.set(group.id, project);
    }
    check();
    const saved = await saveEcommerceProject(project, draft, null, { historyMode: "rounds", activeRoundId: project.activeRoundId });
    assertCurrentUserSession(session);
    if (saved.id !== project.id || !saved.revision) throw new Error("保存回执异常，请在历史项目中核对");
    return saved;
}
