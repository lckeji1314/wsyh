import { Controls, FullscreenButton, Gesture, MuteButton, PlayButton, Time, TimeSlider, VolumeSlider, useMediaRemote, useMediaState } from "@vidstack/react";
import { Eye, EyeOff, LoaderCircle, Maximize, Minimize, Pause, Play, RotateCcw, Volume1, Volume2, VolumeX } from "lucide-react";
import { useEffect, useState, type SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";

import "./inspiration-video-controls.css";

export function InspirationVideoControls({ noAudio, immersive, onImmersiveChange, keepVisible = false }: { noAudio: boolean; immersive: boolean; onImmersiveChange: (value: boolean) => void; keepVisible?: boolean }) {
    const { t } = useTranslation();
    const remote = useMediaRemote();
    const paused = useMediaState("paused");
    const ended = useMediaState("ended");
    const muted = useMediaState("muted");
    const volume = useMediaState("volume");
    const fullscreen = useMediaState("fullscreen");
    const canFullscreen = useMediaState("canFullscreen");
    const canSetVolume = useMediaState("canSetVolume");
    const controlsVisible = useMediaState("controlsVisible");
    const canPlay = useMediaState("canPlay");
    const waiting = useMediaState("waiting");
    const error = useMediaState("error");
    const pointer = useMediaState("pointer");
    const [hovered, setHovered] = useState(false);
    const [keyboardFocused, setKeyboardFocused] = useState(false);
    const [dragging, setDragging] = useState(false);
    const holdControls = keepVisible || hovered || keyboardFocused || dragging || paused || ended || !canPlay || waiting || Boolean(error);
    const visible = controlsVisible || holdControls;
    const volumeDisabled = noAudio || !canSetVolume;
    const quiet = noAudio || muted || volume === 0;
    const playLabel = ended ? t("create.hall.player.replay") : paused ? t("create.hall.player.play") : t("canvasA.outbox.pause");
    const muteLabel = noAudio ? t("create.hall.player.noAudio") : !canSetVolume ? t("create.hall.player.hardwareVolume") : quiet ? t("create.hall.player.unmute") : t("create.hall.player.mute");
    const fullscreenLabel = fullscreen ? t("create.hall.player.exitFullscreen") : t("create.hall.player.fullscreen");

    useEffect(() => {
        if (holdControls) remote.pauseControls();
        else remote.resumeControls();
        // Sliders resume their own idle tracking on drag end. Re-apply the
        // remaining hover/focus hold after that transition.
        return () => remote.resumeControls();
    }, [holdControls, dragging, remote]);

    return (
        <>
            <Gesture className="inspiration-player-gesture" event="pointerup" action={pointer === "coarse" ? "toggle:controls" : "toggle:paused"} disabled={Boolean(error)} />
            <Gesture className="inspiration-player-gesture" event="dblpointerup" action="toggle:fullscreen" disabled={pointer === "coarse" || !canFullscreen} />
            {error ? (
                <div className="inspiration-player-status" role="status">
                    {t("create.hall.player.playbackFailed")}
                </div>
            ) : waiting || !canPlay ? (
                <div className="inspiration-player-status" role="status" aria-label={t("canvasA.assetPreview.videoLoading")}>
                    <LoaderCircle className="inspiration-player-loading" aria-hidden="true" />
                </div>
            ) : null}
            <Controls.Root
                className="inspiration-player-controls"
                data-show={visible}
                hideDelay={2200}
                onPointerEnter={(event) => {
                    if (event.pointerType !== "touch") setHovered(true);
                }}
                onPointerLeave={() => setHovered(false)}
                onFocusCapture={(event) => {
                    if (event.target.matches(":focus-visible")) setKeyboardFocused(true);
                }}
                onBlurCapture={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setKeyboardFocused(false);
                }}
                onKeyDownCapture={(event) => {
                    if (event.key !== "Escape") setKeyboardFocused(true);
                }}
                onPointerDown={stopControlInteraction}
                onPointerUp={stopControlInteraction}
                onClick={stopControlInteraction}
            >
                <div className="inspiration-player-inner">
                    <Controls.Group className="inspiration-player-progress-group">
                        <TimeSlider.Root className="inspiration-player-progress" aria-label={t("create.hall.player.progress")} noSwipeGesture onDragStart={() => setDragging(true)} onDragEnd={() => setDragging(false)}>
                            <TimeSlider.Track className="inspiration-player-track">
                                <TimeSlider.Progress className="inspiration-player-buffer" />
                                <TimeSlider.TrackFill className="inspiration-player-fill" />
                            </TimeSlider.Track>
                            <TimeSlider.Thumb className="inspiration-player-thumb" />
                        </TimeSlider.Root>
                    </Controls.Group>
                    <Controls.Group className="inspiration-player-toolbar">
                        <div className="inspiration-player-playback">
                            <PlayButton className="inspiration-player-button" aria-label={playLabel} title={playLabel} disabled={Boolean(error)}>
                                {ended ? <RotateCcw aria-hidden="true" /> : paused ? <Play aria-hidden="true" fill="currentColor" /> : <Pause aria-hidden="true" fill="currentColor" />}
                            </PlayButton>
                            <div className="inspiration-player-time" aria-label={t("create.hall.player.time")}>
                                <Time type="current" padMinutes />
                                <span className="inspiration-player-time-divider" aria-hidden="true">
                                    /
                                </span>
                                <Time type="duration" padMinutes />
                            </div>
                        </div>
                        <div className="inspiration-player-actions">
                            <div className="inspiration-player-volume" data-disabled={volumeDisabled}>
                                <div className="inspiration-player-volume-panel">
                                    <VolumeSlider.Root
                                        className="inspiration-player-volume-slider"
                                        aria-label={t("create.hall.player.volume")}
                                        orientation="vertical"
                                        disabled={volumeDisabled}
                                        onDragStart={() => setDragging(true)}
                                        onDragEnd={() => setDragging(false)}
                                    >
                                        <VolumeSlider.Track className="inspiration-player-volume-track">
                                            <VolumeSlider.TrackFill className="inspiration-player-volume-fill" />
                                        </VolumeSlider.Track>
                                        <VolumeSlider.Thumb className="inspiration-player-volume-thumb" />
                                    </VolumeSlider.Root>
                                </div>
                                <MuteButton className="inspiration-player-button" aria-label={muteLabel} title={muteLabel} disabled={volumeDisabled}>
                                    {quiet ? <VolumeX aria-hidden="true" /> : volume < 0.5 ? <Volume1 aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
                                </MuteButton>
                            </div>
                            <button
                                type="button"
                                className="inspiration-player-button"
                                aria-label={immersive ? t("create.hall.player.showOverlays") : t("create.hall.player.hideOverlays")}
                                title={immersive ? t("create.hall.player.showOverlays") : t("create.hall.player.hideOverlays")}
                                aria-pressed={immersive}
                                onClick={() => onImmersiveChange(!immersive)}
                            >
                                {immersive ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
                            </button>
                            <FullscreenButton className="inspiration-player-button" aria-label={fullscreenLabel} title={fullscreenLabel} disabled={!canFullscreen}>
                                {fullscreen ? <Minimize aria-hidden="true" /> : <Maximize aria-hidden="true" />}
                            </FullscreenButton>
                        </div>
                    </Controls.Group>
                </div>
            </Controls.Root>
        </>
    );
}

function stopControlInteraction(event: SyntheticEvent) {
    event.stopPropagation();
}
