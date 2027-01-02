import { useMemo, useState } from "react";
import { ImageEvidenceSlot } from "@/components/remake/analysis-controls";
import { isFramesOnlyVideoAnalysis } from "@/lib/remake/analyze";
import type { RemakeDraft, RemakeSource } from "@/lib/remake/types";
import { SourceAnalysisPanel } from "@/pages/remake/analysis-panel";
import "@/pages/remake/remake.css";

type Props = { kind: "image" | "video"; resourceId: string; onLock: (value: boolean) => void; onResult: (draft: RemakeDraft) => void; verifySource: () => Promise<void> };

export default function SourceAnalysis({ kind, resourceId, onLock, onResult, verifySource }: Props) {
    const [error, setError] = useState("");
    const initial = useMemo<RemakeSource>(() => ({ kind, resourceId, name: kind === "video" ? "当前视频" : "当前图片" }), [resourceId, kind]);
    function accept(draft: RemakeDraft) {
        if (draft.source.resourceId !== resourceId || draft.source.kind !== kind || draft.plan.kind !== kind || (kind === "video" && (draft.evidence?.resourceId !== resourceId || !draft.evidence.shots.length))) {
            setError("分析来源已变化或缺少原片依据，请重新选择原作品。");
            return;
        }
        if (kind === "video" && isFramesOnlyVideoAnalysis(draft.options)) {
            setError("镜头和关键帧已保留。请先完成视频分析，再创建复刻草稿。");
            return;
        }
        setError("");
        onResult(draft);
    }
    return (
        <div className="rm-workspace">
            {error && <p role="alert">{error}</p>}
            <ImageEvidenceSlot.Provider value={() => null}>
                <SourceAnalysisPanel initial={initial} active onLock={onLock} onResult={accept} verifySource={verifySource} />
            </ImageEvidenceSlot.Provider>
        </div>
    );
}
