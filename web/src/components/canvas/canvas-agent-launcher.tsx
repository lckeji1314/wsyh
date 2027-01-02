import type { CanvasTheme } from "@/lib/canvas-theme";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useEffectiveCanvasAppearance } from "@/stores/use-appearance-preferences-store";
import { agentAvatarClipForState, agentAvatarStateForRunStatus, isAgentAvatarBundleManifest, type AgentAvatarBundleManifest } from "@/lib/canvas/agent-appearance";
import { type CSSProperties, memo, useEffect, useState } from "react";
import { useAgentLauncherPosition } from "./use-agent-launcher-position";
import { AGENT_LAUNCHER_COMPACT_VIEWPORT_WIDTH, AGENT_LAUNCHER_LABEL_CLEARANCE, resolveAgentLauncherAvatarHeight } from "@/lib/canvas/agent-launcher-position";
import { matchPath, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { workspacePagePath } from "@/lib/workspace-routes";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { Live2DAvatar } from "./live2d-avatar";
import { agentAvatarBundleFileURL, live2DModelURL } from "@/services/api/appearance";
import { AgentAvatarVideo } from "@/components/canvas/agent-avatar-video";

// hidden 为 true 时入口保持挂载但不显示：Live2D 模型加载开销大，面板开合不能卸载它，
// 否则每次重新挂载都要重新下载模型并重建渲染上下文。隐藏期间形象动画暂停。
// 仅展示后台配置的形象角色（Live2D 或状态动画角色包），不再提供缩小为悬浮球或悬浮球兜底。
export const AgentLauncher = memo(function AgentLauncher({
    theme,
    statusColor,
    approvalPending,
    reducedMotion,
    status,
    hidden = false,
    onOpen,
}: {
    theme: CanvasTheme;
    statusColor: string;
    approvalPending: boolean;
    reducedMotion: boolean;
    status: string;
    hidden?: boolean;
    onOpen: () => void;
}) {
    const { t } = useTranslation();
    const appearance = useEffectiveCanvasAppearance();
    const appearanceResolved = useAppearanceStore((state) => state.resolved);
    const appearanceRevision = useAppearanceStore((state) => state.appearance.revision);
    const [live2DError, setLive2DError] = useState("");
    const configuredLive2D = appearance.avatarType === "live2d" && Boolean(appearance.live2dResourceId && appearance.live2dEntry);
    useEffect(() => setLive2DError(""), [appearance.live2dEntry, appearance.live2dResourceId]);
    const live = configuredLive2D && !live2DError;
    const avatarState = agentAvatarStateForRunStatus(status);
    const useBundle = !live;
    const bundleManifestURL = !configuredLive2D && appearance.avatarBundleResourceId ? agentAvatarBundleFileURL(appearance.avatarBundleResourceId, "avatar.json", "public", appearanceRevision) : "/doll/avatar.json";
    const [bundleManifestState, setBundleManifestState] = useState<{ url: string; manifest: AgentAvatarBundleManifest | null } | null>(null);
    useEffect(() => {
        if (!useBundle) {
            setBundleManifestState(null);
            return;
        }
        const controller = new AbortController();
        void (async () => {
            try {
                const response = await fetch(bundleManifestURL, { credentials: "include", signal: controller.signal });
                if (!response.ok) throw new Error(`无法读取 Agent 动画包（HTTP ${response.status}）`);
                const manifest: unknown = await response.json();
                if (!isAgentAvatarBundleManifest(manifest)) throw new Error("avatar.json 格式无效");
                setBundleManifestState({ url: bundleManifestURL, manifest });
            } catch {
                if (!controller.signal.aborted) setBundleManifestState({ url: bundleManifestURL, manifest: null });
            }
        })();
        return () => controller.abort();
    }, [bundleManifestURL, useBundle]);
    const currentBundleManifestState = bundleManifestState?.url === bundleManifestURL ? bundleManifestState : null;
    const bundleManifest = currentBundleManifestState?.manifest ?? null;
    const bundleManifestLoading = useBundle && currentBundleManifestState === null;
    const clip = bundleManifest ? agentAvatarClipForState(appearance, avatarState, bundleManifest) : "";
    const clipFile = bundleManifest?.clips[clip] || "";
    const mediaURL = useBundle && clipFile ? (!configuredLive2D && appearance.avatarBundleResourceId ? agentAvatarBundleFileURL(appearance.avatarBundleResourceId, clipFile, "public", appearanceRevision) : `/doll/${encodeURIComponent(clipFile)}`) : "";
    const [mediaError, setMediaError] = useState(false);
    const [readyBundleURL, setReadyBundleURL] = useState("");
    useEffect(() => setMediaError(false), [mediaURL]);
    const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
    useEffect(() => {
        const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
        window.addEventListener("resize", resize);
        return () => window.removeEventListener("resize", resize);
    }, []);
    const pathname = workspacePagePath(useLocation().pathname);
    const media = Boolean(mediaURL && !mediaError);
    // 动作切换保留上一帧，只在首次加载或更换动画包时展示占位。
    const avatarLoading = bundleManifestLoading || !appearanceResolved || (media && readyBundleURL !== bundleManifestURL);
    const showBuiltinPoster = appearanceResolved && useBundle && (!appearance.avatarBundleResourceId || configuredLive2D) && (bundleManifestLoading || media);
    const aspectRatio = live ? 0.75 : bundleManifest ? bundleManifest.width / bundleManifest.height : 480 / 432;
    const inCanvasEditor = Boolean(matchPath("/canvas/:id", pathname));
    const minRight = matchPath("/admin/channels", pathname) ? 44 : 0;
    const preferredAvatarHeight = inCanvasEditor ? appearance.avatarHeight : Math.min(appearance.avatarHeight, 108);
    const height = resolveAgentLauncherAvatarHeight(preferredAvatarHeight, aspectRatio, viewport);
    const width = Math.round(height * aspectRatio);
    const hasVisibleLabel = viewport.width >= AGENT_LAUNCHER_COMPACT_VIEWPORT_WIDTH && Boolean(appearance.launcherLabel);
    const reserveLabel = inCanvasEditor && hasVisibleLabel;
    const { position, dragging, handlers } = useAgentLauncherPosition(onOpen, width, height, inCanvasEditor, {
        minRight,
        minBottom: reserveLabel ? AGENT_LAUNCHER_LABEL_CLEARANCE : !inCanvasEditor && hasVisibleLabel ? 26 : 0,
        defaultBottom: inCanvasEditor ? undefined : 32,
    });
    const { onClick, onKeyDown, onDoubleClick, ...pointerHandlers } = handlers;
    // 角色形象外框大多是透明像素：外框不接收指针，只有身体热区可点、可拖，透明处的点击落到下面的页面。
    const hitInset = !avatarLoading || showBuiltinPoster ? AGENT_LAUNCHER_HIT_INSET : null;
    return (
        <motion.button
            type="button"
            aria-label={t("create.shell.openAgent", { name: appearance.agentName })}
            title={configuredLive2D && live2DError ? live2DError : t(approvalPending ? "create.shell.agentApprovalHint" : "create.shell.agentOpenHint")}
            className={cn(
                "canvas-agent-launcher is-body-hit fixed z-[var(--z-panel-floating)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current/35",
                !inCanvasEditor && "is-workspace-compact",
                dragging && "is-dragging",
                avatarLoading && "is-loading",
                reducedMotion && "is-reduced-motion",
                live ? "canvas-agent-launcher-live2d" : "canvas-agent-launcher-media",
            )}
            style={{ ...position, width, height, color: theme.node.text, "--canvas-agent-launcher-shadow": theme.spatial.shadow, ...(hidden ? { display: "none" } : null) } as CSSProperties}
            aria-hidden={hidden || undefined}
            tabIndex={hidden ? -1 : undefined}
            data-canvas-no-zoom
            onDragStart={(event) => event.preventDefault()}
            onClick={onClick}
            onKeyDown={onKeyDown}
            onDoubleClick={onDoubleClick}
            whileHover={reducedMotion || dragging ? undefined : { scale: 1.035 }}
            whileTap={reducedMotion || dragging ? undefined : { scale: 0.96 }}
            transition={{ duration: reducedMotion ? 0 : 0.18 }}
        >
            {hitInset ? <span className="canvas-agent-launcher-hit" aria-hidden="true" style={{ inset: `${hitInset.top * 100}% ${hitInset.side * 100}% ${hitInset.bottom * 100}%` }} {...pointerHandlers} /> : null}
            {showBuiltinPoster ? <img src="/doll/mascot-idle.webp" className="canvas-agent-launcher-poster" alt="" aria-hidden="true" draggable={false} width={320} height={288} /> : null}
            {!appearanceResolved ? null : live ? (
                <Live2DAvatar
                    url={live2DModelURL(appearance.live2dResourceId, appearance.live2dEntry, "public")}
                    width={width}
                    height={height}
                    reducedMotion={reducedMotion}
                    fallback={<img src="/doll/mascot-idle.webp" className="canvas-agent-launcher-image" alt="" aria-hidden="true" draggable={false} />}
                    onReady={() => setLive2DError("")}
                    onError={setLive2DError}
                />
            ) : mediaURL && !mediaError ? (
                <AgentAvatarVideo
                    src={mediaURL}
                    loop={!["completed", "failed", "cancelled", "rejected"].includes(avatarState)}
                    paused={hidden}
                    pauseDuringCanvasGesture
                    onReady={() => setReadyBundleURL(bundleManifestURL)}
                    onError={() => setMediaError(true)}
                />
            ) : bundleManifestLoading ? null : (
                <img src="/doll/mascot-idle.webp" className="canvas-agent-launcher-image" alt="" aria-hidden="true" draggable={false} />
            )}
            {avatarLoading ? (
                <span className="canvas-agent-launcher-label canvas-agent-launcher-loading" role="status" aria-busy="true" {...pointerHandlers}>
                    <span className="canvas-agent-launcher-loading-dots" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                    </span>
                    <span aria-hidden="true">{t("create.shell.agentWaking")}</span>
                    <span className="sr-only">{t("create.shell.agentLoading")}</span>
                </span>
            ) : appearance.launcherLabel ? (
                <span className="canvas-agent-launcher-label">{appearance.launcherLabel}</span>
            ) : null}
            {configuredLive2D && live2DError ? (
                <span className="sr-only" role="status">
                    {live2DError}
                </span>
            ) : null}
            {!avatarLoading ? <span className={cn("canvas-agent-launcher-status", approvalPending && "is-pending")} style={{ "--canvas-agent-status-color": statusColor } as CSSProperties} /> : null}
            {approvalPending ? <span className="canvas-agent-launcher-badge">{t("create.shell.agentPending")}</span> : null}
        </motion.button>
    );
});

/** 大形象身体热区相对外框的内缩比例（上 / 左右 / 下），大致覆盖人物躯干与头部。 */
const AGENT_LAUNCHER_HIT_INSET = { top: 0.15, side: 0.22, bottom: 0.04 };
