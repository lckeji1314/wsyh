import { useTranslation } from "react-i18next";

import { CanvasToolPickerPopover, type CanvasToolPickerProps } from "./canvas-tool-picker-popover";

export function CanvasChooseMotionPicker({ activeLabel: resolvedLabel, activeToolIds = [], ...props }: CanvasToolPickerProps & { activeToolIds?: number[] }) {
    const { t } = useTranslation();
    return <CanvasToolPickerPopover {...props} type="motion" activeToolIds={activeToolIds} label={resolvedLabel || t("canvasA.toolPicker.motion.short")} />;
}
