import { useLayoutEffect, useRef, useState } from "react";
import { Checkbox } from "antd";
import { VideoSeriesEntry } from "@/components/video-series";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { getResource, uploadResourceFile } from "@/services/api/resources";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { MediaInput } from "./media";
import { NarrationEditor } from "./narration-editor";
import { digitalHumanSeriesSeed, type PerformanceData } from "./production";

export type LocalMovie = {
    blob: Blob;
    durationMs: number;
    session: UserSessionSnapshot;
    fileName: string;
    uploadKey: string;
};

// 只在用户点击续拍时上传本机导出，单段结果直接引用已归属当前用户的资源。
export function ContinueVideo({ data, source, disabled }: { data: PerformanceData; source: string | LocalMovie; disabled: boolean }) {
    const config = useEffectiveConfig();
    const [audioId, setAudioId] = useState("");
    const [consent, setConsent] = useState(false);
    const [preparing, setPreparing] = useState(false);
    const pending = useRef<AbortController | null>(null);
    const uploaded = useRef<{ source: LocalMovie; resourceId: string } | null>(null);
    useLayoutEffect(() => {
        setAudioId("");
        setConsent(false);
        setPreparing(false);
        return () => {
            pending.current?.abort();
            pending.current = null;
        };
    }, [source]);
    const driven = data.format === "drive";
    const repeat = !!audioId && (audioId === data.audioResourceId || data.segments.some((row) => row.audioResourceId === audioId));
    const continuation: PerformanceData = {
        ...data,
        segments: [{ state: "ready", text: "" }],
        audioResourceId: driven ? audioId : undefined,
        audioConsent: driven ? consent : undefined,
    };
    async function withBase<T>(run: (signal: AbortSignal, getBase: () => Promise<string>) => Promise<T>) {
        if (disabled || pending.current) throw new Error("请等待当前操作完成");
        if (driven) {
            if (!audioId || !consent) throw new Error("请先选择续拍配音并确认使用授权");
            if (repeat) throw new Error("请为续拍选择新的配音，避免重复原声");
        }
        const session = captureUserSession();
        if (typeof source !== "string") assertCurrentUserSession(source.session);
        const controller = new AbortController();
        pending.current = controller;
        const signal = AbortSignal.any([controller.signal, session.signal]);
        setPreparing(true);
        async function getBase() {
            signal.throwIfAborted();
            const cached = typeof source === "string" ? source : uploaded.current?.source === source ? uploaded.current.resourceId : undefined;
            if (cached) {
                const movie = await getResource(cached);
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                if (movie.id !== cached || movie.kind !== "video" || movie.status !== "ready") throw new Error("续拍原片不可用，请重新选择或导出");
                return cached;
            }
            if (typeof source === "string") throw new Error("未找到要续拍的视频");
            const movie = await uploadResourceFile(source.blob, "video", { fileName: source.fileName, durationMs: source.durationMs, idempotencyKey: source.uploadKey, expectedUserId: session.scope, signal });
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if (!movie.id || movie.kind !== "video" || movie.status !== "ready") throw new Error("导出的原片尚未上传完成，请稍后重试");
            uploaded.current = { source, resourceId: movie.id };
            return movie.id;
        }
        try {
            // 保留角色、动作参考和拍摄要求，旧片的文本和配音都不进入新片段。
            return await run(signal, getBase);
        } finally {
            if (pending.current === controller) {
                pending.current = null;
                setPreparing(false);
            }
        }
    }
    const entry = <VideoSeriesEntry source="digital-human" label={driven ? "普通续拍" : "继续续拍"} disabled={disabled || preparing} buildSeed={() => withBase((signal, getBase) => digitalHumanSeriesSeed(config, continuation, signal, getBase))} />;
    if (!driven) return entry;
    return (
        <div className="dh-continue dh-narration-continue">
            {entry}
            <details className="dh-continue-audio">
                <summary>配置续拍新配音</summary>
                <div className="dh-stack">
                    <MediaInput
                        label="新配音"
                        kind="audio"
                        disabled={disabled || preparing}
                        value={audioId}
                        onChange={(id) => {
                            setAudioId(id);
                            setConsent(false);
                        }}
                    />
                    <Checkbox disabled={!audioId || repeat || disabled || preparing} checked={consent} onChange={(e) => setConsent(e.target.checked)}>
                        已试听并确认有权使用新配音、肖像和动作，允许按所选方式提交给模型
                    </Checkbox>
                    {repeat ? (
                        <span className="dh-error" role="alert">
                            请更换配音，避免重复原声。
                        </span>
                    ) : audioId ? (
                        <NarrationEditor key={audioId} data={continuation} disabled={disabled} getBase={() => withBase((_signal, getBase) => getBase())} />
                    ) : null}
                </div>
            </details>
        </div>
    );
}
