import { useId } from "react";
import { Radio, Space } from "antd";
import type { NovelLanguage, NovelStyleConfig } from "@/services/api/novel";

type NovelStylePickerProps = {
    value: NovelStyleConfig;
    onChange: (value: NovelStyleConfig) => void;
    language: NovelLanguage;
};

const LANGUAGE_STYLES = [
    { value: "modern", label: "现代白话", description: "流畅易读的现代语言" },
    { value: "literary", label: "文白结合", description: "优美典雅，带文言韵味" },
    { value: "poetic", label: "诗意抒情", description: "意境深远，富有诗意" },
] as const;

const PERSPECTIVES = [
    { value: "first", label: "第一人称", description: "我/我们视角，代入感强" },
    { value: "third_limited", label: "第三人称限知", description: "跟随主角视角，他/她" },
    { value: "third_omniscient", label: "第三人称全知", description: "上帝视角，洞悉全局" },
] as const;

const PACING_OPTIONS = [
    { value: "fast", label: "快节奏", description: "情节紧凑，推进迅速" },
    { value: "balanced", label: "均衡节奏", description: "张弛有度，适中推进" },
    { value: "detailed", label: "细腻描写", description: "细节丰富，娓娓道来" },
] as const;

const DIALOGUE_DENSITY = [
    { value: "high", label: "对话密集", description: "以对话推动情节" },
    { value: "medium", label: "中等对话", description: "对话与叙述平衡" },
    { value: "low", label: "叙事为主", description: "重环境心理描写" },
] as const;

export function NovelStylePicker({ value, onChange, language }: NovelStylePickerProps) {
    const groupId = useId();
    const languageStyles = LANGUAGE_STYLES.map((style) => (style.value === "literary" && language !== "zh-CN" ? { ...style, label: "古典雅致", description: "使用目标语言的典雅措辞与文学表达" } : style));

    return (
        <div className="space-y-6">
            <div>
                <h4 id={`${groupId}-language`} className="text-sm font-medium mb-3">
                    语言风格
                </h4>
                <Radio.Group name={`${groupId}-language`} aria-labelledby={`${groupId}-language`} value={value.languageStyle} onChange={(e) => onChange({ ...value, languageStyle: e.target.value })} className="w-full">
                    <Space direction="vertical" className="w-full">
                        {languageStyles.map((style) => (
                            <Radio key={style.value} value={style.value}>
                                <div>
                                    <div className="font-medium">{style.label}</div>
                                    <div className="text-xs text-[var(--text-secondary)]">{style.description}</div>
                                </div>
                            </Radio>
                        ))}
                    </Space>
                </Radio.Group>
            </div>

            <div>
                <h4 id={`${groupId}-perspective`} className="text-sm font-medium mb-3">
                    叙事视角
                </h4>
                <Radio.Group name={`${groupId}-perspective`} aria-labelledby={`${groupId}-perspective`} value={value.perspective} onChange={(e) => onChange({ ...value, perspective: e.target.value })} className="w-full">
                    <Space direction="vertical" className="w-full">
                        {PERSPECTIVES.map((persp) => (
                            <Radio key={persp.value} value={persp.value}>
                                <div>
                                    <div className="font-medium">{persp.label}</div>
                                    <div className="text-xs text-[var(--text-secondary)]">{persp.description}</div>
                                </div>
                            </Radio>
                        ))}
                    </Space>
                </Radio.Group>
            </div>

            <div>
                <h4 id={`${groupId}-pacing`} className="text-sm font-medium mb-3">
                    节奏偏好
                </h4>
                <Radio.Group name={`${groupId}-pacing`} aria-labelledby={`${groupId}-pacing`} value={value.pacing} onChange={(e) => onChange({ ...value, pacing: e.target.value })} className="w-full">
                    <Space direction="vertical" className="w-full">
                        {PACING_OPTIONS.map((pace) => (
                            <Radio key={pace.value} value={pace.value}>
                                <div>
                                    <div className="font-medium">{pace.label}</div>
                                    <div className="text-xs text-[var(--text-secondary)]">{pace.description}</div>
                                </div>
                            </Radio>
                        ))}
                    </Space>
                </Radio.Group>
            </div>

            <div>
                <h4 id={`${groupId}-dialogue`} className="text-sm font-medium mb-3">
                    对话密度
                </h4>
                <Radio.Group name={`${groupId}-dialogue`} aria-labelledby={`${groupId}-dialogue`} value={value.dialogueDensity} onChange={(e) => onChange({ ...value, dialogueDensity: e.target.value })} className="w-full">
                    <Space direction="vertical" className="w-full">
                        {DIALOGUE_DENSITY.map((density) => (
                            <Radio key={density.value} value={density.value}>
                                <div>
                                    <div className="font-medium">{density.label}</div>
                                    <div className="text-xs text-[var(--text-secondary)]">{density.description}</div>
                                </div>
                            </Radio>
                        ))}
                    </Space>
                </Radio.Group>
            </div>
        </div>
    );
}
