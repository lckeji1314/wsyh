import { Box, Clapperboard, ImageIcon, Mic } from "lucide-react";
import { NavLink } from "react-router";
import type { WorkbenchKind } from "@/services/api/workbench";
import { useUserStore } from "@/stores/use-user-store";

const MEDIA = [
    { kind: "image", label: "图片", feature: "imageWorkbenchEnabled", icon: ImageIcon },
    { kind: "video", label: "视频", feature: "videoWorkbenchEnabled", icon: Clapperboard },
    { kind: "audio", label: "音频", feature: "audioWorkbenchEnabled", icon: Mic },
    { kind: "model", label: "3D", feature: "modelWorkbenchEnabled", icon: Box },
] as const;

export function WorkbenchMediaTabs({ kind }: { kind: WorkbenchKind }) {
    const features = useUserStore((state) => state.features);
    return (
        <nav className="wb-media-tabs" aria-label="创作工具类型">
            {MEDIA.filter((item) => features[item.feature]).map(({ kind: value, label, icon: Icon }) => (
                <NavLink key={value} to={`/toolbox/${value}`} className={kind === value ? "is-active" : ""} aria-current={kind === value ? "page" : undefined}>
                    <Icon aria-hidden="true" />
                    <span>{label}</span>
                </NavLink>
            ))}
        </nav>
    );
}
