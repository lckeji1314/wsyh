import { translate } from "@/i18n";

const IMAGE_QUALITY_KEYS: Record<string, string> = {
    auto: "canvasB.common.auto",
    low: "create.imageOptions.low",
    medium: "create.imageOptions.medium",
    high: "create.audioSettings.choices.high",
    xhigh: "create.imageOptions.extraHigh",
    max: "create.audioSettings.choices.max",
};

export function imageQualityLabel(value: string) {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    if (Object.hasOwn(IMAGE_QUALITY_KEYS, normalized)) return translate(IMAGE_QUALITY_KEYS[normalized]);
    return /^(1|1\.5|2|4)k$/.test(normalized) ? normalized.toUpperCase() : value;
}

export function imageQualityDescription(value: string) {
    switch (
        String(value || "")
            .trim()
            .toLowerCase()
    ) {
        case "auto":
            return translate("create.imageOptions.chooseByModel");
        case "low":
            return translate("create.imageOptions.fasterGeneration");
        case "medium":
            return translate("create.imageOptions.balanced");
        case "high":
            return translate("create.imageOptions.favorSpeed");
        case "xhigh":
            return translate("create.imageOptions.favorQuality");
        case "max":
            return translate("create.imageOptions.favorDetails");
        case "1k":
            return translate("create.imageOptions.standardDefinition");
        case "2k":
            return translate("create.imageOptions.higherDefinition");
        case "4k":
            return translate("create.imageOptions.highestDefinition");
        default:
            return translate("create.imageOptions.supportedQuality");
    }
}

export function isImageResolutionTier(value: string) {
    return ["1k", "2k", "4k"].includes(
        String(value || "")
            .trim()
            .toLowerCase(),
    );
}
