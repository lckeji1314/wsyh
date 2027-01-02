import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Select, Spin } from "antd";
import { ScanLine } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { commerceSpecDownload, previewCommerceSpecs, type CommerceSpecPart, type CommerceSpecPreview, type CommerceSpecRequest } from "@/services/api/ecommerce-spec";
import { startCommerceArchive } from "./export";
import type { SpecSourceProps } from "./spec-export";
import { SpecSettings } from "./spec-settings";
import { SpecResults } from "./spec-results";
import { buildCommerceSpec, newSpecDraft, specError, specPlatformName, specPlatforms, type SpecDraft, type SpecPurpose } from "./spec-rules";
import "./spec-export.css";

type Props = { source: SpecSourceProps; custom: boolean; onClose: () => void };
type Selection = Omit<CommerceSpecRequest, "specs" | "includeOriginal">;

function selectSources(source: SpecSourceProps): Selection {
    if ("assets" in source) return { items: source.assets.map(({ resourceId, name, language }) => ({ resourceId, name, language })) };
    if ("batchId" in source) return { batchId: source.batchId, itemIds: source.itemIds, approvedOnly: source.approvedOnly };
    const items = source.items.map((row) => {
        const { image, resourceId, deliverableId, selectionRevision, outputIndex, sourceResourceId, groupId } = row;
        const draft = image.sourceDraft ?? (image.roundId ? undefined : source.draft);
        const sku = image.skuId && draft?.skus?.find((s) => s.id === image.skuId);
        return {
            projectId: source.projectId,
            taskId: image.taskId,
            imageId: image.id,
            roundId: image.roundId || source.activeRoundId,
            outputIndex,
            deliverableId,
            resourceId: resourceId ?? "",
            selectionRevision,
            sourceResourceId,
            groupId,
            name: draft?.productName || image.goal || image.theme,
            productCode: draft?.productCode,
            skuCode: sku ? sku.skuCode || sku.name : undefined,
            language: image.language || draft?.language,
        };
    });
    return { items };
}

function defaultPurpose(source: SpecSourceProps): SpecPurpose {
    if (!("items" in source)) return "auto";
    const types = new Set(source.items.map((row) => row.image.imageType));
    if (types.size !== 1) return "auto";
    const type = source.items[0].image.imageType;
    if (type === "main" || type === "secondary" || type === "sku" || type === "white" || type === "poster") return type;
    return "auto";
}

export default function SpecDialog(props: Props) {
    const selection = selectSources(props.source);
    return <SpecEditor key={JSON.stringify(selection)} {...props} selection={selection} />;
}

function SpecEditor({ source, custom, onClose, selection }: Props & { selection: Selection }) {
    const [owner] = useState(() => captureUserSession(true));
    const first = "items" in source ? source.items[0]?.image : undefined;
    const initial = first?.platform || ("items" in source ? source.draft.platform : undefined);
    const needsSite = initial === "amazon" || initial === "tiktok";
    const region = first?.sourceDraft?.region ?? ("items" in source ? source.draft.region : "");
    const differentMarket = needsSite && region?.trim() && !/^(?:美国站?|us|usa|united states(?: of america)?)$/i.test(region.trim());
    const base = custom ? "custom" : !differentMarket && initial && specPlatforms.some((group) => group.options.some((o) => o.value === initial)) ? initial : "";
    const purpose = defaultPurpose(source);
    const [targets, setTargets] = useState<SpecDraft[]>(() => (base ? [newSpecDraft(base, purpose)] : []));
    const [active, setActive] = useState(base);
    const [includeOriginal, setIncludeOriginal] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [result, setResult] = useState<{ request: CommerceSpecRequest; preview: CommerceSpecPreview }>();
    const ongoing = useRef<AbortController | null>(null);
    const view = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const stop = () => {
            ongoing.current?.abort();
            onClose();
        };
        owner.signal.addEventListener("abort", stop);
        return () => owner.signal.removeEventListener("abort", stop);
    }, [owner, onClose]);
    useEffect(() => () => ongoing.current?.abort(), []);
    const count = "batchId" in source ? source.count : (selection.items?.length ?? 0);
    const platform = targets.find((draft) => draft.id === active) ?? targets[0];
    const issue = targets.find((draft) => specError(draft));
    const invalid = !count
        ? "请选择要导出的图片"
        : selection.items && count > 500
          ? "每次最多处理 500 张源图，请分批选择"
          : selection.items?.some((item) => !item.resourceId || (item.projectId && (!item.taskId || !item.imageId)))
            ? "部分作品尚未保存完整，请重新选择"
            : issue
              ? specPlatformName(issue.id) + " · " + specError(issue)
              : "";
    const changeTargets = (ids: string[]) => {
        const added = ids.find((id) => !targets.some((t) => t.id === id));
        setTargets(ids.map((id) => targets.find((d) => d.id === id) ?? newSpecDraft(id, purpose)));
        setActive(added ?? (ids.includes(active) ? active : ids[0] || ""));
        setError("");
    };
    const verify = async (signal: AbortSignal) => {
        assertCurrentUserSession(owner);
        if ("items" in source) {
            if (!source.verify || !source.projectId) throw new Error("请重新打开已保存的商品核对版本");
            await source.verify();
        } else if ("assets" in source) await source.verify?.(signal);
        signal.throwIfAborted();
        assertCurrentUserSession(owner);
    };
    const process = async (part?: CommerceSpecPart) => {
        if (ongoing.current || invalid || !targets.length) return;
        const controller = new AbortController();
        ongoing.current = controller;
        setBusy(true);
        setError("");
        try {
            await verify(controller.signal);
            if (part && result) {
                const data = commerceSpecDownload(result.request, part);
                if (!startCommerceArchive(data.endpoint, data.fields)) throw new Error("未能启动下载，请重新核对规格");
                return;
            }
            const request: CommerceSpecRequest = { ...selection, specs: targets.map(buildCommerceSpec), includeOriginal };
            const preview = await previewCommerceSpecs(request, controller.signal);
            controller.signal.throwIfAborted();
            assertCurrentUserSession(owner);
            setResult({ request, preview });
            view.current?.scrollTo?.(0, 0);
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "文件检查未完成，请重试");
        } finally {
            if (ongoing.current === controller) {
                ongoing.current = null;
                setBusy(false);
            }
        }
    };
    const cancel = () => {
        ongoing.current?.abort();
        ongoing.current = null;
        setBusy(false);
    };
    return (
        <AppModal
            open
            centered
            title={result ? "检查并导出" : "按规格导出"}
            width="min(810px, calc(100vw - 24px))"
            footer={null}
            onCancel={() => {
                cancel();
                onClose();
            }}
        >
            <section className="ecs-spec-export" aria-label="商品图片规格处理">
                <div className="ecs-spec-export-body" ref={view} data-canvas-wheel-scroll>
                    {result ? (
                        <SpecResults {...result} busy={busy} download={(part) => void process(part)} />
                    ) : (
                        <>
                            <div className="ecs-spec-export-row">
                                <strong>目标平台</strong>
                                <span>
                                    {count} 张源图 · 预计处理 {targets.length * count} 张{includeOriginal ? "，另附原图" : ""}
                                </span>
                            </div>
                            <Select
                                mode="multiple"
                                maxCount={12}
                                allowClear
                                aria-label="选择目标平台"
                                placeholder="可同时选择 1–12 个目标"
                                showSearch={{ optionFilterProp: "label" }}
                                value={targets.map((d) => d.id)}
                                options={specPlatforms}
                                onChange={changeTargets}
                                disabled={busy}
                            />
                            {!targets.length && (
                                <nav aria-label="快捷选择目标平台">
                                    {[...specPlatforms[0].options, ...specPlatforms[2].options].map((option) => (
                                        <Button key={option.value} size="small" onClick={() => changeTargets([option.value])}>
                                            {option.label}
                                        </Button>
                                    ))}
                                </nav>
                            )}
                            {platform && (
                                <SpecSettings
                                    drafts={targets}
                                    current={platform}
                                    disabled={busy}
                                    select={setActive}
                                    update={(next) => {
                                        setTargets(targets.map((p) => (p.id === next.id ? next : p)));
                                        setError("");
                                    }}
                                />
                            )}
                            <Checkbox disabled={busy} checked={includeOriginal} onChange={(e) => setIncludeOriginal(e.target.checked)}>
                                在压缩包中另附原图
                            </Checkbox>
                            <p>只处理导出副本，原作品与采用版本保持不变。文件检查不扣积分，重编码可能移除原图元数据。</p>
                        </>
                    )}
                </div>
                {error && <Alert type="error" role="alert" title={error} showIcon />}
                {busy ? (
                    <footer>
                        <span role="status">
                            <Spin size="small" /> {result ? "正在核对版本…" : "正在逐张处理并复验，请稍候…"}
                        </span>
                        <Button onClick={cancel}>取消</Button>
                    </footer>
                ) : result ? (
                    <footer>
                        <Button
                            onClick={() => {
                                setResult(undefined);
                                setError("");
                                view.current?.scrollTo?.(0, 0);
                            }}
                        >
                            调整规格
                        </Button>
                        <Button onClick={onClose}>关闭</Button>
                    </footer>
                ) : (
                    <footer>
                        {invalid ? <span role="alert">{invalid}</span> : <span>下一步可预览裁切、查看处理结果和异常项。</span>}
                        <Button type="primary" icon={<ScanLine size={15} />} disabled={!!invalid || !targets.length} onClick={() => void process()}>
                            检查规格
                        </Button>
                    </footer>
                )}
            </section>
        </AppModal>
    );
}
