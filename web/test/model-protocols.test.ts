import { describe, expect, test } from "bun:test";

import { definitionForRelease, modelProtocolSupportsTokenBilling, type ModelProtocolDefinition } from "../src/lib/model-protocols";

test("audio parameters follow the selected protocol release", () => {
    const definition: ModelProtocolDefinition = {
        value: "audio-test",
        label: "音频",
        capability: "audio",
        create: "/speech",
        contentType: "application/json",
        media: "audio",
        audio: { output: "audio", references: {}, parameters: [{ name: "voice", label: "音色", type: "string", default: "New" }] },
        releases: [{ pluginId: "audio-test", version: "1.0.0", sha256: "old", current: false, create: "/old", audio: { output: "audio", references: {}, parameters: [{ name: "voice", label: "音色", type: "string", default: "Old" }] } }],
    };
    expect(definitionForRelease(definition, "old")?.audio?.parameters?.[0].default).toBe("Old");
    expect(definitionForRelease(definition, "missing")).toBeUndefined();
    expect(definitionForRelease({ ...definition, releases: [{ ...definition.releases![0], audio: null }] }, "old")?.audio).toBeUndefined();
});

describe("model protocol Token billing", () => {
    test("supports text and every video protocol", () => {
        expect(modelProtocolSupportsTokenBilling("text", "chat-completion")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video", "volcengine-ark-video")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video", "volcengine-ark-agent-plan-video")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video", "volcengine-jimeng-video")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video", "newapi-channel-2")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video", "newapi")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video", "custom-video-protocol")).toBe(true);
        expect(modelProtocolSupportsTokenBilling("video")).toBe(true);
    });

    test("does not enable Token billing for image, audio or unselected capabilities", () => {
        expect(modelProtocolSupportsTokenBilling("image", "volcengine-ark-image")).toBe(false);
        expect(modelProtocolSupportsTokenBilling("image", "volcengine-ark-agent-plan-image")).toBe(false);
        expect(modelProtocolSupportsTokenBilling("audio", "speech")).toBe(false);
        expect(modelProtocolSupportsTokenBilling(undefined, "volcengine-ark-video")).toBe(false);
    });
});
