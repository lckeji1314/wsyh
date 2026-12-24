import { Dropdown } from "antd";
import { Bot, Box, Check, ChevronDown, Film, Image, Music2 } from "lucide-react";
import type { CreationMode } from "@/lib/creation-mode";
import { translate } from "@/i18n";
import "./creation-mode-menu.css";

const modes = [
    { key: "text" as const, label: "Agent 模式", icon: Bot },
    { key: "image" as const, label: "图片模式", icon: Image },
    { key: "video" as const, label: "视频模式", icon: Film },
    {
        key: "audio" as const,
        get label() {
            return translate("create.mode.audio");
        },
        icon: Music2,
    },
    {
        key: "model" as const,
        get label() {
            return translate("create.mode.model");
        },
        icon: Box,
    },
];

export function CreationModeMenu({ mode, onChange, onOpenChange, disabled = false }: { mode: CreationMode; onChange: (mode: CreationMode) => void; onOpenChange?: (open: boolean) => void; disabled?: boolean }) {
    const selected = modes.find((item) => item.key === mode)!;
    const Icon = selected.icon;
    return (
        <Dropdown
            trigger={["click"]}
            placement="topLeft"
            onOpenChange={onOpenChange}
            menu={{
                selectedKeys: [mode],
                items: modes.map(({ key, label, icon: ItemIcon }) => ({
                    key,
                    icon: <ItemIcon size={16} aria-hidden="true" />,
                    label: (
                        <span className="creation-mode-menu-option">
                            {label}
                            {key === mode ? <Check size={14} aria-hidden="true" /> : null}
                        </span>
                    ),
                    onClick: () => onChange(key),
                })),
            }}
        >
            <button type="button" className="creation-mode-menu-trigger" disabled={disabled} aria-label={`创作模式：${selected.label}`}>
                <Icon aria-hidden="true" />
                <span>{selected.label}</span>
                <ChevronDown aria-hidden="true" />
            </button>
        </Dropdown>
    );
}
