// Local browser fixture only. No production imports, real users, provider URLs or secrets.
// The caller handles the response envelope and rejects every unhandled model operation.
const imageLimit = 32 * 1024 * 1024;
const videoLimit = 200 * 1024 * 1024;
const ratios = ["1:1", "3:4", "4:5", "2:3", "9:16", "4:3", "16:9", "3:2"];
const features = {
    shortDramaEnabled: false,
    taskCenterEnabled: true,
    creditsEnabled: true,
    teamsEnabled: false,
    customChannelsEnabled: false,
    frontendModelsEnabled: false,
    pluginCenterEnabled: false,
    systemPluginsVisibleToUsers: false,
    localBridgeEnabled: false,
    imageWorkbenchEnabled: true,
    videoWorkbenchEnabled: true,
    ecommerceEnabled: true,
    ecommerceVideoEnabled: true,
    configured: true,
};
const capabilityConfig = {
    version: 1,
    text: {
        streaming: false,
        contextWindowTokens: 128000,
        maxOutputTokens: 16384,
        references: { promptMaxChars: 100000, maxImages: 24, maxImageBytes: imageLimit, maxVideos: 1, maxVideoBytes: videoLimit },
    },
    image: {
        references: { promptMaxChars: 32000, maxImages: 16, maxImageBytes: imageLimit, maskSupported: true },
        size: { parameter: "size", values: ["auto", ...ratios], default: "1:1", allowCustom: false },
        resolution: { supported: true, values: ["1k", "2k"], default: "1k" },
        quality: { supported: false, values: [], default: "auto" },
        transparentBackground: { supported: false, default: false },
        responseFormat: { supported: false },
        outputFormat: { supported: false },
        maxOutputs: 1,
    },
    video: {
        references: { promptMaxChars: 12000, minImages: 0, maxImages: 9, maxImageBytes: imageLimit, maxVideos: 1, maxVideoBytes: videoLimit, maxAudios: 0, maxAudioBytes: 0 },
        duration: { selection: "range", min: 1, max: 15, step: 1, default: 6 },
        ratios,
        defaultRatio: "9:16",
        resolutions: ["720p", "1080p"],
        defaultResolution: "720p",
        generateAudio: { supported: true, default: true },
        watermark: { supported: false, default: false },
        operations: ["text_to_video", "image_to_video", "reference_to_video"],
        defaultOperation: "text_to_video",
    },
};
// Simulated fixed unit, expressed in microcredits. Only used to verify UI price confirmation.
const unitPriceMicrocredits = 1_000_000;
const models = [
    ["vision", "text", "chat-completion", "QA 多模态策划"],
    ["image", "image", "openai-image", "QA 商品图"],
    ["video", "video", "volcengine-ark-video", "QA 商品视频"],
].map(([modelKey, capability, protocol, displayName], sortOrder) => ({
    id: "qa-" + modelKey,
    modelKey,
    displayName,
    capability,
    protocol,
    sortOrder,
    capabilityConfig,
    ...(capability === "text" ? { textWire: "chat-completion" } : {}),
    icon: "",
    available: true,
    pricingMode: "fixed_request",
    displayPrice: 1,
    priceLabel: "1 积分/次",
    priceTiers: [{ id: "qa-tier-" + modelKey, selector: {}, resolution: "*", videoSeconds: 0, billingMode: "fixed_request", unitPriceMicrocredits, inputTokenPriceMicrocredits: 0, outputTokenPriceMicrocredits: 0, cachedTokenPriceMicrocredits: 0 }],
}));
const vision = { channelId: "qa", channelModelId: "qa-vision", modelKey: "vision" };
const appearance = {
    schemaVersion: 1,
    brandName: "万世映画",
    brandSlug: "wsyh",
    authHeroTitle: "",
    authHeroDescription: "",
    logoUrl: "",
    darkLogoUrl: "",
    logoFrameEnabled: false,
    authVideoUrl: "",
    authVideoPosterUrl: "",
    authVideoAutoplay: false,
    seoTitle: "",
    seoDescription: "",
    seoKeywords: "",
    footerCopyright: "",
    icpFilingEnabled: false,
    icpFilingNumber: "",
    redeemPurchaseUrl: "",
    logoConfigured: false,
    darkLogoConfigured: false,
    authVideoConfigured: false,
    authVideoPosterConfigured: false,
    configured: true,
    revision: "qa",
};

export function shellResponse({ path, method, body }, ctx) {
    if (method === "POST") {
        if (path === "/traffic/events") return { accepted: Array.isArray(body?.events) ? body.events.length : 0 };
        if (path === "/model-catalog/quote") {
            if (body?.channelId !== "qa" || !models.some((model) => model.modelKey === body?.modelKey)) throw new Error("未配置该受控模型报价");
            return { quote: { logicalModelId: "", billingMode: "fixed_request", quantity: 1, amountMicrocredits: unitPriceMicrocredits, estimated: false } };
        }
        return undefined;
    }
    if (method !== "GET") return undefined;
    const userId = ctx.userId;
    const now = new Date().toISOString();
    switch (path) {
        case "/auth/session": {
            if (!userId) throw new Error("验收会话缺少临时账号");
            return {
                user: { id: userId, username: userId, displayName: "电商验收", role: "user", status: "active", createdAt: now, updatedAt: now },
                runtimeLimits: { activeTaskLimit: 5, resourceUploadMB: 200, storedFileGB: 4, recycleBinRetentionDays: 30 },
                features,
                referralAvailable: false,
                userGroup: null,
            };
        }
        case "/features":
            return { features };
        case "/public/appearance":
            return { appearance };
        case "/model-catalog":
            return { source: "system", channels: [{ id: "qa", name: "QA", displayName: "本地验收", models }] };
        case "/ecommerce/agent-setting":
            return { ...vision, vision };
        case "/wallet":
            return {
                account: {
                    userId,
                    availableMicrocredits: 1_000_000_000,
                    reservedMicrocredits: 0,
                    giftAvailableMicrocredits: 1_000_000_000,
                    giftReservedMicrocredits: 0,
                    topupAvailableMicrocredits: 0,
                    topupReservedMicrocredits: 0,
                    legacyAvailableMicrocredits: 0,
                    legacyReservedMicrocredits: 0,
                    version: 1,
                    createdAt: now,
                    updatedAt: now,
                },
                entries: [],
                total: 0,
                page: 1,
                pageSize: 30,
                policy: { signupBonusMicrocredits: 0, checkinBonusMicrocredits: 0, checkedInToday: true },
            };
        case "/announcements":
            return { announcements: [], unreadCount: 0 };
        case "/banner-announcements":
            return { banners: [], serverTime: now, nextChangeAt: null };
        case "/plugins":
            return { plugins: [], states: {} };
        case "/plugins/status":
            return { statuses: {}, states: {} };
        case "/skills/added":
            return { skills: [] };
        case "/skills/presets":
            return { presets: [] };
        case "/teams":
        case "/team-invitations":
            return [];
        case "/workbench/tools":
            return { tools: [] };
        case "/agent/profile":
            return { revision: "fixture", hash: "fixture", layers: [] };
        case "/mcp-access/trust":
            return { pending: [], clients: [] };
        case "/projects":
            return { projects: [], total: 0 };
        case "/agent/conversations":
            return { items: [] };
        case "/agent/capabilities":
            return { version: 1, permissionModes: [], contextScopes: [], skills: false, writeTools: false };
    }
}
