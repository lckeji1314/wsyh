import { Button } from "antd";
import { Crosshair } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useResourceMediaRefresh } from "@/hooks/use-resource-access-revision";
import type { DramaEpisodeDetail, DramaTake } from "@/services/api/drama";
import type { DramaQualityReport } from "@/services/api/drama-quality";
import { useResourceMediaUrl } from "../drama-shared";
import { IssueFrameComparison } from "./continuity-frames";
import { DramaTakeList } from "./take-list";

type Cue = { ms: number };
const seconds = (ms: number) => `${(ms / 1000).toFixed(3)} 秒`;

function EvidenceVideo({ id, label, cue }: { id: string; label: string; cue?: Cue }) {
    const media = useRef<HTMLVideoElement>(null);
    const url = useResourceMediaUrl(id, "playback");
    useResourceMediaRefresh(() => media.current, id);
    const [failedURL, setFailedURL] = useState<string>();
    useEffect(() => {
        const player = media.current;
        if (!player || !cue || !Number.isFinite(cue.ms)) return;
        const seek = () => {
            player.pause();
            player.currentTime = Math.max(0, Math.min(cue.ms / 1000, player.duration - 0.001));
        };
        if (player.readyState >= 1 && Number.isFinite(player.duration)) seek();
        else player.addEventListener("loadedmetadata", seek, { once: true });
        return () => player.removeEventListener("loadedmetadata", seek);
    }, [cue, url]);
    return (
        <figure className="drama-quality-viewer">
            <figcaption>{label}</figcaption>
            {url ? <video aria-label={label} ref={media} controls preload="metadata" playsInline src={url} onError={() => setFailedURL(url)} onLoadedData={() => setFailedURL(undefined)} /> : <span role="status">正在读取视频…</span>}
            {failedURL === url && (
                <p role="alert">
                    视频加载失败。
                    <Button size="small" onClick={() => media.current?.load()}>
                        重试
                    </Button>
                </p>
            )}
        </figure>
    );
}

export function QualityReviewVideo({ projectId, detail, report }: { projectId: string; detail: DramaEpisodeDetail; report: DramaQualityReport }) {
    const [preview, setPreview] = useState<DramaTake>();
    const [cue, seek] = useState<Cue>();
    const players = useRef<HTMLDivElement>(null);
    function focusEvidence(ms: number) {
        seek({ ms });
        players.current?.scrollIntoView({ block: "nearest" });
    }
    const issues = report.issues ?? [];
    return (
        <>
            <div ref={players} className="drama-quality-videos">
                <EvidenceVideo id={report.resourceId} label="当前视频" cue={cue} />
                {preview && <EvidenceVideo key={preview.id} id={preview.resourceId} label={`对照版本 V${preview.version}`} cue={cue} />}
            </div>
            {preview && (
                <div className="drama-quality-line">
                    <span>点击证据帧可同时定位两个版本。审片意见只写入当前视频。</span>
                    <Button size="small" onClick={() => setPreview(undefined)}>
                        退出对照
                    </Button>
                </div>
            )}
            {issues.map((issue, index) => (
                <section className="drama-quality-issue" key={`${issue.code}-${index}`}>
                    <div className="drama-quality-line">
                        <strong data-severity={issue.severity}>{issue.message}</strong>
                        <Button size="small" icon={<Crosshair size={14} />} onClick={() => focusEvidence(issue.startMs)}>
                            {seconds(issue.startMs)}
                            {issue.endMs > issue.startMs && ` – ${seconds(issue.endMs)}`}
                        </Button>
                    </div>
                    {issue.suggestion && <p>{issue.suggestion}</p>}
                    {!!issue.evidenceMs?.length && (
                        <div className="drama-quality-line">
                            <span>证据帧</span>
                            {issue.evidenceMs.map((ms, i) => (
                                <Button key={i} size="small" onClick={() => focusEvidence(ms)}>
                                    {seconds(ms)}
                                </Button>
                            ))}
                            <IssueFrameComparison projectId={projectId} detail={detail} report={report} issue={issue} />
                        </div>
                    )}
                </section>
            ))}
            {!issues.length && report.status !== "passed" && <p role="status">本版没有可定位的证据，请人工播放核对。</p>}
            <DramaTakeList projectId={projectId} ownerId={report.segmentId} kind="video" previewTakeId={preview?.id} onPreview={(take) => setPreview(take.resourceId === report.resourceId || take.id === preview?.id ? undefined : take)} />
        </>
    );
}
