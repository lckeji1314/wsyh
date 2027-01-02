import { App, Button, Checkbox, Select } from "antd";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { DigitalHumanPicker, usePersonas } from "@/components/digital-human/picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { digitalHumanPrompt, personaIssue, type DigitalHumanProfile } from "@/lib/digital-human/profile";
import { readImageMeta } from "@/lib/image-utils";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { refreshResource, resourceFileUrl, resourceStorageKey } from "@/services/api/resources";

async function mediaPayload(id: string, kind: "image" | "video" | "audio", title: string): Promise<InsertAssetPayload> {
    const resource = await refreshResource(id);
    if (resource.id !== id || resource.kind !== kind || resource.status !== "ready") throw new Error(`「${title}」不可用，请重新选择素材`);
    const url = resourceFileUrl(id);
    const fields = { title, storageKey: resourceStorageKey(id), bytes: resource.size, mimeType: resource.mimeType };
    if (kind === "image") {
        const { width, height } = resource.width && resource.height && resource.width > 1 && resource.height > 1 ? resource : await readImageMeta(url);
        return { ...fields, kind, dataUrl: url, width, height };
    }
    if (kind === "video") return { ...fields, kind, url, width: resource.width, height: resource.height, durationMs: resource.durationMs };
    return { ...fields, kind, url, durationMs: resource.durationMs };
}

export type CanvasDigitalHumanDraft = {
    title: string;
    prompt: string;
    materials: InsertAssetPayload[];
};

type DigitalHumanChooserProps = {
    onInsert: (draft: CanvasDigitalHumanDraft) => Promise<void> | void;
    onClose: () => void;
};

export function CanvasDigitalHumanInsert({ open, ...props }: DigitalHumanChooserProps & { open: boolean }) {
    return (
        <AppModal open={open} title="数字人" centered width={480} footer={null} onCancel={props.onClose}>
            {open && <DigitalHumanChooser {...props} />}
        </AppModal>
    );
}

// 只取当前版本的表演与所选素材，后续修改档案不影响画布中的草稿。
function DigitalHumanChooser({ onInsert, onClose }: DigitalHumanChooserProps) {
    const { message } = App.useApp();
    const people = usePersonas();
    const [selected, setSelected] = useState<DigitalHumanProfile>();
    const [motion, setMotion] = useState(false);
    const [voice, setVoice] = useState(false);
    const [busy, setBusy] = useState(false);
    const pending = useRef(false);
    useEffect(
        () => () => {
            pending.current = false;
        },
        [],
    );

    const insert = async () => {
        if (!selected || pending.current) return;
        setBusy(true);
        pending.current = true;
        try {
            const session = captureUserSession();
            const result = await people.refetch({ throwOnError: true });
            if (!pending.current) return;
            assertCurrentUserSession(session);
            const latest = result.data?.find((person) => person.id === selected.id);
            if (!latest || latest.version !== selected.version) {
                setSelected(undefined);
                throw new Error("档案已变化，请重新选择数字人");
            }
            const profile = { ...latest, imageResourceId: selected.imageResourceId };
            const issue = personaIssue(profile);
            if (issue) throw new Error(issue);
            const label = `${profile.name} · v${profile.version}`;
            const image = profile.outfits.find((item) => item.imageResourceId === profile.imageResourceId);
            const media: Promise<InsertAssetPayload>[] = [];
            if (image) media.push(mediaPayload(image.imageResourceId, "image", `${label} · ${image.name}`));
            if (motion && profile.motionResourceId) media.push(mediaPayload(profile.motionResourceId, "video", `${label} · 动作参考`));
            if (voice && profile.sampleResourceId) media.push(mediaPayload(profile.sampleResourceId, "audio", `${label} · 授权样音`));
            const prompt = [
                digitalHumanPrompt(profile),
                motion && profile.motionResourceId && "动作视频用于参考姿态、节拍与发力过程，保持本次角色的外观和造型。",
                voice && profile.sampleResourceId && ["样音用于参考发声与语气。", profile.language, profile.voiceInstructions].filter(Boolean).join(" "),
            ]
                .filter(Boolean)
                .join("\n");
            const materials = await Promise.all(media);
            if (!pending.current) return;
            assertCurrentUserSession(session);
            await onInsert({ title: label, prompt, materials });
            if (pending.current) onClose();
        } catch (error) {
            if (pending.current && !(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "数字人素材读取失败");
        } finally {
            pending.current = false;
            setBusy(false);
        }
    };

    if (people.isPending) {
        return (
            <p role="status" className="py-4 text-sm text-muted-foreground">
                正在读取数字人档案…
            </p>
        );
    }
    if (people.isError || !people.data?.length) {
        return (
            <div className="flex flex-wrap items-center gap-2 pt-2">
                <p role={people.isError ? "alert" : "status"} className="me-auto text-sm text-muted-foreground">
                    {people.isError ? "数字人档案读取失败" : "暂无数字人档案"}
                </p>
                <Button type="text" loading={people.isFetching} onClick={() => void people.refetch()}>
                    {people.isError ? "重试" : "刷新"}
                </Button>
                {!people.isError && (
                    <Button type="primary" href="/digital-human" target="_blank" rel="noopener noreferrer">
                        去创建数字人
                        <ArrowUpRight className="size-4" aria-hidden />
                    </Button>
                )}
            </div>
        );
    }

    const outfit = selected?.outfits.find((item) => item.imageResourceId === selected.imageResourceId);
    const description = selected?.performance || selected?.identity || selected?.appearance;
    return (
        <div className="space-y-4 pt-2" data-canvas-no-zoom data-canvas-wheel-scroll>
            <div className="flex items-start gap-4">
                {outfit && (
                    <div className="grid h-28 w-20 shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-xs text-muted-foreground">
                        <CachedResourceImage storageKey={resourceStorageKey(outfit.imageResourceId)} alt={outfit.name} variant="thumbnail" eager className="size-full object-contain" loadingFallback="加载中…" fallback="预览不可用" />
                    </div>
                )}
                <div className="min-w-0 flex-1 space-y-2">
                    <DigitalHumanPicker
                        value={selected?.id}
                        disabled={busy}
                        emptyText="暂无数字人档案"
                        onChange={(person) => {
                            setSelected(person);
                            setMotion(false);
                            setVoice(false);
                        }}
                    />
                    {selected && selected.outfits.length > 1 ? (
                        <Select
                            aria-label="数字人造型"
                            className="w-full"
                            disabled={busy}
                            placeholder="选择本次造型"
                            value={selected.imageResourceId}
                            options={selected.outfits.map((item) => ({ value: item.imageResourceId, label: item.name }))}
                            onChange={(imageResourceId) => setSelected({ ...selected, imageResourceId })}
                        />
                    ) : selected ? (
                        <p className="truncate text-[var(--fs-ui)]">{outfit?.name || "未保存造型图，将按文字设定创作。"}</p>
                    ) : null}
                    {description && <p className="line-clamp-2 text-xs text-muted-foreground">{description}</p>}
                </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
                {selected?.motionResourceId && (
                    <Checkbox disabled={busy} checked={motion} onChange={(event) => setMotion(event.target.checked)}>
                        带入动作参考
                    </Checkbox>
                )}
                {selected?.sampleResourceId && (
                    <Checkbox disabled={busy} checked={voice} onChange={(event) => setVoice(event.target.checked)}>
                        带入授权样音
                    </Checkbox>
                )}
                <div className="ms-auto">
                    <Button type="primary" disabled={!selected} loading={busy} onClick={() => void insert()}>
                        置入画布
                    </Button>
                </div>
            </div>
        </div>
    );
}
