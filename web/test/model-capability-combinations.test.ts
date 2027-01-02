import { describe, expect, it } from "bun:test";

import { defaultModelCapabilityConfig, matchesVideoCombination, videoCombinationError, type VideoCombination } from "@/lib/model-capabilities";

describe("matchesVideoCombination", () => {
    const combinations: VideoCombination[] = [
        { resolutions: ["720p"], ratios: ["16:9"], seconds: [2, 4], maxImages: 2, maxVideos: 0, maxAudios: 0, requiresImage: false, audioRequiresImage: false, videoRequiresImage: false, allowsMute: true },
        { resolutions: ["720p", "2160p"], ratios: ["16:9"], seconds: [4, 16], maxImages: 3, maxVideos: 5, maxAudios: 5, maxVideoAudioReferences: 5, requiresImage: false, audioRequiresImage: false, videoRequiresImage: false, allowsMute: false },
    ];

    it("requires a single route to satisfy resolution, duration, mute, and reference limits together", () => {
        expect(matchesVideoCombination(combinations, { images: 0, videos: 0, audios: 0, resolution: "720p", ratio: "16:9", seconds: 2, mute: true })).toBe(true);
        expect(matchesVideoCombination(combinations, { images: 0, videos: 1, audios: 0, resolution: "720p", ratio: "16:9", seconds: 4, mute: true })).toBe(false);
        expect(matchesVideoCombination(combinations, { images: 0, videos: 2, audios: 3, resolution: "2160p", ratio: "16:9", seconds: 16, mute: false })).toBe(true);
        expect(matchesVideoCombination(combinations, { images: 0, videos: 3, audios: 3, resolution: "2160p", ratio: "16:9", seconds: 16, mute: false })).toBe(false);
    });

    it("uses the effective video defaults, resolution aliases and pixel aspect ratio at submission", () => {
        const profile = { ...defaultModelCapabilityConfig().video!, combinations, resolutions: ["720p", "4k"], defaultResolution: "4k", generateAudio: { supported: true, default: true } };
        const inputs = { images: 0, videos: 1, audios: 0 };
        const config = { vquality: "auto", size: "1280x720", videoSeconds: "16", videoGenerateAudio: "true" };
        expect(videoCombinationError(profile, config, inputs)).toBe("");
        expect(videoCombinationError(profile, { ...config, vquality: "4k" }, inputs)).toBe("");
        expect(videoCombinationError(profile, { ...config, videoGenerateAudio: "false" }, inputs)).toContain("供货线路");
        expect(videoCombinationError(profile, { ...config, size: "720x1280" }, inputs)).toContain("供货线路");
        expect(videoCombinationError(profile, { ...config, vquality: "720p", videoSeconds: "2" }, inputs)).toContain("供货线路");
    });

    it("stays backward-compatible when combinations are not declared", () => {
        expect(matchesVideoCombination(undefined, { images: 9, videos: 9, audios: 9, resolution: "4k", seconds: 30, mute: true })).toBe(true);
    });
});
