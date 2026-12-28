import { formatVideoFrameTime as timestamp } from "@/lib/canvas/canvas-video-frame";
import type { RemakeMediaAnalysis, RemakeMediaFrame } from "@/services/api/remake-media";
import { hasSourceRange, targetDuration } from "./shot-edit";
import type { RemakePlan } from "./types";

export type RemakeEdition = "original" | "plan" | "template";
export const editionNames = { original: "原稿分析", plan: "创意改编", template: "模板原稿" };
const unit = { text: "段落", image: "画面", video: "镜头" };
const serial = (i: number) => String(i + 1).padStart(2, "0");
const interval = (start: number, end: number) => timestamp(start) + " – " + timestamp(end);

// 只读取可见的创作字段，排除账户、模型配置、媒体编号、临时地址以及数字人授权信息。
export function exportText(value?: string) {
    if (typeof value !== "string") return "";
    return value
        .trim()
        .replace(/(?:data:[\w.+/-]+;base64,|blob:|asset:\/\/|resource:|(?:https?:\/\/[^\s"'<>，。；]*?)?\/api\/(?:public\/)?resources\/)[^\s"'<>，。；]+/gi, "[素材]")
        .replace(/https?:\/\/[^\s"'<>，。；?]+\?[^\s"'<>，。；]+/gi, "[链接]")
        .replace(/(?:Bearer\s+|(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*)[^\s,，;；]+|\bsk-[a-zA-Z0-9_-]{16,}/gi, "[已隐藏]");
}

type Fields = Record<string, string>;
function fields(row: Record<string, string | undefined>): Fields {
    return Object.fromEntries(
        Object.entries(row)
            .map(([key, value]) => [key, exportText(value)])
            .filter(([, value]) => value),
    );
}

function storyboard(plan: RemakePlan, edition: RemakeEdition, evidence?: RemakeMediaAnalysis) {
    const video = plan.kind === "video";
    const adapted = edition !== "original";
    const media = video && !adapted ? evidence : undefined;
    const overview = fields({
        摘要: plan.summary,
        视觉基调: plan.style,
        连续性: plan.continuity,
        文案: plan.copy,
        吸引力分析: plan.hook,
        待核实: plan.uncertainty,
        提示词: plan.prompt,
        原片时长: media && timestamp(media.durationMs),
        音轨: media && (media.hasAudio ? "含音轨" : "无音轨"),
        关键帧说明: media && "关键帧时刻对应后台提取结果。实际提交的素材以每镜模型输入为准，未记录时不推断。",
        静音区间: media?.silences?.map((part) => interval(part.startMs, part.endMs)).join("、"),
    });
    // 新增镜头无原片区间。缺少目标时长时，不推算其后镜头的起止时间。
    let position: number | undefined = 0;
    const shots = plan.shots.map((shot, index) => {
        const duration = adapted ? targetDuration(shot) : shot.endMs - shot.startMs;
        const timed = video && Number.isSafeInteger(duration) && duration > 0;
        const source = media?.shots[index];
        const timing = fields({
            原片区间: video && hasSourceRange(shot) ? interval(shot.startMs, shot.endMs) : undefined,
            [edition === "template" ? "模板区间" : "改编区间"]: adapted && timed && position != null ? interval(position, position + duration) : undefined,
            关键帧时刻:
                source && source.startMs === shot.startMs && source.endMs === shot.endMs
                    ? [...new Set([source.first, source.middle, source.last, ...(source.samples ?? [])].map((frame) => frame.timeMs))]
                          .sort((a, b) => a - b)
                          .map(timestamp)
                          .join("、")
                    : undefined,
            时长毫秒: timed ? String(duration) : undefined,
        });
        position = timed && position != null ? position + duration : undefined;
        const prompts = fields({ 提示词: shot.prompt, 首帧提示词: shot.firstPrompt, 尾帧提示词: shot.lastPrompt });
        const details = fields({
            模型输入: adapted ? undefined : shot.analysisEvidence,
            [adapted ? "参考描述" : "素材观察"]: shot.facts,
            主体: shot.subject,
            场景: shot.scene,
            道具: shot.props,
            构图光影: shot.light,
            摄影机位: shot.motion,
            动作轨迹: shot.action,
            转场节奏: shot.rhythm,
            声音: shot.sound,
            文字: shot.copy,
            待核实: shot.uncertainty,
        });
        const name = unit[plan.kind] + " " + serial(index);
        return { name, timing, prompts, row: { 序号: name, ...timing, ...fields({ 标题: shot.title }), ...details, ...prompts } };
    });
    return { overview, shots };
}

export function copyShotPrompts(plan: RemakePlan, edition: RemakeEdition) {
    return storyboard(plan, edition)
        .shots.flatMap(({ name, timing, prompts }) => {
            const lines = Object.entries(prompts).map(([label, value]) => (label === "提示词" ? value : label + "\n" + value));
            const time = timing.模板区间 ?? timing.改编区间 ?? timing.原片区间;
            return lines.length ? [[name + (time ? " · " + time : ""), ...lines].join("\n")] : [];
        })
        .join("\n\n");
}

function csvCell(value = "") {
    // 保护表格软件中的可执行公式，同时保留引号、换行和逗号。
    const text = /^\s*[=+\-@]/.test(value) ? "'" + value : value;
    return '"' + text.replace(/"/g, '""') + '"';
}

function markdownFields(row: Fields) {
    return Object.entries(row)
        .map(([label, text]) => {
            const safe = text.replace(/[\\<>\[\]*_!]/g, "\\$&").replace(/\r\n?|\n/g, "  \n  ");
            return "- **" + label + "**　" + safe;
        })
        .join("\n");
}

export function exportPlan(plan: RemakePlan, edition: RemakeEdition, format: "md" | "csv" | "json", evidence?: RemakeMediaAnalysis) {
    const { overview, shots } = storyboard(plan, edition, evidence);
    const label = editionNames[edition];
    if (format === "json") {
        const output = { 稿件: label, 类型: plan.kind, 全局: overview, [unit[plan.kind]]: shots.map(({ row }) => row) };
        return new Blob([JSON.stringify(output, null, 2)], { type: "application/json;charset=utf-8" });
    }
    if (format === "csv") {
        const rows: Fields[] = [{ 序号: "全局", ...overview }, ...shots.map(({ row }) => row)];
        const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
        const lines = [["稿件", ...columns], ...rows.map((row) => [label, ...columns.map((key) => row[key])])];
        return new Blob(["\uFEFF", lines.map((line) => line.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
    }
    const parts = ["# " + label, markdownFields(overview), ...shots.map(({ row: { 序号, ...content } }) => "## " + 序号 + "\n\n" + markdownFields(content))];
    return new Blob([parts.join("\n\n")], { type: "text/markdown;charset=utf-8" });
}

// video-reverse-prompt 的固定三段结构只用于原始视频。时间戳和待核实事项保留在完整导出中。
export function exportReverseVideo(original: RemakePlan) {
    const tone = exportText(original.style) || "无";
    const output = {
        视频总览: { 视觉基调: tone },
        镜头拆解: original.shots.map((shot, i) => {
            const tracks = new Map<string, string>();
            for (const part of exportText(shot.sound).split(/；(?=(?:台词|旁白|环境音|拟音|背景音乐) · )/)) {
                const at = part.indexOf(" · ");
                if (at > 0) tracks.set(part.slice(0, at), part.slice(at + 3));
            }
            const camera = exportText(shot.motion) || "无";
            const action = exportText(shot.action) || "无";
            const visual = [...new Set([shot.scene, shot.subject, shot.props, shot.light, shot.facts].map(exportText).filter(Boolean))].join("；");
            return {
                序号: serial(i),
                结构化描述: [tone, visual, camera, action, exportText(shot.sound)].map((value) => "[" + (value || "无") + "]").join("+"),
                核心参数: {
                    摄影机位: camera,
                    动作轨迹: action,
                    台词: tracks.get("台词") || "无",
                    旁白: tracks.get("旁白") || "无",
                    音效设计: { 环境音: tracks.get("环境音") || "无", 拟音: tracks.get("拟音") || "无", BGM: tracks.get("背景音乐") || "无" },
                    转场方式: exportText(shot.rhythm) || "无",
                    单镜头Prompt: exportText(shot.prompt) || "无",
                },
            };
        }),
        全局Prompt: exportText(original.prompt) || "无",
    };
    return new Blob([JSON.stringify(output, null, 2)], { type: "application/json;charset=utf-8" });
}

// 短镜头的首、中、尾可能落在同一帧。重复取样只导出一张，保留全部角色。
export function frameEntries(media: RemakeMediaAnalysis) {
    return media.shots
        .flatMap((shot) => {
            const frames = new Map<string, RemakeMediaFrame & { labels: string[] }>();
            function add(frame: RemakeMediaFrame, label: string) {
                const key = frame.timeMs + "/" + frame.resourceId;
                const existing = frames.get(key);
                if (existing) existing.labels.push(label);
                else frames.set(key, { ...frame, labels: [label] });
            }
            add(shot.first, "首帧");
            add(shot.middle, "中帧");
            add(shot.last, "尾帧");
            shot.samples?.forEach((sample, i) => add(sample, "补帧" + serial(i)));
            return [...frames.values()].map(({ resourceId, timeMs, labels }) => ({ index: shot.index, timeMs, resourceId, label: labels.join("-") }));
        })
        .sort((a, b) => a.timeMs - b.timeMs || a.index - b.index);
}
