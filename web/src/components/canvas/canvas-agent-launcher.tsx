import type { CanvasTheme } from "@/lib/canvas-theme";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useEffectiveCanvasAppearance, usePersonalAppearancePreferences } from "@/stores/use-appearance-preferences-store";
import { agentAvatarClipForState, agentAvatarStateForRunStatus, isAgentAvatarBundleManifest, type AgentAvatarBundleManifest } from "@/lib/canvas/agent-appearance";
import { type CSSProperties, memo, useEffect, useState } from "react";
import { useAgentLauncherPosition } from "./use-agent-launcher-position";
import { AGENT_LAUNCHER_COMPACT_VIEWPORT_WIDTH, AGENT_LAUNCHER_LABEL_CLEARANCE, resolveAgentLauncherAvatarHeight } from "@/lib/canvas/agent-launcher-position";
import { matchPath, useLocation } from "react-router";
import { workspacePagePath } from "@/lib/workspace-routes";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { Live2DAvatar } from "./live2d-avatar";
import { agentAvatarBundleFileURL, live2DModelURL } from "@/services/api/appearance";
import { AgentAvatarVideo } from "@/components/canvas/agent-avatar-video";
import { useThemePack } from "@/themes/use-theme-pack";
import { AgentOrb, agentOrbStateForAvatar } from "@/components/ui/agent-orb";
import { Maximize2, Minus } from "lucide-react";

// hidden 为 true 时入口保持挂载但不显示：Live2D 模型加载开销大，面板开合不能卸载它，
// 否则每次重新挂载都要重新下载模型并重建渲染上下文。隐藏期间形象动画暂停。
// props 都是基本值或稳定回调，memo 后面板输入、流式输出都不会带着它重渲染。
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
    const appearance = useEffectiveCanvasAppearance();
    const appearanceResolved = useAppearanceStore((state) => state.resolved);
    const appearanceRevision = useAppearanceStore((state) => state.appearance.revision);
    const pack = useThemePack();
    const { avatar: avatarPreference } = usePersonalAppearancePreferences();
    const themeCapsule = avatarPreference === "site" && pack?.launcher?.defaultForm === "capsule" && appearance.avatarType === "bundle" && !appearance.avatarBundleResourceId && appearance.avatarAssetScope !== "personal";
    const live = appearance.avatarType === "live2d" && Boolean(appearance.live2dResourceId && appearance.live2dEntry);
    const imageAvatar = appearance.avatarType === "image" && Boolean(appearance.avatarImage);
    const avatarState = agentAvatarStateForRunStatus(status);
    const assetScope = appearance.avatarAssetScope ?? "public";
    const bundleManifestURL = appearance.avatarBundleResourceId ? agentAvatarBundleFileURL(appearance.avatarBundleResourceId, "avatar.json", assetScope, appearanceRevision) : "/doll/avatar.json";
    const [bundleManifestState, setBundleManifestState] = useState<{ url: string; manifest: AgentAvatarBundleManifest | null } | null>(null);
    useEffect(() => {
        if (themeCapsule || appearance.avatarType !== "bundle") {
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
    }, [appearance.avatarType, bundleManifestURL, themeCapsule]);
    const currentBundleManifestState = bundleManifestState?.url === bundleManifestURL ? bundleManifestState : null;
    const bundleManifest = currentBundleManifestState?.manifest ?? null;
    const bundleManifestLoading = !themeCapsule && appearance.avatarType === "bundle" && currentBundleManifestState === null;
    const clip = bundleManifest ? agentAvatarClipForState(appearance, avatarState, bundleManifest) : "";
    const clipFile = bundleManifest?.clips[clip] || "";
    const mediaURL =
        !themeCapsule && appearance.avatarType === "bundle" && clipFile
            ? appearance.avatarBundleResourceId
                ? agentAvatarBundleFileURL(appearance.avatarBundleResourceId, clipFile, assetScope, appearanceRevision)
                : `/doll/${encodeURIComponent(clipFile)}`
            : "";
    const [mediaError, setMediaError] = useState(false);
    const [readyBundleURL, setReadyBundleURL] = useState("");
    useEffect(() => setMediaError(false), [mediaURL]);
    const [live2DError, setLive2DError] = useState("");
    const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
    useEffect(() => {
        const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
        window.addEventListener("resize", resize);
        return () => window.removeEventListener("resize", resize);
    }, []);
    const pathname = workspacePagePath(useLocation().pathname);
    const inParser = pathname === "/toolbox/media-parse";
    // 素材解析的操作区靠右，默认使用小入口。在这里展开不会改写其他页面的偏好。
    const [parserCollapsed, setParserCollapsed] = useState(true);
    const [preferredCollapsed, setCollapsed] = useState(readAgentLauncherCollapsed);
    const collapsed = inParser ? parserCollapsed : preferredCollapsed;
    const toggleCollapsed = () => {
        const next = !collapsed;
        if (next) setReadyBundleURL("");
        if (inParser) {
            setParserCollapsed(next);
            return;
        }
        setCollapsed(next);
        try {
            if (next) localStorage.setItem(AGENT_LAUNCHER_COLLAPSED_KEY, "1");
            else localStorage.removeItem(AGENT_LAUNCHER_COLLAPSED_KEY);
        } catch (error) {
            console.warn("Agent 形象收起状态无法保存", error);
        }
    };
    const media = Boolean(mediaURL && !mediaError);
    // 动作切换保留上一帧，只在首次加载或更换动画包时展示占位。
    const avatarLoading = !collapsed && (bundleManifestLoading || !appearanceResolved || (media && readyBundleURL !== bundleManifestURL));
    const showBuiltinPoster = appearanceResolved && !collapsed && appearance.avatarType === "bundle" && !appearance.avatarBundleResourceId && (bundleManifestLoading || media);
    const aspectRatio = live ? 0.75 : imageAvatar ? 0.72 : bundleManifest ? bundleManifest.width / bundleManifest.height : appearance.avatarType === "bundle" ? 480 / 432 : 1;
    const largeAvatar = live || media || bundleManifestLoading || imageAvatar;
    const inCanvasEditor = Boolean(matchPath("/canvas/:id", pathname));
    // 正文距右边缘 20px，额外留出滚动条和拖动热区。
    const capsule = themeCapsule && !inCanvasEditor && !collapsed && viewport.width >= 640;
    const compactOrb = themeCapsule && !capsule;
    const capsuleText = `问${appearance.agentName}`;
    const minRight = matchPath("/admin/channels", pathname) ? 44 : 0;
    // 收起后只留小圆球入口：不加载 Live2D / 动画，也不挡画布。位置以右下角为锚点，收起展开不跳位。
    const keepsAvatarSize = largeAvatar && !collapsed;
    const height = capsule ? 40 : compactOrb ? 48 : collapsed ? AGENT_LAUNCHER_COLLAPSED_SIZE : keepsAvatarSize ? resolveAgentLauncherAvatarHeight(appearance.avatarHeight, aspectRatio, viewport) : 64;
    const width = capsule ? Math.min(180, 52 + Array.from(capsuleText).length * 14) : compactOrb ? 48 : collapsed ? AGENT_LAUNCHER_COLLAPSED_SIZE : keepsAvatarSize ? Math.round(height * aspectRatio) : 64;
    const compactParser = inParser && viewport.width < AGENT_LAUNCHER_COMPACT_VIEWPORT_WIDTH && collapsed;
    const reserveLabel = inCanvasEditor && viewport.width >= AGENT_LAUNCHER_COMPACT_VIEWPORT_WIDTH && !themeCapsule && appearance.launcherLabel;
    const { position, dragging, handlers } = useAgentLauncherPosition(onOpen, width, height, inCanvasEditor, {
        minRight,
        minBottom: reserveLabel ? AGENT_LAUNCHER_LABEL_CLEARANCE : 0,
        defaultBottom: compactParser ? 20 : undefined,
    });
    const { onClick, onKeyDown, onDoubleClick, ...pointerHandlers } = handlers;
    // 大形象的外框大多是透明像素：外框不接收指针，只有身体热区可点、可拖，透明处的点击落到下面的页面。
    // 键盘聚焦与激活仍在按钮上；小圆球和默认 64px 入口整块可点。
    const bodyHitOnly = keepsAvatarSize;
    const hitInset = bodyHitOnly && (!avatarLoading || showBuiltinPoster) ? AGENT_LAUNCHER_HIT_INSET : null;
    const showToggle = !hidden && (largeAvatar || collapsed) && (!avatarLoading || showBuiltinPoster);
    return (
        <>
            <motion.button
                type="button"
                aria-label={`打开${appearance.agentName}`}
                title={live && live2DError ? live2DError : `${approvalPending ? "Agent 等待你的审批" : "打开 Agent 助手"} · 拖动可调整位置，聚焦后可用方向键移动`}
                className={cn(
                    "canvas-agent-launcher fixed z-[var(--z-panel-floating)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current/35",
                    dragging && "is-dragging",
                    collapsed && "is-collapsed",
                    capsule && "is-capsule",
                    compactOrb && "is-orb",
                    avatarLoading && "is-loading",
                    reducedMotion && "is-reduced-motion",
                    bodyHitOnly && "is-body-hit",
                    keepsAvatarSize && live && "canvas-agent-launcher-live2d",
                    keepsAvatarSize && (media || bundleManifestLoading || imageAvatar) && "canvas-agent-launcher-media",
                )}
                style={{ ...position, width, height, color: theme.node.text, "--canvas-agent-launcher-shadow": theme.spatial.shadow, ...(hidden ? { display: "none" } : null) } as CSSProperties}
                aria-hidden={hidden || undefined}
                tabIndex={hidden ? -1 : undefined}
                data-canvas-no-zoom
                onDragStart={(event) => event.preventDefault()}
                {...(bodyHitOnly ? null : pointerHandlers)}
                onClick={onClick}
                onKeyDown={onKeyDown}
                onDoubleClick={onDoubleClick}
                whileHover={reducedMotion || dragging ? undefined : { scale: 1.035 }}
                whileTap={reducedMotion || dragging ? undefined : { scale: 0.96 }}
                transition={{ duration: reducedMotion ? 0 : 0.18 }}
            >
                {hitInset ? <span className="canvas-agent-launcher-hit" aria-hidden="true" style={{ inset: `${hitInset.top * 100}% ${hitInset.side * 100}% ${hitInset.bottom * 100}%` }} {...pointerHandlers} /> : null}
                {showBuiltinPoster ? <img src="/doll/mascot-idle.webp" className="canvas-agent-launcher-poster" alt="" aria-hidden="true" draggable={false} width={320} height={288} /> : null}
                {capsule ? (
                    <>
                        <AgentOrb state={agentOrbStateForAvatar(avatarState)} size={22} />
                        <span className="canvas-agent-launcher-capsule-text">{capsuleText}</span>
                    </>
                ) : collapsed || compactOrb ? (
                    <AgentOrb state={agentOrbStateForAvatar(avatarState)} size={30} color="#7164f6" />
                ) : !appearanceResolved ? null : imageAvatar ? (
                    <img src={appearance.avatarImage} className="canvas-agent-launcher-image" alt="" aria-hidden="true" draggable={false} />
                ) : live ? (
                    <Live2DAvatar
                        url={live2DModelURL(appearance.live2dResourceId, appearance.live2dEntry, assetScope)}
                        width={width}
                        height={height}
                        reducedMotion={reducedMotion}
                        fallback={<AgentOrb state={agentOrbStateForAvatar(avatarState)} size={50} color="#7164f6" />}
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
                    <AgentOrb state={agentOrbStateForAvatar(avatarState)} size={50} color="#7164f6" />
                )}
                {avatarLoading ? (
                    <span className="canvas-agent-launcher-label canvas-agent-launcher-loading" role="status" aria-busy="true" {...pointerHandlers}>
                        <span className="canvas-agent-launcher-loading-dots" aria-hidden="true">
                            <span />
                            <span />
                            <span />
                        </span>
                        <span aria-hidden="true">正在唤醒…</span>
                        <span className="sr-only">正在加载助手形象</span>
                    </span>
                ) : !themeCapsule && appearance.launcherLabel && !collapsed ? (
                    <span className="canvas-agent-launcher-label">{appearance.launcherLabel}</span>
                ) : null}
                {live && live2DError ? (
                    <span className="sr-only" role="status">
                        {live2DError}
                    </span>
                ) : null}
                {!avatarLoading ? <span className={cn("canvas-agent-launcher-status", approvalPending && "is-pending")} style={{ "--canvas-agent-status-color": statusColor } as CSSProperties} /> : null}
                {approvalPending ? <span className="canvas-agent-launcher-badge">待审批</span> : null}
            </motion.button>
            {showToggle ? (
                <button
                    type="button"
                    className="canvas-agent-launcher-toggle fixed z-[calc(var(--z-panel-floating)+1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current/35"
                    // 只有身体热区可点时，按钮贴在热区左上角，而不是悬在透明外框的角上。
                    style={{ right: position.right + width * (1 - (hitInset?.side ?? 0)) - 14, bottom: position.bottom + height * (1 - (hitInset?.top ?? 0)) - 14, color: theme.node.text } as CSSProperties}
                    aria-label={collapsed ? `展开${appearance.agentName}形象` : `收起${appearance.agentName}形象`}
                    aria-pressed={collapsed}
                    title={collapsed ? "展开形象" : "收起形象，只保留小入口"}
                    data-canvas-no-zoom
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                        event.stopPropagation();
                        toggleCollapsed();
                    }}
                >
                    {collapsed ? <Maximize2 className="size-3" aria-hidden="true" /> : <Minus className="size-3" aria-hidden="true" />}
                </button>
            ) : null}
        </>
    );
});

const AGENT_LAUNCHER_COLLAPSED_KEY = "canvas:agent-launcher-collapsed:v1";
const AGENT_LAUNCHER_COLLAPSED_SIZE = 48;
/** 大形象身体热区相对外框的内缩比例（上 / 左右 / 下），大致覆盖人物躯干与头部。 */
const AGENT_LAUNCHER_HIT_INSET = { top: 0.15, side: 0.22, bottom: 0.04 };

function readAgentLauncherCollapsed() {
    try {
        return localStorage.getItem(AGENT_LAUNCHER_COLLAPSED_KEY) === "1";
    } catch {
        return false;
    }
}
