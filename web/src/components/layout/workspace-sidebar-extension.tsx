import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type SidebarExtension = {
    mount: HTMLElement | null;
    collapsed: boolean;
    onExpand: () => void;
    onNavigate: () => void;
};

const SidebarExtensionContext = createContext<SidebarExtension | null>(null);
const SidebarMountSetterContext = createContext<(node: HTMLElement | null) => void>(() => undefined);

// 页面保留自己的状态与操作，布局只提供挂载点和侧栏的展开/收起行为。
export function WorkspaceSidebarExtensionProvider({ children, ...controls }: Omit<SidebarExtension, "mount"> & { children: ReactNode }) {
    const [mount, setMount] = useState<HTMLElement | null>(null);
    return (
        <SidebarMountSetterContext.Provider value={setMount}>
            <SidebarExtensionContext.Provider value={{ mount, ...controls }}>{children}</SidebarExtensionContext.Provider>
        </SidebarMountSetterContext.Provider>
    );
}

export function WorkspaceSidebarExtensionSlot() {
    const setMount = useContext(SidebarMountSetterContext);
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        setMount(ref.current);
        return () => setMount(null);
    }, [setMount]);
    return <div className="app-workspace-sidebar-extension" ref={ref} />;
}

export function useWorkspaceSidebarExtension() {
    return useContext(SidebarExtensionContext);
}
