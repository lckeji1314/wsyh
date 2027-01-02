import { http } from "./request";

type TranslationReading = {
    width: number;
    height: number;
    lines: { text: string; box: [number, number, number, number] }[];
};

export function readCommerceTranslationText(resourceId: string, signal: AbortSignal) {
    return http.post<TranslationReading>("/ecommerce/translations/ocr", { resourceId }, { signal, timeout: 270000 });
}
