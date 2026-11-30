import { Dropdown } from "antd";
import { Check, ChevronDown, Film, Image, MessageSquareText } from "lucide-react";
import type { CreationMode } from "@/lib/creation-mode";
import "./creation-mode-menu.css";

const modes = [
    { key: "text" as const, label: "文本模式", icon: MessageSquareText },
    { key: "image" as const, label: "图片模式", icon: Image },
    { key: "video" as const, label: "视频模式", icon: Film },
];

export function CreationModeMenu({ mode, onChange, disabled = false }: { mode: CreationMode; onChange: (mode: CreationMode) => void; disabled?: boolean }) {
    const selected = modes.find((item) => item.key === mode)!;
    const Icon = selected.icon;
    return (
        <Dropdown
            trigger={["click"]}
            placement="topLeft"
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
