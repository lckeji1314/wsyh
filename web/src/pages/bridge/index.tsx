import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select } from "antd";
import { AlertTriangle, BookOpen, Bot, Check, ChevronDown, Copy, Download, FolderCheck, KeyRound, Laptop, Pause, Pencil, Play, Plus, RefreshCw, ShieldCheck, SlidersHorizontal, Terminal, Trash2, Wrench } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";

import { AppModal } from "@/components/ui/product/app-modal";
import {
    cancelBridgeJob,
    createBridgeJob,
    createBridgeSessionGrant,
    deleteBridgeArtifact,
    getBridgeLatestRelease,
    listBridgeArtifacts,
    listBridgeDevices,
    listBridgeJobs,
    listBridgeSessionGrants,
    reconcileBridgeJob,
    revokeBridgeDevice,
    revokeBridgeSessionGrant,
    updateBridgeDevice,
    type BridgeDevice,
    type BridgeDeviceRole,
    type BridgeJob,
} from "@/services/api/bridge";
import { useUserStore } from "@/stores/use-user-store";
import { BridgeAgentDocsSection, BridgeCliReferenceSection } from "./bridge-cli-reference";
import { BridgeDeviceDetailModal, BridgeJobDetailModal } from "./bridge-detail-drawers";
import { getBridgeCommandMeta, getBridgeOsLabel, getBridgePhaseMeta, getBridgeReconcileMeta, getBridgeRoleMeta } from "./bridge-labels";
import { BridgePairPanel } from "./bridge-pair-panel";
import { BridgeUsageGuide, buildBridgeSkillMarkdown, downloadBridgeSkillZip, type BridgeGuideMode } from "./bridge-usage-guide";
import "./bridge.css";

function phaseBadge(phase: BridgeJob["executionPhase"]) {
    const meta = getBridgePhaseMeta(phase);
    return <span className={`bridge-chip ${meta.toneClass}`}>{meta.label}</span>;
}

function reconcileBadge(state: BridgeJob["reconcileState"]) {
    const meta = getBridgeReconcileMeta(state);
    return <span className={`bridge-chip ${meta.toneClass}`}>{meta.label}</span>;
}

function shellModeLabel(mode?: string) {
    if (mode === "workspace_confirm") return "Shell 需确认";
    if (mode === "trusted_presets") return "Shell 使用预设";
    return "Shell 已关闭";
}

const ROLE_OPTIONS: Array<{ value: BridgeDeviceRole; label: string; tone: string }> = [
    { value: "compute", label: "算力节点", tone: "is-info" },
    { value: "rag", label: "RAG 知识库", tone: "is-warn" },
    { value: "editor", label: "剪辑工作站", tone: "is-ok" },
    { value: "general", label: "通用设备", tone: "" },
];

const GRANT_COMMANDS: Array<{ value: string; label: string }> = [
    { value: "probe.system", label: "环境探测" },
    { value: "rag.search", label: "RAG 检索" },
    { value: "rag.ingest", label: "RAG 入库" },
    { value: "comfyui.run_workflow", label: "ComfyUI 渲染" },
    { value: "jianying.create_draft", label: "剪映草稿" },
    { value: "media.inspect", label: "媒体质检" },
    { value: "mcp.call_tool", label: "本地 MCP" },
    { value: "shell.preset", label: "固定预设" },
];

function roleLabel(role: BridgeDeviceRole) {
    const meta = getBridgeRoleMeta(role);
    return { value: role, label: meta.label, tone: meta.tone };
}

function formatArtifactSize(bytes: number) {
    if (!bytes || bytes <= 0) return "0 B";
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

export default function BridgePage() {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const userId = useUserStore((state) => state.user?.id);
    const [searchParams, setSearchParams] = useSearchParams();
    const origin = typeof window === "undefined" ? "" : window.location.origin;
    const { hash } = useLocation();
    const pageRef = useRef<HTMLElement>(null);
    const guideParam = searchParams.get("guide");
    const [guideMode, setGuideMode] = useState<BridgeGuideMode>(guideParam === "cli" ? "cli" : "desktop");
    const [skillPreviewOpen, setSkillPreviewOpen] = useState(false);
    const [pairModalOpen, setPairModalOpen] = useState(false);
    const [showSetupModal, setShowSetupModal] = useState(false);
    const [inspectDevice, setInspectDevice] = useState<BridgeDevice | null>(null);
    const [renameDevice, setRenameDevice] = useState<BridgeDevice | null>(null);
    const [renameValue, setRenameValue] = useState("");
    const [profileDevice, setProfileDevice] = useState<BridgeDevice | null>(null);
    const [profileRoles, setProfileRoles] = useState<BridgeDeviceRole[]>([]);
    const [profileTags, setProfileTags] = useState("");
    const [profileConcurrency, setProfileConcurrency] = useState(2);
    const [profileDesc, setProfileDesc] = useState("");
    const [grantModalOpen, setGrantModalOpen] = useState(false);
    const [grantLabel, setGrantLabel] = useState("本集短剧协同授权");
    const [grantRoles, setGrantRoles] = useState<BridgeDeviceRole[]>(["compute", "rag", "editor"]);
    const [grantCommands, setGrantCommands] = useState<string[]>(["rag.search", "comfyui.run_workflow", "jianying.create_draft", "media.inspect"]);
    const [grantMaxJobs, setGrantMaxJobs] = useState(20);
    const [grantTTLMin, setGrantTTLMin] = useState(120);
    const [revokeTarget, setRevokeTarget] = useState<BridgeDevice | null>(null);
    const [inspectJob, setInspectJob] = useState<BridgeJob | null>(null);
    const [reconcileTarget, setReconcileTarget] = useState<BridgeJob | null>(null);
    const [reconcileOutcome, setReconcileOutcome] = useState<"succeeded" | "failed" | "cancelled">("failed");
    const [reconcileNote, setReconcileNote] = useState("");
    const [probingDeviceId, setProbingDeviceId] = useState<string | null>(null);

    const releaseQuery = useQuery({
        queryKey: ["bridge", userId, "release-latest"],
        queryFn: ({ signal }) => getBridgeLatestRelease(signal),
        enabled: Boolean(userId),
        staleTime: 60_000,
    });

    const release = releaseQuery.isError ? null : releaseQuery.data;

    const devicesQuery = useQuery({
        queryKey: ["bridge", userId, "devices"],
        queryFn: ({ signal }) => listBridgeDevices(signal),
        enabled: Boolean(userId),
        refetchInterval: 8_000,
    });

    const jobsQuery = useQuery({
        queryKey: ["bridge", userId, "jobs"],
        queryFn: ({ signal }) => listBridgeJobs({ limit: 30 }, signal),
        enabled: Boolean(userId),
        refetchInterval: 6_000,
    });

    const artifactsQuery = useQuery({
        queryKey: ["bridge", userId, "artifacts"],
        queryFn: ({ signal }) => listBridgeArtifacts(40, signal),
        enabled: Boolean(userId),
        refetchInterval: 10_000,
    });

    const grantsQuery = useQuery({
        queryKey: ["bridge", userId, "grants"],
        queryFn: ({ signal }) => listBridgeSessionGrants(signal),
        enabled: Boolean(userId),
        refetchInterval: 15_000,
    });

    const artifacts = artifactsQuery.data?.artifacts ?? [];
    const grants = grantsQuery.data?.grants ?? [];

    const devices = devicesQuery.data?.devices ?? [];
    const activeDevices = useMemo(() => devices.filter((d) => d.status === "active"), [devices]);
    const onlineCount = useMemo(() => activeDevices.filter((d) => d.connectionState === "online").length, [activeDevices]);
    const mcpToolCount = useMemo(() => {
        let count = 0;
        for (const d of activeDevices) {
            for (const s of d.capabilities?.mcpServers ?? []) {
                count += (s.tools ?? []).filter((t) => t.whitelisted).length;
            }
        }
        return count;
    }, [activeDevices]);
    const jobs = jobsQuery.data?.jobs ?? [];
    const pendingAttentionCount = useMemo(() => jobs.filter((j) => j.executionPhase === "awaiting_local_elevation" || j.reconcileState === "outcome_unknown" || j.reconcileState === "reconciling").length, [jobs]);
    const skillMarkdown = useMemo(() => buildBridgeSkillMarkdown(origin), [origin]);

    const stepLabels = useMemo(
        () =>
            guideMode === "desktop"
                ? [
                      { id: "guide-step-1", label: "1. 安装桌面客户端" },
                      { id: "guide-step-2", label: "2. 绑定账号" },
                      { id: "guide-step-3", label: "3. 配置信任与 MCP" },
                      { id: "guide-step-4", label: "4. 双向联动" },
                  ]
                : [
                      { id: "guide-step-1", label: "1. 安装 CLI" },
                      { id: "guide-step-2", label: "2. 登录并绑定" },
                      { id: "guide-step-3", label: "3. 安装 Skill / MCP" },
                      { id: "guide-step-4", label: "4. 划定信任并启动" },
                  ],
        [guideMode],
    );

    const pairParam = searchParams.get("pair");
    const codeParam = searchParams.get("code");
    const pairInitialCode = (pairParam && pairParam !== "1" ? pairParam : (codeParam ?? "")).trim();
    const hasPairLink = pairParam !== null || codeParam !== null;
    const closePairModal = () => {
        setPairModalOpen(false);
        if (hasPairLink) {
            const next = new URLSearchParams(searchParams);
            next.delete("pair");
            next.delete("code");
            next.delete("guide");
            setSearchParams(next, { replace: true });
        }
    };

    const scrollToSection = useCallback((id: string) => {
        const target = document.getElementById(id);
        if (!target || !pageRef.current?.contains(target) || !target.matches(".bridge-anchor, .bridge-guide-step")) return;
        const disclosure = target.closest("details");
        if (disclosure) disclosure.open = true;
        target.scrollIntoView?.({ block: "start", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    }, []);

    // 兼容安装入口、旧设备目录与工作单中的任务定位链接。等定位点前面的列表加载完，避免滚动后被顶走。
    const anchor = hash.slice(1) || (guideParam !== null ? "bridge-guide" : "");
    const locating = devicesQuery.isPending || jobsQuery.isPending || grantsQuery.isPending || artifactsQuery.isPending;
    useEffect(() => {
        if (guideParam === "desktop" || guideParam === "cli") setGuideMode(guideParam);
    }, [guideParam]);
    useEffect(() => {
        if (!anchor || hasPairLink || locating) return;
        const frame = window.requestAnimationFrame(() => scrollToSection(anchor));
        return () => window.cancelAnimationFrame(frame);
    }, [anchor, hasPairLink, locating, scrollToSection]);

    const refreshAll = () => {
        void queryClient.invalidateQueries({ queryKey: ["bridge", userId] });
    };

    const handleDownloadSkill = () => {
        try {
            downloadBridgeSkillZip(origin);
            message.success("已开始下载连接器技能包");
        } catch {
            message.error("打包下载失败，请先预览后复制内容");
        }
    };

    const handleCopySkill = () => {
        void navigator.clipboard
            ?.writeText(skillMarkdown)
            .then(() => message.success("已复制 SKILL.md 全文"))
            .catch(() => message.warning("复制失败，请手动选中复制"));
    };

    const handleProbe = async (device: BridgeDevice) => {
        setProbingDeviceId(device.id);
        try {
            await createBridgeJob({ deviceId: device.id, command: "probe.system", arguments: {}, timeoutSec: 20, summary: "环境探测与软件检测" });
            message.success(`已向「${device.name}」发送探测任务`);
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "发送探测失败");
        } finally {
            setProbingDeviceId(null);
        }
    };

    const handleTogglePause = async (device: BridgeDevice) => {
        try {
            await updateBridgeDevice(device.id, { paused: !device.paused });
            message.success(device.paused ? "已恢复接单" : "已暂停接单");
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "更新失败");
        }
    };

    const handleRename = async () => {
        if (!renameDevice || !renameValue.trim()) return;
        try {
            await updateBridgeDevice(renameDevice.id, { name: renameValue.trim() });
            message.success("设备名称已更新");
            setRenameDevice(null);
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "重命名失败");
        }
    };

    const handleOpenProfile = (dev: BridgeDevice) => {
        setProfileDevice(dev);
        setProfileRoles(dev.roles ?? []);
        setProfileTags((dev.tags ?? []).join(", "));
        setProfileConcurrency(dev.maxConcurrency ?? 2);
        setProfileDesc(dev.description ?? "");
    };

    const handleSaveProfile = async () => {
        if (!profileDevice) return;
        try {
            const tags = profileTags
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter(Boolean);
            await updateBridgeDevice(profileDevice.id, {
                roles: profileRoles,
                tags,
                maxConcurrency: profileConcurrency,
                description: profileDesc.trim(),
            });
            message.success("已更新设备角色、标签与并发上限");
            setProfileDevice(null);
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        }
    };

    const handleCreateGrant = async () => {
        if (grantCommands.length === 0) {
            message.warning("请至少选择一种允许的命令");
            return;
        }
        try {
            await createBridgeSessionGrant({
                label: grantLabel.trim() || "短剧协同批授权",
                allowedRoles: grantRoles,
                allowedCommands: grantCommands,
                maxJobs: grantMaxJobs,
                ttlMinutes: grantTTLMin,
            });
            message.success("已创建跨设备会话批授权");
            setGrantModalOpen(false);
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "创建失败");
        }
    };

    const handleRevokeGrant = async (id: string) => {
        try {
            await revokeBridgeSessionGrant(id);
            message.success("已撤销会话批授权");
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "撤销失败");
        }
    };

    const handleDeleteArtifact = async (id: string) => {
        try {
            await deleteBridgeArtifact(id);
            message.success("已删除产物文件");
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    const handleRevoke = async () => {
        if (!revokeTarget) return;
        try {
            await revokeBridgeDevice(revokeTarget.id);
            message.success("设备已撤销");
            setRevokeTarget(null);
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "撤销失败");
        }
    };

    const handleCancelJob = async (job: BridgeJob) => {
        try {
            await cancelBridgeJob(job.id);
            message.success("已发送取消请求");
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "取消失败");
        }
    };

    const handleReconcile = async () => {
        if (!reconcileTarget || !reconcileNote.trim()) {
            message.warning("请填写人工核对说明");
            return;
        }
        try {
            await reconcileBridgeJob(reconcileTarget.id, { outcome: reconcileOutcome, note: reconcileNote.trim() });
            message.success("已记录人工核对结果");
            setReconcileTarget(null);
            setReconcileNote("");
            refreshAll();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "提交核对失败");
        }
    };

    const showPairing = pairModalOpen || hasPairLink;

    return (
        <section ref={pageRef} className="bridge-page" aria-label="本地设备">
            <div id="bridge-overview" className="bridge-anchor bridge-overview">
                <header className="bridge-device-toolbar">
                    <div className="bridge-device-status">
                        <Laptop className="size-4" aria-hidden />
                        <h2 className="bridge-section-title">创作连接器</h2>
                        {release?.downloadReady ? <span className="bridge-chip is-mono">v{release.version}</span> : null}
                        {activeDevices.length > 0 && (
                            <span className="bridge-chip">
                                <span className={`bridge-status-dot ${onlineCount > 0 ? "is-online" : ""}`} aria-hidden />
                                {onlineCount} / {activeDevices.length} 台在线
                            </span>
                        )}
                        {mcpToolCount > 0 && <span className="bridge-chip">已允许 {mcpToolCount} 个本机 MCP 工具</span>}
                    </div>
                    <div className="bridge-device-buttons">
                        <Button icon={<RefreshCw className="size-3.5" />} onClick={refreshAll}>
                            刷新
                        </Button>
                        <Button icon={<KeyRound className="size-3.5" />} onClick={() => setPairModalOpen(true)}>
                            输入配对码
                        </Button>
                        <Button type="primary" icon={<Plus className="size-3.5" />} onClick={() => setShowSetupModal(true)}>
                            添加设备
                        </Button>
                    </div>
                </header>
                <p className="bridge-device-intro">在电脑上安装创作连接器并配对后，可让站内助手按授权使用本机工具和软件。只需要 Codex 等外部助手访问网站时，可在「快速接入」选择远程接入，无需配对。</p>
                <nav className="bridge-jump" aria-label="本地设备目录">
                    <button type="button" onClick={() => scrollToSection("bridge-devices")}>
                        设备 {devices.length}
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-jobs")}>
                        执行记录 {jobs.length}
                        {pendingAttentionCount > 0 && <span className="bridge-chip is-warn">待确认或核对 {pendingAttentionCount}</span>}
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-grants")}>
                        会话批授权 {grants.filter((g) => g.active).length}
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-artifacts")}>
                        跨设备产物 {artifacts.length}
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-guide")}>
                        安装指南
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-agent-docs")}>
                        外部助手对接
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-cli-ref")}>
                        命令参考
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-scenarios")}>
                        应用场景
                    </button>
                    <button type="button" onClick={() => scrollToSection("bridge-security")}>
                        安全说明
                    </button>
                </nav>

                {release?.downloadReady && release.unsignedNotice ? (
                    <div className="bridge-notice" role="note">
                        <AlertTriangle className="size-4 bridge-notice-icon" aria-hidden="true" />
                        <div>
                            <strong>安装包签名提示</strong>
                            <span>{release.unsignedNotice}</span>
                        </div>
                    </div>
                ) : null}
            </div>

            {/* 已绑定设备 */}
            <section id="bridge-devices" className="bridge-anchor bridge-section" aria-label="已绑定设备">
                <div className="bridge-section-head">
                    <h2 className="bridge-section-title">已绑定设备</h2>
                    <span className="bridge-chip">{devices.length} 台</span>
                </div>
                {devicesQuery.isPending ? (
                    <p className="bridge-empty-desc" role="status">
                        正在读取设备…
                    </p>
                ) : devicesQuery.isError ? (
                    <p className="bridge-empty-desc" role="alert">
                        读取设备失败，请刷新重试。
                    </p>
                ) : devices.length === 0 ? (
                    <div className="bridge-empty-card">
                        <div>
                            <div className="bridge-empty-title">还没有绑定的电脑</div>
                            <p className="bridge-empty-desc">支持 Windows 和 macOS 桌面客户端，Linux 请使用命令行。完成配对后，可在这里管理设备状态、权限和本机任务。</p>
                        </div>
                        <Button icon={<BookOpen className="size-3.5" />} onClick={() => scrollToSection("bridge-guide")}>
                            查看安装指南
                        </Button>
                    </div>
                ) : (
                    <div className="bridge-device-grid">
                        {devices.map((dev) => {
                            const trust = dev.capabilities?.trustProfile;
                            const mcpCount = (dev.capabilities?.mcpServers ?? []).reduce((sum, s) => sum + (s.tools ?? []).filter((t) => t.whitelisted).length, 0);
                            return (
                                <article key={dev.id} className="bridge-device-card">
                                    <div className="bridge-device-head">
                                        <div className="min-w-0">
                                            <div className="bridge-device-name">
                                                <span className={`bridge-status-dot ${dev.connectionState === "online" ? "is-online" : dev.connectionState === "suspect" ? "is-suspect" : ""}`} aria-hidden="true" />
                                                <span className="truncate">{dev.name}</span>
                                                {dev.status === "active" ? (
                                                    <Button
                                                        type="text"
                                                        size="small"
                                                        icon={<Pencil className="size-3.5" />}
                                                        aria-label="重命名设备"
                                                        onClick={() => {
                                                            setRenameDevice(dev);
                                                            setRenameValue(dev.name);
                                                        }}
                                                    />
                                                ) : null}
                                            </div>
                                            <div className="bridge-device-meta">
                                                {getBridgeOsLabel(dev.platform, dev.arch).full} · 客户端 v{dev.clientVersion} · 指纹 {dev.keyThumbprint.slice(0, 19)}…
                                            </div>
                                        </div>
                                        <span className={`bridge-chip ${dev.status === "revoked" ? "is-danger" : dev.connectionState === "online" ? "is-ok" : dev.connectionState === "suspect" ? "is-warn" : ""}`}>
                                            {dev.status === "revoked" ? "已撤销" : dev.connectionState === "online" ? (dev.paused ? "在线 · 已暂停" : "在线") : dev.connectionState === "suspect" ? "失联可疑" : "离线"}
                                        </span>
                                    </div>

                                    <div className="bridge-badges">
                                        {(dev.roles ?? []).map((r) => {
                                            const rm = roleLabel(r);
                                            return (
                                                <span key={r} className={`bridge-chip ${rm.tone}`}>
                                                    {rm.label}
                                                </span>
                                            );
                                        })}
                                        {(dev.tags ?? []).map((t) => (
                                            <span key={t} className="bridge-chip">
                                                #{t}
                                            </span>
                                        ))}
                                        <span className="bridge-chip">
                                            <ShieldCheck className="size-3" aria-hidden="true" />
                                            {shellModeLabel(trust?.shell.mode)}
                                        </span>
                                        <span className="bridge-chip">
                                            <Wrench className="size-3" aria-hidden="true" />
                                            MCP: {mcpCount}
                                        </span>
                                        <span className="bridge-chip">
                                            <FolderCheck className="size-3" aria-hidden="true" />
                                            目录: {trust?.workspaceRoots?.length ?? 0}
                                        </span>
                                        <span className="bridge-chip is-mono">并发 {dev.maxConcurrency ?? 2}</span>
                                        <span className="bridge-chip is-mono">信任 v{dev.grantRevision}</span>
                                    </div>

                                    <div className="bridge-device-actions">
                                        <Button size="small" onClick={() => setInspectDevice(dev)}>
                                            查看能力与 MCP
                                        </Button>
                                        {dev.status === "active" ? (
                                            <>
                                                <Button size="small" icon={<SlidersHorizontal className="size-3.5" />} onClick={() => handleOpenProfile(dev)}>
                                                    角色与并发
                                                </Button>
                                                <Button size="small" disabled={dev.connectionState !== "online" || dev.paused} loading={probingDeviceId === dev.id} onClick={() => void handleProbe(dev)}>
                                                    环境探测
                                                </Button>
                                                <Button size="small" icon={dev.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />} onClick={() => void handleTogglePause(dev)}>
                                                    {dev.paused ? "恢复" : "暂停"}
                                                </Button>
                                                <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => setRevokeTarget(dev)}>
                                                    撤销
                                                </Button>
                                            </>
                                        ) : null}
                                    </div>
                                </article>
                            );
                        })}
                    </div>
                )}
            </section>

            {/* 最近执行与核对记录 */}
            <section id="bridge-jobs" className="bridge-anchor bridge-section" aria-label="最近本地任务">
                <div className="bridge-section-head">
                    <h2 className="bridge-section-title">最近执行与核对记录</h2>
                    <span className="bridge-chip">{jobs.length} 条</span>
                </div>
                {jobs.length === 0 ? (
                    <p className="bridge-empty-desc" role="status">
                        {jobsQuery.isPending ? "正在读取本地任务…" : jobsQuery.isError ? "读取任务失败，请刷新重试。" : "暂无本地执行记录。"}
                    </p>
                ) : (
                    <div className="bridge-table-wrap">
                        <table className="bridge-table">
                            <thead>
                                <tr>
                                    <th>任务摘要</th>
                                    <th>设备</th>
                                    <th>执行状态</th>
                                    <th>证据状态</th>
                                    <th>操作</th>
                                </tr>
                            </thead>
                            <tbody>
                                {jobs.map((job) => (
                                    <tr key={job.id}>
                                        <td>
                                            <div className="font-medium text-foreground">{job.summary}</div>
                                            {job.summary !== getBridgeCommandMeta(job.command).title ? <div className="text-muted-foreground text-[12px]">{getBridgeCommandMeta(job.command).title}</div> : null}
                                            {job.progressPct && job.progressPct > 0 && job.progressPct < 100 && ["starting", "running", "submitted"].includes(job.executionPhase) ? (
                                                <div className="mt-1.5 space-y-1">
                                                    <div className="bridge-progress-track">
                                                        <div className="bridge-progress-fill" style={{ width: `${job.progressPct}%` }} />
                                                    </div>
                                                    <div className="text-[11px] text-muted-foreground">
                                                        {job.progressMessage || "执行中"} · {job.progressPct}%
                                                    </div>
                                                </div>
                                            ) : null}
                                            {job.executionPhase === "awaiting_local_elevation" && job.elevationDetail ? <div className="mt-1 text-amber-600 dark:text-amber-400">越界原因：{job.elevationDetail}（请在电脑弹窗确认）</div> : null}
                                        </td>
                                        <td className="text-muted-foreground">{job.deviceName || job.deviceId}</td>
                                        <td>{phaseBadge(job.executionPhase)}</td>
                                        <td>{reconcileBadge(job.reconcileState)}</td>
                                        <td>
                                            <div className="flex flex-wrap gap-1.5">
                                                <Button size="small" onClick={() => setInspectJob(job)}>
                                                    详情
                                                </Button>
                                                {!["succeeded", "failed", "cancelled", "rejected"].includes(job.executionPhase) ? (
                                                    <Button size="small" danger onClick={() => void handleCancelJob(job)}>
                                                        取消
                                                    </Button>
                                                ) : null}
                                                {job.reconcileState === "outcome_unknown" || job.reconcileState === "reconciling" ? (
                                                    <Button size="small" onClick={() => setReconcileTarget(job)}>
                                                        人工核对
                                                    </Button>
                                                ) : null}
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </section>

            {/* 会话批授权 */}
            <section id="bridge-grants" className="bridge-anchor bridge-section" aria-label="会话批授权">
                <div className="bridge-section-head">
                    <h2 className="bridge-section-title">会话批授权</h2>
                    <Button size="small" icon={<Plus className="size-3.5" />} onClick={() => setGrantModalOpen(true)}>
                        新建批授权
                    </Button>
                </div>
                {grants.length === 0 ? (
                    <div className="bridge-empty-card">
                        <div>
                            <div className="bridge-empty-title">暂无活跃的批授权令牌</div>
                            <p className="bridge-empty-desc">可限定设备角色、任务类型、次数和有效期。批授权不会替代外部助手的访问许可，也不会改变本机信任范围。</p>
                        </div>
                        <Button size="small" icon={<KeyRound className="size-3.5" />} onClick={() => setGrantModalOpen(true)}>
                            创建授权
                        </Button>
                    </div>
                ) : (
                    <div className="bridge-device-grid">
                        {grants.map((g) => (
                            <article key={g.id} className="bridge-device-card">
                                <div className="bridge-device-head">
                                    <div className="min-w-0">
                                        <div className="bridge-device-name">{g.label}</div>
                                        <div className="bridge-device-meta">
                                            已用 {g.usedJobs} / {g.maxJobs} 次 · 到期 {new Date(g.expiresAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                                        </div>
                                    </div>
                                    <span className={`bridge-chip ${g.active ? "is-ok" : ""}`}>{g.active ? "生效中" : g.revokedAt ? "已撤销" : "已过期/用尽"}</span>
                                </div>
                                <div className="bridge-badges">
                                    {(g.allowedRoles ?? []).map((r) => (
                                        <span key={r} className={`bridge-chip ${roleLabel(r).tone}`}>
                                            {roleLabel(r).label}
                                        </span>
                                    ))}
                                    {(g.allowedCommands ?? []).map((c) => (
                                        <span key={c} className="bridge-chip is-mono">
                                            {c}
                                        </span>
                                    ))}
                                </div>
                                {g.active ? (
                                    <div className="bridge-device-actions">
                                        <Button size="small" danger onClick={() => void handleRevokeGrant(g.id)}>
                                            立即撤销
                                        </Button>
                                    </div>
                                ) : null}
                            </article>
                        ))}
                    </div>
                )}
            </section>

            {/* 跨设备产物 */}
            <section id="bridge-artifacts" className="bridge-anchor bridge-section" aria-label="跨设备产物">
                <div className="bridge-section-head">
                    <h2 className="bridge-section-title">跨设备产物中转区</h2>
                    <span className="bridge-chip">{artifacts.length} 个文件</span>
                </div>
                {artifacts.length === 0 ? (
                    <div className="bridge-empty-card">
                        <div>
                            <div className="bridge-empty-title">暂无中转产物</div>
                            <p className="bridge-empty-desc">算力机渲染的成片/帧或剪辑机打包的剪映草稿会暂存此处（SHA-256 校验，上限 256MB），供另一台电脑自动拉取。</p>
                        </div>
                    </div>
                ) : (
                    <div className="bridge-table-wrap">
                        <table className="bridge-table">
                            <thead>
                                <tr>
                                    <th>文件名</th>
                                    <th>大小</th>
                                    <th>状态</th>
                                    <th>SHA-256</th>
                                    <th>操作</th>
                                </tr>
                            </thead>
                            <tbody>
                                {artifacts.map((art) => (
                                    <tr key={art.id}>
                                        <td className="font-medium text-foreground">{art.filename}</td>
                                        <td className="text-muted-foreground">{formatArtifactSize(art.sizeBytes)}</td>
                                        <td>
                                            <span className={`bridge-chip ${art.status === "ready" ? "is-ok" : "is-warn"}`}>{art.status === "ready" ? "可拉取" : "待上传"}</span>
                                        </td>
                                        <td className="font-mono text-[11.5px] text-muted-foreground">{art.sha256 ? `${art.sha256.slice(0, 12)}…` : "—"}</td>
                                        <td>
                                            <div className="flex gap-1.5">
                                                {art.status === "ready" && art.downloadUrl ? (
                                                    <Button size="small" icon={<Download className="size-3.5" />} href={art.downloadUrl}>
                                                        下载
                                                    </Button>
                                                ) : null}
                                                <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => void handleDeleteArtifact(art.id)}>
                                                    删除
                                                </Button>
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </section>

            <section className="bridge-section" aria-label="安装与使用帮助">
                <h2 className="bridge-section-title">安装与使用帮助</h2>
                <details className="bridge-anchor bridge-help" id="bridge-guide">
                    <summary>
                        <BookOpen className="size-4" aria-hidden />
                        安装与配对
                        <ChevronDown className="size-3.5" aria-hidden />
                    </summary>
                    <nav className="bridge-jump" aria-label="安装步骤">
                        {stepLabels.map((step) => (
                            <button key={step.id} type="button" onClick={() => scrollToSection(step.id)}>
                                {step.label}
                            </button>
                        ))}
                    </nav>
                    <BridgeUsageGuide origin={origin} release={release} mode={guideMode} onModeChange={setGuideMode} onOpenPreview={() => setSkillPreviewOpen(true)} onOpenPair={() => setPairModalOpen(true)} />
                </details>
                <details className="bridge-anchor bridge-help" id="bridge-agent-docs">
                    <summary>
                        <Bot className="size-4" aria-hidden />
                        通过本机连接外部助手
                        <ChevronDown className="size-3.5" aria-hidden />
                    </summary>
                    <BridgeAgentDocsSection origin={origin} />
                </details>
                <details className="bridge-anchor bridge-help" id="bridge-cli-ref">
                    <summary>
                        <Terminal className="size-4" aria-hidden />
                        命令行与工具参考
                        <ChevronDown className="size-3.5" aria-hidden />
                    </summary>
                    <BridgeCliReferenceSection origin={origin} />
                </details>
            </section>

            {/* 能力与场景 */}
            <section id="bridge-scenarios" className="bridge-anchor bridge-section" aria-label="能力与场景">
                <h2 className="bridge-section-title">能力与应用场景</h2>
                <div className="bridge-scenarios">
                    <div className="bridge-scenario-card">
                        <span className="bridge-scenario-icon" aria-hidden="true">
                            <Terminal className="size-4" />
                        </span>
                        <div className="bridge-scenario-title">受控 Shell 与预设</div>
                        <p className="bridge-scenario-desc">可在本机调用 FFmpeg 转码、抽帧，或运行你配置的固定脚本。</p>
                    </div>
                    <div className="bridge-scenario-card">
                        <span className="bridge-scenario-icon" aria-hidden="true">
                            <Wrench className="size-4" />
                        </span>
                        <div className="bridge-scenario-title">本地 MCP 宿主</div>
                        <p className="bridge-scenario-desc">在连接器中配置 Blender、Playwright 或自建的 MCP 服务后，可授权站内助手使用已允许的工具。</p>
                    </div>
                    <div className="bridge-scenario-card">
                        <span className="bridge-scenario-icon" aria-hidden="true">
                            <KeyRound className="size-4" />
                        </span>
                        <div className="bridge-scenario-title">双向画布连接</div>
                        <p className="bridge-scenario-desc">
                            配对后可运行 <code>yc mcp</code>，让 Codex 或 Claude Code 通过本机连接器访问在线画布。
                        </p>
                    </div>
                    <div className="bridge-scenario-card">
                        <span className="bridge-scenario-icon" aria-hidden="true">
                            <Check className="size-4" />
                        </span>
                        <div className="bridge-scenario-title">本机信任范围</div>
                        <p className="bridge-scenario-desc">在电脑上指定可用目录、工具和有效期。即使网站已批准任务，超出范围时仍需在本机确认。</p>
                    </div>
                </div>
            </section>

            {/* 安全边界与 FAQ */}
            <section id="bridge-security" className="bridge-anchor bridge-faq-card" aria-label="安全边界与常见问题">
                <div className="flex items-center gap-2">
                    <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
                    <h2 className="bridge-section-title">安全边界、断网恢复与常见问题</h2>
                </div>
                <ul className="bridge-faq-list">
                    <li>本地私钥和刷新令牌使用系统密钥库保存。无桌面 Linux 服务器可能使用仅当前用户可读写的文件，连接器会提示。</li>
                    <li>设备向网站报告目录别名、命令行模式和允许的 MCP 工具说明。执行任务还可能传输你批准的素材与文件。</li>
                    <li>
                        Shell 与第三方 stdio MCP 使用<strong>当前系统用户的权限</strong>运行。Shell 默认关闭，须在本机手动启用。
                    </li>
                    <li>关闭浏览器不影响已经开始的本地任务。断网后连接器会在本机保留执行结果，重连后同步，避免重复执行。</li>
                    <li>
                        若刷新令牌被异常复用，服务端会立即撤销设备并要求重新绑定。排查网络或工具可运行 <code>yc doctor</code>。
                    </li>
                </ul>
            </section>
            <AppModal open={showSetupModal} onCancel={() => setShowSetupModal(false)} footer={null} width={920} title="添加新设备与完整使用指南">
                <BridgeUsageGuide
                    origin={origin}
                    release={release}
                    defaultMode="desktop"
                    embedded
                    stepIdPrefix=""
                    showPreviewButton={false}
                    onOpenPair={() => {
                        setShowSetupModal(false);
                        setPairModalOpen(true);
                    }}
                />
            </AppModal>

            <AppModal open={showPairing} onCancel={closePairModal} footer={null} closable={false} flush width={500} title={null}>
                {showPairing ? (
                    <BridgePairPanel
                        key={pairInitialCode}
                        initialCode={pairInitialCode}
                        onApproved={refreshAll}
                        onClose={closePairModal}
                        onOpenGuide={() => {
                            closePairModal();
                            setShowSetupModal(true);
                        }}
                        onDone={() => {
                            closePairModal();
                            scrollToSection("bridge-devices");
                        }}
                    />
                ) : null}
            </AppModal>

            <AppModal
                open={skillPreviewOpen}
                onCancel={() => setSkillPreviewOpen(false)}
                width={740}
                title="在线预览 SKILL.md"
                footer={
                    <div className="flex justify-end gap-2">
                        <Button icon={<Copy className="size-3.5" />} onClick={handleCopySkill}>
                            复制全文
                        </Button>
                        <Button type="primary" icon={<Download className="size-3.5" />} onClick={handleDownloadSkill}>
                            下载 Skill 包 (.zip)
                        </Button>
                    </div>
                }
            >
                <pre className="bridge-log-pre" style={{ maxHeight: 460 }}>
                    {skillMarkdown}
                </pre>
            </AppModal>

            <AppModal open={Boolean(renameDevice)} onCancel={() => setRenameDevice(null)} onOk={() => void handleRename()} title="重命名设备" okText="保存">
                <Input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} onPressEnter={() => void handleRename()} maxLength={120} />
            </AppModal>

            <AppModal open={Boolean(profileDevice)} onCancel={() => setProfileDevice(null)} onOk={() => void handleSaveProfile()} title={profileDevice ? `编辑角色与并发 · ${profileDevice.name}` : "编辑设备"} okText="保存">
                <div className="space-y-4">
                    <div className="space-y-1.5">
                        <div className="text-xs font-medium text-foreground">设备角色（供站内助手选择设备）</div>
                        <div className="flex flex-wrap gap-2">
                            {ROLE_OPTIONS.map((opt) => {
                                const checked = profileRoles.includes(opt.value);
                                return (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        aria-pressed={checked}
                                        className={`bridge-seg-btn is-sm ${checked ? "is-active" : ""}`}
                                        style={{ borderColor: checked ? "var(--user-ink)" : "var(--user-border)" }}
                                        onClick={() => setProfileRoles((prev) => (prev.includes(opt.value) ? prev.filter((r) => r !== opt.value) : [...prev, opt.value]))}
                                    >
                                        {opt.label}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <label className="block space-y-1">
                        <span className="text-xs font-medium text-foreground">自定义标签（逗号分隔，如 4090, 剪映, 剧本库）</span>
                        <Input value={profileTags} onChange={(e) => setProfileTags(e.target.value)} placeholder="4090, local-rag" />
                    </label>
                    <label className="block space-y-1">
                        <span className="text-xs font-medium text-foreground">最大并发任务数（算力机建议 1，防止爆显存）</span>
                        <div className="bridge-segmented">
                            {[1, 2, 4, 8].map((n) => (
                                <button key={n} type="button" className={`bridge-seg-btn is-sm ${profileConcurrency === n ? "is-active" : ""}`} onClick={() => setProfileConcurrency(n)}>
                                    {n} 并发
                                </button>
                            ))}
                        </div>
                    </label>
                    <label className="block space-y-1">
                        <span className="text-xs font-medium text-foreground">备注说明</span>
                        <Input value={profileDesc} onChange={(e) => setProfileDesc(e.target.value)} placeholder="例如：主力剪辑机，装有剪映专业版" maxLength={240} />
                    </label>
                </div>
            </AppModal>

            <AppModal open={grantModalOpen} onCancel={() => setGrantModalOpen(false)} onOk={() => void handleCreateGrant()} title="新建跨设备会话批授权" okText="创建授权">
                <div className="space-y-4">
                    <label className="block space-y-1">
                        <span className="text-xs font-medium text-foreground">授权名称</span>
                        <Input value={grantLabel} onChange={(e) => setGrantLabel(e.target.value)} maxLength={120} />
                    </label>
                    <div className="space-y-1.5">
                        <div className="text-xs font-medium text-foreground">允许调度的设备角色</div>
                        <div className="flex flex-wrap gap-2">
                            {ROLE_OPTIONS.map((opt) => {
                                const checked = grantRoles.includes(opt.value);
                                return (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        aria-pressed={checked}
                                        className={`bridge-seg-btn is-sm ${checked ? "is-active" : ""}`}
                                        style={{ borderColor: checked ? "var(--user-ink)" : "var(--user-border)" }}
                                        onClick={() => setGrantRoles((prev) => (prev.includes(opt.value) ? prev.filter((r) => r !== opt.value) : [...prev, opt.value]))}
                                    >
                                        {opt.label}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <div className="text-xs font-medium text-foreground">允许执行的命令类型</div>
                        <div className="flex flex-wrap gap-2">
                            {GRANT_COMMANDS.map((opt) => {
                                const checked = grantCommands.includes(opt.value);
                                return (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        aria-pressed={checked}
                                        className={`bridge-seg-btn is-sm ${checked ? "is-active" : ""}`}
                                        style={{ borderColor: checked ? "var(--user-ink)" : "var(--user-border)" }}
                                        onClick={() => setGrantCommands((prev) => (prev.includes(opt.value) ? prev.filter((c) => c !== opt.value) : [...prev, opt.value]))}
                                    >
                                        {opt.label}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                        <label className="block space-y-1">
                            <span className="text-xs font-medium text-foreground">最大任务次数</span>
                            <div className="bridge-segmented">
                                {[10, 20, 50].map((n) => (
                                    <button key={n} type="button" className={`bridge-seg-btn is-sm ${grantMaxJobs === n ? "is-active" : ""}`} onClick={() => setGrantMaxJobs(n)}>
                                        {n} 次
                                    </button>
                                ))}
                            </div>
                        </label>
                        <label className="block space-y-1">
                            <span className="text-xs font-medium text-foreground">有效期</span>
                            <div className="bridge-segmented">
                                {[
                                    [60, "1 小时"],
                                    [120, "2 小时"],
                                    [480, "8 小时"],
                                ].map(([m, label]) => (
                                    <button key={m} type="button" className={`bridge-seg-btn is-sm ${grantTTLMin === m ? "is-active" : ""}`} onClick={() => setGrantTTLMin(Number(m))}>
                                        {label}
                                    </button>
                                ))}
                            </div>
                        </label>
                    </div>
                </div>
            </AppModal>

            <AppModal open={Boolean(revokeTarget)} onCancel={() => setRevokeTarget(null)} onOk={() => void handleRevoke()} title="确认撤销设备" okText="撤销设备" okButtonProps={{ danger: true }}>
                <p className="m-0 text-sm text-muted-foreground">撤销「{revokeTarget?.name}」后，服务端会立即断开连接并拒绝所有新派发；已在电脑端启动的本地进程需在电脑上自行停止。</p>
            </AppModal>

            <AppModal open={Boolean(reconcileTarget)} onCancel={() => setReconcileTarget(null)} onOk={() => void handleReconcile()} title="人工核对任务结果" okText="提交核对结论">
                <div className="space-y-3">
                    <p className="m-0 text-xs text-muted-foreground">人工核对不会删除原执行记录，也不会自动重跑。请根据电脑端实际情况选择结论。</p>
                    <Select
                        className="w-full"
                        value={reconcileOutcome}
                        onChange={(v) => setReconcileOutcome(v)}
                        options={[
                            { value: "succeeded", label: "确认已在本地成功完成" },
                            { value: "failed", label: "确认执行失败" },
                            { value: "cancelled", label: "确认已停止/未发生后续执行" },
                        ]}
                    />
                    <Input.TextArea value={reconcileNote} onChange={(e) => setReconcileNote(e.target.value)} rows={3} placeholder="填写核对依据（例如：已在本地输出目录确认文件生成）" maxLength={500} />
                </div>
            </AppModal>

            <BridgeDeviceDetailModal device={inspectDevice} onClose={() => setInspectDevice(null)} />

            <BridgeJobDetailModal job={inspectJob} onClose={() => setInspectJob(null)} />
        </section>
    );
}
