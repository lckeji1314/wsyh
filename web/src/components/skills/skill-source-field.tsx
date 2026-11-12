import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button } from "antd";
import { BookOpen, ChevronDown, ChevronUp, Plus, RotateCcw, X } from "lucide-react";

import { getActiveUserScope } from "@/lib/user-scope";
import { installSkillSource, listSkillSources, mergeSkillSourceRefs, skillSourceRefKey, SKILL_SOURCE_MAX_BYTES, SKILL_SOURCE_MAX_REFS, type SkillSourceRef } from "@/services/api/skill-sources";

import { SkillSourcePicker } from "./skill-source-picker";

const EMPTY_REFS: SkillSourceRef[] = [];

export type SkillSourceFieldProps = {
    value: SkillSourceRef[];
    onChange: (refs: SkillSourceRef[]) => void;
    defaults?: SkillSourceRef[];
    admin?: boolean;
    disabled?: boolean;
    label?: string;
    onAvailabilityChange?: (ready: boolean, missing: SkillSourceRef[]) => void;
};

export function SkillSourceField({ value, onChange, defaults, admin = false, disabled = false, label = "Skills · 创作方法", onAvailabilityChange }: SkillSourceFieldProps) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const scope = getActiveUserScope();
    const [open, setOpen] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [installing, setInstalling] = useState(false);
    const callbackRef = useRef(onAvailabilityChange);
    const reportedAvailability = useRef("");
    callbackRef.current = onAvailabilityChange;
    const needsEcommerce = value.some((ref) => ref.source === "ecommerce");
    const needsLibrary = value.some((ref) => ref.source === "library");
    const availability = useQuery({
        queryKey: ["skill-source-availability", scope, needsEcommerce, needsLibrary],
        queryFn: async () => {
            const [ecommerce, library] = await Promise.all([needsEcommerce ? listSkillSources("ecommerce") : null, needsLibrary ? listSkillSources("library", { installedOnly: true }) : null]);
            return new Set([
                ...(ecommerce?.skills.filter((skill) => skill.enabled && skill.isAdded).map((skill) => `ecommerce:${skill.skillId}`) || []),
                ...(library?.skills.filter((skill) => skill.enabled && skill.isAdded).map((skill) => `library:${skill.skillId}`) || []),
            ]);
        },
        enabled: !admin && value.length > 0,
        staleTime: 15_000,
    });
    const missing = useMemo(() => (admin || !value.length ? EMPTY_REFS : value.filter((ref) => !availability.data?.has(`${ref.source}:${ref.skillId}`))), [admin, availability.data, value]);
    const loaded = admin || !value.length || availability.isSuccess;
    const knownBytes = value.reduce((total, ref) => total + (ref.excerpt !== undefined ? new TextEncoder().encode(ref.excerpt).byteLength : 0), 0);
    const limitIssue = value.length > SKILL_SOURCE_MAX_REFS ? `最多选择 ${SKILL_SOURCE_MAX_REFS} 项文件或片段，请移除部分内容。` : knownBytes > SKILL_SOURCE_MAX_BYTES ? "已选片段超过 32KB，请缩小片段或减少选择。" : "";
    const ready = loaded && missing.length === 0 && !limitIssue;
    const names = [...new Set(missing.map((ref) => ref.skillName || ref.skillId))];
    const isDefault = Boolean(defaults && JSON.stringify(value) === JSON.stringify(defaults));
    const visibleRefs = admin || expanded ? value : value.slice(0, 2);
    useEffect(() => {
        const signature = JSON.stringify([ready, missing]);
        if (reportedAvailability.current === signature) return;
        reportedAvailability.current = signature;
        callbackRef.current?.(ready, missing);
    }, [missing, ready]);
    useEffect(() => {
        const refresh = () => void queryClient.invalidateQueries({ queryKey: ["skill-source-availability", scope] });
        window.addEventListener("canvas-skills-changed", refresh);
        return () => window.removeEventListener("canvas-skills-changed", refresh);
    }, [queryClient, scope]);

    const installMissing = async () => {
        if (disabled || installing) return;
        setInstalling(true);
        try {
            const unique = [...new Map(missing.map((ref) => [`${ref.source}:${ref.skillId}`, ref])).values()];
            for (const ref of unique) {
                if (getActiveUserScope() !== scope) return;
                await installSkillSource(ref.source, ref.skillId);
            }
            if (getActiveUserScope() !== scope) return;
            message.success("所需 Skills 已安装");
        } catch (cause) {
            if (getActiveUserScope() === scope) message.error(cause instanceof Error ? cause.message : "部分 Skills 未安装，请重试");
        } finally {
            await queryClient.invalidateQueries({ queryKey: ["skill-source-availability", scope] });
            await queryClient.invalidateQueries({ queryKey: ["skill-sources", scope] });
            setInstalling(false);
        }
    };

    return (
        <div className="skill-source-field">
            <div className="skill-source-field-head">
                {label ? (
                    <strong>
                        <BookOpen size={14} />
                        {label}
                    </strong>
                ) : null}
                <span>{value.length ? `${value.length} 份${isDefault ? " · 默认" : ""}` : "未选择"}</span>
                <Button size="small" type="text" icon={<Plus size={13} />} disabled={disabled} onClick={() => setOpen(true)}>
                    选择
                </Button>
            </div>
            {value.length ? (
                <div className="skill-source-selections">
                    {visibleRefs.map((ref) => (
                        <div className="skill-source-selection" key={skillSourceRefKey(ref)}>
                            <div>
                                <strong>{ref.skillName || ref.skillId}</strong>
                                <small title={ref.path}>
                                    {ref.path}
                                    <span>{ref.excerpt === undefined ? "全文" : `${ref.excerpt.length} 字片段`}</span>
                                </small>
                            </div>
                            <Button
                                size="small"
                                type="text"
                                icon={<X size={13} />}
                                aria-label={`移除 ${ref.skillName || ref.skillId} 的 ${ref.path}`}
                                disabled={disabled}
                                onClick={() => onChange(value.filter((item) => skillSourceRefKey(item) !== skillSourceRefKey(ref)))}
                            />
                        </div>
                    ))}
                    {!admin && value.length > 2 ? (
                        <Button size="small" type="text" className="skill-source-expand" aria-expanded={expanded} icon={expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />} onClick={() => setExpanded((current) => !current)}>
                            {expanded ? "收起" : `展开其余 ${value.length - 2} 份`}
                        </Button>
                    ) : null}
                </div>
            ) : (
                <p className="skill-source-field-note">{admin ? "绑定文件或片段，用户选择工具后自动带入。" : "可选择自己的创作方法，也可沿用工具与预设的默认配置。"}</p>
            )}
            {limitIssue ? (
                <div className="skill-source-error" role="alert">
                    {limitIssue}
                </div>
            ) : null}
            {availability.isError && !admin ? (
                <div className="skill-source-error" role="alert">
                    <span>Skills 安装状态读取失败</span>
                    <Button size="small" onClick={() => void availability.refetch()}>
                        重试
                    </Button>
                </div>
            ) : !admin && !loaded ? (
                <p className="skill-source-field-note" role="status">
                    正在检查 Skills 安装状态…
                </p>
            ) : !admin && missing.length ? (
                <div className="skill-source-install" role="status">
                    <span>{names.join("、")} 未安装或不可用；可尝试安装，已停用的内容请移除。</span>
                    <Button size="small" disabled={disabled} loading={installing} onClick={() => void installMissing()}>
                        安装所需 Skills
                    </Button>
                </div>
            ) : null}
            {defaults && !isDefault ? (
                <Button size="small" type="text" disabled={disabled} icon={<RotateCcw size={12} />} onClick={() => onChange(defaults.map((ref) => ({ ...ref })))}>
                    恢复工具与预设默认
                </Button>
            ) : null}
            <SkillSourcePicker open={open && !disabled} onClose={() => setOpen(false)} admin={admin} selected={value} onPick={(ref) => onChange(mergeSkillSourceRefs(value, [ref]))} />
        </div>
    );
}
