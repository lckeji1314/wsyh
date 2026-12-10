import { getPublicAppearance, type PublicAppearance } from "@/services/api/appearance";
import { commitPublicAppearance, DEFAULT_PUBLIC_APPEARANCE, useAppearanceStore } from "@/stores/use-appearance-store";

let refreshing: Promise<PublicAppearance | undefined> | undefined;

// A failed refresh must keep the last saved identity rather than restore defaults.
export function refreshPublicAppearance(fetchAppearance: () => Promise<PublicAppearance> = getPublicAppearance) {
    if (refreshing) return refreshing;
    refreshing = (async () => {
        const previous = useAppearanceStore.getState().appearance;
        try {
            const appearance = await fetchAppearance();
            if (useAppearanceStore.getState().appearance !== previous) return undefined;
            return commitPublicAppearance(appearance);
        } catch {
            return undefined;
        }
    })().finally(() => {
        refreshing = undefined;
    });
    return refreshing;
}

export async function resolvePublicAppearance(fetchAppearance: () => Promise<PublicAppearance> = getPublicAppearance) {
    try {
        return await fetchAppearance();
    } catch {
        return DEFAULT_PUBLIC_APPEARANCE;
    }
}

export async function bootstrapAppearance(fetchAppearance?: () => Promise<PublicAppearance>) {
    return commitPublicAppearance(await resolvePublicAppearance(fetchAppearance));
}
