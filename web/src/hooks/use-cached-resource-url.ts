import { useCallback, useEffect, useLayoutEffect, useState } from "react";

import { getActiveUserScope } from "@/lib/user-scope";
import { acquireCachedResourceObjectUrl, loadCachedResourceObjectUrl, type ResourceObjectUrlLease } from "@/services/resource-blob-cache";
import { getResourceAccess, resolveResourceAccessURL, resourceIdFromStorageKey, type ResourceAccessVariant } from "@/services/api/resources";
import { useResourceAccessRevision } from "@/hooks/use-resource-access-revision";
import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";

/** 图片进入视口后持有预览地址直到资源切换/卸载；解码与保留旧画面的组件共享这段生命周期。 */
export function useCachedResourceUrl(storageKey: string | undefined, enabled = true) {
    return useCachedResourceDisplay(storageKey, enabled).url;
}

/** 只借用当前设备已有副本；未命中不下载文件，解码失败可由当前显示入口拒绝本地副本。 */
export function useCachedResourceDisplay(storageKey: string | undefined, enabled = true) {
    const identity = `${getActiveUserScope()}:${storageKey || ""}`;
    const [cached, setCached] = useState({ identity: "", url: "", loading: false });
    const [rejectedIdentity, setRejectedIdentity] = useState("");
    const rejected = rejectedIdentity === identity;
    const retain = enabled || (cached.identity === identity && Boolean(cached.url));
    useLayoutEffect(() => {
        let active = true;
        let lease: ResourceObjectUrlLease | null = null;
        if (!retain || !storageKey || rejected || !resourceIdFromStorageKey(storageKey)) {
            setCached({ identity, url: "", loading: false });
            return;
        }
        lease = acquireCachedResourceObjectUrl(storageKey);
        setCached({ identity, url: lease?.url || "", loading: !lease });
        if (!lease) {
            void loadCachedResourceObjectUrl(storageKey)
                .catch(() => null)
                .then((loaded) => {
                    if (!active) {
                        loaded?.release();
                        return;
                    }
                    lease = loaded;
                    setCached({ identity, url: loaded?.url || "", loading: false });
                });
        }
        return () => {
            active = false;
            lease?.release();
        };
    }, [identity, rejected, retain, storageKey]);
    const reject = useCallback(() => setRejectedIdentity(identity), [identity]);
    return {
        url: !rejected && cached.identity === identity ? cached.url : "",
        loading: !rejected && (cached.identity === identity ? cached.loading : Boolean(enabled && storageKey && resourceIdFromStorageKey(storageKey))),
        reject,
    };
}

/** 显示专用地址，不能用于复制链接、持久化或生成请求。 */
export function useResourceDisplayUrl(storageKey: string | undefined, fallback = "", variant: ResourceAccessVariant = "original", enabled = true) {
    const local = useCachedResourceDisplay(storageKey, enabled);
    const accessRevision = useResourceAccessRevision();
    const scope = getActiveUserScope();
    const identity = `${scope}:${storageKey || fallback}:${variant}:${accessRevision}`;
    const [remote, setRemote] = useState({ identity: "", url: "", loading: false });
    useEffect(() => {
        if (!enabled || local.loading || local.url) return;
        let active = true;
        setRemote({ identity, url: "", loading: true });
        const resolve = async () => {
            if (!storageKey || !resourceIdFromStorageKey(storageKey)) {
                return storageKey?.startsWith("image:") ? resolveImageUrl(storageKey, fallback) : resolveMediaUrl(storageKey, fallback, variant);
            }
            const access = await getResourceAccess(storageKey, "display", variant).catch((error) => {
                if (variant === "original") throw error;
                return getResourceAccess(storageKey, "display", "original");
            });
            return resolveResourceAccessURL(access.url);
        };
        void resolve()
            .then((url) => {
                if (active && getActiveUserScope() === scope) setRemote({ identity, url, loading: false });
            })
            .catch(() => {
                if (active && getActiveUserScope() === scope) setRemote({ identity, url: fallback, loading: false });
            });
        return () => {
            active = false;
        };
    }, [enabled, fallback, identity, local.loading, local.url, scope, storageKey, variant]);
    return {
        url: enabled ? local.url || (remote.identity === identity && !local.loading ? remote.url : "") : "",
        loading: enabled && (local.loading || (!local.url && (remote.identity === identity ? remote.loading : Boolean(storageKey)))),
        onError: () => {
            if (!local.url) return false;
            local.reject();
            return true;
        },
    };
}
