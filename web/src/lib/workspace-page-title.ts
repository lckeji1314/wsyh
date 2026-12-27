const PAGE_TITLE_KEYS: Record<string, string> = {
    create: "nav.pageTitles.home",
    projects: "nav.pageTitles.projects",
    canvas: "nav.pageTitles.canvas",
    tasks: "nav.pageTitles.tasks",
    assets: "nav.pageTitles.assets",
    skills: "nav.pageTitles.skills",
    plugins: "nav.pageTitles.plugins",
    mcp: "nav.pageTitles.mcp",
    settings: "nav.pageTitles.settings",
    ecommerce: "nav.sidebar.ecommerce",
    remake: "nav.sidebar.remake",
    "digital-human": "nav.sidebar.digitalHuman",
    referral: "shell.account.referral",
};
const TOOLBOX_TITLE_KEYS: Record<string, string> = {
    image: "nav.pageTitles.toolboxImage",
    video: "nav.pageTitles.toolboxVideo",
    "media-parse": "nav.pageTitles.mediaParse",
};

/** 工作台路由对应的页面名称文案键：顶栏面包屑和浏览器标签页标题共用。未知路由返回 undefined。 */
export function workspacePageTitleKey(pathname: string) {
    const [slug, tool] = pathname.split("/").filter(Boolean);
    if (slug === "toolbox") return TOOLBOX_TITLE_KEYS[tool];
    return slug ? PAGE_TITLE_KEYS[slug] : "nav.pageTitles.home";
}
