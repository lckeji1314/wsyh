import { afterEach, describe, expect, it } from "bun:test";
import { AxiosError } from "axios";

import { fetchVoiceTranscriptionStatus, transcribeVoiceAudio } from "@/services/api/audio";
import { apiBaseURL, apiClient } from "@/services/api/request";

describe("voice transcription api", () => {
    const originalAdapter = apiClient.defaults.adapter;

    afterEach(() => {
        apiClient.defaults.adapter = originalAdapter;
    });

    it("returns true when backend reports available=true and false on unavailable/error", async () => {
        let available = true;
        apiClient.defaults.adapter = async (config) => {
            expect(config.url).toBe("/audio/transcriptions/status");
            expect(config.method).toBe("get");
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { available } } };
        };
        expect(await fetchVoiceTranscriptionStatus()).toBe(true);

        available = false;
        expect(await fetchVoiceTranscriptionStatus()).toBe(false);

        apiClient.defaults.adapter = async (config) => {
            throw new AxiosError("Not found", "ERR_BAD_REQUEST", config, undefined, { config, status: 404, statusText: "Not Found", headers: {}, data: "not found" });
        };
        expect(await fetchVoiceTranscriptionStatus()).toBe(false);
    });

    it("uploads audio multipart payload and parses transcribed text", async () => {
        let capturedUrl = "";
        let capturedForm: FormData | null = null;
        apiClient.defaults.adapter = async (config) => {
            expect(config.method).toBe("post");
            capturedUrl = apiClient.getUri(config);
            capturedForm = config.data as FormData;
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { text: "  生成一只戴墨镜的猫  ", duration: 1.8, model: "whisper-1" } } };
        };

        const blob = new Blob(["OggS-audio"], { type: "audio/ogg;codecs=opus" });
        const result = await transcribeVoiceAudio(blob, { language: "zh" });

        expect(capturedUrl).toBe(`${apiBaseURL.replace(/\/$/, "")}/audio/transcriptions`);
        expect(capturedForm).toBeInstanceOf(FormData);
        const uploaded = capturedForm!.get("file") as File;
        expect(uploaded).toBeInstanceOf(File);
        expect(uploaded.name).toBe("voice.ogg");
        expect(capturedForm!.get("language")).toBe("zh");
        expect(result).toEqual({ text: "生成一只戴墨镜的猫", duration: 1.8, model: "whisper-1" });
    });

    it("surfaces backend error message on non-2xx response", async () => {
        apiClient.defaults.adapter = async (config) => {
            throw new AxiosError("Service unavailable", "ERR_BAD_RESPONSE", config, undefined, { config, status: 503, statusText: "Service Unavailable", headers: {}, data: { code: 503, msg: "语音转文字服务暂未配置" } });
        };

        await expect(transcribeVoiceAudio(new Blob(["abc"], { type: "audio/webm" }))).rejects.toThrow("语音转文字服务暂未配置");
    });

    it("keeps server messages and business errors ahead of transcription fallbacks", async () => {
        apiClient.defaults.adapter = async (config) => {
            throw new AxiosError("Unauthorized", "ERR_BAD_REQUEST", config, undefined, { config, status: 401, statusText: "Unauthorized", headers: {}, data: { message: "登录已过期" } });
        };
        await expect(transcribeVoiceAudio(new Blob(["abc"]))).rejects.toMatchObject({ name: "ApiError", status: 401, message: "登录已过期" });

        apiClient.defaults.adapter = async (config) => ({ config, status: 200, statusText: "OK", headers: {}, data: { code: 400, reason: "invalid_argument", msg: "音频文件无法识别" } });
        await expect(transcribeVoiceAudio(new Blob(["abc"]))).rejects.toMatchObject({ name: "ApiError", code: 400, reason: "invalid_argument", message: "音频文件无法识别" });
    });

    for (const [status, message] of [
        [401, "请先登录后使用语音输入"],
        [402, "积分不足，请先充值"],
        [429, "语音输入过于频繁，请稍后再试"],
        [413, "语音转文字失败（HTTP 413）"],
    ] as const) {
        it(`explains HTTP ${status} when the server sends no message and keeps error metadata`, async () => {
            apiClient.defaults.adapter = async (config) => {
                throw new AxiosError("Request failed", "ERR_BAD_REQUEST", config, undefined, {
                    config,
                    status,
                    statusText: "Error",
                    headers: { "retry-after": "3" },
                    data: { code: 40001, reason: "transcription_failed" },
                });
            };
            await expect(transcribeVoiceAudio(new Blob(["abc"]))).rejects.toMatchObject({ name: "ApiError", status, message, code: 40001, reason: "transcription_failed", retryable: status === 429, retryAfterMs: 3000 });
        });
    }

    it("explains a network failure and preserves cancellation", async () => {
        apiClient.defaults.adapter = async (config) => {
            throw new AxiosError("Network Error", "ERR_NETWORK", config);
        };
        const blob = new Blob(["abc"]);
        await expect(transcribeVoiceAudio(blob)).rejects.toMatchObject({ name: "ApiError", retryable: true, message: "语音转文字请求失败，请检查网络连接后重试" });
        await expect(transcribeVoiceAudio(blob, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    });
});
