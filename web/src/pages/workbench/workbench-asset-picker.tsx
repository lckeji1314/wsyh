import { useEffect, useMemo, useRef } from "react";

import { AssetLibraryPickerModal, type AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { ASSET_CATEGORY_LABELS, normalizeAssetCategory } from "@/lib/asset-category";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { resourceIdFromStorageKey } from "@/services/api/resources";
import { getImageBlob, uploadImage } from "@/services/image-storage";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";

const CATEGORY_LABELS: Record<string, string> = { all: "全部素材", ...ASSET_CATEGORY_LABELS };

export type PickedWorkbenchAsset = { resourceId: string; kind: "image" | "video" | "audio"; name: string };

type MediaKind = PickedWorkbenchAsset["kind"];
type MediaAsset = Extract<Asset, { kind: MediaKind }>;

function isMediaAsset(asset: Asset): asset is MediaAsset {
    return asset.kind === "image" || asset.kind === "video" || asset.kind === "audio";
}

function disabledReason(asset: Asset, accept: readonly MediaKind[], excludeResourceIds?: readonly string[]) {
    if (isMediaAsset(asset) && accept.includes(asset.kind)) {
        return excludeResourceIds?.includes(resourceIdFromStorageKey(asset.data.storageKey)) ? "已添加" : undefined;
    }
    return `这里只能使用${accept.map((kind) => (kind === "image" ? "图片" : kind === "video" ? "视频" : "音频")).join("、")}`;
}

/**
 * 选中素材对应的服务端资源。已同步的素材直接复用资源 ID；只在本机的图片先上传，
 * 没有真正落到服务端时报错，不把本机缓存当成可提交的参考素材。视频、音频必须已同步。
 */
async function pickedResource(asset: MediaAsset, session: UserSessionSnapshot): Promise<PickedWorkbenchAsset> {
    const direct = resourceIdFromStorageKey(asset.data.storageKey);
    if (direct) return { resourceId: direct, kind: asset.kind, name: asset.title };
    if (asset.kind !== "image") throw new Error(`“${asset.title}”还没有同步到服务器，请稍后再试`);
    const blob = asset.data.storageKey ? await getImageBlob(asset.data.storageKey) : null;
    assertCurrentUserSession(session);
    const source = blob || asset.data.dataUrl || asset.coverUrl;
    if (!source) throw new Error(`“${asset.title}”的图片文件已不存在`);
    const uploaded = await uploadImage(source);
    const id = resourceIdFromStorageKey(uploaded.storageKey);
    if (uploaded.pendingRemoteUpload || !id) throw new Error(`“${asset.title}”没能上传到服务器${uploaded.remoteUploadError ? `：${uploaded.remoteUploadError}` : ""}，请稍后重试`);
    return { resourceId: id, kind: "image", name: asset.title };
}

type WorkbenchAssetPickerProps = {
    open: boolean;
    accept: readonly MediaKind[];
    maxCount: number;
    excludeResourceIds?: readonly string[];
    slotName?: string;
    onClose: () => void;
    onPick: (assets: PickedWorkbenchAsset[]) => void | Promise<void>;
};

export function WorkbenchAssetPicker({ open, accept, maxCount, excludeResourceIds, slotName, onClose, onPick }: WorkbenchAssetPickerProps) {
    const request = useRef(0);
    useEffect(
        () => () => {
            request.current++;
        },
        [open, slotName],
    );
    const assets = useAssetStore((state) => state.assets);
    const items = useMemo<AssetLibraryPickerItem[]>(
        () =>
            assets.filter(isMediaAsset).map((asset) => ({
                id: asset.id,
                title: asset.title,
                category: normalizeAssetCategory(asset.category),
                archived: asset.status === "archived",
                kindLabel: asset.kind === "video" ? "视频" : asset.kind === "audio" ? "音频" : "图片",
                asset,
                searchText: (asset.tags || []).join(" "),
                disabledReason: disabledReason(asset, accept, excludeResourceIds),
            })),
        [accept, assets, excludeResourceIds],
    );
    return (
        <AssetLibraryPickerModal
            remoteLibrary
            acceptRemoteItems
            remoteKind={accept.length === 1 ? accept[0] : undefined}
            remoteItemDisabledReason={(asset) => disabledReason(asset, accept, excludeResourceIds)}
            mediaKinds={[...accept]}
            multiple={maxCount > 1}
            open={open}
            items={items}
            categoryLabels={CATEGORY_LABELS}
            title={slotName ? `从素材库选择「${slotName}」` : "从素材库选择参考素材"}
            eyebrow="商品素材"
            confirmLabel={(count) => (count ? `使用 ${count} 个素材` : "使用所选素材")}
            emptyDescription="先在素材库中上传商品图，之后可以在这里直接选用。"
            footerNote={maxCount > 1 ? `最多再选 ${maxCount} 个，超出部分不会添加` : "选择一个素材"}
            onClose={onClose}
            onConfirm={async (ids, pickedItems) => {
                if (maxCount <= 0) throw new Error("素材已达上限，请先移除部分素材");
                const session = captureUserSession();
                const current = ++request.current;
                const pool = new Map([...items, ...(pickedItems || [])].map((item) => [item.id, item]));
                const seen = new Set(excludeResourceIds);
                const chosen: MediaAsset[] = [];
                for (const id of ids) {
                    const item = pool.get(id);
                    if (!item || item.disabledReason) continue;
                    const asset = item.asset;
                    if (!asset || !isMediaAsset(asset) || !accept.includes(asset.kind)) throw new Error(`“${item.title}”暂不能用于此处，请从个人素材库选择适用的素材`);
                    const key = resourceIdFromStorageKey(asset.data.storageKey) || asset.data.storageKey || id;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    chosen.push(asset);
                    if (chosen.length === maxCount) break;
                }
                if (!chosen.length) throw new Error("所选素材已添加或不可用，请重新选择");
                const resolved = await Promise.all(chosen.map((asset) => pickedResource(asset, session)));
                assertCurrentUserSession(session);
                if (request.current !== current) return;
                await onPick(resolved);
                if (request.current === current) onClose();
            }}
        />
    );
}
