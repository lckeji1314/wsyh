import { compactApiParams, http } from "@/services/api/request";

export type CreationTemplateArea = "image" | "video" | "text" | "canvas" | "ecommerce";
export type CreationTemplateTarget = "workbench" | "create" | "canvas" | "ecommerce";
export type CreationTemplateVisibility = "private" | "unlisted" | "public";
export type CreationTemplateStatus = "draft" | "pending" | "published" | "rejected" | "archived";

export type CreationTemplateConfig = {
    mode?: "image" | "video" | "text";
    prompt?: string;
    ratio?: string;
    seconds?: string;
    platform?: string;
    category?: string;
    instruction?: string;
    imageModel?: string;
    model?: string;
    count?: number;
    toolId?: string;
    presetId?: string;
    quality?: string;
    imageResolution?: string;
    videoQuality?: string;
    videoGenerateAudio?: string;
    videoWatermark?: string;
};

export type CreationTemplate = {
    id: string;
    title: string;
    description?: string;
    coverResourceId?: string;
    coverUrl?: string;
    area: CreationTemplateArea;
    launchTarget: CreationTemplateTarget;
    workbenchToolId?: string;
    canvasShareToken?: string;
    config: CreationTemplateConfig;
    homepageVisible: boolean;
    homepageOrder: number;
    sortOrder: number;
    enabled: boolean;
    ownerType?: "official" | "user";
    visibility?: CreationTemplateVisibility;
    status?: CreationTemplateStatus;
    reviewNote?: string;
    reviewedAt?: string;
    version: number;
    updatedAt?: string;
};

export function listCreationTemplates(params: { homepage?: boolean; area?: string; q?: string; limit?: number } = {}, signal?: AbortSignal) {
    return http
        .get<{ templates: CreationTemplate[] }>("/creation-templates", {
            params: compactApiParams({
                homepage: params.homepage ? "true" : undefined,
                area: params.area,
                q: params.q,
                limit: params.limit,
            }),
            signal,
        })
        .then((response) => response.templates);
}

export function getCreationTemplate(id: string, signal?: AbortSignal) {
    return http.get<{ template: CreationTemplate }>(`/creation-templates/${encodeURIComponent(id)}`, { signal }).then((response) => response.template);
}

export type SaveCreationTemplateInput = {
    id?: string;
    title: string;
    description?: string;
    coverResourceId?: string;
    coverUrl?: string;
    area: CreationTemplateArea;
    launchTarget: CreationTemplateTarget;
    workbenchToolId?: string;
    canvasShareToken?: string;
    config: CreationTemplateConfig;
    homepageVisible: boolean;
    homepageOrder: number;
    sortOrder: number;
    enabled: boolean;
};

function templatePayload(input: SaveCreationTemplateInput) {
    return {
        title: input.title,
        description: input.description || "",
        coverResourceId: input.coverResourceId || "",
        coverUrl: input.coverUrl || "",
        area: input.area,
        launchTarget: input.launchTarget,
        workbenchToolId: input.workbenchToolId || "",
        canvasShareToken: input.canvasShareToken || "",
        config: input.config,
        homepageVisible: input.homepageVisible,
        homepageOrder: input.homepageOrder,
        sortOrder: input.sortOrder,
        enabled: input.enabled,
    };
}

export function listAdminCreationTemplates(signal?: AbortSignal) {
    return http.get<{ templates: CreationTemplate[] }>("/admin/creation-templates", { signal }).then((response) => response.templates);
}

export function saveAdminCreationTemplate(input: SaveCreationTemplateInput) {
    const payload = templatePayload(input);
    return input.id
        ? http.patch<{ template: CreationTemplate }>(`/admin/creation-templates/${encodeURIComponent(input.id)}`, payload).then((response) => response.template)
        : http.post<{ template: CreationTemplate }>("/admin/creation-templates", payload).then((response) => response.template);
}

export function setAdminCreationTemplateEnabled(id: string, enabled: boolean) {
    return http.post<{ id: string; enabled: boolean }>(`/admin/creation-templates/${encodeURIComponent(id)}/${enabled ? "publish" : "unpublish"}`).then((response) => response.enabled);
}

export function deleteAdminCreationTemplate(id: string) {
    return http.delete<{ id: string }>(`/admin/creation-templates/${encodeURIComponent(id)}`).then((response) => response.id);
}

export function listMyCreationTemplates(signal?: AbortSignal) {
    return http.get<{ templates: CreationTemplate[] }>("/my/creation-templates", { signal }).then((response) => response.templates);
}

export type SaveMyCreationTemplateInput = {
    id?: string;
    title: string;
    description?: string;
    coverResourceId?: string;
    coverUrl?: string;
    area: CreationTemplateArea;
    launchTarget: CreationTemplateTarget;
    workbenchToolId?: string;
    canvasProjectId?: string;
    config: CreationTemplateConfig;
    visibility: CreationTemplateVisibility;
};

function myTemplatePayload(input: SaveMyCreationTemplateInput) {
    return {
        title: input.title,
        description: input.description || "",
        coverResourceId: input.coverResourceId || "",
        coverUrl: input.coverResourceId ? "" : input.coverUrl || "",
        area: input.area,
        launchTarget: input.launchTarget,
        workbenchToolId: input.workbenchToolId || "",
        canvasProjectId: input.canvasProjectId || "",
        config: input.config,
        visibility: input.visibility,
    };
}

export function saveMyCreationTemplate(input: SaveMyCreationTemplateInput) {
    const payload = myTemplatePayload(input);
    return input.id
        ? http.patch<{ template: CreationTemplate }>(`/my/creation-templates/${encodeURIComponent(input.id)}`, payload).then((response) => response.template)
        : http.post<{ template: CreationTemplate }>("/my/creation-templates", payload).then((response) => response.template);
}

export function deleteMyCreationTemplate(id: string) {
    return http.delete<{ id: string }>(`/my/creation-templates/${encodeURIComponent(id)}`).then((response) => response.id);
}

export function reviewAdminCreationTemplate(id: string, approve: boolean, note = "") {
    return http.post<{ template: CreationTemplate }>(`/admin/creation-templates/${encodeURIComponent(id)}/${approve ? "approve" : "reject"}`, { note }).then((response) => response.template);
}
