import { Button, Checkbox, Select, Space } from "antd";
import { UserRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { DigitalHumanPicker } from "@/components/digital-human/picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { confirmedPersonaImages, personaFromRecord, personaIssue, type DigitalHumanProfile, type PersonaData } from "@/lib/digital-human/profile";
import { modelCapabilityConfigFor, videoProfileForOperation } from "@/lib/model-capabilities";
import { inferVideoOperation, modelCompatibilityError } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { getCreativeRecord, saveCreativeRecord } from "@/services/api/creative-library";
import type { EcommercePlan } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import { modelSelectionLabel, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { models, videoInput, type PerformanceData } from "../digital-human/production";
import type { ScriptShot } from "./video-script-plan";
import { assertHandoffProject, assertHandoffReference, handoffIdentity, handoffShotIssue, type CommerceHandoff } from "./handoff-identity";

type Props = CommerceHandoff & { scope: string; plan: EcommercePlan | null; shots: ScriptShot[]; disabled: boolean };

export function ProductVideoPresenter(props: Props) {
    const [open, setOpen] = useState(false);
    if (workspaceTeamId) return null;
    const hasLines = props.shots.some((shot) => shot.voiceover.trim());
    return (
        <>
            <Button size="small" icon={<UserRound />} disabled={props.disabled || !props.projectId || !hasLines} title={hasLines ? "用已保存的数字人讲解商品" : "请先填写分镜口播"} onClick={() => setOpen(true)}>
                数字人讲解
            </Button>
            {open && (
                <PresenterDialog
                    key={JSON.stringify([props.scope, props.projectId, props.projectRevision, props.activeRoundId, handoffIdentity(props.draft), props.shots.map(({ id, resourceId, voiceover }) => [id, resourceId, voiceover])])}
                    {...props}
                    close={() => setOpen(false)}
                />
            )}
        </>
    );
}

function PresenterDialog({ projectId, projectRevision, activeRoundId, scope, draft, plan, shots, disabled, close }: Props & { close: () => void }) {
    const navigate = useNavigate();
    const config = useEffectiveConfig();
    const [person, setPerson] = useState<DigitalHumanProfile>();
    const [product, setProduct] = useState<string>();
    const [consent, setConsent] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const request = useRef<AbortController | null>(null);
    useEffect(() => () => request.current?.abort(), []);
    const lines = shots.flatMap((shot, i) => (shot.voiceover.trim() ? [{ shot, index: i + 1 }] : []));
    const images = draft.references.filter((ref) => ref.resourceId && (ref.role === "primary" || (ref.role === "sku" && draft.skus.some((sku) => sku.resourceId === ref.resourceId))));
    const claimIssue = lines
        .map(({ shot, index }) => {
            const issue = handoffShotIssue(shot, draft, plan, product);
            return issue && "镜头 " + index + " · " + issue;
        })
        .find(Boolean);
    const portrait = person ? confirmedPersonaImages(person) : [];
    const choices = person
        ? models(config, "video").filter((id) => {
              const input = videoInput(config, id, portrait.length + Number(!!product), false, false);
              const videoOperation = inferVideoOperation(input);
              const video = modelCapabilityConfigFor(config, id).video;
              if (!video) return false;
              const { minImages, maxImages } = videoProfileForOperation(video, videoOperation).references;
              return input.imageCount >= minImages && input.imageCount <= maxImages && !modelCompatibilityError(config, id, { capability: "video", input, videoOperation });
          })
        : [];
    const preset = person?.videoDefaults;
    const model = preset && choices.includes(preset.model) ? preset.model : choices[0];
    const issue =
        claimIssue ||
        (person && personaIssue(person, true)) ||
        (product && (!images.some((ref) => ref.resourceId === product) || portrait.includes(product)) && "请另选一张与人物造型不同的商品图") ||
        (person && !model && "没有可同时接收这些参考图的视频模型，请调整商品图或数字人造型");

    async function transfer() {
        if (request.current || disabled || !person || !person.id || !model || !lines.length || issue || (product && !consent)) return;
        const controller = new AbortController();
        request.current = controller;
        setSaving(true);
        setError("");
        try {
            const session = captureUserSession();
            const signal = AbortSignal.any([session.signal, controller.signal]);
            const check = () => {
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                const { user, features } = useUserStore.getState();
                if (!projectId || !scope || user?.id !== scope || session.scope !== scope || !features.ecommerceEnabled || !features.ecommerceVideoEnabled) throw new Error("请回到当前账号的商品视频工作台重试");
            };
            check();
            const [record] = await Promise.all([getCreativeRecord<PersonaData>(person.id, signal), product ? assertHandoffReference(product, signal) : Promise.resolve()]);
            check();
            await assertHandoffProject({ projectId, projectRevision, activeRoundId, draft }, signal);
            check();
            if (record.id !== person.id || record.kind !== "persona" || record.version !== person.version) throw new Error("商品或数字人档案已变化，请重新选择");
            const actor = personaFromRecord(record);
            const problem = personaIssue(actor, true);
            if (problem) throw new Error(problem);
            // 仅保存待制作的台词和已授权的商品图。数字人导演台负责后续编辑、核价与生成。
            const data: PerformanceData = {
                person: actor,
                format: "speak",
                model,
                ...(preset?.model === model ? { seconds: preset.seconds, ratio: preset.ratio, resolution: preset.resolution } : {}),
                direction: product ? "面向镜头讲解，按台词自然展示参考商品，保持品牌、颜色、包装与结构一致。" : "面向镜头自然讲解，只说所列台词，不额外展示商品或添加卖点。",
                useMotion: false,
                segments: lines.map(({ shot }) => ({ text: shot.voiceover.trim(), state: "ready", ...(product ? { productResourceId: product, productConsent: consent } : {}) })),
            };
            const saved = await saveCreativeRecord({ kind: "performance", name: (draft.productName.trim() || "商品").slice(0, 52) + " · 数字人讲解", data });
            check();
            if (!saved.id || saved.kind !== "performance") throw new Error("未取得讲解草稿回执，请到数字人作品中核对");
            navigate("/digital-human?recordId=" + encodeURIComponent(saved.id));
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法保存讲解草稿，请先核对数字人作品");
        } finally {
            request.current = null;
            if (!controller.signal.aborted) setSaving(false);
        }
    }

    return (
        <AppModal
            open
            title="数字人讲解"
            okText="保存草稿并打开数字人"
            cancelText="返回分镜"
            confirmLoading={saving}
            closable={!saving}
            mask={{ closable: false }}
            onCancel={() => {
                if (!saving) close();
            }}
            onOk={() => void transfer()}
            okButtonProps={{ disabled: disabled || !!issue || !person || !model || !lines.length || (!!product && !consent) }}
        >
            <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
                <DigitalHumanPicker
                    requireImage
                    value={person?.id}
                    disabled={saving}
                    onChange={(value) => {
                        setPerson(value);
                        setConsent(false);
                        setError("");
                    }}
                />
                {!!images.length && (
                    <Select
                        aria-label="讲解商品图"
                        allowClear
                        value={product}
                        disabled={saving}
                        placeholder="可选商品图，留空只讲解"
                        style={{ width: "100%" }}
                        options={images.map((ref) => ({ value: ref.resourceId, label: ref.role === "primary" ? "商品主图" : draft.skus.find((sku) => sku.resourceId === ref.resourceId)?.name || ref.name || "SKU 图" }))}
                        onChange={(id) => {
                            setProduct(id);
                            setConsent(false);
                            setError("");
                        }}
                    />
                )}
                {product && (
                    <Space>
                        <CachedResourceImage storageKey={resourceStorageKey(product)} alt="所选商品图" style={{ width: 64, height: 64, objectFit: "contain" }} />
                        <Checkbox checked={consent} disabled={saving} onChange={(event) => setConsent(event.target.checked)}>
                            确认有权使用这张商品图，并用于下列全部讲解片段
                        </Checkbox>
                    </Space>
                )}
                <div style={{ maxHeight: "30vh", overflowY: "auto" }}>
                    {lines.map(({ shot, index }) => (
                        <p key={shot.id}>
                            <strong>镜头 {index}</strong>　{shot.voiceover.trim()}
                        </p>
                    ))}
                </div>
                <span>
                    {model && modelSelectionLabel(config, model) + " · "}共 {lines.length} 段。仅保存口播草稿，不发起生成。打开后可点「沿用设置再创作」调整台词与模型。
                </span>
                {(issue || error) && <p role="alert">{issue || error}</p>}
            </Space>
        </AppModal>
    );
}
