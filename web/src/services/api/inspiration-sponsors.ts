import { compactApiParams, http } from "./request";

export type InspirationSponsorDraft = {
    title: string;
    description: string;
    sponsorName: string;
    coverUrl: string;
    targetUrl: string;
    inspirationId?: string;
    position: number;
    enabled: boolean;
    startsAt: string;
    endsAt: string;
    revision?: number;
};
export type InspirationSponsor = InspirationSponsorDraft & { id: string; revision: number; createdAt: string; updatedAt: string };
export type InspirationSponsorCard = Pick<InspirationSponsor, "id" | "title" | "sponsorName" | "coverUrl" | "targetUrl" | "position" | "revision"> & { description?: string; label: "赞助" };
export const getInspirationSponsors = (signal?: AbortSignal) => http.get<{ entries: InspirationSponsorCard[] }>("/inspiration-sponsors", { signal, session: "public" });
export const recordInspirationSponsorEvent = (id: string, revision: number, type: "impression" | "click") => http.post<{ accepted: boolean }>(`/inspiration-sponsors/${encodeURIComponent(id)}/events`, { revision, type }, { session: "public" });
export const listAdminInspirationSponsors = (params: { page?: number; pageSize?: number }, signal?: AbortSignal) =>
    http.get<{ entries: InspirationSponsor[]; total: number; page: number; pageSize: number }>("/admin/inspiration-sponsors", { params: compactApiParams(params), signal });
export const createInspirationSponsor = (input: InspirationSponsorDraft) => http.post<InspirationSponsor>("/admin/inspiration-sponsors", input);
export const updateInspirationSponsor = (id: string, input: InspirationSponsorDraft & { revision: number }) => http.put<InspirationSponsor>(`/admin/inspiration-sponsors/${encodeURIComponent(id)}`, input);
export const deleteInspirationSponsor = (id: string, revision: number) => http.delete<{ deleted: true }>(`/admin/inspiration-sponsors/${encodeURIComponent(id)}`, { params: { revision } });
export const getInspirationSponsorStats = (id: string, from: string, to: string, signal?: AbortSignal) =>
    http.get<{ days: { sponsorId: string; day: string; impressions: number; clicks: number }[]; timezone: "Asia/Shanghai" }>(`/admin/inspiration-sponsors/${encodeURIComponent(id)}/stats`, { params: { from, to }, signal });
