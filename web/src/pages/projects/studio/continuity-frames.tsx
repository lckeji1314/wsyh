import { useEffect, useRef, useState } from "react";
import { App, Button } from "antd";
import { ModelPicker } from "@/components/model-picker";
import { captureVideoFrames } from "@/lib/canvas/canvas-video-frame";
import { shotLabel, type ContinuityShot } from "@/lib/drama/continuity";
import { modelCompatibilityError, resolveCompatibleModel } from "@/lib/model-selection";
import { runBackendGenerationTask } from "@/services/api/generation-task";
import { blobToDataUrl } from "@/services/api/video-response";
import { getCachedResourceBlob } from "@/services/resource-blob-cache";
import { useEffectiveConfig } from "@/stores/use-config-store";

const requirements = { capability: "text" as const, input: { imageCount: 2, textCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 } };
const prompt =
    "你是短剧场记。按图一、图二顺序对照可见人物的造型服装、道具、空间方位、光线和动作衔接。只描述两帧能直接支持的差异，分别指出画面证据、可能的机位影响和建议复核点。不同角度、遮挡或信息不足时写明无法判断，不猜测身份、剧情或画外内容。简洁中文，不超过 300 字。";

type Still = { url: string; time: number };

function FramePicker({ item, index, still, onChange, disabled }: { item: ContinuityShot; index: number; still?: Still; onChange: (value?: Still) => void; disabled: boolean }) {
    const segment = item.segment!;
    const max = Math.max(0, (segment.videoDurationMs || segment.durationMs) - 1);
    const [position, setPosition] = useState(Math.min(max, Math.max(0, Math.round(index === 0 ? item.endMs - Math.min(150, (item.endMs - item.startMs) / 2) : item.startMs + Math.min(150, (item.endMs - item.startMs) / 2)))));
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        let canceled = false;
        setError("");
        const timer = window.setTimeout(async () => {
            try {
                const blob = await getCachedResourceBlob("resource:" + segment.videoResourceId);
                if (canceled) return;
                if (!blob) throw new Error("视频暂不可用");
                const {
                    frames: [frame],
                } = await captureVideoFrames(blob, [position], 768);
                const url = await blobToDataUrl(frame.blob);
                if (!canceled) onChange({ url, time: frame.timeMs });
            } catch (e) {
                if (!canceled) setError(e instanceof Error ? e.message : "取帧失败");
            }
        }, 200);
        return () => {
            canceled = true;
            window.clearTimeout(timer);
        };
    }, [position, segment.videoResourceId, retry, onChange]);
    return (
        <div className="min-w-0">
            <strong>{shotLabel(item)}</strong>
            {segment.videoStatus === "stale" && <p role="status">这是已过期的段视频，画面和切点可能与当前分镜不符。</p>}
            <div className="continuity-frame">
                {still ? (
                    <img alt={shotLabel(item)} src={still.url} />
                ) : error ? (
                    <div>
                        {error}
                        <Button size="small" onClick={() => setRetry((r) => r + 1)}>
                            重试
                        </Button>
                    </div>
                ) : (
                    "正在提取画面…"
                )}
            </div>
            <label>
                第 {segment.index + 1} 段 · {((still?.time ?? position) / 1000).toFixed(2)} 秒
                <input
                    className="w-full"
                    disabled={disabled}
                    type="range"
                    step={40}
                    min={0}
                    max={max}
                    value={position}
                    onChange={(e) => {
                        onChange();
                        setPosition(e.currentTarget.valueAsNumber);
                    }}
                />
            </label>
        </div>
    );
}

export function ContinuityFrames({ projectId, first, second }: { projectId: string; first: ContinuityShot; second: ContinuityShot }) {
    const [a, changeA] = useState<Still>();
    const [b, changeB] = useState<Still>();
    const config = useEffectiveConfig();
    const [choice, setChoice] = useState("");
    const model = choice || resolveCompatibleModel(config, config.textModel, requirements);
    const modelIssue = model ? modelCompatibilityError(config, model, requirements) : "请选择支持两张图片的文本模型";
    const [answer, setAnswer] = useState<{ a: Still; b: Still; result: string }>();
    const active = useRef<AbortController | null>(null);
    const [pending, setPending] = useState(false);
    const { modal, message } = App.useApp();
    useEffect(() => () => active.current?.abort(), []);
    function compare() {
        if (!a || !b || active.current || !model || modelIssue) return;
        modal.confirm({
            title: "将这两帧发给所选模型？",
            content: "只发送预览中的两张图片和连戏检查指令。会创建一次模型任务，可能产生费用。结果仅供人工复核。",
            okText: "确认分析",
            cancelText: "取消",
            onOk: async () => {
                if (active.current) return;
                const controller = new AbortController();
                active.current = controller;
                setPending(true);
                setAnswer(undefined);
                try {
                    const result = await runBackendGenerationTask({
                        projectId,
                        mode: "text",
                        config: { ...config, model, textModel: model, taskWorkflowProvider: "model" },
                        prompt,
                        signal: controller.signal,
                        metadata: { source: "drama-continuity", episodeId: first.shot.episodeId, shotId: first.shot.id, secondEpisodeId: second.shot.episodeId, secondShotId: second.shot.id },
                        referenceImages: [a, b].map(({ url }, i) => ({ id: "frame-" + i, name: "画面" + (i + 1) + ".png", type: "image/png", dataUrl: url })),
                    });
                    if (!result.text?.trim()) throw new Error("模型没有返回核对意见");
                    setAnswer({ a, b, result: result.text });
                } catch (e) {
                    if (!controller.signal.aborted) void message.error(e instanceof Error ? e.message : "画面对照失败");
                } finally {
                    active.current = null;
                    setPending(false);
                }
            },
        });
    }
    const repeated = first.segment?.videoResourceId === second.segment?.videoResourceId && a && b && a.time === b.time;
    return (
        <>
            <p>按分镜时长估算切点。拖动下方滑杆可在段内重新选帧，预览不调用模型。</p>
            <div className="continuity-pair">
                <FramePicker index={0} item={first} still={a} onChange={changeA} disabled={pending} />
                <FramePicker index={1} item={second} still={b} onChange={changeB} disabled={pending} />
            </div>
            {repeated && <p>两张预览为同一帧，请调整时间。</p>}
            <ModelPicker config={config} capability="text" value={model} onChange={setChoice} requirements={requirements} disabled={pending} fullWidth showSelectedPrice />
            {modelIssue && <p>{modelIssue}</p>}
            <Button type="primary" loading={pending} onClick={compare} disabled={!a || !b || !model || Boolean(modelIssue || repeated)}>
                AI 对照两帧 · 可能收费
            </Button>
            {answer && a === answer.a && b === answer.b && (
                <p className="whitespace-pre-wrap" role="status">
                    {answer.result}
                </p>
            )}
        </>
    );
}
