import { useCallback, useEffect } from "react";
import { useNavigate } from "react-router";

import { authPageURL } from "@/lib/auth-entry";
import { useAuthDialogStore } from "@/stores/use-auth-dialog-store";
import { useAuthSettingsStore } from "@/stores/use-auth-settings-store";

/** 登录表单使用的公开配置：每次打开最多复用 maxAgeMs 内的结果，保证注册开关等状态及时。 */
export function useAuthSettings(maxAgeMs = 5_000) {
    const settings = useAuthSettingsStore((state) => state.settings);
    const status = useAuthSettingsStore((state) => state.status);
    const load = useAuthSettingsStore((state) => state.load);
    useEffect(() => {
        void load({ maxAgeMs });
    }, [load, maxAgeMs]);
    const reload = useCallback(() => load({ maxAgeMs: 0 }), [load]);
    return { settings, failed: status === "error", reload };
}

/** 站内登录始终留在当前页，只有退出登录后才返回首页。 */
export function useAuthEntry() {
    const navigate = useNavigate();
    const openAuth = useAuthDialogStore((state) => state.openDialog);

    const showLoginAfterSignOut = useCallback(() => {
        void navigate(authPageURL("login"), { replace: true });
    }, [navigate]);

    return { openAuth, showLoginAfterSignOut };
}
