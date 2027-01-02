import { useState } from "react";
import { useTranslation } from "react-i18next";

import { SiteComplianceFooter } from "@/components/layout/site-compliance-footer";
import { AppModal } from "@/components/ui/product/app-modal";
import { useAuthDialogStore } from "@/stores/use-auth-dialog-store";
import { useUserStore } from "@/stores/use-user-store";
import { AuthPanel } from "./auth-panel";
import "./auth-dialog.css";

function currentPath() {
    return window.location.pathname + window.location.search;
}

export default function AuthDialog({ navigate }: { navigate: (to: string) => void }) {
    const { t } = useTranslation();
    const { open, view, next, callback, setView, closeDialog } = useAuthDialogStore();
    const signedIn = useUserStore((state) => Boolean(state.user));
    const [totpLocked, setTOTPLocked] = useState(false);
    // 微信补注册需要由表单取消服务器端票据，不能从外层直接关闭。
    const locked = totpLocked || callback === "wechat";

    // 登录过程中会话切换会重挂整棵应用，使用提交时捕获的目标地址。
    const finish = () => {
        closeDialog();
        if (next && next !== currentPath()) navigate(next);
    };

    return (
        <AppModal
            flush
            centered
            open={open && (!signedIn || callback !== null)}
            closable={!locked}
            keyboard={!locked}
            mask={{ closable: !locked }}
            onCancel={locked ? undefined : closeDialog}
            footer={null}
            width="min(420px, calc(100vw - 32px))"
            className="auth-dialog"
            classNames={{ mask: "auth-dialog-mask" }}
            title={<span className="sr-only">{t("auth.panel.dialogLabel")}</span>}
            styles={{ header: { margin: 0, padding: 0 } }}
        >
            <div className="auth-dialog-form">
                <AuthPanel key={callback ?? view} view={view} callback={callback} onViewChange={signedIn ? closeDialog : setView} next={next ?? currentPath()} onAuthenticated={finish} onTOTPLock={setTOTPLocked} />
                <SiteComplianceFooter variant="auth" />
            </div>
        </AppModal>
    );
}
