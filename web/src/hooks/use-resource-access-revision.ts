import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { getResourceAccessInvalidationSnapshot, subscribeResourceAccessInvalidation } from "@/services/api/resources";

const serverSnapshot = () => 0;

export function useResourceAccessRevision() {
    return useSyncExternalStore(subscribeResourceAccessInvalidation, getResourceAccessInvalidationSnapshot, serverSnapshot);
}

/** Preserve a mounted media element while its resource address is refreshed. */
export function useResourceMediaRefresh(getMedia: () => HTMLMediaElement | null, identity: string) {
    const getMediaRef = useRef(getMedia);
    useLayoutEffect(() => {
        getMediaRef.current = getMedia;
    });
    useLayoutEffect(() => {
        let stopTracking: (() => void) | undefined;
        const unsubscribe = subscribeResourceAccessInvalidation(() => {
            stopTracking?.();
            const media = getMediaRef.current();
            if (!media || !identity || media.readyState === 0) return;
            const previousURL = media.currentSrc || media.src;
            let position = media.currentTime;
            let paused = media.paused;
            const track = () => {
                if (media.readyState > 0 && (media.currentSrc || media.src) === previousURL) {
                    position = media.currentTime;
                    paused = media.paused;
                }
            };
            const restore = () => {
                if ((media.currentSrc || media.src) === previousURL) return;
                if (Number.isFinite(position)) media.currentTime = Math.min(position, Number.isFinite(media.duration) ? media.duration : position);
            };
            const resume = () => {
                if ((media.currentSrc || media.src) === previousURL) return;
                stopTracking?.();
                if (paused) media.pause();
                else void media.play().catch(() => undefined);
            };
            media.addEventListener("timeupdate", track);
            media.addEventListener("play", track);
            media.addEventListener("pause", track);
            media.addEventListener("loadedmetadata", restore);
            media.addEventListener("canplay", resume);
            stopTracking = () => {
                media.removeEventListener("timeupdate", track);
                media.removeEventListener("play", track);
                media.removeEventListener("pause", track);
                media.removeEventListener("loadedmetadata", restore);
                media.removeEventListener("canplay", resume);
                stopTracking = undefined;
            };
        });
        return () => {
            unsubscribe();
            stopTracking?.();
        };
    }, [identity]);
}
