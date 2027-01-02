import type { MouseEvent } from "react";
import { Link, useLocation, type LinkProps } from "react-router";

import { authPageURL, type AuthView } from "@/lib/auth-entry";
import { useAuthDialogStore } from "@/stores/use-auth-dialog-store";

type AuthLoginLinkProps = Omit<LinkProps, "to"> & { view?: AuthView };

/** 普通点击原地打开弹窗，复制链接和新标签页仍可使用直达地址。 */
export function AuthLoginLink({ view = "login", onClick, ...props }: AuthLoginLinkProps) {
    const location = useLocation();
    const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event);
        if (event.defaultPrevented || (props.target && props.target !== "_self")) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        useAuthDialogStore.getState().openDialog(view, null);
    };
    return <Link {...props} to={authPageURL(view, location.pathname + location.search + location.hash)} onClick={handleClick} />;
}
