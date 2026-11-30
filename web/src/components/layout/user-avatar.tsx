import { useEffect, useState, useSyncExternalStore } from "react";
import { Bot, Camera, Cat, CircleUserRound, Clapperboard, Rabbit, Rocket, Sparkles, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { isDefaultUserAvatarID, type DefaultUserAvatarID } from "@/lib/default-user-avatars";
import { resolveUserAvatarURL } from "@/lib/user-avatar-url";
import { apiBaseURL } from "@/services/api/request";
import { loadUserAvatar, peekUserAvatarCache, profileUserAvatarSource, subscribeUserAvatarCache } from "@/services/user-avatar-cache";
import { useUserStore, type LocalUser } from "@/stores/use-user-store";

const defaultAvatarIcons: Record<DefaultUserAvatarID, LucideIcon> = {
    person: CircleUserRound,
    director: Clapperboard,
    camera: Camera,
    cat: Cat,
    rabbit: Rabbit,
    robot: Bot,
    rocket: Rocket,
    sparkles: Sparkles,
};

export function UserAvatar({ user, className, iconClassName }: { user: LocalUser; className?: string; iconClassName?: string }) {
    const [failedSource, setFailedSource] = useState("");
    const avatarUrl = user.avatarMode === "default" ? "" : resolveUserAvatarURL(user.avatarUrl, apiBaseURL);
    const profileAvatar = Boolean(avatarUrl && user.avatarUrl?.startsWith("/api/auth/profile/avatar/"));
    const source = profileAvatar ? profileUserAvatarSource(user.id, user.avatarUrl, apiBaseURL) : null;
    const canLoad = useUserStore((state) => state.hydrated && state.user?.id === user.id && state.user.avatarMode !== "default" && state.user.avatarUrl === user.avatarUrl);
    const cachedURL = useSyncExternalStore(
        subscribeUserAvatarCache,
        () => peekUserAvatarCache(source?.key || ""),
        () => "",
    );
    const imageURL = profileAvatar ? cachedURL : avatarUrl;
    const DefaultAvatarIcon = defaultAvatarIcons[isDefaultUserAvatarID(user.avatarPreset) ? user.avatarPreset : "person"];

    useEffect(() => {
        setFailedSource("");
        if (!source || !canLoad) return;
        // The shared loader clears failed requests. A later mount can retry,
        // and its successful result should also update already mounted avatars.
        void loadUserAvatar(source).catch(() => {});
    }, [source?.key, canLoad, avatarUrl]);

    // 结构保持 button > span > svg：占位图标自动复用顶栏图标按钮的 18px/1.8 描边与配色合同；默认不套圆角容器，hover 由按钮背景反馈。
    return (
        <span className={cn("grid shrink-0 place-items-center overflow-hidden", className)}>
            {imageURL && failedSource !== imageURL ? (
                <img src={imageURL} alt="" referrerPolicy="no-referrer" className="size-full object-cover" onError={() => setFailedSource(imageURL)} />
            ) : (
                <DefaultAvatarIcon className={cn("size-full", iconClassName)} aria-hidden />
            )}
        </span>
    );
}
