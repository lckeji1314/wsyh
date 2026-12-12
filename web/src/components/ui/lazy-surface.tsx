import { Suspense, useDeferredValue, useState, type ComponentType, type ReactNode } from "react";
import { preloadableLazy } from "@/lib/preloadable-lazy";

type SurfaceLoader<P extends object> = () => Promise<ComponentType<P>>;

// Keep the surrounding editor interactive while an optional tool downloads.
export function lazySurface<P extends object>(load: SurfaceLoader<P>) {
    const Surface = preloadableLazy<P>(async () => ({ default: await load() }));
    return function LazySurface(props: P) {
        return (
            <Suspense fallback={null}>
                <Surface {...props} />
            </Suspense>
        );
    };
}

// Commit the empty overlay first so a cold import doesn't incur Suspense's fallback delay.
// Only mounting is deferred; editing, closing and switching targets still use the latest props.
export function DeferredOverlay({ children }: { children: ReactNode }) {
    const ready = useDeferredValue(true, false);
    return <Suspense fallback={null}>{ready ? children : null}</Suspense>;
}

// After the first open the modal owns its close transition, focus restoration and draft state.
export function lazyModal<P extends object>(load: SurfaceLoader<P>) {
    const Modal = preloadableLazy<P>(async () => ({ default: await load() }));
    return function LazyModal(props: P & { open: boolean }) {
        const [opened, setOpened] = useState(props.open);
        if (!opened && !props.open) return null;
        if (!opened) setOpened(true);
        return (
            <DeferredOverlay>
                <Modal {...props} />
            </DeferredOverlay>
        );
    };
}
