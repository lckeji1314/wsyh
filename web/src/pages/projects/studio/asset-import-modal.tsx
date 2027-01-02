import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Progress } from "antd";
import { AlertTriangle, FileArchive, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { formatDramaCredits } from "@/lib/drama/drama-format";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { listDramaCast } from "@/services/api/drama";
import {
    applyDramaAssetImport,
    openDramaAssetPackage,
    planDramaAssetImport,
    type DramaAssetImportOptions,
    type DramaAssetImportOperation,
    type DramaAssetImportPlan,
    type DramaAssetImportResult,
    type DramaAssetPackage,
} from "@/services/drama-asset-import";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { useDramaModelCatalog } from "../drama-model-picker";
import { historyMediaPlan, historyMediaQuote } from "./segment-quote";

type EpisodeImport = Extract<DramaAssetImportOperation, { kind: "episode-prompts" }>;

function PromptImpact({ batch }: { batch: EpisodeImport }) {
    const { segments, warnings } = batch.preview;
    const affected = segments.filter((s) => s.changed || s.tailChanged);
    const changed = affected.filter((s) => s.changed).length;
    const kept = segments.filter((s) => !s.changed && !s.tailChanged && s.hasVideo);
    const overwritten = new Set(batch.request.segments.map((s) => s.index));
    const manual = affected.filter((s) => s.manual && overwritten.has(s.index)).length;
    return (
        <div>
            <details>
                <summary>
                    {batch.label} · 直接修改 {changed} 段 · 另有 {affected.length - changed} 段受尾帧影响 · {kept.length} 段视频不受影响
                </summary>
                <ul>
                    {affected.map((s) => (
                        <li key={s.index}>
                            第 {s.index + 1} 段 · {s.changed ? "提示词修改" : "上一段尾帧变化"}
                            {s.changed && s.tailChanged ? " · 尾帧也有变化" : ""}
                            {s.hasVideo ? " · 原视频将过期" : ""}
                            {s.manual ? (overwritten.has(s.index) ? " · 将替换手写稿" : " · 请核对手写稿") : ""}
                        </li>
                    ))}
                    {kept.length > 0 && <li>不受影响的视频在第 {kept.map((s) => s.index + 1).join("、")} 段</li>}
                </ul>
            </details>
            {manual > 0 && <span className="drama-transfer-problem">将替换 {manual} 段手写提示词，可展开核对段号。</span>}
            {warnings?.map((warning) => (
                <span className="drama-transfer-problem" key={warning}>
                    {warning}
                </span>
            ))}
        </div>
    );
}

function RedoQuote({ projectId, redo }: { projectId: string; redo: NonNullable<DramaAssetImportPlan["redo"]> }) {
    const config = useEffectiveConfig();
    const catalog = useDramaModelCatalog();
    const needCast = !redo.cast && redo.segments.some((s) => s.request.pendingImageCastIds?.length);
    const cast = useQuery({ queryKey: dramaKeys.cast(projectId), queryFn: ({ signal }) => listDramaCast(projectId, signal), enabled: needCast, retry: false });
    const plan = useMemo(() => historyMediaPlan(config, redo.settings, catalog.data, redo.cast ?? cast.data?.cast ?? [], redo.segments), [config, redo, catalog.data, cast.data]);
    const waiting = catalog.isPending || (needCast && cast.isPending);
    const quote = useQuery({
        queryKey: ["drama", projectId, "history-media-quote", plan.requests],
        queryFn: ({ signal }) => historyMediaQuote(plan.requests, signal),
        enabled: !waiting,
        retry: false,
        staleTime: 30000,
        gcTime: 0,
    });
    const amount = quote.data;
    let estimate = "暂无可用报价，费用未知";
    if (waiting || quote.isPending) estimate = "正在估算费用…";
    else if (amount && amount.missing < plan.requests.length) {
        const total = formatDramaCredits(amount.total);
        estimate = amount.missing ? `已报价部分约 ${total} 积分，另有 ${amount.missing} 项费用未知` : `预计 ${total} 积分`;
    }
    return (
        <p className="drama-transfer-note">
            按当前规格重做 {redo.segments.length} 段已有视频{plan.newImages ? `并补 ${plan.newImages} 张设定图` : ""}，{estimate}
        </p>
    );
}

const IMPORT_DEFAULTS: DramaAssetImportOptions = { castImages: true, castText: false, segmentPrompts: true, shotPrompts: false };

/** 导入资产包：按设定类型与名称、集号与段号匹配当前作品，先预览再写入。 */
export function AssetImportModal({ open, projectId, onClose }: { open: boolean; projectId: string; onClose: () => void }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const credits = useUserStore((state) => state.features.creditsEnabled);
    const inputRef = useRef<HTMLInputElement>(null);
    const [pkg, setPkg] = useState<DramaAssetPackage>();
    const [fileName, setFileName] = useState("");
    const [opening, setOpening] = useState(false);
    const [options, setOptions] = useState(IMPORT_DEFAULTS);
    const [plan, setPlan] = useState<{ projectId: string; source: DramaAssetPackage; options: DramaAssetImportOptions; value?: DramaAssetImportPlan; error?: string }>();
    const [progress, setProgress] = useState<{ done: number; total: number }>();
    const [result, setResult] = useState<DramaAssetImportResult>();
    const importing = Boolean(progress) && !result;
    const prompts = pkg?.manifest.includes?.prompts === true;

    useEffect(() => {
        if (!pkg || !open || result) return;
        const controller = new AbortController();
        planDramaAssetImport(projectId, pkg, options, controller.signal)
            .then((value) => !controller.signal.aborted && setPlan({ projectId, source: pkg, options, value }))
            .catch((error) => !controller.signal.aborted && setPlan({ projectId, source: pkg, options, error: error instanceof Error ? error.message : "读取当前作品失败" }));
        return () => controller.abort();
    }, [open, options, pkg, projectId, result]);
    const currentPlan = plan?.projectId === projectId && plan.source === pkg && plan.options === options ? plan : undefined;

    const reset = () => {
        setPkg(undefined);
        setFileName("");
        setPlan(undefined);
        setProgress(undefined);
        setResult(undefined);
        setOptions(IMPORT_DEFAULTS);
    };
    const close = () => {
        if (importing || opening) return;
        reset();
        onClose();
    };
    const choose = async (file: File | undefined) => {
        if (!file) return;
        setOpening(true);
        try {
            const opened = await openDramaAssetPackage(file);
            setPkg(opened);
            setFileName(file.name);
            setPlan(undefined);
            setResult(undefined);
            setProgress(undefined);
            const hasPrompts = opened.manifest.includes?.prompts === true;
            setOptions({ ...IMPORT_DEFAULTS, segmentPrompts: hasPrompts, shotPrompts: false });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "无法读取资产包");
        } finally {
            setOpening(false);
        }
    };
    const run = async () => {
        if (opening || importing || result || !pkg || !currentPlan?.value?.operations.length) return;
        setProgress({ done: 0, total: currentPlan.value.operations.length });
        const outcome = await applyDramaAssetImport(projectId, pkg, currentPlan.value, (done, total) => setProgress({ done, total }));
        setResult(outcome);
        await Promise.all([queryClient.invalidateQueries({ queryKey: dramaKeys.summary(projectId) }), queryClient.invalidateQueries({ queryKey: dramaKeys.cast(projectId) }), queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) })]);
        if (outcome.failed.length) message.warning(`已导入 ${outcome.succeeded} 项，${outcome.failed.length} 项失败`);
        else message.success(`已导入 ${outcome.succeeded} 项`);
    };
    const counts = useMemo(() => {
        const operations = currentPlan?.value?.operations || [];
        const batches = operations.filter((item): item is EpisodeImport => item.kind === "episode-prompts");
        return {
            batches,
            images: operations.filter((item) => item.kind === "cast-image").length,
            staleImages: operations.filter((item) => item.kind === "cast-image" && item.stale).map((item) => item.label),
            texts: operations.filter((item) => item.kind === "cast-text").length,
            segments: batches.reduce((total, item) => total + item.request.segments.length, 0),
            shots: batches.reduce((total, item) => total + item.request.shots.length, 0),
        };
    }, [currentPlan]);
    const option = (key: keyof DramaAssetImportOptions) => ({ checked: options[key], disabled: importing || Boolean(result), onChange: (event: { target: { checked: boolean } }) => setOptions({ ...options, [key]: event.target.checked }) });

    return (
        <AppModal open={open} onCancel={close} footer={null} title={null} closable={false} flush centered width="min(680px, calc(100vw - 32px))" rootClassName="drama-root" aria-label="导入资产包">
            <div className="drama-composer drama-transfer">
                <header className="drama-composer-head">
                    <div className="min-w-0">
                        <strong>导入资产包</strong>
                        <span>按类型和名称匹配设定，按集号和段号匹配提示词。每集的镜头和剧情段提示词一起保存。</span>
                    </div>
                    <Button type="text" icon={<X className="size-4" />} aria-label="关闭" disabled={importing || opening} onClick={close} />
                </header>
                <div className="drama-transfer-body thin-scrollbar">
                    <input
                        ref={inputRef}
                        type="file"
                        accept=".zip,application/zip"
                        className="hidden"
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            void choose(file);
                        }}
                    />
                    <div className="drama-transfer-file">
                        <FileArchive className="size-5 shrink-0" aria-hidden />
                        <div className="min-w-0 flex-1">
                            {pkg ? (
                                <>
                                    <strong title={fileName}>{fileName}</strong>
                                    <span>
                                        来自「{pkg.manifest.drama.name}」 · {pkg.manifest.cast.length} 个设定 · {pkg.manifest.episodes.length} 集{prompts ? " · 含提示词" : " · 不含提示词"}
                                    </span>
                                </>
                            ) : (
                                <>
                                    <strong>选择资产包（.zip）</strong>
                                    <span>只读取资产清单和需要的图片，大文件也不会整包载入。</span>
                                </>
                            )}
                        </div>
                        <Button loading={opening} disabled={importing || opening} onClick={() => inputRef.current?.click()}>
                            {pkg ? "重新选择" : "选择文件"}
                        </Button>
                    </div>
                    {pkg ? (
                        <>
                            <div className="drama-transfer-options">
                                <Checkbox {...option("castImages")}>替换同名设定的参考图，旧图保留在版本记录里</Checkbox>
                                <Checkbox {...option("castText")}>导入同名设定的创作分类、外观与简介</Checkbox>
                                <Checkbox {...option("segmentPrompts")} disabled={!prompts || importing || Boolean(result)}>
                                    导入剧情段视频提示词，写入同集同段的自定义提示词
                                </Checkbox>
                                <Checkbox {...option("shotPrompts")} disabled={!prompts || importing || Boolean(result)}>
                                    导入镜头画面与运动描述，仅限分镜数量一致的集
                                </Checkbox>
                            </div>
                            <p className="drama-transfer-note">导入不会自动生成或扣费。视频与声音样本不导入。提示词中的「参考图N」沿用原作品的编号，请在导入后核对。</p>
                            <div className="drama-transfer-plan" role="status">
                                {currentPlan?.error ? (
                                    <span className="drama-transfer-problem">
                                        <AlertTriangle className="size-4 shrink-0" />
                                        {currentPlan.error}
                                        <Button size="small" onClick={() => setOptions({ ...options })}>
                                            重新预览
                                        </Button>
                                    </span>
                                ) : !currentPlan ? (
                                    <span>正在对照当前作品…</span>
                                ) : (
                                    <span>
                                        {result ? "导入计划" : "预计写入"} · 参考图 {counts.images} 张 · 设定资料 {counts.texts} 项 · {counts.batches.length} 集提示词（{counts.segments} 段、{counts.shots} 镜）
                                    </span>
                                )}
                                {!result && counts.staleImages.length > 0 && (
                                    <details open>
                                        <summary>将使用 {counts.staleImages.length} 张旧版参考图，请核对后再替换</summary>
                                        <ul>
                                            {counts.staleImages.map((label, i) => (
                                                <li key={i}>{label}</li>
                                            ))}
                                        </ul>
                                    </details>
                                )}
                                {!result && counts.batches.length > 0 && (
                                    <>
                                        <strong>提示词修改影响</strong>
                                        {counts.batches.map((batch) => (
                                            <PromptImpact key={batch.episodeId} batch={batch} />
                                        ))}
                                        {credits && currentPlan?.value?.redo && <RedoQuote projectId={projectId} redo={currentPlan.value.redo} />}
                                        <span>导入前自动留存原稿，导入后请在制作台核对并选择要重做的剧情段。版本已变化的集将跳过，其他集继续导入。</span>
                                    </>
                                )}
                                {!result && counts.texts > 0 && <span className="drama-transfer-problem">设定资料最后写入，可能需要复核关联剧情段。{counts.batches.length > 0 ? "上述影响范围与估价未计入设定变化。" : ""}</span>}
                                {progress ? <Progress percent={Math.round((progress.done / Math.max(progress.total, 1)) * 100)} size="small" /> : null}
                                {currentPlan?.value?.skipped.length ? (
                                    <details>
                                        <summary>跳过 {currentPlan.value.skipped.length} 项</summary>
                                        <ul>
                                            {currentPlan.value.skipped.map((item) => (
                                                <li key={item}>{item}</li>
                                            ))}
                                        </ul>
                                    </details>
                                ) : null}
                                {result?.failed.length ? (
                                    <details open>
                                        <summary>失败 {result.failed.length} 项</summary>
                                        <ul>
                                            {result.failed.map((item) => (
                                                <li key={item.label}>
                                                    {item.label}：{item.message}
                                                </li>
                                            ))}
                                        </ul>
                                    </details>
                                ) : null}
                            </div>
                        </>
                    ) : null}
                </div>
                <footer className="drama-composer-foot">
                    <span className="drama-composer-count">
                        {result ? `成功 ${result.succeeded} 项${result.failed.length ? `，失败 ${result.failed.length} 项` : ""}` : progress ? `正在导入 ${progress.done}/${progress.total}` : counts.batches.length ? "每集提示词计为一项" : ""}
                    </span>
                    <span className="flex-1" />
                    {result ? (
                        <Button type="primary" onClick={close}>
                            完成
                        </Button>
                    ) : (
                        <>
                            <Button disabled={importing || opening} onClick={close}>
                                取消
                            </Button>
                            <Button type="primary" loading={importing} disabled={opening || !currentPlan?.value?.operations.length} onClick={() => void run()}>
                                开始导入
                            </Button>
                        </>
                    )}
                </footer>
            </div>
        </AppModal>
    );
}
