import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { getResourceAccessInvalidationSnapshot, subscribeResourceAccessInvalidation } from "@/services/api/resources";

const serverSnapshot = () => 0;

export function useResourceAccessRevision() {
    return useSyncExternalStore(subscribeResourceAccessInvalidation, getResourceAccessInvalidationSnapshot, serverSnapshot);
}

/** Preserve playback state when a cached source falls back or a signed address refreshes. */
export function useResourceMediaRefresh(getMedia: () => HTMLMediaElement | null, identity: string) {
    const snapshot = useRef({ identity, url: "", position: 0, paused: true });
    const pendingResume = useRef<boolean | undefined>(undefined);
    useLayoutEffect(() => {
        if (snapshot.current.identity !== identity) {
            snapshot.current = { identity, url: "", position: 0, paused: true };
            pendingResume.current = undefined;
        }
        const media = getMedia();
        if (!media || !identity) return;
        const source = () => media.currentSrc || media.src;
        const track = () => {
            const url = source();
            if (media.readyState === 0 || !url || (snapshot.current.url && url !== snapshot.current.url)) return;
            snapshot.current = { identity, url, position: media.currentTime, paused: media.paused };
        };
        const restore = () => {
            const url = source();
            const previous = snapshot.current;
            if (previous.url && url && previous.url !== url) {
                if (Number.isFinite(previous.position)) media.currentTime = Math.min(previous.position, Number.isFinite(media.duration) ? media.duration : previous.position);
                pendingResume.current = previous.paused;
            }
            snapshot.current = { identity, url, position: media.currentTime, paused: pendingResume.current ?? media.paused };
        };
        const resume = () => {
            if (pendingResume.current === undefined) return;
            const paused = pendingResume.current;
            pendingResume.current = undefined;
            if (paused) media.pause();
            else void media.play().catch(() => undefined);
        };
        track();
        media.addEventListener("timeupdate", track);
        media.addEventListener("play", track);
        media.addEventListener("pause", track);
        media.addEventListener("loadedmetadata", restore);
        media.addEventListener("canplay", resume);
        return () => {
            media.removeEventListener("timeupdate", track);
            media.removeEventListener("play", track);
            media.removeEventListener("pause", track);
            media.removeEventListener("loadedmetadata", restore);
            media.removeEventListener("canplay", resume);
        };
    });
}
