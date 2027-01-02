import { Dropdown } from "antd";
import { Bot, Box, Check, ChevronDown, Film, Image, Music2 } from "lucide-react";
import type { CreationMode } from "@/lib/creation-mode";
import { useTranslation } from "react-i18next";
import "./creation-mode-menu.css";

const modes = [
    { key: "text", labelKey: "create.composer.agentMode", icon: Bot },
    { key: "image", labelKey: "create.composer.imageMode", icon: Image },
    { key: "video", labelKey: "create.composer.videoMode", icon: Film },
    { key: "audio", labelKey: "create.mode.audio", icon: Music2 },
    { key: "model", labelKey: "create.mode.model", icon: Box },
] as const;

export function CreationModeMenu({ mode, onChange, onOpenChange, disabled = false }: { mode: CreationMode; onChange: (mode: CreationMode) => void; onOpenChange?: (open: boolean) => void; disabled?: boolean }) {
    const { t } = useTranslation();
    const selected = modes.find((item) => item.key === mode)!;
    const Icon = selected.icon;
    const selectedLabel = t(selected.labelKey);
    return (
        <Dropdown
            trigger={["click"]}
            placement="topLeft"
            onOpenChange={onOpenChange}
            menu={{
                className: "creation-mode-dropdown-menu",
                selectedKeys: [mode],
                items: modes.map(({ key, labelKey, icon: ItemIcon }) => ({
                    key,
                    icon: <ItemIcon size={16} aria-hidden="true" />,
                    label: (
                        <span className="creation-mode-menu-option">
                            {t(labelKey)}
                            {key === mode ? <Check size={14} aria-hidden="true" /> : null}
                        </span>
                    ),
                    onClick: () => onChange(key),
                })),
            }}
        >
            <button type="button" className="creation-mode-menu-trigger" disabled={disabled} aria-label={t("create.composer.modeLabel", { mode: selectedLabel })}>
                <Icon aria-hidden="true" />
                <span>{selectedLabel}</span>
                <ChevronDown aria-hidden="true" />
            </button>
        </Dropdown>
    );
}
