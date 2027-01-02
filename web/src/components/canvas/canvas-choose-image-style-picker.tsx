import { useTranslation } from "react-i18next";

import { CanvasToolPickerPopover, type CanvasToolPickerProps } from "./canvas-tool-picker-popover";

export function CanvasChooseImageStylePicker({ activeLabel: resolvedLabel, activeToolId, ...props }: CanvasToolPickerProps & { activeToolId?: number }) {
    const { t } = useTranslation();
    return <CanvasToolPickerPopover {...props} type="style" activeToolIds={activeToolId == null ? [] : [activeToolId]} label={resolvedLabel || t("canvasA.toolPicker.style.short")} />;
}
