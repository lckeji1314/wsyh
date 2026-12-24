export const DEFAULT_USER_AVATARS = [
    { id: "person", label: "昵称头像" },
    { id: "director", label: "导演" },
    { id: "camera", label: "摄影师" },
    { id: "cat", label: "小猫" },
    { id: "rabbit", label: "小兔" },
    { id: "robot", label: "机器人" },
    { id: "rocket", label: "探索者" },
    { id: "sparkles", label: "灵感" },
] as const;

export type DefaultUserAvatarID = (typeof DEFAULT_USER_AVATARS)[number]["id"];

export const AVATAR_INITIAL_PALETTE = ["#334155", "#505D82", "#38666A", "#665D80"] as const;

const PHONE_LIKE_PATTERN = /^\+?\d[\d\s\-*]{4,}$/;
const MASKED_PHONE_PATTERN = /^1\d{2}\*{2,}\d{2,}$/;

export function isDefaultUserAvatarID(value: unknown): value is DefaultUserAvatarID {
    return DEFAULT_USER_AVATARS.some((avatar) => avatar.id === value);
}

export function resolveUserAvatarColor(seed?: string | null): string {
    const normalized = (seed || "").trim();
    if (!normalized) return AVATAR_INITIAL_PALETTE[0];
    let hash = 2166136261;
    for (let i = 0; i < normalized.length; i += 1) {
        hash ^= normalized.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return AVATAR_INITIAL_PALETTE[(hash >>> 0) % AVATAR_INITIAL_PALETTE.length];
}

export function resolveUserAvatarInitial(user: { displayName?: string | null; username?: string | null }): string | null {
    for (const raw of [user.displayName, user.username]) {
        const candidate = (raw || "").trim();
        if (!candidate) continue;
        if (candidate.includes("@") || PHONE_LIKE_PATTERN.test(candidate) || MASKED_PHONE_PATTERN.test(candidate)) continue;
        const match = candidate.match(/[\u3400-\u9fff\uf900-\ufaffA-Za-z]/);
        if (match) return match[0].toUpperCase();
    }
    return null;
}
