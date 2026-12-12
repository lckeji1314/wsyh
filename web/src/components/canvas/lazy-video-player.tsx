import { lazySurface } from "@/components/ui/lazy-surface";

export const VideoPlayer = lazySurface(async () => (await import("@/components/video-player")).VideoPlayer);
