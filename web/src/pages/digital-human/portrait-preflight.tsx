import { useQuery } from "@tanstack/react-query";
import { Button } from "antd";
import { detectCanvasFaces, type CanvasFaceDetectionResult } from "@/lib/canvas/canvas-face-detection";
import { captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { getResourceAccess, resolveResourceAccessURL, resourceStorageKey } from "@/services/api/resources";

type Portrait = { id: string; label: string; expectFace: boolean };
type Check = { label: string; summary: string; tips: string[]; failed?: boolean };

function inspectPortrait({ label, expectFace }: Portrait, { faces, imageWidth: w, imageHeight: h }: CanvasFaceDetectionResult): Check {
    const tips: string[] = [];
    if (Math.min(w, h) < 512) tips.push("分辨率偏低，建议使用短边至少 512 像素的原图。");
    if (faces.length > 1) tips.push("可能有多张人脸，建议换用单人图或裁掉其他人物。");
    if (expectFace && !faces.length) tips.push("未检测到清晰人脸，建议使用正面或半身照。");
    if (expectFace && faces.length === 1) {
        const face = faces[0];
        if (face.width < 96 || face.width / w < 0.12) tips.push("脸部偏小，口播建议使用近景或半身照。");
        const margin = Math.min(face.x / w, face.y / h, (w - face.x - face.width) / w, (h - face.y - face.height) / h);
        if (margin < 0.02) tips.push("人脸靠近画面边缘，建议在四周多留一些空间。");
    }
    const count = faces.length ? " · 检测到 " + faces.length + " 张人脸" : "";
    return { label, summary: w + " × " + h + count, tips };
}

async function checkImage(image: Portrait, signal: AbortSignal): Promise<Check> {
    const access = await getResourceAccess(resourceStorageKey(image.id), "browser-process", "original");
    signal.throwIfAborted();
    if (access.resourceId !== image.id || access.actualVariant !== "original") throw new Error("未能取得所选原图");
    const privateFile = !access.url.includes("/public/resources/") && (access.delivery === "platform-local" || access.delivery === "platform-proxy");
    const res = await fetch(resolveResourceAccessURL(access.url), { credentials: privateFile ? "include" : "omit", cache: privateFile ? "no-store" : "default", signal });
    if (!res.ok) throw new Error("无法读取原图");
    const url = URL.createObjectURL(await res.blob());
    try {
        return inspectPortrait(image, await detectCanvasFaces(url, signal));
    } finally {
        URL.revokeObjectURL(url);
    }
}

export function PortraitPreflight({ images }: { images: Portrait[] }) {
    const check = useQuery({
        queryKey: ["digital-human-portrait-check", getActiveUserScope(), images],
        queryFn: async ({ signal }) => {
            const session = captureUserSession();
            const active = AbortSignal.any([session.signal, signal]);
            const rows: Check[] = [];
            // 串行解码，避免多张原图同时占用浏览器位图内存。
            for (const image of images) {
                active.throwIfAborted();
                try {
                    rows.push(await checkImage(image, AbortSignal.any([active, AbortSignal.timeout(30_000)])));
                } catch {
                    active.throwIfAborted();
                    rows.push({ label: image.label, summary: "未能完成检查", tips: ["请手动确认图片清晰、构图完整。"], failed: true });
                }
            }
            active.throwIfAborted();
            return rows;
        },
        staleTime: 5 * 60_000,
        retry: false,
        refetchOnWindowFocus: false,
    });

    if (check.isPaused)
        return (
            <p className="dh-hint" role="status">
                连接恢复后将自动检查参考图。
            </p>
        );
    if (check.isFetching)
        return (
            <p className="dh-hint" role="status">
                正在本机检查 {images.length} 张参考图…
            </p>
        );
    const rows = check.data ?? [];
    const warnings = rows.filter((row) => row.tips.length).length;
    const retry = check.isError || rows.some((row) => row.failed);
    return (
        <details key={JSON.stringify(images)} className="dh-fold" open={retry || warnings > 0}>
            <summary aria-live="polite">形象预检 · {check.isError ? "检查中断" : warnings ? warnings + " 张建议查看" : "已检查 " + rows.length + " 张"}</summary>
            <div className="dh-form-stack">
                {rows.map((row) => (
                    <div key={row.label} className="dh-field">
                        <span className="dh-field-label">
                            {row.label} · {row.summary}
                        </span>
                        {row.tips.map((tip) => (
                            <p className="dh-hint" key={tip}>
                                {tip}
                            </p>
                        ))}
                    </div>
                ))}
                <div className="dh-line">
                    <span className="dh-hint dh-grow">仅供参考，可继续使用当前造型。</span>
                    {retry && (
                        <Button size="small" onClick={() => void check.refetch()}>
                            重新检查
                        </Button>
                    )}
                </div>
            </div>
        </details>
    );
}
