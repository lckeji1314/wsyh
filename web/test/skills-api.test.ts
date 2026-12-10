import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { apiClient } from "@/services/api/request";
import { addSkill, listAddedSkills } from "@/services/api/skills";

test("added skills retain image and video URLs without reading full details", async () => {
    const showcaseMedia = [
        { type: "image", showcaseUrl: "https://media.example.com/cover.webp" },
        { type: "video", showcaseUrl: "https://media.example.com/clip.mp4" },
    ];
    const request = spyOn(apiClient, "request").mockResolvedValue({
        data: {
            code: 0,
            data: {
                skills: [
                    { skillId: "preview", skillName: "预览技能", versionId: "v1", showcaseMedia },
                    { skillId: "empty", skillName: "无封面技能", versionId: "v1", showcaseMedia: [] },
                ],
            },
            msg: "ok",
        },
        status: 200,
        headers: {},
    });
    try {
        const result = await listAddedSkills();
        expect(result.skills[0].showcaseMedia).toEqual(showcaseMedia.map((media) => ({ ...media, showcaseUri: "" })));
        expect(result.skills[1].showcaseMedia).toEqual([]);
        expect(request.mock.calls.map(([config]) => config.url)).toEqual(["/skills/added"]);
    } finally {
        request.mockRestore();
    }
});

test("added Skills retries a transient backend proxy failure", async () => {
    const original = apiClient.request;
    let attempts = 0;
    apiClient.request = (async () => {
        attempts += 1;
        if (attempts === 1) {
            throw {
                isAxiosError: true,
                message: "Request failed with status code 502",
                response: { status: 502, data: "Bad Gateway", headers: {} },
            };
        }
        return { data: { code: 0, data: { skills: [] }, msg: "ok" }, status: 200, headers: {} };
    }) as typeof apiClient.request;

    try {
        await expect(listAddedSkills()).resolves.toEqual({ skills: [] });
        expect(attempts).toBe(2);
    } finally {
        apiClient.request = original;
    }
});

test("a pending skills response cannot replace the cache after installation", async () => {
    const original = apiClient.request;
    let resolveStale: ((value: unknown) => void) | undefined;
    const staleResponse = new Promise((resolve) => {
        resolveStale = resolve;
    });
    let reads = 0;
    const envelope = (skills: unknown[]) => ({ data: { code: 0, data: { skills }, msg: "ok" }, status: 200, headers: {} });
    apiClient.request = (async (config) => {
        if (config.method === "post") return envelope([]);
        reads += 1;
        return reads === 1 ? staleResponse : envelope([{ skillId: "preset", isAdded: true }]);
    }) as typeof apiClient.request;

    try {
        await addSkill("preset"); // Invalidate a cache left by another reader.
        const pending = listAddedSkills();
        await addSkill("preset");
        const fresh = await listAddedSkills();
        resolveStale?.(envelope([]));
        await pending;
        expect(fresh.skills).toEqual([{ skillId: "preset", isAdded: true }]);
        expect((await listAddedSkills()).skills).toEqual(fresh.skills);
        expect(reads).toBe(2);
    } finally {
        resolveStale?.(envelope([]));
        apiClient.request = original;
    }
});

import { useUserStore } from "@/stores/use-user-store";
const skillUser = { id: "skill-user", username: "member", displayName: "Member", role: "user" as const, status: "active" as const };
beforeEach(() => useUserStore.setState({ user: skillUser, hydrated: true }));
afterEach(() => useUserStore.setState({ user: null, hydrated: false }));
