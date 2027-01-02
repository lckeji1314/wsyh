type RangeObserver = {
    rate?: number;
    onTick?: (timeMs: number) => void;
    onEnd?: () => void;
};

/** 双片各自有入点和出点，主播放器可额外报告进度和结束。 */
export function playRange(media: HTMLVideoElement | null, startMs: number, endMs: number, muted: boolean, onError: () => void, observer: RangeObserver = {}) {
    if (!media || !Number.isFinite(media.duration) || startMs >= endMs) {
        onError();
        return;
    }
    let frame = 0;
    let stopped = false;
    const stop = () => {
        stopped = true;
        cancelAnimationFrame(frame);
        media.removeEventListener("pause", inspect);
        media.removeEventListener("ended", inspect);
    };
    const inspect = () => {
        if (stopped || !media.isConnected) return stop();
        const time = media.currentTime * 1000;
        if (media.ended || time >= endMs) {
            stop();
            media.pause();
            observer.onEnd?.();
        } else if (media.paused) {
            stop();
        } else {
            observer.onTick?.(time);
            if (!stopped) frame = requestAnimationFrame(inspect);
        }
    };
    try {
        media.pause();
        media.muted = muted;
        if (observer.rate !== undefined) media.playbackRate = observer.rate;
        media.currentTime = startMs / 1000;
        void media.play().then(
            () => {
                if (stopped) return;
                media.addEventListener("pause", inspect);
                media.addEventListener("ended", inspect);
                inspect();
            },
            () => {
                if (!stopped) onError();
            },
        );
    } catch {
        stop();
        onError();
    }
    return stop;
}
