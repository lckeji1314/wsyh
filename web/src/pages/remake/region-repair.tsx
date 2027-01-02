import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Input, Spin } from "antd";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { RegionEditor, type RegionEditHandle, type RegionSelection } from "@/components/creative-tools/region-editor";
import { verifyMedia } from "@/components/creative-tools/use-media-order";
import { AppModal } from "@/components/ui/product/app-modal";
import { compositeRegionImage, MAX_REGION_FEATHER, type RegionProtection } from "@/lib/canvas/image-region-composite";
import { createClientUUID } from "@/lib/client-id";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { resourceStorageKey, uploadResourceFile } from "@/services/api/resources";

export type { RegionProtection };
export type RegionRepairInput = {
    prompt: string;
    annotationResourceId?: string;
    maskDataUrl?: string;
    maskResourceId?: string;
    protection?: RegionProtection;
};

type ModalProps = { busy: boolean; onClose: () => void };
type EditorProps = ModalProps & {
    resourceId: string;
    maxImages: number;
    maskSupported: boolean;
    onQuote: (input: RegionRepairInput) => void | Promise<void>;
};

export function RegionRepairEditor({ resourceId, maxImages, maskSupported, busy, onClose, onQuote }: EditorProps) {
    const region = useRef<RegionEditHandle>(null);
    const operation = useRef<AbortController | null>(null);
    const [selection, setSelection] = useState<RegionSelection>({ count: 0, hasBrush: false });
    const [prompt, setPrompt] = useState("");
    const [protect, setProtect] = useState(true);
    const [feather, setFeather] = useState(6);
    const [preparing, setPreparing] = useState(false);
    const [error, setError] = useState("");
    const locked = preparing || busy;
    useEffect(() => () => operation.current?.abort(), [resourceId]);

    async function quote() {
        if (!region.current || operation.current || busy || !(maxImages >= 1)) return;
        const controller = (operation.current = new AbortController());
        setPreparing(true);
        setError("");
        try {
            const session = captureUserSession();
            const signal = AbortSignal.any([controller.signal, session.signal]);
            await verifyMedia(resourceId, "image", signal);
            const marks = await region.current.prepare(prompt, signal, maskSupported, protect || maskSupported);
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if ((protect || maskSupported) && !marks.maskResourceId) throw new Error("未保存完整选区，请重新核对标注");
            await onQuote({
                prompt: [marks.hint, prompt.trim()].join("\n"),
                annotationResourceId: marks.annotationResourceId,
                maskDataUrl: marks.maskDataUrl,
                maskResourceId: maskSupported ? marks.maskResourceId : undefined,
                protection: protect && marks.maskResourceId ? { sourceResourceId: resourceId, maskResourceId: marks.maskResourceId, feather } : undefined,
            });
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "暂时无法准备返修，请重试");
        } finally {
            operation.current = null;
            if (!controller.signal.aborted) setPreparing(false);
        }
    }

    return (
        <AppModal
            open
            centered
            title="局部返修"
            width="min(920px, calc(100vw - 24px))"
            mask={{ closable: false }}
            closable={!busy}
            onCancel={() => !busy && onClose()}
            footer={[
                <Button key="close" disabled={busy} onClick={onClose}>
                    取消
                </Button>,
                <Button key="quote" type="primary" loading={locked} disabled={!(maxImages >= 1) || !selection.count || !prompt.replace(/@区域\d+/g, "").trim()} onClick={() => void quote()}>
                    查看返修报价
                </Button>,
            ]}
        >
            <div className="thin-scrollbar flex max-h-[70dvh] min-w-0 flex-col gap-3 overflow-auto" data-canvas-no-zoom data-canvas-wheel-scroll>
                {!(maxImages >= 1) ? (
                    <Alert type="warning" title="当前模型不支持图片参考，无法对这版作品进行局部返修。" />
                ) : (
                    <>
                        <RegionEditor
                            key={resourceId}
                            ref={region}
                            resourceId={resourceId}
                            annotated={!maskSupported && maxImages > 1}
                            nativeMask={maskSupported}
                            protectOutside={protect}
                            busy={locked}
                            onSelection={setSelection}
                            onPromptChange={setPrompt}
                        />
                        <label>
                            修改要求
                            <Input.TextArea aria-label="选区修改要求" autoSize={{ minRows: 2, maxRows: 5 }} placeholder="说明需要修改的内容，例如把手中的杯子换成黑色" value={prompt} disabled={locked} onChange={(event) => setPrompt(event.target.value)} />
                        </label>
                        <div className="flex flex-wrap items-center gap-3">
                            <Checkbox checked={protect} disabled={locked} onChange={(event) => setProtect(event.target.checked)}>
                                锁定未选中区域
                            </Checkbox>
                            {protect && (
                                <label className="inline-flex flex-wrap items-center gap-2">
                                    边缘向内融合
                                    <input aria-label="边缘向内融合像素" type="range" value={feather} min={0} max={MAX_REGION_FEATHER} disabled={locked} onChange={(event) => setFeather(Number(event.target.value))} />
                                    {feather} px
                                </label>
                            )}
                        </div>
                        {protect && <small>模型返回的图片须与原图尺寸一致。核对合成预览并确认后，才会另存为新版本。</small>}
                    </>
                )}
                {error && <Alert type="error" title={error} />}
            </div>
        </AppModal>
    );
}

type PreviewProps = ModalProps & {
    protection: RegionProtection;
    generatedResourceId: string;
    onSave: (resourceId: string) => Promise<void>;
};
type Preview = Awaited<ReturnType<typeof compositeRegionImage>> & { url: string; key: string; signal: AbortSignal };

export function RegionRepairPreview(props: PreviewProps) {
    const { sourceResourceId, maskResourceId, feather } = props.protection;
    return <PreviewContent key={JSON.stringify([sourceResourceId, maskResourceId, feather, props.generatedResourceId])} {...props} />;
}

function PreviewContent({ protection, generatedResourceId, busy, onClose, onSave }: PreviewProps) {
    const [preview, setPreview] = useState<Preview>();
    const [aligned, setAligned] = useState(false);
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const uploading = useRef(false);
    const locked = busy || saving;
    useEffect(() => {
        const controller = new AbortController();
        let url = "";
        async function build() {
            const session = captureUserSession();
            const signal = AbortSignal.any([controller.signal, session.signal]);
            const result = await compositeRegionImage(protection, generatedResourceId, signal);
            signal.throwIfAborted();
            url = URL.createObjectURL(result.blob);
            setPreview({ ...result, url, key: "region-repair:" + createClientUUID(), signal });
        }
        setError("");
        void build().catch((cause) => {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法合成当前返修结果");
        });
        return () => {
            controller.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [attempt]);

    async function save() {
        if (!preview || !aligned || locked || uploading.current) return;
        uploading.current = true;
        setSaving(true);
        setError("");
        try {
            const session = captureUserSession();
            const { blob, width, height, signal } = preview;
            signal.throwIfAborted();
            const resource = await uploadResourceFile(blob, "image", { width, height, signal, expectedUserId: session.scope, fileName: "局部返修.png", idempotencyKey: preview.key });
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if (!resource.id || resource.userId !== session.userId || resource.kind !== "image" || resource.status !== "ready") throw new Error("合成图未成功保存，请重试");
            await onSave(resource.id);
        } catch (cause) {
            if (!preview.signal.aborted) setError(cause instanceof Error ? cause.message : "保存返修版本失败，请重试");
        } finally {
            uploading.current = false;
            if (!preview.signal.aborted) setSaving(false);
        }
    }
    return (
        <AppModal
            open
            centered
            title="核对局部返修"
            width="min(1080px, calc(100vw - 24px))"
            mask={{ closable: false }}
            closable={!locked}
            onCancel={() => !locked && onClose()}
            footer={[
                <Button key="close" disabled={locked} onClick={onClose}>
                    暂不采用
                </Button>,
                <Button key="save" type="primary" loading={saving} disabled={!preview || !aligned || busy} onClick={() => void save()}>
                    确认另存为新版本
                </Button>,
            ]}
        >
            <div className="thin-scrollbar flex max-h-[72dvh] min-w-0 flex-col gap-3 overflow-auto" data-canvas-no-zoom data-canvas-wheel-scroll>
                {preview ? (
                    <>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <figure>
                                <figcaption>返修前</figcaption>
                                <CachedResourceImage className="max-h-[48dvh] w-full object-contain" storageKey={resourceStorageKey(protection.sourceResourceId)} alt="返修前的原图" />
                            </figure>
                            <figure>
                                <figcaption>
                                    合成预览 · {preview.width} × {preview.height}
                                </figcaption>
                                <img className="max-h-[48dvh] w-full object-contain" src={preview.url} alt="仅在所选区域内合成的图片" />
                            </figure>
                        </div>
                        <Checkbox checked={aligned} onChange={(event) => setAligned(event.target.checked)} disabled={locked}>
                            我已确认画面位置对齐，选区边缘衔接自然
                        </Checkbox>
                    </>
                ) : (
                    !error && <Spin />
                )}
                {error && (
                    <Alert
                        type="error"
                        title={error}
                        action={
                            !preview && (
                                <Button size="small" onClick={() => setAttempt((value) => value + 1)}>
                                    重试
                                </Button>
                            )
                        }
                    />
                )}
            </div>
        </AppModal>
    );
}
