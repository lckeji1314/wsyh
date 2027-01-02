import { useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { App, Button, Image } from "antd";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { WorkbenchAssetPicker } from "@/pages/workbench/workbench-asset-picker";
import { resourceFileUrl, resourceStorageKey, resolveResourceVariantUrl, uploadResourceFile } from "@/services/api/resources";

export type Medium = "image" | "video" | "audio";

const MEDIUM_HINTS: Record<Medium, string> = {
    image: "JPG / PNG / WebP，支持直接拖入文件",
    video: "MP4 / WebM 视频片段，支持直接拖入文件",
    audio: "MP3 / WAV / M4A 音频，支持直接拖入文件",
};

export function Preview({ kind, id, compact = false }: { kind: Medium; id: string; compact?: boolean }) {
    const [failed, setFailed] = useState("");
    if (!id) return null;
    if (failed === id) {
        return (
            <span role="status" className="dh-error dh-preview-error">
                素材不可用，请重新选择
            </span>
        );
    }
    const src = resourceFileUrl(id);
    const onError = () => setFailed(id);
    if (kind === "image") return compact ? <img src={src} alt="" loading="lazy" onError={onError} /> : <Image src={src} alt="形象预览" onError={onError} />;
    if (kind === "audio") return <audio controls preload="metadata" src={src} onError={onError} />;
    return <video controls playsInline preload="metadata" src={resolveResourceVariantUrl(resourceStorageKey(id), "playback", src)} onError={onError} />;
}

export function MediaInput({ label, kind, value, onChange, disabled, description }: { label: string; kind: Medium; value?: string; onChange: (id: string) => void; disabled?: boolean; description?: string }) {
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [dragging, setDragging] = useState(false);
    const input = useRef<HTMLInputElement>(null);
    const callback = useRef<((id: string) => void) | null>(null);

    useLayoutEffect(() => {
        callback.current = disabled ? null : onChange;
        return () => {
            callback.current = null;
        };
    }, [disabled, onChange]);

    const { message } = App.useApp();

    async function upload(file: File) {
        if (!file.type.startsWith(kind + "/")) {
            message.error("文件类型不符，请重新选择");
            return;
        }
        const session = captureUserSession();
        setBusy(true);
        try {
            const resource = await uploadResourceFile(file, kind, { fileName: file.name });
            assertCurrentUserSession(session);
            if (!resource.id || resource.status !== "ready" || resource.kind !== kind) throw new Error("素材未就绪，请稍后再试");
            callback.current?.(resource.id);
        } catch (error) {
            if (!session.signal.aborted) message.error(error instanceof Error ? error.message : "上传失败");
        } finally {
            setBusy(false);
        }
    }

    function handleDrop(event: DragEvent<HTMLDivElement>) {
        event.preventDefault();
        setDragging(false);
        if (disabled || busy) return;
        const file = event.dataTransfer.files?.[0];
        if (file) void upload(file);
    }

    return (
        <div
            className={["dh-media", value ? "has-value" : "is-empty", dragging ? "is-dragging" : ""].filter(Boolean).join(" ")}
            onDragOver={(e) => {
                if (disabled || busy) return;
                e.preventDefault();
                if (!dragging) setDragging(true);
            }}
            onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={handleDrop}
        >
            <input
                type="file"
                ref={input}
                hidden
                accept={kind + "/*"}
                onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void upload(file);
                }}
            />
            <div className="dh-media-bar">
                <div className="dh-media-meta">
                    <strong>{label}</strong>
                    {!value && <span>{description || MEDIUM_HINTS[kind]}</span>}
                </div>
                <div className="dh-media-actions">
                    <Button size="small" disabled={disabled} loading={busy} onClick={() => input.current?.click()}>
                        {value ? "替换" : "上传"}
                    </Button>
                    <Button size="small" disabled={disabled || busy} onClick={() => setOpen(true)}>
                        素材库
                    </Button>
                    {value && (
                        <Button type="text" size="small" danger disabled={disabled || busy} onClick={() => onChange("")}>
                            移除
                        </Button>
                    )}
                </div>
            </div>
            {value && (
                <div className="dh-media-stage" data-kind={kind}>
                    <Preview kind={kind} id={value} />
                </div>
            )}
            {open && (
                <WorkbenchAssetPicker
                    open
                    accept={[kind]}
                    maxCount={1}
                    slotName={label}
                    onClose={() => setOpen(false)}
                    onPick={(items) => {
                        if (!disabled && items[0]?.kind === kind) onChange(items[0].resourceId);
                        setOpen(false);
                    }}
                />
            )}
        </div>
    );
}
