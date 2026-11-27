import { App } from "antd";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router";

import { useAuthEntry } from "@/hooks/use-auth-entry";
import { copyPublicCanvasShare } from "@/services/api/canvas-share";
import type { CreationTemplate } from "@/services/api/creation-templates";
import { useUserStore } from "@/stores/use-user-store";

export function useCreationTemplateLaunch() {
    const navigate = useNavigate();
    const { message } = App.useApp();
    const user = useUserStore((state) => state.user);
    const { openAuth } = useAuthEntry();
    const [launchingId, setLaunchingId] = useState("");

    const launch = useCallback(
        async (template: CreationTemplate) => {
            if (launchingId) return;
            if (template.launchTarget !== "create" && !user) {
                openAuth({ preferDialog: true });
                return;
            }
            if (template.launchTarget === "workbench") {
                if (!template.workbenchToolId) {
                    message.error("模板尚未关联工作台工具");
                    return;
                }
                const params = new URLSearchParams({ tool: template.workbenchToolId, template: template.id });
                navigate(`/toolbox/${template.area === "video" ? "video" : "image"}?${params.toString()}`);
                return;
            }
            if (template.launchTarget === "create") {
                navigate(`/create?template=${encodeURIComponent(template.id)}`);
                return;
            }
            if (template.launchTarget === "ecommerce") {
                navigate(`/ecommerce?template=${encodeURIComponent(template.id)}`);
                return;
            }
            if (template.launchTarget === "canvas") {
                if (!template.canvasShareToken) {
                    message.error("模板画布尚未配置");
                    return;
                }
                setLaunchingId(template.id);
                try {
                    const project = await copyPublicCanvasShare(template.canvasShareToken);
                    navigate(`/canvas/${encodeURIComponent(project.id)}`);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "画布模板打开失败");
                } finally {
                    setLaunchingId("");
                }
            }
        },
        [launchingId, message, navigate, openAuth, user],
    );

    return { launch, launchingId };
}
