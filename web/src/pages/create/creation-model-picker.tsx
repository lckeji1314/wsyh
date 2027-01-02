import { ModelPicker } from "@/components/model-picker";
import type { ModelRequirements } from "@/lib/model-selection";
import type { AiConfig } from "@/stores/use-config-store";
import { useTranslation } from "react-i18next";
import type { CreationMode } from "./creation-types";

interface CreationModelPickerProps {
    config: AiConfig;
    value?: string;
    onChange: (model: string) => void;
    mode: CreationMode;
    requirements?: ModelRequirements;
    fullWidth?: boolean;
    popoverClassName?: string;
    placeholder?: string;
    onOpenChange?: (open: boolean) => void;
}

export function CreationModelPicker({ config, value, onChange, mode, requirements, fullWidth, popoverClassName, placeholder, onOpenChange }: CreationModelPickerProps) {
    const { t } = useTranslation();
    return (
        <ModelPicker
            config={config}
            value={value}
            onChange={onChange}
            capability={mode}
            requirements={requirements}
            allowReferenceMismatch={mode === "image" || mode === "video"}
            className="creation-model-picker"
            fullWidth={fullWidth}
            popoverClassName={popoverClassName}
            onOpenChange={onOpenChange}
            placeholder={placeholder ?? t(`create.composer.selectModel.${mode}`)}
            showSelectedPrice={false}
            showOptionPrices
            variant="creation"
        />
    );
}
