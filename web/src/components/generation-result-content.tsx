import { App, Button } from "antd";
import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { resolveMediaUrl } from "@/services/file-storage";
import { downloadBrowserMedia } from "@/services/browser-download";

type ResultFile = { storageKey?: string; dataUrl?: string; url?: string; name?: string; fileName?: string; mimeType?: string; durationMs?: number };
type ResultContent = {
    output?: string;
    text?: string;
    data?: unknown;
    audio?: ResultFile;
    audios?: ResultFile[];
    files?: ResultFile[];
    models?: ResultFile[];
};

/** 首页与任务详情共用已完成结果的播放、正文及文件下载。 */
export function GenerationResultContent({ result, className = "" }: { result: ResultContent; className?: string }) {
    const audios = result.audios?.length ? result.audios : result.audio ? [result.audio] : [];
    const data = result.data === undefined || result.data === null ? "" : typeof result.data === "string" ? result.data : JSON.stringify(result.data, null, 2);
    return (
        <div className={`space-y-3 ${className}`}>
            {audios.map((audio, index) => (
                <ResultFileContent key={audio.storageKey || audio.dataUrl || index} file={audio} label={audio.name || `音轨 ${index + 1}`} audio />
            ))}
            {result.text ? <p className="whitespace-pre-wrap break-words">{result.text}</p> : null}
            {data && data !== result.text ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm">{data}</pre> : null}
            {result.files?.map((file, index) => (
                <ResultFileContent key={file.storageKey || file.url || index} file={file} label={file.name || `文件 ${index + 1}`} />
            ))}
            {result.models?.map((file, index) => (
                <ResultFileContent key={file.storageKey || file.url || index} file={file} label={file.fileName || `3D 模型 ${index + 1}`} />
            ))}
        </div>
    );
}

function ResultFileContent({ file, label, audio = false }: { file: ResultFile; label: string; audio?: boolean }) {
    const { message } = App.useApp();
    const fallback = file.url || file.dataUrl || "";
    const [source, setSource] = useState("");
    const [error, setError] = useState("");
    const [downloading, setDownloading] = useState(false);
    useEffect(() => {
        if (!audio) return;
        let active = true;
        setSource("");
        setError("");
        void resolveMediaUrl(file.storageKey, fallback)
            .then((url) => {
                if (active) setSource(url || "");
            })
            .catch((cause) => {
                if (active) setError(cause instanceof Error ? cause.message : "音频读取失败");
            });
        return () => {
            active = false;
        };
    }, [audio, file.storageKey, fallback]);
    return (
        <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 break-words text-sm">{label}</span>
                <Button
                    size="small"
                    icon={<Download className="size-3.5" />}
                    loading={downloading}
                    onClick={async () => {
                        setDownloading(true);
                        try {
                            await downloadBrowserMedia({ fileName: file.fileName || file.name || label, storageKey: file.storageKey, url: fallback });
                        } catch (cause) {
                            message.error(cause instanceof Error ? cause.message : "下载失败，请重试");
                        } finally {
                            setDownloading(false);
                        }
                    }}
                >
                    下载
                </Button>
            </div>
            {audio && source ? <audio className="w-full" src={source} controls preload="metadata" aria-label={label} onError={() => setError("音频暂时无法播放，可下载原文件")} /> : null}
            {error ? (
                <p role="alert" className="text-sm text-destructive">
                    {error}
                </p>
            ) : null}
        </div>
    );
}
