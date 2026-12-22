import { Button, Input, InputNumber, Select } from "antd";
import { ArrowRight, Clapperboard, Film, Save, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import type { EcommerceDraft, EcommercePlan } from "@/services/api/ecommerce";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel } from "@/services/api/logical-models";
import { ApiError } from "@/services/api/request";
import { resourceStorageKey } from "@/services/api/resources";
import { createGenerationTask, isGenerationTaskTerminalError, waitForGenerationTask } from "@/services/api/task-center";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { labelOf, languages, platforms } from "./catalog";
import { commerceRestrictedPhrase } from "./platform-knowledge";
import { ProductFields } from "./product-brief";
import { readScriptShots, scriptPrompt, shotPrompt, videoSources, type VideoSource, type ScriptShot, type VideoScriptDraft } from "./video-script-plan";
import "./video-script.css";

type ScriptProps = {
    projectId: string;
    draft: EcommerceDraft;
    onProductChange: (patch: Partial<EcommerceDraft>) => void;
    onSaveProduct: () => Promise<void>;
    productDisabled: boolean;
    plan: EcommercePlan | null;
    planningModel: string;
    sources: VideoSource[];
    active: boolean;
    onUseShot: (shot: { prompt: string; seconds: number; resourceId?: string }) => void;
};

const durations = [10, 15, 20, 30, 45, 60].map((value) => ({ value, label: `${value} 秒` }));
const errorText = (error: unknown) => (error instanceof Error ? error.message : "暂时无法读取广告脚本");

export function ProductVideoScript(props: ScriptProps) {
    const scope = getActiveUserScope();
    return <ScriptEditor key={JSON.stringify([scope, props.projectId])} {...props} scope={scope} />;
}

function ScriptEditor({ scope, projectId, draft, onProductChange, onSaveProduct, productDisabled, plan, planningModel, sources, active, onUseShot }: ScriptProps & { scope: string }) {
    const config = useEffectiveConfig();
    const library = videoSources(sources, draft);
    const maxImages = planningModel ? modelCapabilityConfigFor(config, planningModel).text?.references.maxImages || 0 : 0;
    const visionCount = Math.min(4, maxImages, library.length);
    const canBrief = Boolean(draft.productName.trim() || draft.description.trim() || draft.claims.trim() || plan?.confirmedFacts?.length || visionCount);
    const storage = useMemo(() => localForageStorageForScope(scope), [scope]);
    const cacheKey = "ecommerce-video-script:" + projectId;
    const [script, setScript] = useState<VideoScriptDraft>({ brief: "", duration: 15, shots: [] });
    const [ready, setReady] = useState(false);
    const [savingError, setSavingError] = useState("");
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    const [starting, setStarting] = useState(false);
    const [reconnecting, setReconnecting] = useState(false);
    const lock = useRef(false);
    const owner = useRef(false);
    const busy = !ready || starting || !!script.pending;
    const [price, setPrice] = useState<{ key: string; cost?: number; error?: string }>();
    const [quoteAttempt, setQuoteAttempt] = useState(0);
    const request = useMemo(
        () =>
            systemModelQuoteRequest(config, planningModel, "text", {
                capability: "text",
                input: { textCount: 1, imageCount: visionCount, referenceImageCount: visionCount, videoCount: 0, audioCount: 0, characterCount: 0 },
            }),
        [config, planningModel, visionCount],
    );
    const quoteKey = JSON.stringify([request, quoteAttempt]);
    const cost = price?.key === quoteKey ? price.cost : undefined;
    const available = () => owner.current && getActiveUserScope() === scope;

    useEffect(() => {
        owner.current = true;
        let live = true;
        void (async () => {
            try {
                const raw = await storage.getItem(cacheKey);
                if (!raw || !live || !available()) return;
                const saved = JSON.parse(raw) as VideoScriptDraft;
                if (
                    !Array.isArray(saved.shots) ||
                    !durations.some((item) => item.value === saved.duration) ||
                    typeof saved.brief !== "string" ||
                    saved.shots.some((s) => typeof s?.goal !== "string" || typeof s.camera !== "string" || typeof s.voiceover !== "string" || typeof s.description !== "string" || !Number.isInteger(s.seconds)) ||
                    (saved.pending && (!saved.pending.taskId || !Array.isArray(saved.pending.sourceIds)))
                )
                    throw new Error();
                setScript(saved);
            } catch {
                if (live) setError("本机脚本读取失败，重新策划前请在任务中心确认是否已有脚本任务。");
            } finally {
                if (live) setReady(true);
            }
        })();
        return () => {
            live = false;
            owner.current = false;
        };
    }, [storage, cacheKey]);

    useEffect(() => {
        if (!ready || !available()) return;
        let current = true;
        void Promise.resolve(storage.setItem(cacheKey, JSON.stringify(script)))
            .then(() => {
                if (current) setSavingError("");
            })
            .catch(() => {
                if (current) setSavingError("本机脚本缓存失败，刷新后可能无法恢复编辑内容。");
            });
        return () => {
            current = false;
        };
    }, [storage, cacheKey, script, ready]);

    useEffect(() => {
        if (!active || !canBrief || !request || !projectId) return;
        const controller = new AbortController();
        void quoteModel(request, controller.signal)
            .then(({ quote }) => {
                if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) throw new Error("脚本报价无效");
                if (!controller.signal.aborted) setPrice({ key: quoteKey, cost: quote.amountMicrocredits / 1_000_000 });
            })
            .catch((cause) => {
                if (!controller.signal.aborted) setPrice({ key: quoteKey, error: errorText(cause) });
            });
        return () => controller.abort();
    }, [request, quoteKey, canBrief, active, projectId]);

    useEffect(() => {
        const pending = script.pending;
        if (!pending) return;
        const controller = new AbortController();
        const current = () => !controller.signal.aborted && available();
        const finish = (shots?: ScriptShot[]) => {
            setScript((before) => ({ ...before, pending: undefined, shots: shots ?? before.shots }));
        };
        // 网络断开只重新追踪同一任务，绝不重新发起计费请求。
        void waitForGenerationTask(pending.taskId, { signal: controller.signal })
            .then((task) => {
                if (!current()) return;
                try {
                    const metadata = JSON.parse(task.inputJson || "{}").metadata;
                    if (task.id !== pending.taskId || task.projectId !== projectId || metadata?.ecommerceProjectId !== projectId || metadata.source !== "ecommerce-agent" || metadata.stage !== "video-script") throw new Error("脚本任务与当前商品不符");
                    finish(readScriptShots(parseBackendGenerationResult(task).text || "", pending.sourceIds));
                    setError("");
                } catch (cause) {
                    finish();
                    setError(cause instanceof SyntaxError ? "脚本格式不完整，原分镜已保留，可在任务中心查看原文。" : errorText(cause));
                }
            })
            .catch((cause) => {
                if (!current()) return;
                if (isGenerationTaskTerminalError(cause) || (cause instanceof ApiError && cause.status === 404)) finish();
                else setReconnecting(true);
                setError(errorText(cause));
            });
        return () => controller.abort();
    }, [script.pending, retry, projectId]);

    const generate = async () => {
        if (!active || !available() || !canBrief || !projectId || !planningModel || cost == null || lock.current || busy) return;
        lock.current = true;
        setStarting(true);
        setError("");
        try {
            const identity = captureUserSession();
            const input = await prepareBackendGenerationTask({
                projectId,
                mode: "text",
                prompt: scriptPrompt(draft, plan, script, library, visionCount),
                config: { ...config, model: planningModel, taskWorkflowProvider: "model" },
                referenceImages: library.slice(0, visionCount).map(({ resourceId, label }) => ({ id: resourceId, name: label, type: "image/*", dataUrl: "", storageKey: resourceStorageKey(resourceId) })),
                metadata: { source: "ecommerce-agent", ecommerceProjectId: projectId, stage: "video-script" },
            });
            assertCurrentUserSession(identity);
            if (!available()) return;
            const task = await createGenerationTask(input);
            if (!task.id) throw new Error("没有收到脚本任务编号，请在任务中心确认提交状态");
            const pending = { taskId: task.id, sourceIds: library.map((item) => item.resourceId) };
            if (available()) setScript((before) => ({ ...before, pending }));
            else await storage.setItem(cacheKey, JSON.stringify({ ...script, pending }));
        } catch (cause) {
            if (available()) setError(errorText(cause));
        } finally {
            lock.current = false;
            if (available()) setStarting(false);
        }
    };

    const patchShot = (index: number, patch: Partial<ScriptShot>) => {
        setScript((before) => ({ ...before, shots: before.shots.map((item, i) => (i === index ? { ...item, ...patch } : item)) }));
    };
    const total = script.shots.reduce((sum, shot) => sum + shot.seconds, 0);
    const issue = !projectId
        ? "请先选择商品项目"
        : !canBrief
          ? "请在上方填写商品名称、商品说明或已核实卖点，也可使用商品图"
          : !planningModel
            ? "请检查后台配置的电商策划模型"
            : !request
              ? "当前策划模型无法报价"
              : price?.key === quoteKey
                ? price.error
                : "";
    const missing = script.shots.some((s) => s.resourceId && !library.some((item) => item.resourceId === s.resourceId));
    return (
        <section className="ecs-video-script" aria-label="商品广告策划">
            <div className="ecs-video-inner">
                <header className="ecs-video-product">
                    {library[0] ? <CachedResourceImage storageKey={resourceStorageKey(library[0].resourceId)} variant="thumbnail" alt={library[0].label} /> : <Film size={24} />}
                    <div>
                        <h2>商品资料</h2>
                        <p>{["与商品图片共用", labelOf(platforms, draft.platform), draft.region, labelOf(languages, draft.language), draft.audience].filter(Boolean).join(" · ")}</p>
                        {!draft.claims && !!plan?.confirmedFacts?.length && <p>{plan.confirmedFacts.join(" · ")}</p>}
                    </div>
                    <Button icon={<Save size={15} />} disabled={busy || productDisabled} onClick={() => void onSaveProduct()}>
                        保存商品资料
                    </Button>
                </header>
                <ProductFields draft={draft} onChange={onProductChange} disabled={busy || productDisabled} />
                <div className="ecs-video-brief">
                    <label>
                        本轮广告目标
                        <Input.TextArea
                            disabled={busy}
                            autoSize={{ minRows: 2, maxRows: 5 }}
                            maxLength={1200}
                            value={script.brief}
                            onChange={(e) => setScript({ ...script, brief: e.target.value })}
                            placeholder="例如，面向通勤人群，先展示随身收纳，最后用佩戴特写收尾。留空按商品资料策划。"
                        />
                    </label>
                    <label>
                        目标时长
                        <Select aria-label="广告目标时长" value={script.duration} disabled={busy} options={durations} onChange={(duration) => setScript({ ...script, duration })} />
                    </label>
                </div>
                <div className="ecs-video-actions">
                    <p>
                        {visionCount ? `结合商品资料和前 ${visionCount} 张素材` : "使用商品文字资料"} · {cost == null ? "等待报价" : `策划预估 ${cost.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分`}，视频另行确认
                    </p>
                    <Button type="primary" loading={starting || (!!script.pending && !reconnecting)} disabled={busy || !!issue || cost == null} icon={<Sparkles size={15} />} onClick={() => void generate()}>
                        {script.pending ? "正在策划" : script.shots.length ? "重新策划并替换分镜" : "生成广告脚本"}
                    </Button>
                </div>
                {issue && (
                    <p className="ecs-video-warning">
                        {issue}
                        {price?.key === quoteKey && price.error && (
                            <Button type="link" size="small" onClick={() => setQuoteAttempt((n) => n + 1)}>
                                重新报价
                            </Button>
                        )}
                    </p>
                )}
                {savingError && (
                    <p role="alert" className="ecs-video-warning">
                        {savingError}
                    </p>
                )}
                {error && (
                    <p role="alert" className="ecs-video-warning">
                        {error}
                        {reconnecting && (
                            <Button
                                type="link"
                                size="small"
                                onClick={() => {
                                    setError("");
                                    setReconnecting(false);
                                    setRetry((n) => n + 1);
                                }}
                            >
                                重新连接原任务
                            </Button>
                        )}
                    </p>
                )}
                {script.shots.length > 0 ? (
                    <>
                        <div className="ecs-video-heading">
                            <h3>
                                分镜脚本 · {script.shots.length} 镜 / {total} 秒
                            </h3>
                            <p>{total !== script.duration && `目标 ${script.duration} 秒，可逐镜调整 · `}脚本仅缓存在本机。带入镜头后可确认模型时长、声音与费用。</p>
                        </div>
                        {missing && <p className="ecs-video-warning">部分素材已移出当前选择，请更换首帧或改用纯文字。</p>}
                        {script.shots.map((shot, i) => {
                            const source = library.find((item) => item.resourceId === shot.resourceId);
                            const unknown = !!shot.resourceId && !source;
                            const phrase = commerceRestrictedPhrase(shot.voiceover);
                            return (
                                <article key={i} className="ecs-video-shot" aria-label={`镜头 ${i + 1}`}>
                                    <div className="ecs-video-shot-head">
                                        <strong>镜头 {String(i + 1).padStart(2, "0")}</strong>
                                        <InputNumber
                                            aria-label="镜头时长"
                                            min={1}
                                            max={60}
                                            precision={0}
                                            disabled={busy}
                                            value={shot.seconds}
                                            suffix="秒"
                                            onChange={(seconds) => {
                                                if (seconds) patchShot(i, { seconds });
                                            }}
                                        />
                                        <Input value={shot.goal} disabled={busy} aria-label="营销目的" placeholder="营销目的" onChange={(e) => patchShot(i, { goal: e.target.value })} />
                                    </div>
                                    <div className="ecs-video-shot-body">
                                        <div className="ecs-video-frame">
                                            {source ? (
                                                <CachedResourceImage storageKey={resourceStorageKey(source.resourceId)} variant="thumbnail" alt={source.label} fallback={<span>预览不可用</span>} />
                                            ) : (
                                                <span>{unknown ? "素材已移出" : "纯文字镜头"}</span>
                                            )}
                                            <Select
                                                aria-label="镜头首帧"
                                                disabled={busy}
                                                value={unknown ? undefined : shot.resourceId || ""}
                                                placeholder="重新选择首帧"
                                                onChange={(value) => patchShot(i, { resourceId: value || undefined })}
                                                options={[{ value: "", label: "不指定首帧" }, ...library.map(({ resourceId, label }, n) => ({ value: resourceId, label: `${n + 1} · ${label}` }))]}
                                            />
                                        </div>
                                        <div className="ecs-video-lines">
                                            <label>
                                                画面动作
                                                <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} value={shot.description} disabled={busy} onChange={(e) => patchShot(i, { description: e.target.value })} />
                                            </label>
                                            <label>
                                                运镜
                                                <Input value={shot.camera} disabled={busy} onChange={(e) => patchShot(i, { camera: e.target.value })} />
                                            </label>
                                            <label>
                                                口播
                                                <Input.TextArea autoSize={{ minRows: 1, maxRows: 4 }} placeholder="无口播" value={shot.voiceover} disabled={busy} onChange={(e) => patchShot(i, { voiceover: e.target.value })} />
                                            </label>
                                        </div>
                                    </div>
                                    <div className="ecs-video-actions">
                                        <p>{phrase ? `请核实或移除高风险宣传词「${phrase}」` : "请核对规格与卖点，口播出声取决于视频模型和音频设置。"}</p>
                                        <Button
                                            disabled={busy || !!phrase || unknown || !shot.description.trim() || !shot.goal.trim()}
                                            onClick={() => {
                                                if (active && available()) onUseShot({ prompt: shotPrompt(shot, draft, plan), seconds: shot.seconds, resourceId: shot.resourceId });
                                            }}
                                        >
                                            带入镜头 {i + 1} <ArrowRight size={14} />
                                        </Button>
                                    </div>
                                </article>
                            );
                        })}
                    </>
                ) : (
                    <div className="ecs-video-empty">
                        <Clapperboard size={30} />
                        <h3>{script.pending ? "正在规划镜头与口播" : "按商品卖点安排每个镜头"}</h3>
                        <p>{script.pending ? "可以先切换去制作商品图，返回后继续查看脚本。" : "策划后可逐镜编辑画面、运镜、时长和口播，再选择首帧带入视频生成。"}</p>
                    </div>
                )}
            </div>
        </section>
    );
}
