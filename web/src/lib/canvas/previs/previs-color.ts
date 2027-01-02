const HEX_COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function normalizePrevisHexColor(value: string, fallback = "#ffffff"): string {
    const trimmed = value.trim().toLowerCase();
    if (!HEX_COLOR_PATTERN.test(trimmed)) return fallback;
    if (trimmed.length === 4) {
        return `#${trimmed
            .slice(1)
            .split("")
            .map((part) => part + part)
            .join("")}`;
    }
    return trimmed;
}

export function normalizePrevisHexDraft(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "#";
    return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}
