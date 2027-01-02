import { lazy, Suspense, type ReactNode } from "react";
import { createBrowserRouter, Navigate, Outlet, redirectDocument, replace, useLocation, type RouteObject } from "react-router";
import { lazyAdminPage, registerAdminRoutePreloaders } from "@/pages/admin/admin-page-loader";

import { AuthDialogHost } from "@/components/auth/auth-dialog-host";
import { RequireAuth } from "@/components/auth/require-auth";
import { RequireSkillAdmin } from "@/components/auth/require-skill-admin";
// 功能开关守卫包在页面 Suspense 之外，懒加载会让整个工作区退回全屏加载页；体积很小，直接静态引入。
import { RequireFeature } from "@/components/auth/require-feature";
import { FullScreenLoader, WorkspaceRouteLoader } from "@/components/ui/aceternity/full-screen-loader";
import { translate } from "@/i18n";
import { UserLayout, workspaceRoutePages } from "@/lib/workspace-route-modules";
import { preloadableLazy } from "@/lib/preloadable-lazy";
import RouteErrorPage from "@/pages/route-error";
import { isGuestWorkspacePath } from "@/lib/guest-workspace";
import { teamIdFromPath } from "@/lib/team-query-keys";
import { mcpDevicesPath, workspacePagePath, workspaceTeamId } from "@/lib/workspace-routes";
import { bindAuthCallbackHistory } from "@/stores/use-auth-dialog-store";

const AuthScene = preloadableLazy<object>(() => import("@/pages/auth/auth-scene").then((module) => ({ default: module.AuthScene })));
const StudioOpening = preloadableLazy<object>(() => import("@/pages/projects/studio/studio-opening").then((module) => ({ default: module.StudioOpening })));
const CanvasRefreshShell = preloadableLazy<object>(() => import("@/pages/canvas/canvas-refresh-shell").then((module) => ({ default: module.CanvasRefreshShell })));

const AdminPage = preloadableLazy(() => import("@/pages/admin"));
const EcommerceManagementPage = lazyAdminPage(() => import("@/pages/admin/ecommerce-management-page"));
const EcommerceAgentConfigPage = lazyAdminPage(() => import("@/pages/admin/ecommerce-agent-config-page"));
const AnalyticsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.AnalyticsPage })));
const TrafficPage = lazyAdminPage(() => import("@/pages/admin/traffic/traffic-page"));
const AdminQualityIssuesPage = lazyAdminPage(() => import("@/pages/admin/quality/quality-issues-page"));
const AnnouncementsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.AnnouncementsPage })));
const BannerAnnouncementsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.BannerAnnouncementsPage })));
const StorageResourcesPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.StorageResourcesPage })));
const CreditOperationsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.CreditOperationsPage })));
const AccessSettingsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.AccessSettingsPage })));
const SMSSettingsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.SMSSettingsPage })));
const EmailSettingsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.EmailSettingsPage })));
const FeatureAvailabilityPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.FeatureAvailabilityPage })));
const AgentLessonsPage = lazyAdminPage(() => import("@/pages/admin/admin-route-pages").then((module) => ({ default: module.AgentLessonsPage })));
const ChannelsPage = lazyAdminPage(() => import("@/pages/admin/channels/channels-page"));
const RequestProtocolsPage = lazyAdminPage(() => import("@/pages/admin/request-protocols/protocols-page"));
const LogicalModelsPage = lazyAdminPage(() => import("@/pages/admin/logical-models/logical-models-page"));
const AdminPluginsPage = lazyAdminPage(() => import("@/pages/admin/plugins/plugins-page"));
const AdminOfficialAssetsPage = lazyAdminPage(() => import("@/pages/admin/official-assets-page"));
const AdminOfficialAssetRecommendationsPage = lazyAdminPage(() => import("@/pages/admin/official-asset-recommendations-page"));
const AdminMCPPage = lazyAdminPage(() => import("@/pages/admin/mcp/mcp-page"));
const SkillCurationPage = lazyAdminPage(() => import("@/pages/admin/skill-curation-page"));
const AdminSkillsPage = lazyAdminPage(() => import("@/pages/admin/skills/skills-page"));
const AdminSkillUpdatesPage = lazyAdminPage(() => import("@/pages/admin/skills/skill-updates-page"));
const AdminSkillWorkbenchPage = lazyAdminPage(() => import("@/pages/admin/skills/admin-skill-workbench-page"));
const AdminPaymentsPage = lazyAdminPage(() => import("@/pages/admin/payments/payments-page"));
const LogsPage = lazyAdminPage(() => import("@/pages/admin/logs/logs-page"));
const LoginLogsPage = lazyAdminPage(() => import("@/pages/admin/login-logs/login-logs-page"));
const EmailLogsPage = lazyAdminPage(() => import("@/pages/admin/email-logs/email-logs-page"));
const RuntimePolicySettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/runtime-policy-settings-page"));
const AppearanceSettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/appearance-settings-page"));
const DrawingEngineSettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/drawing-engine-settings-page"));
const StorageSettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/storage-settings-page"));
const DatabaseBackupSettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/database-backup-settings-page"));
const ArkPrivateAssetsSettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/ark-private-assets-settings-page"));
const ResponseInterceptionSettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/response-interception-settings-page"));
const ThirdPartySettingsPage = lazyAdminPage(() => import("@/pages/admin/settings/libtv-settings-page"));
const WorkbenchToolsPage = lazyAdminPage(() => import("@/pages/admin/workbench-tools/workbench-tools-page"));
const AdminInspirationsPage = lazyAdminPage(() => import("@/pages/admin/inspirations/inspirations-page"));
const PoseLibraryAdminPage = lazyAdminPage(() => import("@/pages/admin/pose-library/pose-library-page"));
const SystemUpdatePage = lazyAdminPage(() => import("@/pages/admin/settings/system-update-page"));
const SystemPerformancePage = lazyAdminPage(() => import("@/pages/admin/settings/system-performance-page"));
const StoryboardPromptsPage = lazyAdminPage(() => import("@/pages/admin/storyboard-prompts/storyboard-prompts-page"));
const AdminFeedbacksPage = lazyAdminPage(() => import("@/pages/admin/feedbacks/feedbacks-page"));
const UsersPage = lazyAdminPage(() => import("@/pages/admin/users/users-page"));
const UserGroupsPage = lazyAdminPage(() => import("@/pages/admin/user-groups/user-groups-page"));
const AssetsPage = workspaceRoutePages.assets;
const CanvasPage = workspaceRoutePages.canvas;
const CanvasProjectPage = workspaceRoutePages.canvasProject;
const SharedCanvasPage = preloadableLazy(() => import("@/pages/canvas/shared"));
const SharedInspirationPage = preloadableLazy(() => import("@/pages/inspirations/shared"));
const ArkPortraitResultPage = preloadableLazy(() => import("@/pages/ark-portrait-result"));
const CreatePage = workspaceRoutePages.create;
const EcommercePage = workspaceRoutePages.ecommerce;
const RemakePage = workspaceRoutePages.remake;
const DigitalHumanPage = workspaceRoutePages.digitalHuman;
const MediaParsePage = workspaceRoutePages.mediaParse;
const NotFound = preloadableLazy(() => import("@/pages/not-found"));
const SkillsPage = workspaceRoutePages.skills;
const SkillWorkbenchPage = workspaceRoutePages.skillWorkbench;
const PluginsPage = workspaceRoutePages.plugins;
const MCPPage = workspaceRoutePages.mcp;
const EagleLibraryPage = workspaceRoutePages.eagleLibrary;
const BridgePairPage = workspaceRoutePages.bridgePair;
const TasksPage = workspaceRoutePages.tasks;
const ProjectsPage = workspaceRoutePages.projects;
const ProjectDetailPage = workspaceRoutePages.projectDetail;
const ProjectCreatePage = workspaceRoutePages.projectCreate;
const SettingsPage = workspaceRoutePages.settings;
const ReferralPage = workspaceRoutePages.referral;
const AdminReferralPage = lazyAdminPage(() => import("@/pages/admin/referral/referral-admin-page"));

registerAdminRoutePreloaders({
    "/admin": AnalyticsPage,
    "/admin/traffic": TrafficPage,
    "/admin/quality-issues": AdminQualityIssuesPage,
    "/admin/settings/system-performance": SystemPerformancePage,
    "/admin/logs": LogsPage,
    "/admin/login-logs": LoginLogsPage,
    "/admin/email-logs": EmailLogsPage,
    "/admin/users": UsersPage,
    "/admin/user-groups": UserGroupsPage,
    "/admin/payments": AdminPaymentsPage,
    "/admin/redemption-codes": AdminPaymentsPage,
    "/admin/credit-operations": CreditOperationsPage,
    "/admin/referral": AdminReferralPage,
    "/admin/channels": ChannelsPage,
    "/admin/request-protocols": RequestProtocolsPage,
    "/admin/models": LogicalModelsPage,
    "/admin/skills": AdminSkillsPage,
    "/admin/skill-updates": AdminSkillUpdatesPage,
    "/admin/skill-curation": SkillCurationPage,
    "/admin/agent-lessons": AgentLessonsPage,
    "/admin/plugins": AdminPluginsPage,
    "/admin/mcp": AdminMCPPage,
    "/admin/ecommerce/agent": EcommerceAgentConfigPage,
    "/admin/ecommerce/library": EcommerceManagementPage,
    "/admin/ecommerce/library/skills": EcommerceManagementPage,
    "/admin/ecommerce/library/categories": EcommerceManagementPage,
    "/admin/workbench-tools": WorkbenchToolsPage,
    "/admin/prompt-templates": StoryboardPromptsPage,
    "/admin/official-assets": AdminOfficialAssetsPage,
    "/admin/official-asset-recommendations": AdminOfficialAssetRecommendationsPage,
    "/admin/inspirations": AdminInspirationsPage,
    "/admin/pose-library": PoseLibraryAdminPage,
    "/admin/announcements": AnnouncementsPage,
    "/admin/banner-announcements": BannerAnnouncementsPage,
    "/admin/feedbacks": AdminFeedbacksPage,
    "/admin/settings/appearance": AppearanceSettingsPage,
    "/admin/settings/features": FeatureAvailabilityPage,
    "/admin/settings/access": AccessSettingsPage,
    "/admin/settings/sms": SMSSettingsPage,
    "/admin/settings/email": EmailSettingsPage,
    "/admin/settings/drawing-engine": DrawingEngineSettingsPage,
    "/admin/settings/storage": StorageSettingsPage,
    "/admin/resources": StorageResourcesPage,
    "/admin/settings/ark-private-assets": ArkPrivateAssetsSettingsPage,
    "/admin/settings/database-backup": DatabaseBackupSettingsPage,
    "/admin/settings/runtime-policy": RuntimePolicySettingsPage,
    "/admin/settings/response-interception": ResponseInterceptionSettingsPage,
    "/admin/settings/third-party": ThirdPartySettingsPage,
    "/admin/settings/system-update": SystemUpdatePage,
});

const TeamsPage = preloadableLazy(() => import("@/pages/teams"));
const TeamWorkspacePage = preloadableLazy<object>(() => import("@/pages/teams").then((module) => ({ default: module.TeamWorkspacePage })));
const TeamMembersPage = preloadableLazy<object>(() => import("@/pages/teams/members").then((module) => ({ default: module.TeamMembersPane })));
const TeamWalletPage = preloadableLazy<object>(() => import("@/pages/teams/wallet").then((module) => ({ default: module.TeamWalletPane })));

function deferred(element: ReactNode, fallback: ReactNode = <WorkspaceRouteLoader />) {
    return <Suspense fallback={fallback}>{element}</Suspense>;
}

function fullScreenDeferred(element: ReactNode) {
    return <Suspense fallback={<WorkspaceOpening />}>{element}</Suspense>;
}

function WorkspaceOpening() {
    return <FullScreenLoader label={translate("create.shell.openingWorkspace")} detail={translate("create.shell.preparingPage")} />;
}

function redirectWorkbench(request: Request, mode: "image-tools" | "video") {
    const source = new URL(request.url).searchParams;
    const params = new URLSearchParams({ mode });
    for (const key of ["tool", "preset", "ref"]) {
        const value = source.get(key);
        if (value) params.set(key, value);
    }
    return replace(`/ecommerce?${params}`);
}

function BridgeRedirect() {
    const location = useLocation();
    return <Navigate to={mcpDevicesPath(location)} replace />;
}

function AuthenticatedWorkspaceLayout() {
    const { pathname, search } = useLocation();
    const sharedInspiration = new URLSearchParams(search).get("inspiration");
    if (sharedInspiration && ["/", "/create"].includes(workspacePagePath(pathname))) {
        return <Navigate to={`/inspirations/${encodeURIComponent(sharedInspiration)}`} replace />;
    }
    const isCanvasProjectRoute = workspacePagePath(pathname).startsWith("/canvas/");
    const fallback = isCanvasProjectRoute ? <CanvasRefreshShell /> : <WorkspaceOpening />;
    return (
        <RequireAuth allowAnonymous={isGuestWorkspacePath(pathname)}>
            <Suspense fallback={fallback}>
                <UserLayout>
                    <Outlet />
                </UserLayout>
            </Suspense>
        </RequireAuth>
    );
}

function RootLayout() {
    return (
        <>
            <Outlet />
            <AuthDialogHost />
        </>
    );
}

/**
 * DEV 专用实验室路由。
 *
 * lazy(() => import(...)) 写在函数体内，而不是模块顶层常量：
 * 生产构建时 import.meta.env.DEV 被替换为 false，本函数随之不可达，
 * 摇树会连同其中的动态 import 一起删除，实验室代码不进入生产依赖图。
 * 若把 lazy 提到模块顶层，动态 import 会被静态分析成真实 chunk 并打进 dist。
 */
function devRoutes() {
    const FolderPreviewLab = lazy(() => import("@/pages/dev/folder-preview-lab"));
    const PrevisReproLab = lazy(() => import("@/pages/dev/previs-repro-lab"));
    const TestVoiceRecording = lazy(() => import("@/pages/test-voice-recording"));
    return [
        { path: "/dev/folders", element: fullScreenDeferred(<FolderPreviewLab />), errorElement: <RouteErrorPage /> },
        { path: "/dev/previs-repro", element: fullScreenDeferred(<PrevisReproLab />), errorElement: <RouteErrorPage /> },
        { path: "/test-voice-recording", element: <RequireAuth>{fullScreenDeferred(<TestVoiceRecording />)}</RequireAuth>, errorElement: <RouteErrorPage /> },
    ];
}

const routes: RouteObject[] = [
    { path: "/login", element: fullScreenDeferred(<AuthScene />), errorElement: <RouteErrorPage /> },
    { path: "/register", element: fullScreenDeferred(<AuthScene />), errorElement: <RouteErrorPage /> },
    { path: "/forgot-password", element: fullScreenDeferred(<AuthScene />), errorElement: <RouteErrorPage /> },
    { path: "/share/canvas/:token", element: fullScreenDeferred(<SharedCanvasPage />), errorElement: <RouteErrorPage /> },
    { path: "/inspirations/:inspirationId", element: deferred(<SharedInspirationPage />, <FullScreenLoader label={translate("create.hall.shared.opening")} />), errorElement: <RouteErrorPage /> },
    { path: "/inspirations/:inspirationId/canvas", element: fullScreenDeferred(<SharedCanvasPage />), errorElement: <RouteErrorPage /> },
    // H5 真人认证回跳页：多在未登录的手机上打开，不进入工作区登录守卫。
    { path: "/ark-portrait/result", element: fullScreenDeferred(<ArkPortraitResultPage />), errorElement: <RouteErrorPage /> },
    ...(import.meta.env.DEV ? devRoutes() : []),
    {
        element: <AuthenticatedWorkspaceLayout />,
        errorElement: <RouteErrorPage />,
        children: [
            { path: "/", element: deferred(<CreatePage />) },
            { path: "/create", element: deferred(<CreatePage />) },
            { path: "/ecommerce", element: <RequireAuth>{deferred(<EcommercePage />)}</RequireAuth> },
            { path: "/remake", element: <RequireAuth>{deferred(<RemakePage />)}</RequireAuth> },
            { path: "/digital-human", element: <RequireAuth>{deferred(<DigitalHumanPage />)}</RequireAuth> },
            { path: "/toolbox/image", loader: ({ request }) => redirectWorkbench(request, "image-tools") },
            { path: "/toolbox/video", loader: ({ request }) => redirectWorkbench(request, "video") },
            { path: "/toolbox/media-parse", element: <RequireAuth>{deferred(<MediaParsePage />)}</RequireAuth> },
            {
                path: "/tasks",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="taskCenterEnabled">{deferred(<TasksPage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            { path: "/assets", element: <RequireAuth>{deferred(<AssetsPage />)}</RequireAuth> },
            {
                path: "/teams",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="teamsEnabled">{deferred(<TeamsPage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/teams/:teamId",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="teamsEnabled">{deferred(<TeamWorkspacePage />)}</RequireFeature>
                    </RequireAuth>
                ),
                children: [
                    { index: true, element: <Navigate to="canvas" replace /> },
                    { path: "canvas", element: deferred(<CanvasPage />) },
                    { path: "canvas/:id", element: deferred(<CanvasProjectPage />, <CanvasRefreshShell />) },
                    { path: "assets", element: deferred(<AssetsPage />) },
                    { path: "create", element: <RequireFeature feature="creditsEnabled">{deferred(<CreatePage />)}</RequireFeature> },
                    { path: "members", element: deferred(<TeamMembersPage />) },
                    { path: "wallet", element: <RequireFeature feature="creditsEnabled">{deferred(<TeamWalletPage />)}</RequireFeature> },
                    { path: "*", element: deferred(<NotFound />) },
                ],
            },
            { path: "/skills", element: <RequireAuth>{deferred(<SkillsPage />)}</RequireAuth> },
            { path: "/skills/:skillId/edit", element: <RequireSkillAdmin>{deferred(<SkillWorkbenchPage />)}</RequireSkillAdmin> },
            {
                path: "/plugins",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="pluginCenterEnabled">{deferred(<PluginsPage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            { path: "/mcp", element: <RequireAuth>{deferred(<MCPPage />)}</RequireAuth> },
            {
                path: "/plugins/eagle",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="pluginCenterEnabled">{deferred(<EagleLibraryPage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/bridge",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="localBridgeEnabled">
                            <BridgeRedirect />
                        </RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/bridge/pair",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="localBridgeEnabled">{deferred(<BridgePairPage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/wallet",
                element: <RequireAuth>{null}</RequireAuth>,
            },
            { path: "/settings", element: <RequireAuth>{deferred(<SettingsPage />)}</RequireAuth> },
            { path: "/referral", element: <RequireAuth>{deferred(<ReferralPage />)}</RequireAuth> },
            {
                path: "/projects",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="shortDramaEnabled">{deferred(<ProjectsPage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/projects/new",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="shortDramaEnabled">{deferred(<ProjectCreatePage />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/projects/:projectId",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="shortDramaEnabled">{deferred(<ProjectDetailPage />, <StudioOpening />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            {
                path: "/projects/:projectId/e/:episodeId",
                element: (
                    <RequireAuth>
                        <RequireFeature feature="shortDramaEnabled">{deferred(<ProjectDetailPage />, <StudioOpening />)}</RequireFeature>
                    </RequireAuth>
                ),
            },
            { path: "/projects/:projectId/*", element: <Navigate to=".." relative="path" replace /> },
            { path: "/canvas", element: <RequireAuth>{deferred(<CanvasPage />)}</RequireAuth> },
            {
                path: "/canvas/:id",
                element: (
                    <RequireAuth>
                        <CanvasProjectPage />
                    </RequireAuth>
                ),
            },
            {
                path: "/admin",
                element: <RequireAuth>{deferred(<AdminPage />)}</RequireAuth>,
                children: [
                    { index: true, element: <AnalyticsPage /> },
                    { path: "traffic", element: <TrafficPage /> },
                    { path: "quality-issues", element: <AdminQualityIssuesPage /> },
                    { path: "users", element: <UsersPage /> },
                    { path: "user-groups", element: <UserGroupsPage /> },
                    { path: "login-logs", element: <LoginLogsPage /> },
                    { path: "email-logs", element: <EmailLogsPage /> },
                    { path: "feedbacks", element: <AdminFeedbacksPage /> },
                    { path: "channels", element: <ChannelsPage /> },
                    { path: "request-protocols", element: <RequestProtocolsPage /> },
                    // 关闭前台模型只影响用户端模型来源；后台仍可进入，便于开启前先配置。
                    { path: "models", element: <LogicalModelsPage /> },
                    { path: "ecommerce", element: <Navigate to="/admin/ecommerce/agent" replace /> },
                    { path: "ecommerce/agent", element: <EcommerceAgentConfigPage /> },
                    { path: "ecommerce/library", element: <EcommerceManagementPage /> },
                    { path: "ecommerce/library/skills", element: <EcommerceManagementPage /> },
                    { path: "ecommerce/library/categories", element: <EcommerceManagementPage /> },
                    // 旧地址：知识库、Skills、品类并入「知识与技能」，小夜设置并入「电商 Agent 配置」
                    { path: "ecommerce/skills", element: <Navigate to="/admin/ecommerce/library/skills" replace /> },
                    { path: "ecommerce/categories", element: <Navigate to="/admin/ecommerce/library/categories" replace /> },
                    { path: "ecommerce-knowledge", element: <Navigate to="/admin/ecommerce/library" replace /> },
                    { path: "ecommerce-skills", element: <Navigate to="/admin/ecommerce/library/skills" replace /> },
                    { path: "ecommerce-categories", element: <Navigate to="/admin/ecommerce/library/categories" replace /> },
                    { path: "plugins", element: <AdminPluginsPage /> },
                    { path: "official-assets", element: <AdminOfficialAssetsPage /> },
                    { path: "official-asset-recommendations", element: <AdminOfficialAssetRecommendationsPage /> },
                    { path: "mcp", element: <AdminMCPPage /> },
                    { path: "workbench-tools", element: <WorkbenchToolsPage /> },
                    { path: "inspirations", element: <AdminInspirationsPage /> },
                    { path: "pose-library", element: <PoseLibraryAdminPage /> },
                    { path: "skills", element: <AdminSkillsPage /> },
                    { path: "skill-updates", element: <AdminSkillUpdatesPage /> },
                    { path: "skills/:skillId/edit", element: <AdminSkillWorkbenchPage /> },
                    { path: "skill-curation", element: <SkillCurationPage /> },
                    { path: "payments", element: <AdminPaymentsPage /> },
                    { path: "prompt-templates", element: <StoryboardPromptsPage /> },
                    { path: "storyboard-prompts", element: <Navigate to="/admin/prompt-templates" replace /> },
                    { path: "announcements", element: <AnnouncementsPage /> },
                    { path: "banner-announcements", element: <BannerAnnouncementsPage /> },
                    { path: "agent-lessons", element: <AgentLessonsPage /> },
                    { path: "resources", element: <StorageResourcesPage /> },
                    { path: "credit-operations", element: <CreditOperationsPage /> },
                    { path: "redemption-codes", element: <AdminPaymentsPage /> },
                    { path: "referral", element: <AdminReferralPage /> },
                    { path: "logs", element: <LogsPage /> },
                    { path: "settings", element: <Navigate to="runtime-policy" replace /> },
                    { path: "settings/appearance", element: <AppearanceSettingsPage /> },
                    { path: "settings/drawing-engine", element: <DrawingEngineSettingsPage /> },
                    { path: "settings/concurrency", element: <Navigate to="/admin/settings/runtime-policy" replace /> },
                    { path: "settings/runtime-policy", element: <RuntimePolicySettingsPage /> },
                    { path: "settings/features", element: <FeatureAvailabilityPage /> },
                    { path: "settings/access", element: <AccessSettingsPage /> },
                    { path: "settings/sms", element: <SMSSettingsPage /> },
                    { path: "settings/email", element: <EmailSettingsPage /> },
                    { path: "settings/storage", element: <StorageSettingsPage /> },
                    { path: "settings/database-backup", element: <DatabaseBackupSettingsPage /> },
                    { path: "settings/ark-private-assets", element: <ArkPrivateAssetsSettingsPage /> },
                    { path: "settings/response-interception", element: <ResponseInterceptionSettingsPage /> },
                    { path: "settings/third-party", element: <ThirdPartySettingsPage /> },
                    { path: "settings/system-update", element: <SystemUpdatePage /> },
                    { path: "settings/system-performance", element: <SystemPerformancePage /> },
                    { path: "settings/libtv", element: <Navigate to="/admin/settings/third-party" replace /> },
                ],
            },
        ],
    },
    { path: "*", element: fullScreenDeferred(<NotFound />) },
];

export const router = createBrowserRouter([
    {
        element: <RootLayout />,
        children: routes,
        loader: ({ request }) => (teamIdFromPath(new URL(request.url).pathname) !== workspaceTeamId ? redirectDocument(request.url) : null),
        shouldRevalidate: ({ nextUrl }) => teamIdFromPath(nextUrl.pathname) !== workspaceTeamId,
    },
]);

const unsubscribeAuthCallback = bindAuthCallbackHistory(router);
if (import.meta.hot) import.meta.hot.dispose(unsubscribeAuthCallback);
