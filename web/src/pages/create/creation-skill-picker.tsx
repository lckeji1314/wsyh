import { useState } from "react";
import { Check, Search } from "lucide-react";
import { Button, Input } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import type { Skill } from "@/services/api/skills";

export function CreationSkillPicker({
    open,
    skills,
    selectedIds,
    status,
    onToggle,
    onClose,
    onRetry,
}: {
    open: boolean;
    skills: Skill[];
    selectedIds: string[];
    status: "idle" | "loading" | "ready" | "error";
    onToggle: (skill: Skill) => void;
    onClose: () => void;
    onRetry: () => void;
}) {
    const [search, setSearch] = useState("");
    const query = search.trim().toLocaleLowerCase();
    const visible = skills.filter((skill) => !query || `${skill.skillName} ${skill.description}`.toLocaleLowerCase().includes(query));
    return (
        <AppModal open={open} onCancel={onClose} title="添加技能" footer={null} width={460}>
            <div className="creation-skill-picker">
                <Input prefix={<Search size={16} />} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索已加入的技能" aria-label="搜索已加入的技能" />
                <div className="creation-skill-picker-list">
                    {visible.map((skill) => (
                        <button type="button" key={skill.skillId} aria-pressed={selectedIds.includes(skill.skillId)} onClick={() => onToggle(skill)}>
                            <span>{skill.skillName}</span>
                            {selectedIds.includes(skill.skillId) ? <Check size={16} /> : null}
                        </button>
                    ))}
                </div>
                {status === "loading" || status === "idle" ? (
                    <p role="status">正在读取技能…</p>
                ) : status === "error" ? (
                    <Button onClick={onRetry}>重试</Button>
                ) : !visible.length ? (
                    <p>{query ? "没有找到匹配的技能" : "先在技能库加入技能，再在这里引用。"}</p>
                ) : null}
            </div>
        </AppModal>
    );
}
