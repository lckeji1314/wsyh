import catalog from "../../../../../backend/internal/app/previs_model_library.json";
import type { PrevisObject, PrevisVec3 } from "@/types/previs";
import { createPrevisModel } from "./previs-scene";

export { previsLibraryModelUrl, previsLibraryThumbnailUrl } from "./previs-model-paths";

export type PrevisLibraryItem = {
    id: string;
    group: string;
    name: string;
    original: string;
    keywords: string;
    size: PrevisVec3;
    scene?: boolean;
    clips: number;
};

// 仅素材浏览器加载完整目录；重开已有场景不必加载搜索数据。
export const PREVIS_MODEL_GROUPS = catalog.groups;
export const PREVIS_MODEL_ITEMS = catalog.items as PrevisLibraryItem[];

export function createPrevisLibraryModel(item: PrevisLibraryItem): PrevisObject {
    return { ...createPrevisModel({ name: item.name }), libraryId: item.id, modelSize: [...item.size], modelScene: item.scene };
}
