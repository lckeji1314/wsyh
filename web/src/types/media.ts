export type ReferenceVideo = {
    metadata?: Record<string, unknown>;
    id: string;
    name: string;
    type: string;
    url: string;
    storageKey?: string;
    role?: "reference" | "first_frame" | "last_frame";
    slotKey?: string;
    bytes?: number;
    width?: number;
    height?: number;
    durationMs?: number;
};

export type ReferenceAudio = {
    metadata?: Record<string, unknown>;
    id: string;
    name: string;
    type: string;
    url: string;
    storageKey?: string;
    role?: "reference" | "first_frame" | "last_frame";
    slotKey?: string;
    bytes?: number;
    durationMs?: number;
};
