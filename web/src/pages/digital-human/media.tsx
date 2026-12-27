import { useLayoutEffect, useRef, useState } from "react";
import { App, Button, Image } from "antd";
import { FolderOpen, Upload } from "lucide-react";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { WorkbenchAssetPicker } from "@/pages/workbench/workbench-asset-picker";
import { resourceFileUrl, resourceStorageKey, resolveResourceVariantUrl, uploadResourceFile } from "@/services/api/resources";

export type Medium = "image" | "video" | "audio";

export function Preview({ kind, id, compact = false }: { kind: Medium; id: string; compact?: boolean }) {
    const [failed, setFailed] = useState("");
    if (!id) return null;
    if (failed === id)
        return (
            <span role="status" className="dh-error">
                素材不可用，请重新选择
            </span>
        );
    const src = resourceFileUrl(id);
    const onError = () => setFailed(id);
    if (kind === "image") return compact ? <img src={src} alt="" loading="lazy" onError={onError} /> : <Image src={src} alt="形象预览" onError={onError} />;
    if (kind === "audio") return <audio controls preload="metadata" src={src} onError={onError} />;
    return <video controls playsInline preload="metadata" src={resolveResourceVariantUrl(resourceStorageKey(id), "playback", src)} onError={onError} />;
}

export function MediaInput({ label, kind, value, onChange, disabled }: { label: string; kind: Medium; value?: string; onChange: (id: string) => void; disabled?: boolean }) {
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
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
    return (
        <div className="dh-media">
            <div className="dh-line">
                <span>{label}</span>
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
                <Button size="small" disabled={disabled} loading={busy} icon={<Upload size={13} />} onClick={() => input.current?.click()}>
                    上传
                </Button>
                <Button size="small" disabled={disabled || busy} icon={<FolderOpen size={13} />} onClick={() => setOpen(true)}>
                    素材库
                </Button>
                {value && (
                    <Button type="text" size="small" disabled={disabled || busy} onClick={() => onChange("")}>
                        移除
                    </Button>
                )}
            </div>
            {value && <Preview kind={kind} id={value} />}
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
