import { useEffect, useRef, useState } from "react";
import { App, Button, Dropdown, type MenuProps } from "antd";
import { Archive, ChevronDown, ClipboardList, Copy, Download, FileJson, FileText, Sheet, X } from "lucide-react";
import { saveAs } from "file-saver";
import { useCopyText } from "@/hooks/use-copy-text";
import { formatVideoFrameTime } from "@/lib/canvas/canvas-video-frame";
import { copyShotPrompts, editionNames, exportPlan, exportReverseVideo, exportText, frameEntries, type RemakeEdition } from "@/lib/remake/export";
import type { RemakeDraft } from "@/lib/remake/types";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { packageFiles } from "@/lib/remake/results";
import { getResourceBlob, resourceStorageKey } from "@/services/api/resources";

type Media = NonNullable<RemakeDraft["evidence"]>;

async function frameArchive(media: Media, signal: AbortSignal, progress: (status: string) => void) {
    const frames = frameEntries(media);
    if (!frames.length) throw new Error("没有可下载的原片关键帧");
    return packageFiles(async (add) => {
        // 小批读取以复用资源服务的批量授权。任一帧缺失就停止，避免下载看似完整的残缺压缩包。
        for (let i = 0; i < frames.length; i += 4) {
            signal.throwIfAborted();
            progress(i + "/" + frames.length);
            const group = await Promise.all(
                frames.slice(i, i + 4).map(async ({ index, resourceId, timeMs, label }, offset) => {
                    if (!Number.isSafeInteger(index) || index < 1 || !Number.isSafeInteger(timeMs) || timeMs < 0 || !resourceId) throw new Error("关键帧记录不完整，请重新提取");
                    const time = formatVideoFrameTime(timeMs);
                    const failure = "原片第 " + index + " 镜 " + time + " 的关键帧读取失败，请检查素材或重新提取";
                    const data = await getResourceBlob(resourceStorageKey(resourceId), "download").catch(() => {
                        signal.throwIfAborted();
                        throw new Error(failure);
                    });
                    signal.throwIfAborted();
                    if (!data || !data.size || !data.type.startsWith("image/")) throw new Error(failure);
                    const ext = data.type === "image/png" ? "png" : data.type === "image/webp" ? "webp" : "jpg";
                    const name = [String(i + offset + 1).padStart(4, "0"), time.replace(":", "-"), "镜头" + index, label].join("_");
                    return { name: name + "." + ext, data };
                }),
            );
            for (const file of group) await add(file.name, file.data);
        }
        signal.throwIfAborted();
        progress("打包中");
    }, signal);
}

export function ExportMenu({ draft }: { draft: RemakeDraft }) {
    const { message } = App.useApp();
    const copy = useCopyText();
    const [progress, setProgress] = useState("");
    const pending = useRef<AbortController | null>(null);
    const evidence = draft.evidence?.resourceId === draft.source.resourceId ? draft.evidence : undefined;
    const sourceEdition = draft.source.resourceId || draft.source.text || evidence ? "original" : "template";
    useEffect(() => () => pending.current?.abort(), [evidence]);

    function save(file: Blob, suffix: string) {
        const label = exportText(draft.source.kind === "text" ? "文案" : draft.source.name)
            .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
            .slice(0, 64);
        saveAs(file, (label || "复刻") + "-" + suffix);
    }

    function cancelDownload() {
        pending.current?.abort();
        pending.current = null;
        setProgress("");
    }

    async function downloadFrames(media: Media) {
        if (pending.current) return;
        const controller = (pending.current = new AbortController());
        setProgress("准备中");
        try {
            const session = captureUserSession();
            const signal = AbortSignal.any([controller.signal, session.signal]);
            const zip = await frameArchive(media, signal, (status) => {
                assertCurrentUserSession(session);
                if (session.scope !== getActiveUserScope()) throw new Error("工作区已切换，请重新下载");
                setProgress(status);
            });
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            if (session.scope === getActiveUserScope()) save(zip, "原片关键帧.zip");
        } catch (error) {
            if (!controller.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) message.error(error instanceof Error ? error.message : "关键帧打包失败，请重试");
        } finally {
            if (pending.current === controller) {
                pending.current = null;
                setProgress("");
            }
        }
    }

    function options(edition: RemakeEdition): NonNullable<MenuProps["items"]> {
        const plan = edition === "plan" ? draft.plan : draft.original;
        const label = editionNames[edition];
        const whole = exportText(plan.prompt);
        const each = { image: "逐图", text: "分段", video: "逐镜" }[plan.kind];
        const formats = [
            { format: "md", title: "Markdown 文档", Icon: FileText },
            { format: "csv", title: "CSV 表格", Icon: Sheet },
            { format: "json", title: "完整 JSON", Icon: FileJson },
        ] as const;
        return [
            { key: edition + "-global", label: "复制全局提示词", icon: <Copy className="size-4" />, disabled: !whole, onClick: () => void copy(whole, label + "的全局提示词已复制") },
            {
                key: edition + "-shots",
                label: "复制" + each + "提示词",
                icon: <ClipboardList className="size-4" />,
                disabled: !plan.shots.some((shot) => shot.prompt?.trim() || shot.firstPrompt?.trim() || shot.lastPrompt?.trim()),
                onClick: () => void copy(copyShotPrompts(plan, edition), label + "的" + each + "提示词已复制"),
            },
            { type: "divider" },
            ...formats.map(({ format, title, Icon }) => ({ key: edition + "-" + format, label: title, icon: <Icon className="size-4" />, onClick: () => save(exportPlan(plan, edition, format, evidence), label + "." + format) })),
            ...(edition === "original" && plan.kind === "video" && evidence && plan.shots.some((shot) => shot.prompt || shot.facts)
                ? [{ key: "reverse", label: "视频反推 Skill JSON", icon: <FileJson className="size-4" />, onClick: () => save(exportReverseVideo(plan), "视频反推.json") }]
                : []),
        ];
    }

    if (progress)
        return (
            <Button icon={<X className="size-4" />} onClick={cancelDownload} aria-label="取消关键帧下载">
                取消 · {progress}
            </Button>
        );

    const items: MenuProps["items"] = [
        { key: "plan", label: editionNames.plan, children: options("plan") },
        { key: sourceEdition, label: editionNames[sourceEdition], children: options(sourceEdition) },
    ];
    if (evidence?.shots.length) {
        items.push({ type: "divider" }, { key: "frames", label: "原片关键帧 ZIP", icon: <Archive className="size-4" />, onClick: () => void downloadFrames(evidence) });
    }
    return (
        <Dropdown placement="bottomRight" trigger={["click"]} menu={{ items, triggerSubMenuAction: "click" }}>
            <Button icon={<Download className="size-4" />}>
                导出 <ChevronDown className="size-3.5" />
            </Button>
        </Dropdown>
    );
}
