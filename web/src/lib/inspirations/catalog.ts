import { translate } from "@/i18n";
import type { InspirationCanvas, InspirationReference, UserInspiration } from "@/services/api/inspirations";
export type { InspirationCanvas, InspirationReference } from "@/services/api/inspirations";

/** 用户自建灵感的列表、详情与编辑视图。 */
export type CreationInspiration = {
    id?: string;
    /** 服务器自建灵感的作者。 */
    ownerId?: string;
    title: string;
    description?: string;
    image: string;
    mode: UserInspiration["mode"];
    prompt: string;
    category?: string;
    references?: InspirationReference[];
    hasReferences?: boolean;
    hasCanvas?: boolean;
    /** 已上传素材的封面引用；image 此时是存储展示地址。 */
    coverResourceId?: string;
    /** 作品地址；视频打开后播放它，图片模式是原图，画布模式可选展示成片。 */
    workUrl?: string;
    workResourceId?: string;
    workKind?: "image" | "video";
    workFromCanvas?: boolean;
    coverFromCanvas?: boolean;
    /** 已审核作品版本对应的画布预览；作者也可预览自己待审的版本。 */
    canvasId?: string;
    canvas?: InspirationCanvas;
    canvasPrepared?: boolean;
    revision?: number;
    status?: UserInspiration["status"];
    reviewNote?: string;
    reviewedAt?: string;
    author?: UserInspiration["author"];
};

export function catalogIdOf(item: CreationInspiration): string {
    if (!item.id) throw new Error(translate("create.hall.missingId"));
    return item.id;
}
