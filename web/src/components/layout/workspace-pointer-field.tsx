import { useEffect, useRef, type RefObject } from "react";

/** Shared workspace backdrop; the pointer layer only repaints a small patch of the static grid. */
export function WorkspacePointerField({ stageRef, routeKey }: { stageRef: RefObject<HTMLDivElement | null>; routeKey: string }) {
    const fieldRef = useRef<HTMLDivElement>(null);
    const pointerRef = useRef({ x: 0, y: 0 });

    useEffect(() => {
        const stage = stageRef.current;
        const field = fieldRef.current;
        if (!stage || !field || typeof window.matchMedia !== "function") return;
        const preference = window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
        let frame = 0;
        let visible = false;
        let bounds = stage.getBoundingClientRect();
        let writtenX = NaN;
        let writtenY = NaN;
        const enabled = () => preference.matches && !stage.closest(".no-motion") && document.visibilityState !== "hidden";
        const stop = () => {
            if (frame) cancelAnimationFrame(frame);
            frame = 0;
            if (visible) field.style.setProperty("--workspace-pointer-active", "0");
            visible = false;
        };
        const measure = () => {
            bounds = stage.getBoundingClientRect();
            stop();
        };
        const move = (event: PointerEvent) => {
            if (event.pointerType !== "mouse" || event.buttons !== 0 || !enabled()) {
                stop();
                return;
            }
            pointerRef.current = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                if (!enabled()) return;
                const { x, y } = pointerRef.current;
                if (x < 0 || y < 0 || x > bounds.width || y > bounds.height) {
                    stop();
                    return;
                }
                if (x !== writtenX) field.style.setProperty("--workspace-pointer-x", `${x}px`);
                if (y !== writtenY) field.style.setProperty("--workspace-pointer-y", `${y}px`);
                writtenX = x;
                writtenY = y;
                if (!visible) field.style.setProperty("--workspace-pointer-active", "1");
                visible = true;
            });
        };
        const enter = (event: PointerEvent) => {
            measure();
            move(event);
        };
        const preferenceChanged = () => {
            if (!enabled()) stop();
        };
        const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
        resize?.observe(stage);
        const motionClass = new MutationObserver(preferenceChanged);
        motionClass.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        motionClass.observe(document.body, { attributes: true, attributeFilter: ["class"] });
        stage.addEventListener("pointerenter", enter, { passive: true });
        stage.addEventListener("pointermove", move, { passive: true });
        stage.addEventListener("pointerleave", stop, { passive: true });
        stage.addEventListener("pointerdown", stop, { passive: true });
        window.addEventListener("resize", measure, { passive: true });
        window.addEventListener("scroll", measure, { passive: true });
        window.addEventListener("blur", stop);
        document.addEventListener("visibilitychange", stop);
        preference.addEventListener("change", preferenceChanged);
        return () => {
            stop();
            resize?.disconnect();
            motionClass.disconnect();
            stage.removeEventListener("pointerenter", enter);
            stage.removeEventListener("pointermove", move);
            stage.removeEventListener("pointerleave", stop);
            stage.removeEventListener("pointerdown", stop);
            window.removeEventListener("resize", measure);
            window.removeEventListener("scroll", measure);
            window.removeEventListener("blur", stop);
            document.removeEventListener("visibilitychange", stop);
            preference.removeEventListener("change", preferenceChanged);
        };
    }, [routeKey, stageRef]);

    return <div ref={fieldRef} className="workspace-pointer-field" aria-hidden="true" />;
}
