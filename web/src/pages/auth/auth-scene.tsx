import { App } from "antd";
import { useEffect, useRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";

import { authCallbackFromParams, authDialogLanding, authViewFromPath, rememberReferralCode, safeAuthNext } from "@/lib/auth-entry";
import { useAuthDialogStore } from "@/stores/use-auth-dialog-store";
import { useUserStore } from "@/stores/use-user-store";

/** 书签、推广链接和第三方回调只负责转接，表单由根路由里的 AuthDialogHost 展示。 */
export function AuthScene() {
    const location = useLocation();
    const navigate = useNavigate();
    const [params] = useSearchParams();
    const { message } = App.useApp();
    const signedIn = useUserStore((state) => Boolean(state.user));
    const handled = useRef<string | null>(null);

    useEffect(() => {
        if (handled.current === location.key) return;
        handled.current = location.key;
        const next = safeAuthNext(params.get("next"));
        const callback = authCallbackFromParams(params);
        const oauthError = params.get("oauth_error");
        if (oauthError) message.error(oauthError);

        const dialog = useAuthDialogStore.getState();
        if (signedIn && !callback) {
            if (dialog.open) dialog.closeDialog();
            void navigate(next, { replace: true });
            return;
        }

        rememberReferralCode(params.get("ref"));
        const view = callback ? "login" : (authViewFromPath(location.pathname) ?? "login");
        dialog.openDialog(view, next, callback);
        void navigate(authDialogLanding(next), { replace: true, state: callback ? { authCallback: callback, next } : null });
    }, [location.key, location.pathname, message, navigate, params, signedIn]);

    return null;
}
