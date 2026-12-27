import { App, Button, Checkbox, Select } from "antd";
import { useEffect, useRef, useState } from "react";

import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { DigitalHumanPicker, usePersonas } from "@/components/digital-human/picker";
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

// 保留本次选定的造型和表演。角色库使用真实的角色资产编号，数字人快照不伪造该绑定。
export function CanvasDigitalHumanInsert({ onInsert, onClose }: { onInsert: (payloads: InsertAssetPayload[], source: "persona") => Promise<void> | void; onClose: () => void }) {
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
            const content = [
                digitalHumanPrompt(profile),
                motion && profile.motionResourceId && "动作视频用于参考姿态、节拍与发力过程，保持本次角色的外观和造型。",
                voice && profile.sampleResourceId && ["样音用于参考发声与语气。", profile.language, profile.voiceInstructions].filter(Boolean).join(" "),
            ]
                .filter(Boolean)
                .join("\n");
            const materials = await Promise.all(media);
            if (!pending.current) return;
            assertCurrentUserSession(session);
            await onInsert([{ kind: "text", title: `${label} · 表演设定`, content }, ...materials], "persona");
            if (pending.current) onClose();
        } catch (error) {
            if (pending.current && !(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "数字人素材读取失败");
        } finally {
            pending.current = false;
            setBusy(false);
        }
    };

    return (
        <section className="space-y-2 rounded-md border border-border p-3" aria-label="从数字人档案插入">
            <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="text-sm font-medium">使用数字人</span>
                <span className="text-xs text-foreground/60">按所选版本插入表演设定和参考素材，后续修改档案不影响画布</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-40 flex-1">
                    <DigitalHumanPicker
                        value={selected?.id}
                        disabled={busy}
                        onChange={(person) => {
                            setSelected(person);
                            setMotion(false);
                            setVoice(false);
                        }}
                    />
                </div>
                {selected && selected.outfits.length > 1 ? (
                    <Select
                        aria-label="数字人造型"
                        className="min-w-32 flex-1"
                        disabled={busy}
                        placeholder="选择本次造型"
                        value={selected.imageResourceId}
                        options={selected.outfits.map((item) => ({ value: item.imageResourceId, label: item.name }))}
                        onChange={(imageResourceId) => setSelected({ ...selected, imageResourceId })}
                    />
                ) : null}
                <Button disabled={!selected} loading={busy} onClick={() => void insert()}>
                    插入画布
                </Button>
            </div>
            {selected ? (
                <div className="flex flex-wrap items-center gap-3">
                    {selected.imageResourceId ? <img src={resourceFileUrl(selected.imageResourceId)} alt={selected.name + "的造型"} className="size-12 rounded-md object-contain" /> : null}
                    <p className="line-clamp-2 min-w-32 flex-1 text-xs text-foreground/65">{selected.performance || selected.identity || selected.appearance || selected.name}</p>
                    {selected.motionResourceId ? (
                        <Checkbox disabled={busy} checked={motion} onChange={(event) => setMotion(event.target.checked)}>
                            动作视频
                        </Checkbox>
                    ) : null}
                    {selected.sampleResourceId ? (
                        <Checkbox disabled={busy} checked={voice} onChange={(event) => setVoice(event.target.checked)}>
                            授权样音
                        </Checkbox>
                    ) : null}
                </div>
            ) : null}
        </section>
    );
}
