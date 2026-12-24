import { useEffect, useState, useSyncExternalStore } from "react";
import { Bot, Camera, Cat, Clapperboard, Rabbit, Rocket, Sparkles, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { isDefaultUserAvatarID, resolveUserAvatarColor, resolveUserAvatarInitial, type DefaultUserAvatarID } from "@/lib/default-user-avatars";
import { resolveUserAvatarURL } from "@/lib/user-avatar-url";
import { apiBaseURL } from "@/services/api/request";
import { loadUserAvatar, peekUserAvatarCache, profileUserAvatarSource, subscribeUserAvatarCache } from "@/services/user-avatar-cache";
import { useUserStore, type LocalUser } from "@/stores/use-user-store";

const presetAvatarIcons: Record<Exclude<DefaultUserAvatarID, "person">, LucideIcon> = {
    director: Clapperboard,
    camera: Camera,
    cat: Cat,
    rabbit: Rabbit,
    robot: Bot,
    rocket: Rocket,
    sparkles: Sparkles,
};

function SolidPersonSilhouette({ className }: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={cn("size-[58%]", className)} aria-hidden="true">
            <circle cx="12" cy="8.25" r="3.75" />
            <path d="M4.75 19.25c0-3.45 3.25-5.75 7.25-5.75s7.25 2.3 7.25 5.75a.75.75 0 0 1-.75.75h-13a.75.75 0 0 1-.75-.75Z" />
        </svg>
    );
}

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
    const preset: DefaultUserAvatarID = isDefaultUserAvatarID(user.avatarPreset) ? user.avatarPreset : "person";

    useEffect(() => {
        setFailedSource("");
        if (!source || !canLoad) return;
        // The shared loader clears failed requests. A later mount can retry,
        // and its successful result should also update already mounted avatars.
        void loadUserAvatar(source).catch(() => {});
    }, [source?.key, canLoad, avatarUrl]);

    if (imageURL && failedSource !== imageURL) {
        return (
            <span data-avatar-kind="image" className={cn("grid shrink-0 place-items-center overflow-hidden rounded-full", className)}>
                <img src={imageURL} alt="" referrerPolicy="no-referrer" className="size-full object-cover" onError={() => setFailedSource(imageURL)} />
            </span>
        );
    }

    if (preset === "person") {
        const initial = resolveUserAvatarInitial(user);
        const backgroundColor = resolveUserAvatarColor(user.id || user.username || user.displayName);
        return (
            <span data-avatar-kind={initial ? "initial" : "silhouette"} className={cn("user-avatar-badge grid shrink-0 place-items-center overflow-hidden rounded-full select-none", className)} style={{ backgroundColor, color: "#ffffff" }}>
                {initial ? (
                    <span className="user-avatar-initial" aria-hidden="true">
                        {initial}
                    </span>
                ) : (
                    <SolidPersonSilhouette className={iconClassName} />
                )}
            </span>
        );
    }

    const DefaultAvatarIcon = presetAvatarIcons[preset];
    return (
        <span data-avatar-kind="preset" className={cn("grid shrink-0 place-items-center overflow-hidden rounded-full", className)}>
            <DefaultAvatarIcon className={cn("size-full", iconClassName)} aria-hidden />
        </span>
    );
}
