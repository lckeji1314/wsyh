import type { createBrowserRouter } from "react-router";
import { create } from "zustand";

import { safeAuthNext, type AuthCallback, type AuthView } from "@/lib/auth-entry";

type AuthDialogStore = {
    open: boolean;
    view: AuthView;
    /** 登录成功后要进入的站内地址；为空表示留在当前页面。 */
    next: string | null;
    callback: AuthCallback | null;
    openDialog: (view?: AuthView, next?: string | null, callback?: AuthCallback | null) => void;
    setView: (view: AuthView) => void;
    closeDialog: () => void;
};

/** 全局登录弹窗：任意页面都可以打开，由 AuthDialogHost 统一渲染。 */
export const useAuthDialogStore = create<AuthDialogStore>((set) => ({
    open: false,
    view: "login",
    next: null,
    callback: null,
    openDialog: (view = "login", next = null, callback = null) => set({ open: true, view, next: next === null ? null : safeAuthNext(next), callback }),
    setView: (view) => set({ view, callback: null }),
    closeDialog: () => set({ open: false, callback: null, next: null }),
}));

/** 刷新时仅恢复回调步骤和站内目标。登录会重挂 React 树，回调清理随路由实例运行。 */
export function bindAuthCallbackHistory(router: Pick<ReturnType<typeof createBrowserRouter>, "state" | "navigate">) {
    const pending = router.state.location.state;
    if ((pending?.authCallback === "totp" || pending?.authCallback === "wechat") && typeof pending.next === "string") {
        useAuthDialogStore.getState().openDialog("login", pending.next, pending.authCallback);
    }
    return useAuthDialogStore.subscribe(({ callback }, previous) => {
        if (!previous.callback || callback) return;
        const { pathname, search, hash, state } = router.state.location;
        if (state?.authCallback === previous.callback) void router.navigate({ pathname, search, hash }, { replace: true, preventScrollReset: true });
    });
}
