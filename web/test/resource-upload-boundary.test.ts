import { describe, expect, test } from "bun:test";
import axios from "axios";

import { apiClient } from "@/services/api/request";
import { ResourceUploadError, uploadResourceFile } from "@/services/api/resources";

type AdapterResult = { status: number; body: unknown };

// 直传失败的分类是这条边界的全部价值：permanent 决定调用方是当场报错还是退回本机等待重传。
async function uploadWith(result: AdapterResult | Error) {
    const previous = apiClient.defaults.adapter;
    apiClient.defaults.adapter = async (config) => {
        if (result instanceof Error) throw result;
        if (config.url === "/resources/direct-uploads" && result.status < 400) return { data: { code: 0, data: { transport: "server" } }, status: 200, statusText: "OK", headers: {}, config };
        if (result.status >= 400) {
            throw new axios.AxiosError(`Request failed with status code ${result.status}`, "ERR_BAD_REQUEST", config, undefined, {
                data: result.body,
                status: result.status,
                statusText: "Error",
                headers: {},
                config,
            });
        }
        return { data: result.body, status: result.status, statusText: "OK", headers: {}, config };
    };
    try {
        return await uploadResourceFile(new Blob(["x"], { type: "image/png" }), "image", { fileName: "x.png" });
    } finally {
        apiClient.defaults.adapter = previous;
    }
}

async function uploadFailure(result: AdapterResult | Error) {
    try {
        await uploadWith(result);
    } catch (error) {
        return error;
    }
    throw new Error("上传本应失败");
}

describe("资源直传失败分类", () => {
    test("鉴权、越权与体积超限属于重试不会自愈的永久失败", async () => {
        for (const status of [400, 401, 403, 404, 413, 415]) {
            const error = await uploadFailure({ status, body: { code: status, data: null, msg: "" } });
            expect(error).toBeInstanceOf(ResourceUploadError);
            expect((error as ResourceUploadError).permanent).toBe(true);
            expect((error as ResourceUploadError).status).toBe(status);
        }
    });

    test("限流与服务端故障属于瞬时失败，允许退回本机后重传", async () => {
        for (const status of [429, 500, 502, 503]) {
            const error = await uploadFailure({ status, body: { code: status, data: null, msg: "" } });
            expect(error).toBeInstanceOf(ResourceUploadError);
            expect((error as ResourceUploadError).permanent).toBe(false);
        }
    });

    test("断网等非 HTTP 失败按瞬时处理", async () => {
        const error = await uploadFailure(new Error("Network Error"));
        expect(error).toBeInstanceOf(ResourceUploadError);
        expect((error as ResourceUploadError).permanent).toBe(false);
    });

    test("保留后端可读文案，并把 multipart 超限翻译成中文", async () => {
        const quota = await uploadFailure({ status: 403, body: { code: 403, data: null, msg: "存储配额不足" } });
        expect((quota as ResourceUploadError).message).toBe("存储配额不足");

        const oversize = await uploadFailure({ status: 400, body: { code: 400, data: null, msg: "http: request body too large" } });
        expect((oversize as ResourceUploadError).message).toContain("文件过大");
        expect((oversize as ResourceUploadError).permanent).toBe(true);
    });

    test("成功响应仍返回后端资源本身", async () => {
        const resource = await uploadWith({
            status: 200,
            body: { code: 0, msg: "", data: { resource: { id: "res-1", kind: "image", status: "ready", publicUrl: "", size: 1 } } },
        });
        expect(resource.id).toBe("res-1");
    });
});

describe("S3 浏览器上传与服务器兜底", () => {
    async function scenario(mode: "direct" | "cors" | "lost-complete" | "invalid" | "cancel") {
        const adapter = apiClient.defaults.adapter;
        const previousXHR = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
        const controller = new AbortController();
        const requests: Array<{ path: string; key: unknown; uploadId?: unknown }> = [];
        const transfers: Array<{ method: string; url: string; credentials: boolean; headers: Record<string, string>; size: number }> = [];
        let deleted = false;
        const resource = { id: "s3-upload-result", status: "ready" };
        class UploadXHR {
            upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            onabort: (() => void) | null = null;
            ontimeout: (() => void) | null = null;
            status = 200;
            withCredentials = true;
            timeout = 0;
            method = "";
            url = "";
            headers: Record<string, string> = {};
            open(method: string, url: string) {
                this.method = method;
                this.url = url;
            }
            setRequestHeader(key: string, value: string) {
                this.headers[key] = value;
            }
            abort() {
                this.onabort?.();
            }
            send(body: Blob) {
                transfers.push({ method: this.method, url: this.url, credentials: this.withCredentials, headers: this.headers, size: body.size });
                queueMicrotask(() => {
                    if (mode === "cancel") controller.abort();
                    else if (mode === "cors") this.onerror?.();
                    else {
                        this.upload.onprogress?.({ loaded: body.size });
                        this.onload?.();
                    }
                });
            }
        }
        Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, writable: true, value: UploadXHR });
        apiClient.defaults.adapter = async (config) => {
            const path = config.url || "";
            const body = config.data instanceof FormData ? config.data : undefined;
            requests.push({ path, key: config.headers.get("X-Idempotency-Key"), uploadId: body?.get("uploadId") });
            let data: unknown;
            if (path === "/resources/direct-uploads")
                data = { transport: "direct", uploadId: "upload-1", method: "PUT", url: "https://objects.example/upload?signature=temporary", headers: { "Content-Type": "image/png" }, expiresAt: "2099-01-01T00:00:00Z" };
            else if (config.method === "delete") {
                deleted = true;
                data = {};
            } else if (path.endsWith("/complete")) {
                if (mode === "lost-complete") throw new Error("response lost");
                if (mode === "cors" || mode === "invalid") {
                    const status = mode === "cors" ? 409 : 400;
                    throw new axios.AxiosError("rejected", "ERR_BAD_REQUEST", config, undefined, {
                        status,
                        statusText: "Error",
                        headers: {},
                        config,
                        data: { code: status, reason: mode === "cors" ? "direct_upload_incomplete" : "invalid_upload", msg: "文件核验未通过" },
                    });
                }
                data = { resource };
            } else if (path.endsWith("/fallback")) data = { transport: "server", uploadId: "upload-1" };
            else if (path === "/resources") data = { resource };
            else data = mode === "lost-complete" ? { status: "ready", resource } : { status: "pending" };
            return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, data } };
        };
        try {
            let value: unknown;
            let error: unknown;
            try {
                value = await uploadResourceFile(new Blob(["png"], { type: "image/png" }), "image", { idempotencyKey: "same-logical-upload", signal: controller.signal });
            } catch (caught) {
                error = caught;
            }
            return { value, error, requests, transfers, deleted };
        } finally {
            apiClient.defaults.adapter = adapter;
            if (previousXHR) Object.defineProperty(globalThis, "XMLHttpRequest", previousXHR);
            else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
        }
    }

    test("文件直达签名地址，不携带本站凭据，完成核验后返回资源", async () => {
        const result = await scenario("direct");
        expect(result.error).toBeUndefined();
        expect(result.value).toMatchObject({ id: "s3-upload-result" });
        expect(result.transfers).toEqual([{ method: "PUT", url: "https://objects.example/upload?signature=temporary", credentials: false, headers: { "Content-Type": "image/png" }, size: 3 }]);
        expect(result.requests.map((r) => r.path)).toEqual(["/resources/direct-uploads", "/resources/direct-uploads/upload-1/complete"]);
    });

    test("浏览器失败先核验，再以同一身份与会话走原服务器上传", async () => {
        const result = await scenario("cors");
        expect(result.error).toBeUndefined();
        expect(result.requests.map((r) => r.path)).toEqual(["/resources/direct-uploads", "/resources/direct-uploads/upload-1/complete", "/resources/direct-uploads/upload-1", "/resources/direct-uploads/upload-1/fallback", "/resources"]);
        expect(result.requests[0]?.key).toBe("same-logical-upload");
        expect(result.requests.at(-1)).toMatchObject({ key: "same-logical-upload", uploadId: "upload-1" });
    });

    test("完成响应丢失但状态已ready时不重复上传", async () => {
        const result = await scenario("lost-complete");
        expect(result.error).toBeUndefined();
        expect(result.value).toMatchObject({ id: "s3-upload-result" });
        expect(result.requests.some((r) => r.path.endsWith("/fallback") || r.path === "/resources")).toBe(false);
    });

    test("内容核验拒绝不能借兜底绕过", async () => {
        const result = await scenario("invalid");
        expect(result.error).toBeInstanceOf(ResourceUploadError);
        expect((result.error as ResourceUploadError).permanent).toBe(true);
        expect(result.requests.some((r) => r.path.endsWith("/fallback"))).toBe(false);
    });

    test("主动取消中止直传并清理会话，不转服务器重传", async () => {
        const result = await scenario("cancel");
        expect(result.error).toMatchObject({ name: "AbortError" });
        expect(result.deleted).toBe(true);
        expect(result.requests.some((r) => r.path.endsWith("/fallback") || r.path.endsWith("/complete"))).toBe(false);
    });
});
