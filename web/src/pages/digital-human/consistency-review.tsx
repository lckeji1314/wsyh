import { useEffect, useRef, useState } from "react";
import { Button, Input } from "antd";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { formatVideoFrameTime } from "@/lib/canvas/canvas-video-frame";
import { getActiveUserScope, subscribeUserSessionInvalidation } from "@/lib/user-scope";
import { resourceFileUrl, resourceStorageKey, resolveResourceVariantUrl } from "@/services/api/resources";
import { startBrowserDownload } from "@/services/browser-download";
import { reviewCategories as categories, type Assessment, type ShotReview } from "./revision";

type ReviewProps = {
    imageId?: string;
    videoId: string;
    saved?: ShotReview;
    disabled: boolean;
    canRetake: boolean;
    onSave: (review: ShotReview | undefined) => Promise<number | undefined>;
    onRetake: (version: number, review: ShotReview) => void;
    version: number;
};
const options = [
    { value: "pending", label: "待看" },
    { value: "ok", label: "通过" },
    { value: "redo", label: "返修" },
];
export function ConsistencyReview(props: ReviewProps) {
    return <ReviewPanel key={JSON.stringify([getActiveUserScope(), props.imageId, props.videoId])} {...props} />;
}

function ReviewPanel({ imageId, videoId, saved, disabled, canRetake, version, onSave, onRetake }: ReviewProps) {
    const [open, setOpen] = useState(false);
    const [duration, setDuration] = useState(0);
    const [seeking, setSeeking] = useState(false);
    const [imageReady, setImageReady] = useState(false);
    const [error, setError] = useState("");
    const [draft, setDraft] = useState<{ version: number; notes: string; ratings: Record<string, Assessment> }>();
    const notes = draft?.notes ?? saved?.notes ?? "";
    const ratings = draft?.ratings ?? saved?.ratings ?? {};
    const stale = !!draft && draft.version !== version;
    const video = useRef<HTMLVideoElement>(null);
    const ready = !disabled && !stale && !error && (!imageId || imageReady) && duration > 0;
    const count = Object.keys(ratings).length;
    const rework = categories.filter((name) => ratings[name]?.result === "redo");
    const changed = notes !== (saved?.notes ?? "") || categories.some((name) => ratings[name]?.result !== saved?.ratings[name]?.result || ratings[name]?.timeMs !== saved?.ratings[name]?.timeMs);

    async function commit(retake: boolean) {
        if (disabled || stale || (retake && (!canRetake || !rework.length))) return;
        const review = count || notes.trim() ? { imageResourceId: imageId, videoResourceId: videoId, ratings, notes: notes.trim() } : undefined;
        const nextVersion = changed ? await onSave(review) : version;
        if (!nextVersion) return;
        setDraft(undefined);
        setOpen(false);
        if (retake && review) onRetake(nextVersion, review);
    }

    useEffect(() => {
        const unsubscribe = subscribeUserSessionInvalidation(() => {
            setOpen(false);
            setDraft(undefined);
        });
        return () => {
            unsubscribe();
        };
    }, []);

    function seek(timeMs: number) {
        const player = video.current;
        if (!player || !ready) return;
        player.pause();
        player.currentTime = Math.max(0, Math.min(timeMs / 1000, duration - 0.001));
    }

    function mark(category: string, result: string) {
        const player = video.current;
        if (!ready || !player || player.seeking || player.readyState < 2) return;
        player.pause();
        const next = { ...ratings };
        if (result === "pending") delete next[category];
        else if (result === "ok" || result === "redo") next[category] = { result, timeMs: Math.round(player.currentTime * 1000) };
        setDraft({ version, ratings: next, notes });
    }

    function downloadNotes() {
        const rows = categories.map((category) => {
            const item = ratings[category];
            return [category, options.find((o) => o.value === item?.result)?.label ?? "待看", item ? formatVideoFrameTime(item.timeMs) : ""].join("\t");
        });
        const report = ["数字人镜头人工复核", "造型素材 " + (imageId || "未使用"), "视频素材 " + videoId, ...rows, notes].join("\n");
        const url = URL.createObjectURL(new Blob([report], { type: "text/plain;charset=utf-8" }));
        try {
            startBrowserDownload(url, "镜头复核-" + videoId + ".txt");
        } finally {
            window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        }
    }

    if (!videoId) return null;
    return (
        <>
            <Button
                size="small"
                disabled={disabled}
                onClick={() => {
                    setDuration(0);
                    setSeeking(false);
                    setImageReady(false);
                    setError("");
                    setOpen(true);
                }}
            >
                {rework.length ? `复核 · ${rework.length} 项返修` : count ? `复核 ${count}/${categories.length}` : "一致性复核"}
                {changed && " · 未保存"}
            </Button>
            {canRetake && !!rework.length && !changed && !stale && (
                <Button size="small" disabled={disabled} onClick={() => void commit(true)}>
                    按复核返工
                </Button>
            )}
            {open && (
                <AppModal open centered title="镜头一致性复核" onCancel={() => !disabled && setOpen(false)} footer={null} width="min(760px, 96vw)">
                    <div className="grid max-h-[74dvh] min-w-0 gap-3 overflow-y-auto px-1 pb-1">
                        <div className={imageId ? "grid grid-cols-2 gap-2" : "grid gap-2"}>
                            {imageId && (
                                <figure className="m-0 grid min-w-0 gap-1">
                                    <figcaption className="text-muted-foreground text-xs">制作时的造型</figcaption>
                                    <img
                                        className="bg-surface-tertiary h-[clamp(140px,30dvh,340px)] w-full rounded-lg object-contain"
                                        src={resourceFileUrl(imageId)}
                                        alt="制作时的参考造型"
                                        onLoad={() => setImageReady(true)}
                                        onError={() => setError("造型图读取失败，请检查素材权限。")}
                                    />
                                </figure>
                            )}
                            <figure className="m-0 grid min-w-0 gap-1">
                                <figcaption className="text-muted-foreground text-xs">生成镜头</figcaption>
                                <video
                                    className="bg-surface-tertiary h-[clamp(140px,30dvh,340px)] w-full rounded-lg object-contain"
                                    ref={video}
                                    src={resolveResourceVariantUrl(resourceStorageKey(videoId), "playback")}
                                    controls
                                    playsInline
                                    preload="auto"
                                    onSeeking={() => setSeeking(true)}
                                    onSeeked={() => setSeeking(false)}
                                    onLoadedData={(e) => {
                                        const seconds = e.currentTarget.duration;
                                        if (Number.isFinite(seconds) && seconds > 0) setDuration(seconds);
                                        else setError("无法读取镜头时长，请检查视频。");
                                    }}
                                    onError={() => setError("镜头读取失败，请检查素材权限和播放格式。")}
                                />
                            </figure>
                        </div>
                        {error && <div role="alert">{error}</div>}
                        <div className="flex flex-wrap items-center gap-2">
                            <Button size="small" disabled={!ready} onClick={() => seek(0)}>
                                开场
                            </Button>
                            <Button size="small" disabled={!ready} onClick={() => seek(duration * 500)}>
                                中段
                            </Button>
                            <Button size="small" disabled={!ready} onClick={() => seek(duration * 1000)}>
                                片尾
                            </Button>
                            <span className="text-muted-foreground text-xs">标记时暂停视频，点击时间可回看。</span>
                        </div>
                        <div>
                            {categories.map((category) => (
                                <div key={category} className="flex flex-wrap items-center justify-between gap-1 border-b border-[var(--user-border)] py-1.5">
                                    <span className="text-sm">{category}</span>
                                    {ratings[category] && (
                                        <Button className="tabular-nums" size="small" type="text" disabled={!ready} onClick={() => seek(ratings[category].timeMs)}>
                                            {formatVideoFrameTime(ratings[category].timeMs)}
                                        </Button>
                                    )}
                                    <SegmentedControl ariaLabel={category} size="sm" options={options} value={ratings[category]?.result || "pending"} disabled={!ready || seeking} onChange={(v) => mark(category, v)} />
                                </div>
                            ))}
                        </div>
                        <Input.TextArea
                            aria-label="复核备注"
                            placeholder="记录需修改的造型、动作或节奏"
                            value={notes}
                            maxLength={1000}
                            disabled={disabled || stale}
                            onChange={(e) => setDraft({ version, ratings, notes: e.target.value })}
                            autoSize={{ minRows: 2, maxRows: 5 }}
                        />
                        {stale && (
                            <div role="alert" className="flex flex-wrap items-center gap-2">
                                作品已更新。可先导出当前复核，再载入最新记录。
                                <Button size="small" disabled={disabled} onClick={() => setDraft(undefined)}>
                                    放弃草稿并载入
                                </Button>
                            </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-muted-foreground text-xs" role="status">
                                {changed ? "尚未保存" : saved ? "复核已保存" : "人工审片"} · 备注仅保存到作品。返工前可修改要求、确认费用。
                            </span>
                            <Button size="small" disabled={disabled || (!count && !notes.trim())} onClick={downloadNotes}>
                                导出复核记录
                            </Button>
                            <Button type={rework.length && canRetake ? "default" : "primary"} disabled={disabled || stale || !changed} onClick={() => void commit(false)}>
                                {saved && !count && !notes.trim() ? "清除复核" : "保存复核"}
                            </Button>
                            {!!rework.length && canRetake && (
                                <Button type="primary" disabled={disabled || !ready} onClick={() => void commit(true)}>
                                    {changed ? "保存并去返工" : "去返工"}
                                </Button>
                            )}
                        </div>
                    </div>
                </AppModal>
            )}
        </>
    );
}
