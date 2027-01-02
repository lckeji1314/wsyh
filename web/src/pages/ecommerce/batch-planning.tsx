import { App, Button, Checkbox, Input, InputNumber, Select } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { ModelPicker } from "@/components/model-picker";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { createEcommerceProject, getEcommerceProject, projectDraft, projectPlan, saveEcommerceProject, type EcommerceDraft, type EcommerceProject } from "@/services/api/ecommerce";
import { selectableModelsByCapability, useEffectiveConfig } from "@/stores/use-config-store";
import { CommerceBatchAIPlanning } from "./batch-planning-ai";
import { batchPlanTypes, batchProductVersions, directBatchPlan, type BatchPlanInput, type BatchPlanSettings } from "./batch-planning-draft";
import { displayImageSizeChoices, labelOf, languages, options, platforms, styles } from "./catalog";
import { assertCommerceImageReferenceCapacity, commerceRequiredImageReferenceCount } from "./workflow";
import "./batch-planning.css";

type Props = { projects: EcommerceProject[]; baseDraft: EcommerceDraft; onPlanned: (projects: EcommerceProject[]) => void; disabled?: boolean; onBusyChange?: (busy: boolean) => void };
const languageOptions = options(languages.filter(([id]) => id !== "auto"));
type Receipt = { input: string; destination: EcommerceProject; result?: EcommerceProject };
const errorText = (error: unknown) => (error instanceof Error ? error.message : "未能保存方案，请检查商品资料及网络");

export function CommerceBatchPlanning({ projects, baseDraft, onPlanned, disabled, onBusyChange }: Props) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const [ai, setAI] = useState(false);
    const [busy, setBusy] = useState(false);
    const [shared, setShared] = useState<BatchPlanSettings>(() => ({
        imageModel: baseDraft.imageModel,
        ratio: baseDraft.ratio,
        resolution: baseDraft.resolution,
        count: 1,
        languages: [baseDraft.language && baseDraft.language !== "auto" ? baseDraft.language : "zh-CN"],
        imageType: "main",
        platform: "",
        style: "",
        noText: baseDraft.noText,
        instruction: "",
    }));
    // If this drawer opened while the catalogue was loading, preserve a
    // supported choice and repair only missing or unsupported defaults.
    useEffect(() => {
        if (busy || !shared.imageModel || !selectableModelsByCapability(config, "image").includes(shared.imageModel)) return;
        const loaded = modelCapabilityConfigFor(config, shared.imageModel).image;
        if (!loaded) return;
        setShared((current) => {
            if (current.imageModel !== shared.imageModel) return current;
            const ratio = loaded.size.values.includes(current.ratio) ? current.ratio : loaded.size.default;
            const resolution = loaded.resolution.supported ? (loaded.resolution.values.includes(current.resolution) ? current.resolution : loaded.resolution.default) : loaded.quality.default || "auto";
            return ratio === current.ratio && resolution === current.resolution ? current : { ...current, ratio, resolution };
        });
    }, [config, shared.imageModel, busy]);
    const [individual, setIndividual] = useState<Record<string, Partial<BatchPlanSettings>>>({});
    const [overrideId, setOverrideId] = useState<string>();
    const [progress, setProgress] = useState("");
    const [failures, setFailures] = useState<string[]>([]);
    const [completed, setCompleted] = useState<EcommerceProject[]>([]);
    const receipts = useRef(new Map<string, Receipt>());
    const running = useRef(false);
    const stop = useRef(false);
    const mounted = useRef(false);
    const panel = useRef<HTMLDetailsElement>(null);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            stop.current = true;
        };
    }, []);
    const selection = JSON.stringify(projects.map((p) => [p.id, p.revision]));
    useEffect(() => {
        setProgress("");
        setFailures([]);
        setCompleted([]);
        receipts.current.clear();
        setOverrideId(undefined);
        setIndividual((current) => Object.fromEntries(Object.entries(current).filter(([id]) => projects.some((p) => p.id === id))));
    }, [selection]);
    const lock = (value: boolean) => {
        setBusy(value);
        onBusyChange?.(value);
    };
    const frozen = busy || disabled;
    const chosen = projects.find((p) => p.id === overrideId);
    const source = chosen ? projectDraft(chosen, "preview") : undefined;
    const settings = chosen ? { ...shared, ...individual[chosen.id] } : shared;
    const profile = settings.imageModel ? modelCapabilityConfigFor(config, settings.imageModel).image : undefined;
    const patch = (values: Partial<BatchPlanSettings>) => {
        if (chosen) setIndividual((current) => ({ ...current, [chosen.id]: { ...current[chosen.id], ...values } }));
        else setShared((current) => ({ ...current, ...values }));
        setProgress("");
        setFailures([]);
        setCompleted([]);
    };
    const scopes = useMemo(
        () => [
            { value: "", label: "整批设置" },
            ...projects.map((project, index) => {
                const draft = projectDraft(project, "preview");
                const sku = draft?.skus?.length === 1 ? draft.skus[0].name : "";
                const version = [project.name, sku, draft?.language && labelOf(languages, draft.language), individual[project.id] && "已单独设置"].filter(Boolean).join(" · ");
                return { value: project.id, label: index + 1 + ". " + version };
            }),
        ],
        [projects, individual],
    );
    const prepared = useMemo(() => {
        const items: BatchPlanInput[] = [];
        const issues: string[] = [];
        const models = selectableModelsByCapability(config, "image");
        for (const project of projects) {
            try {
                const setup = { ...shared, ...individual[project.id] };
                const versions = batchProductVersions(project, setup, ai);
                const model = modelCapabilityConfigFor(config, setup.imageModel).image;
                if (!model || !models.includes(setup.imageModel)) throw new Error("请选择可用的图片模型");
                if (!model.size.values.includes(setup.ratio) || (model.resolution.supported && !model.resolution.values.includes(setup.resolution))) throw new Error("请重新指定所选模型支持的画幅和分辨率");
                for (const version of versions) assertCommerceImageReferenceCapacity(commerceRequiredImageReferenceCount(version.draft), model.references.maxImages);
                if (items.length + versions.length > 100) {
                    issues.push("每批最多 100 个版本项目，请减少商品、SKU 或语言并分批准备");
                    break;
                }
                items.push(...versions);
            } catch (error) {
                issues.push(project.name + " · " + errorText(error));
            }
        }
        return { items, issues };
    }, [config, projects, shared, individual, ai]);
    const accept = (saved: EcommerceProject[]) => {
        if (!saved.length || !mounted.current) return;
        if (panel.current) panel.current.open = false;
        onPlanned(saved);
    };
    const saveDirect = async () => {
        if (running.current || frozen || prepared.issues.length || !prepared.items.length) return;
        running.current = true;
        stop.current = false;
        lock(true);
        setFailures([]);
        setCompleted([]);
        const saved: EcommerceProject[] = [];
        const problems: string[] = [];
        try {
            const session = captureUserSession();
            const checked = new Set<string>();
            for (const [index, item] of prepared.items.entries()) {
                assertCurrentUserSession(session);
                if (stop.current) break;
                setProgress("正在准备 " + (index + 1) + " / " + prepared.items.length + " · " + item.name);
                try {
                    const plan = directBatchPlan(item);
                    if (!checked.has(item.sourceId)) {
                        const fresh = await getEcommerceProject(item.sourceId, { history: "active" });
                        assertCurrentUserSession(session);
                        if (fresh.id !== item.sourceId || fresh.revision !== projects.find((p) => p.id === item.sourceId)?.revision) throw new Error("原商品已更新，请重新选择该商品");
                        checked.add(item.sourceId);
                    }
                    if (stop.current) break;
                    const input = JSON.stringify([item.draft, item.copy]);
                    let receipt = receipts.current.get(item.key);
                    if (receipt?.input !== input) {
                        const destination = await createEcommerceProject();
                        assertCurrentUserSession(session);
                        if (!destination.id || destination.id === item.sourceId || !destination.revision) throw new Error("新项目回执不完整，请在历史项目核对");
                        receipt = { input, destination };
                        receipts.current.set(item.key, receipt);
                    } else if (!receipt.result) {
                        // PUT 的回包丢失时先核对新项目。已有变动的版本绝不覆盖。
                        const latest = await getEcommerceProject(receipt.destination.id, { history: "active" });
                        assertCurrentUserSession(session);
                        if (latest.id !== receipt.destination.id) throw new Error("项目回执不匹配");
                        if (latest.revision !== receipt.destination.revision) {
                            const existing = projectPlan(latest, "restore");
                            if (
                                latest.revision !== receipt.destination.revision + 1 ||
                                !existing ||
                                existing.inputSignature !== plan.inputSignature ||
                                existing.images.length !== plan.images.length ||
                                existing.images.some((image, i) => image.taskId || image.copy !== plan.images[i].copy || image.prompt !== plan.images[i].prompt)
                            )
                                throw new Error("新项目已有变动，请在历史项目中核对");
                            receipt.result = latest;
                        }
                    }
                    if (!receipt.result) {
                        const result = await saveEcommerceProject(receipt.destination, item.draft, plan, { historyMode: "rounds", activeRoundId: receipt.destination.activeRoundId });
                        assertCurrentUserSession(session);
                        if (result.id !== receipt.destination.id || !result.revision || !projectPlan(result)?.images.length) throw new Error("项目保存回执异常，请核对后继续");
                        receipt.result = result;
                    }
                    saved.push(receipt.result);
                } catch (error) {
                    assertCurrentUserSession(session);
                    problems.push(item.name + " · " + errorText(error));
                }
            }
            if (!mounted.current) return;
            if (saved.length === prepared.items.length) accept(saved);
            else {
                setCompleted(saved);
                setFailures(problems);
                setProgress((stop.current ? "已暂停 · " : "") + "已保存 " + saved.length + " / " + prepared.items.length + " 个版本项目");
            }
        } catch (error) {
            if (mounted.current) setFailures([errorText(error)]);
        } finally {
            running.current = false;
            if (mounted.current) lock(false);
        }
    };
    if (!projects.length) return null;
    return (
        <details className="ec-batch-planning" ref={panel}>
            <summary>按商品新建方案 · 多语言与 SKU</summary>
            <p>每个语言和选定的 SKU 分别保存为新项目，原商品与作品保留。仅沿用商品资料和实物图，不沿用旧模板、案例和任务。</p>
            <div className="ec-batch-actions">
                <Select
                    aria-label="方案准备方式"
                    disabled={frozen}
                    value={ai ? "ai" : "direct"}
                    options={[
                        { value: "direct", label: "精准方案 · 不调用模型" },
                        { value: "ai", label: "AI 策划 · 先报价" },
                    ]}
                    onChange={(value) => {
                        setAI(value === "ai");
                        setProgress("");
                        setFailures([]);
                        setCompleted([]);
                    }}
                />
                <Select aria-label="设置范围" disabled={frozen} showSearch optionFilterProp="label" className="ec-batch-select" value={chosen?.id ?? ""} options={scopes} onChange={setOverrideId} />
                {chosen && individual[chosen.id] && (
                    <Button
                        disabled={frozen}
                        onClick={() => {
                            setIndividual((current) => {
                                const next = { ...current };
                                delete next[chosen.id];
                                return next;
                            });
                            setProgress("");
                            setFailures([]);
                            setCompleted([]);
                        }}
                    >
                        恢复整批设置
                    </Button>
                )}
            </div>
            <div className="ec-batch-plan-fields">
                <label>
                    用途
                    <Select aria-label="方案用途" disabled={frozen} value={settings.imageType} options={options(batchPlanTypes)} onChange={(imageType) => patch({ imageType, count: imageType === "detail" ? 9 : 1 })} />
                </label>
                <label>
                    每版张数
                    <InputNumber aria-label="每版张数" disabled={frozen} min={1} max={30} precision={0} value={settings.count} onChange={(count) => patch({ count })} />
                </label>
                <label>
                    交付语言
                    <Select aria-label="交付语言" disabled={frozen} mode="multiple" maxTagCount={2} value={settings.languages} options={languageOptions} onChange={(languages) => patch({ languages })} />
                </label>
                <label>
                    平台
                    <Select aria-label="目标平台" disabled={frozen} value={settings.platform} options={[{ value: "", label: "沿用各商品平台" }, ...options(platforms)]} onChange={(platform) => patch({ platform })} />
                </label>
                <div>
                    图片模型
                    <ModelPicker
                        config={config}
                        capability="image"
                        fullWidth
                        value={settings.imageModel}
                        disabled={frozen}
                        showOptionPrices
                        showSelectedPrice={false}
                        placeholder="选择图片模型"
                        onMissingConfig={() => message.warning("暂无可用图片模型")}
                        onChange={(imageModel) => {
                            const next = modelCapabilityConfigFor(config, imageModel).image;
                            patch({ imageModel, ratio: next?.size.default || "", resolution: next?.resolution.supported ? next.resolution.default : next?.quality.default || "auto" });
                        }}
                    />
                </div>
                <label>
                    画幅
                    <Select aria-label="方案画幅" disabled={frozen} value={settings.ratio} options={displayImageSizeChoices(profile?.size.values || [], settings.ratio)} onChange={(ratio) => patch({ ratio })} />
                </label>
                <label>
                    分辨率
                    <Select
                        aria-label="方案分辨率"
                        disabled={frozen || !profile?.resolution.supported}
                        value={profile?.resolution.supported ? settings.resolution : "模型默认"}
                        options={(profile?.resolution.values || []).map((value) => ({ value, label: value }))}
                        onChange={(resolution) => patch({ resolution })}
                    />
                </label>
                <label>
                    风格
                    <Select aria-label="方案风格" disabled={frozen} value={settings.style} options={[{ value: "", label: "沿用各商品风格" }, ...options(styles)]} onChange={(style) => patch({ style })} />
                </label>
            </div>
            <div className="ec-batch-actions">
                <Checkbox disabled={frozen || settings.imageType === "white"} checked={settings.noText || settings.imageType === "white"} onChange={(event) => patch({ noText: event.target.checked })}>
                    无新增文字
                </Checkbox>
                {settings.imageType === "sku" &&
                    (chosen ? (
                        <Select
                            aria-label="制作哪些 SKU"
                            disabled={frozen}
                            mode="multiple"
                            placeholder="选择款式"
                            className="ec-batch-select"
                            value={settings.skuIds ?? source?.skus?.map((s) => s.id) ?? []}
                            options={(source?.skus ?? []).map((s) => ({ value: s.id, label: [s.name, s.color, s.spec].filter(Boolean).join(" · ") }))}
                            onChange={(skuIds) => patch({ skuIds })}
                        />
                    ) : (
                        <span>将为每个 SKU 单独策划，可在设置范围中选择商品后指定款式。</span>
                    ))}
            </div>
            <Input.TextArea disabled={frozen} aria-label="批量策划要求" value={settings.instruction} rows={2} maxLength={2000} placeholder="本轮拍摄要求（可选）" onChange={(event) => patch({ instruction: event.target.value })} />
            {chosen && !ai && !settings.noText && settings.imageType !== "white" && (
                <div className="ec-batch-plan-fields">
                    {settings.languages.map((lang) => (
                        <label key={lang}>
                            {labelOf(languages, lang)}成品文案
                            <Input.TextArea
                                disabled={frozen}
                                rows={2}
                                placeholder={lang === source?.language ? "留空沿用原资料" : "请填写已核对的译文"}
                                maxLength={800}
                                value={settings.copies?.[lang] || ""}
                                onChange={(event) => patch({ copies: { ...settings.copies, [lang]: event.target.value } })}
                            />
                        </label>
                    ))}
                </div>
            )}
            {prepared.issues.length ? (
                <div className="ec-batch-notice" role="alert">
                    {prepared.issues.map((issue, i) => (
                        <div key={i}>{issue}</div>
                    ))}
                </div>
            ) : (
                <p>
                    {projects.length} 个商品 · {prepared.items.length} 个版本项目 · 共 {prepared.items.reduce((total, v) => total + v.draft.count, 0)} 张
                </p>
            )}
            {ai ? (
                <CommerceBatchAIPlanning items={prepared.issues.length ? [] : prepared.items} disabled={disabled || !!prepared.issues.length} onBusyChange={lock} onPlanned={accept} />
            ) : (
                <>
                    {progress && <p aria-live="polite">{progress}</p>}
                    {failures.length > 0 && (
                        <div className="ec-batch-notice" role="alert">
                            {failures.map((item, index) => (
                                <div key={index}>{item}</div>
                            ))}
                        </div>
                    )}
                    <div className="ec-batch-actions">
                        <Button loading={busy} disabled={frozen || !!prepared.issues.length || !prepared.items.length} onClick={() => void saveDirect()}>
                            {progress ? "继续未完成项" : "创建并选用新方案"}
                        </Button>
                        {busy && (
                            <Button
                                onClick={() => {
                                    stop.current = true;
                                }}
                            >
                                暂停准备
                            </Button>
                        )}
                        {completed.length > 0 && (
                            <Button disabled={frozen} onClick={() => accept(completed)}>
                                仅选用已保存的 {completed.length} 个版本
                            </Button>
                        )}
                    </div>
                </>
            )}
        </details>
    );
}
