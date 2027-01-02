import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { analysisSummary, shotObservation } from "@/lib/remake/media-evidence";
import { captureUserSession, getActiveUserScope, isUserSessionInvalidated } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import type { RemakeMediaAnalysis } from "@/services/api/remake-media";
import { getResource, resourceIdFromStorageKey } from "@/services/api/resources";
import { RemakeEvidencePanel, type RemakeEvidencePanelProps } from "./RemakeEvidencePanel";

export function AnalysisOutcome({ media }: { media: RemakeMediaAnalysis }) {
    const extra = media.enhancement;
    const professional = extra?.actualMode === "professional";
    const observations = new Map(extra?.shots?.map((item) => [item.index, item]));
    return (
        <div className="min-w-0 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
            <div role="status">{analysisSummary(media)}</div>
            {professional && (
                <details>
                    <summary className="cursor-pointer">查看原片测量与待复核项</summary>
                    <p>未列出的项目没有可靠测量。候选区域不能确认人物或商品身份。</p>
                    <ol className="thin-scrollbar max-h-48 overflow-y-auto" data-canvas-wheel-scroll>
                        {media.shots.map((shot) => {
                            const item = observations.get(shot.index);
                            const bound = item && item.startMs === shot.startMs && item.endMs === shot.endMs ? item : undefined;
                            const measured = bound && shotObservation(bound, { motion: true, action: true, rhythm: true, sound: media.hasAudio });
                            return (
                                <li key={shot.index}>
                                    镜头 {shot.index} · {shot.startMs / 1000}–{shot.endMs / 1000} 秒 · {bound?.reselected && "已重选关键帧 · "}
                                    {measured || "无可用测量"}
                                    {!!bound?.reviewReasons?.length && <span> · 待复核 · {bound.reviewReasons.join("、")}</span>}
                                </li>
                            );
                        })}
                    </ol>
                </details>
            )}
        </div>
    );
}

// 独立复刻可将同一处已校验的图片入口换成编辑工具。嵌入式分析不再嵌套第二个编辑入口。
export const ImageEvidenceSlot = createContext<((props: RemakeEvidencePanelProps) => ReactNode) | undefined>(undefined);

// 地址栏和本机历史记录本身不能证明资源归属。只给当前账号已经就绪的原图或本次拆镜的帧开放复核。
export function SourceEvidence(props: RemakeEvidencePanelProps) {
    const { resourceId, kind, media } = props;
    const renderImage = useContext(ImageEvidenceSlot);
    const scope = getActiveUserScope();
    const eligible = !workspaceTeamId && !!scope && scope !== "guest" && resourceIdFromStorageKey(resourceId) === resourceId && !!resourceId && (kind === "image" || media?.resourceId === resourceId);
    const [verified, setVerified] = useState("");
    const key = JSON.stringify([scope, resourceId, kind]);
    useEffect(() => {
        if (!eligible || isUserSessionInvalidated()) return;
        let current = true;
        const session = captureUserSession();
        void getResource(resourceId)
            .then((item) => {
                if (current && !session.signal.aborted && item.id === resourceId && item.userId === session.userId && item.kind === kind && item.status === "ready") setVerified(key);
            })
            .catch(() => {
                if (current) setVerified("");
            });
        return () => {
            current = false;
        };
    }, [eligible, resourceId, kind, key]);
    if (!eligible || verified !== key || isUserSessionInvalidated()) return props.onSaved ? <small role="status">需使用当前账号已保存的原图。请等待素材验证完成，若仍不可用，请重新保存后再试。</small> : null;
    if (kind === "image" && renderImage) return renderImage(props);
    return <RemakeEvidencePanel key={JSON.stringify([key, media?.enhancement?.version, media?.enhancement?.requestedMode])} {...props} />;
}
