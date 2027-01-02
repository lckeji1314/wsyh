import { useQuery } from "@tanstack/react-query";
import { Dropdown, type MenuProps } from "antd";
import { ChevronDown } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router";
import type { CanvasTool } from "@/lib/creation/canvas-tools";
import { creationToolGroups, resolveCreationTool } from "@/lib/creation/tool-destination";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { mediaParseQuery } from "@/services/api/media-parse";
import { useUserStore } from "@/stores/use-user-store";
import "./creation-tool-menu.css";

const CanvasToolPicker = lazy(async () => ({ default: (await import("./canvas-tool-picker")).CanvasToolPicker }));

export function CreationToolMenu({ disabled, onRequireLogin }: { disabled?: boolean; onRequireLogin: () => boolean }) {
    const navigate = useNavigate();
    const features = useUserStore((state) => state.features);
    const userId = useUserStore((state) => state.user?.id);
    const [open, setOpen] = useState(false);
    const [picker, setPicker] = useState<{ title: string; tool: CanvasTool; owner: string }>();
    const parser = useQuery({ ...mediaParseQuery, enabled: open && !workspaceTeamId });
    if (workspaceTeamId) return null;

    const routes = { ecommerceEnabled: features.ecommerceEnabled, imageWorkbenchEnabled: features.ecommerceEnabled && features.imageWorkbenchEnabled, videoWorkbenchEnabled: features.ecommerceEnabled && features.ecommerceVideoEnabled };
    const showParser = parser.data?.enabled === true && parser.data.home;
    const items: MenuProps["items"] = creationToolGroups(routes, showParser).map(({ label, titles }) => ({
        key: label,
        label,
        children: titles.map((title) => ({ key: title, label: title })),
    }));
    const select: MenuProps["onClick"] = ({ key }) => {
        setOpen(false);
        if (disabled || !onRequireLogin() || !userId) return;
        const target = resolveCreationTool(key, routes, showParser);
        if (target.kind === "page") navigate(target.to);
        if (target.kind === "canvas") setPicker({ title: key, tool: target.action, owner: userId });
    };
    return (
        <>
            <Dropdown menu={{ items, onClick: select }} trigger={["click"]} disabled={disabled} open={open && !disabled} onOpenChange={setOpen} placement="bottomRight">
                <button className="creation-tool-trigger" type="button" aria-haspopup="menu" aria-expanded={open && !disabled} disabled={disabled}>
                    工具
                    <ChevronDown size={14} aria-hidden />
                </button>
            </Dropdown>
            {picker && picker.owner === userId && (
                <Suspense fallback={null}>
                    <CanvasToolPicker tool={picker.tool} title={picker.title} onClose={() => setPicker(undefined)} />
                </Suspense>
            )}
        </>
    );
}
