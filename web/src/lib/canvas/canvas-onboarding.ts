import { translate } from "@/i18n";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { ApiError } from "@/services/api/request";
import { applyRemoteCanvasOperations, getRemoteCanvasProject } from "@/services/api/user-data";
import { useUserStore } from "@/stores/use-user-store";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export const CANVAS_ONBOARDING_STEPS = [
    { id: "welcome", title: "这是你的练习画布", description: "亮起的区域可以直接操作。接下来练习添加、编辑和连接节点；不会自动生成内容或发送消息。", target: "[data-canvas-viewport]" },
    { id: "pan", title: "先移动一下视野", description: "按住空格，在空白处拖动；也可以用底部抓手工具。触控板双指滑动可以平移。", target: "[data-canvas-viewport]" },
    { id: "zoom", title: "放大、缩小与适应画布", description: "点这里调整缩放，或选择「适应画布」找回全部节点。鼠标滚轮和触控板捏合也能缩放。", target: ".canvas-zoom-controls" },
    { id: "text", title: "从＋添加文字节点", description: "点底部＋，再选「文本」。添加菜单会一起亮起，直接点击就能创建。", target: '[data-canvas-command="tool-add"]' },
    { id: "write", title: "给想法一个名字和内容", description: "点节点名称旁的铅笔改名；双击文字区域输入一句想法，也可点「放大编辑」使用完整编辑器。", target: "text-node" },
    { id: "move", title: "拖动节点安排位置", description: "拖动节点的空白表面或标题，把它放在左边，为接下来的图片节点留出空间。", target: "text-node" },
    { id: "image", title: "用右键添加图片节点", description: "在亮起的空白处右键，选择「添加节点 → 图片」。触屏可以使用底部＋，两处创建的是同一种节点。", target: "[data-canvas-viewport]" },
    { id: "connect", title: "让文字成为图片的参考", description: "从文字节点右侧的连接点，拖到图片节点左侧的连接点。两端和中间的拖动区域都可以操作。", target: "connection" },
    { id: "prompt", title: "为图片写提示词", description: "选中图片节点，在创作面板中描述主体、画面和风格。连入的文字可以作为参考；现在只写内容，不必发送。", target: '[data-onboarding-part="prompt"]' },
    { id: "model", title: "选择模型和生成参数", description: "打开模型菜单，按需求选择模型；再检查画幅、清晰度和数量。没有可用模型时可以先跳过。", target: '[data-onboarding-part="settings"]' },
    { id: "cost", title: "发送前查看费用", description: "这里显示预计消耗和发送按钮。主动发送才会开始真实生成并按模型计费，完成引导不需要点击发送。", target: ".canvas-node-generate" },
    { id: "agent", title: "认识 Agent，随时回来练习", description: "打开 Agent 可以讨论和整理画布，但本引导不会发送消息。以后从底部「新手引导」继续使用这张练习画布。", target: ".canvas-agent-launcher" },
] as const;

export type CanvasOnboardingStepId = (typeof CANVAS_ONBOARDING_STEPS)[number]["id"];
export type CanvasOnboardingProgress = { version: 2; canvasId: string; stepId: CanvasOnboardingStepId; status: "active" | "completed" };
const PROGRESS_KEY = "canvas-onboarding-v2";
const openingBySession = new Map<string, Promise<CanvasProject>>();

function requireScope(scope: string) {
    if (!scope.trim() || scope === "guest" || scope.startsWith("guest:team:")) throw new Error(translate("create.entryErrors.tutorialLogin"));
    return scope;
}

/** Scope determines identity across devices; the server still enforces document ownership. */
export async function canvasOnboardingProjectId(scope: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`canvas-onboarding:${requireScope(scope)}`));
    return `tutorial-${Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("")}`;
}

export function initialCanvasOnboardingProgress(canvasId: string): CanvasOnboardingProgress {
    return { version: 2, canvasId, stepId: "welcome", status: "active" };
}

export function parseCanvasOnboardingProgress(raw: string | null | undefined, canvasId: string): CanvasOnboardingProgress {
    try {
        const value: unknown = raw ? JSON.parse(raw) : null;
        if (value && typeof value === "object" && !Array.isArray(value)) {
            const candidate = value as Partial<CanvasOnboardingProgress>;
            if (candidate.version === 2 && candidate.canvasId === canvasId && (candidate.status === "active" || candidate.status === "completed") && CANVAS_ONBOARDING_STEPS.some((step) => step.id === candidate.stepId)) {
                return { version: 2, canvasId, stepId: candidate.stepId!, status: candidate.status };
            }
        }
    } catch {
        // Invalid or older progress does not modify the practice document.
    }
    return initialCanvasOnboardingProgress(canvasId);
}

export async function loadCanvasOnboardingProgress(scope: string, canvasId: string) {
    const raw = await localForageStorageForScope(requireScope(scope)).getItem(PROGRESS_KEY);
    return parseCanvasOnboardingProgress(raw, canvasId);
}

export async function saveCanvasOnboardingProgress(scope: string, progress: CanvasOnboardingProgress) {
    requireScope(scope);
    const session = captureUserSession();
    if (session.scope !== scope) throw new DOMException(translate("create.flow.accountChanged"), "AbortError");
    await localForageStorageForScope(scope).setItem(PROGRESS_KEY, JSON.stringify(progress));
    assertCurrentUserSession(session);
}

export function canvasOnboardingStepDone(step: CanvasOnboardingStepId, nodes: CanvasNodeData[], connections: CanvasConnection[], observed: { panned: boolean; zoomed: boolean; nodeMoved: boolean; modelChanged: boolean; assistantOpen: boolean }) {
    const textIds = new Set(nodes.filter((node) => node.type === CanvasNodeType.Text).map((node) => node.id));
    const images = nodes.filter((node) => node.type === CanvasNodeType.Image);
    if (step === "welcome" || step === "cost") return true;
    if (step === "pan") return observed.panned;
    if (step === "zoom") return observed.zoomed;
    if (step === "text") return textIds.size > 0;
    if (step === "write") return nodes.some((node) => node.type === CanvasNodeType.Text && Boolean(node.metadata?.content?.trim()));
    if (step === "move") return observed.nodeMoved;
    if (step === "image") return images.length > 0;
    if (step === "connect") return connections.some((connection) => textIds.has(connection.fromNodeId) && images.some((image) => image.id === connection.toNodeId));
    if (step === "prompt") return images.some((image) => Boolean((image.metadata?.composerContent || image.metadata?.prompt || "").trim()));
    if (step === "model") return observed.modelChanged;
    return observed.assistantOpen;
}

/** Called only after the entry confirmation; never reseeds an existing document. */
export function ensureCanvasOnboardingProject(): Promise<CanvasProject> {
    const user = useUserStore.getState();
    if (!user.hydrated || !user.user?.id || user.user.status !== "active") return Promise.reject(new Error(translate("create.entryErrors.tutorialLogin")));
    const session = captureUserSession();
    if (session.userId !== user.user.id) return Promise.reject(new DOMException(translate("create.entryErrors.accountSwitching"), "AbortError"));
    const key = `${session.scope}:${session.version}`;
    const pending = openingBySession.get(key);
    if (pending) return pending;
    const request = (async () => {
        const id = await canvasOnboardingProjectId(session.scope);
        assertCurrentUserSession(session);
        try {
            const { project } = await getRemoteCanvasProject(id);
            if (project.purpose !== "tutorial") throw new Error(translate("create.entryErrors.tutorialMismatch"));
        } catch (error) {
            assertCurrentUserSession(session);
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
            try {
                await applyRemoteCanvasOperations(id, {
                    mutationId: `tutorial-create-${crypto.randomUUID()}`,
                    baseRevision: 0,
                    operations: [{ type: "create_canvas", id, patch: { title: "新手练习画布", purpose: "tutorial", starterMode: "freeform", chatSessions: [], activeChatId: null, backgroundMode: "dots", showImageInfo: false, previsScenes: [] } }],
                });
            } catch (createError) {
                assertCurrentUserSession(session);
                // Another device may have created the same ID. Read it, never overwrite its work.
                if (!(createError instanceof ApiError) || createError.status !== 409) throw createError;
                const { project } = await getRemoteCanvasProject(id);
                if (project.purpose !== "tutorial") throw new Error(translate("create.entryErrors.tutorialMismatch"));
            }
        }
        assertCurrentUserSession(session);
        const { loadCanvasProjectForEditing } = await import("@/services/user-data-sync");
        assertCurrentUserSession(session);
        const project = await loadCanvasProjectForEditing(id);
        assertCurrentUserSession(session);
        if (!project || project.purpose !== "tutorial") throw new Error(translate("create.entryErrors.tutorialLoadFailed"));
        return project;
    })();
    openingBySession.set(key, request);
    const release = () => {
        if (openingBySession.get(key) === request) openingBySession.delete(key);
    };
    void request.then(release, release);
    return request;
}
