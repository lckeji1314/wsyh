import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";

import { FullScreenLoader } from "@/components/ui/aceternity/full-screen-loader";
import { authPageURL } from "@/lib/auth-entry";
import { useUserStore } from "@/stores/use-user-store";

export function RequireAuth({ children, allowAnonymous = false }: { children: ReactNode; allowAnonymous?: boolean }) {
    const location = useLocation();
    const hydrated = useUserStore((state) => state.hydrated);
    const user = useUserStore((state) => state.user);

    if (!hydrated) return <FullScreenLoader />;
    // 团队空间切换会重载整个文档，目标需随转接链接保留至新页面打开弹窗。
    if (!user && !allowAnonymous) return <Navigate to={authPageURL("login", location.pathname + location.search + location.hash)} replace />;
    return children;
}
