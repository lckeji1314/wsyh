import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, App, Button, Input, Progress, Select, Space, Switch, Tag, Typography, Upload } from "antd";
import { Download, RefreshCw, Sparkles } from "lucide-react";
import { Link } from "react-router";
import { GitHubSkillSource } from "@/components/skills/github-skill-source";
import { AppModal } from "@/components/ui/product/app-modal";
import { EcommerceLibraryPanel } from "./ecommerce-library-panel";
import { AdminDataTable } from "./components/admin-ui";
import { AdminFieldTag } from "./ui/record";
import { installEcommerceSkillFile, installEcommerceSkillGitHub, renameEcommerceSkill, listEcommerceManagedSkills, setEcommerceManagedSkillEnabled, type EcommerceManagedSkill } from "@/services/api/ecommerce-skills";
import "./ecommerce-skills.css";

function EcommerceSkillDetails({ skill }: { skill: EcommerceManagedSkill }) {
    const manifest = skill.scriptManifest;
    return (
        <Space orientation="vertical" size={12} className="w-full min-w-0">
            {manifest ? (
                <section aria-label="脚本声明" className="flex min-w-0 flex-col gap-2">
                    <Typography.Text strong>脚本声明 · 协议 v{manifest.protocol}</Typography.Text>
                    <Typography.Text type="secondary">技能包中的脚本已停用。策划时仅使用技能文档。</Typography.Text>
                    {manifest.scripts.map((script) => (
                        <div className="min-w-0 break-all" key={script.path}>
                            <Typography.Text strong>{script.title}</Typography.Text> <Typography.Text code>{script.path}</Typography.Text>
                            <div>
                                <Typography.Text type="secondary">
                                    类型 {script.type} · {script.requires.length ? `依赖 ${script.requires.join("、")}` : "未声明外部依赖"}
                                    {script.adapter && ` · 适配器 ${script.adapter}`}
                                </Typography.Text>
                            </div>
                            {script.when && <div>运行条件 · {script.when}</div>}
                            {script.readPackageFiles.length > 0 && <Typography.Text type="secondary">声明读取的资源 · {script.readPackageFiles.join("、")}</Typography.Text>}
                        </div>
                    ))}
                </section>
            ) : null}
            {manifest && <Typography.Text strong>策划正文</Typography.Text>}
            <Typography.Paragraph style={{ whiteSpace: "pre-wrap", margin: 0 }}>{skill.instructions}</Typography.Paragraph>
        </Space>
    );
}

export default function EcommerceSkillsPage() {
    const { message } = App.useApp();
    const [skills, setSkills] = useState<EcommerceManagedSkill[]>([]);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState("");
    const [error, setError] = useState("");
    const [search, setSearch] = useState("");
    const [group, setGroup] = useState("");
    const [status, setStatus] = useState("");
    const [installOpen, setInstallOpen] = useState(false);
    const [installing, setInstalling] = useState(false);
    const [installError, setInstallError] = useState("");
    const [progress, setProgress] = useState(0);
    const [url, setUrl] = useState("");
    const [subdir, setSubdir] = useState("");
    const [origin, setOrigin] = useState("");
    const refresh = useCallback(async () => {
        setLoading(true);
        try {
            const result = await listEcommerceManagedSkills();
            setSkills([...result.skills].sort((a, b) => Number(b.origin === "user-installed") - Number(a.origin === "user-installed")));
            setError("");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setLoading(false);
        }
    }, []);
    useEffect(() => {
        void refresh();
    }, [refresh]);
    const filtered = useMemo(
        () =>
            skills.filter(
                (skill) =>
                    (!origin || skill.origin === origin) &&
                    (!group || skill.group === group) &&
                    (!status || skill.enabled === (status === "enabled")) &&
                    [skill.name, skill.description, skill.group, skill.sourceUrl, skill.sourceSubdir, ...(skill.terms ?? [])].join(" ").toLowerCase().includes(search.trim().toLowerCase()),
            ),
        [skills, group, status, search, origin],
    );
    const install = async (file?: File) => {
        if (file && !/\.(zip|md|markdown)$/i.test(file.name)) {
            setInstallError("请选择 ZIP 或 Markdown 技能文件。");
            return;
        }
        if (file && file.size > 1024 ** 3) {
            setInstallError("技能包不能超过 1 GiB，请缩小后重试。");
            return;
        }
        if (file && !/\.zip$/i.test(file.name) && file.size > 8 * 1024 ** 2) {
            setInstallError("Markdown 正文不能超过 8 MiB。请将素材附件与正文分开，打包成 ZIP 后上传。");
            return;
        }
        setInstalling(true);
        setInstallError("");
        setProgress(file ? 0 : -1);
        try {
            if (file) await installEcommerceSkillFile(file, setProgress);
            else await installEcommerceSkillGitHub(url.trim(), subdir.trim());
            await refresh();
            setInstallOpen(false);
            setUrl("");
            setSubdir("");
            message.success("技能已安装，电商 Agent 将按需选用已启用的策划方法。");
        } catch (cause) {
            setInstallError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setInstalling(false);
        }
    };
    const rename = async (skill: EcommerceManagedSkill, name: string) => {
        try {
            await renameEcommerceSkill(skill.id, name);
            await refresh();
            message.success("技能名称已保存");
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : String(cause));
        }
    };
    const toggle = async (skill: EcommerceManagedSkill, enabled: boolean) => {
        setSaving(skill.id);
        try {
            const result = await setEcommerceManagedSkillEnabled(skill.id, enabled);
            setSkills((current) => current.map((entry) => (entry.id === skill.id ? { ...entry, enabled: result.enabled } : entry)));
            message.success(`${skill.name}已${result.enabled ? "启用" : "关闭"}`);
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setSaving("");
        }
    };
    return (
        <EcommerceLibraryPanel
            description="按商品、参考方式、提示词与已选风格调用适用的技能方法，并交给已配置的图片模型执行。"
            actions={
                <Space wrap>
                    <Button
                        type="primary"
                        icon={<Download size={14} />}
                        onClick={() => {
                            setInstallError("");
                            setInstallOpen(true);
                        }}
                    >
                        安装电商 Skills
                    </Button>
                    <Button icon={<RefreshCw size={14} />} loading={loading} onClick={() => void refresh()}>
                        刷新
                    </Button>
                </Space>
            }
        >
            {error ? <Alert type="error" showIcon message={error} /> : null}
            <Space wrap>
                <Tag icon={<Sparkles size={12} />}>已安装 {skills.length}</Tag>
                <Typography.Text>已启用 {skills.filter((skill) => skill.enabled).length}</Typography.Text>
                <Typography.Text type="secondary">
                    内置精选 {skills.filter((skill) => skill.origin === "github-curated").length} · 用户安装 {skills.filter((skill) => skill.origin === "user-installed").length}
                </Typography.Text>
            </Space>
            <Alert type="info" showIcon message="每轮最多选用 8 项已启用的方法。GitHub 来源每 6 小时检查更新，管理员通过后才切换版本。" />
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, width: "100%", minWidth: 0 }}>
                <Input.Search allowClear placeholder="搜索技能、用途或来源" value={search} onChange={(event) => setSearch(event.target.value)} style={{ width: 300, minWidth: 0, maxWidth: "100%", flex: "0 1 300px" }} />
                <Select
                    aria-label="技能来源"
                    value={origin}
                    onChange={setOrigin}
                    style={{ width: 150 }}
                    options={[
                        { value: "", label: "全部来源" },
                        { value: "user-installed", label: "用户安装" },
                        { value: "github-curated", label: "GitHub 内置精选" },
                    ]}
                />
                <Select value={group} onChange={setGroup} style={{ width: 160 }} options={[{ value: "", label: "全部用途" }, ...[...new Set(skills.map((skill) => skill.group))].map((value) => ({ value, label: value }))]} />
                <Select
                    value={status}
                    onChange={setStatus}
                    style={{ width: 140 }}
                    options={[
                        { value: "", label: "全部状态" },
                        { value: "enabled", label: "已启用" },
                        { value: "disabled", label: "已关闭" },
                    ]}
                />
            </div>
            <AdminDataTable<EcommerceManagedSkill>
                table={{
                    rowKey: "id",
                    size: "small",
                    loading,
                    dataSource: filtered,
                    scroll: { x: 860 },
                    rowClassName: (skill) => (skill.origin === "user-installed" ? "ecommerce-skill-installed" : ""),
                    pagination: { pageSize: 15, showSizeChanger: false },
                    expandable: { rowExpandable: (skill) => Boolean(skill.currentVersionId), expandedRowRender: (skill) => <EcommerceSkillDetails skill={skill} /> },
                    columns: [
                        {
                            title: "技能与用途",
                            key: "skill",
                            render: (_, skill) => (
                                <div>
                                    <Typography.Text strong editable={skill.origin === "user-installed" ? { onChange: (name) => void rename(skill, name), tooltip: "编辑技能名称", maxLength: 80 } : false}>
                                        {skill.name}
                                    </Typography.Text>
                                    {skill.origin === "user-installed" ? (
                                        <Tag color="cyan" icon={<Sparkles size={12} />}>
                                            用户安装
                                        </Tag>
                                    ) : null}
                                    <br />
                                    <Typography.Text type="secondary">{skill.description}</Typography.Text>
                                    <br />
                                    <Space wrap size={4}>
                                        <AdminFieldTag>{skill.origin === "user-installed" ? "电商自装技能" : skill.group}</AdminFieldTag>
                                        {skill.scriptManifest && <AdminFieldTag>已声明 {skill.scriptManifest.scripts.length} 个脚本</AdminFieldTag>}
                                        {skill.types?.map((type) => (
                                            <AdminFieldTag key={type}>{type}</AdminFieldTag>
                                        ))}
                                    </Space>
                                </div>
                            ),
                        },
                        {
                            title: "来源与版本",
                            key: "source",
                            width: 230,
                            render: (_, skill) => (
                                <div>
                                    {!skill.currentVersionId ? null : skill.autoUpdate ? (
                                        <>
                                            <Typography.Text>GitHub · 跟踪 {skill.sourceRef}</Typography.Text>
                                            <br />
                                            <GitHubSkillSource skill={skill} />
                                            <Typography.Text type="secondary">{skill.lastCheckedAt ? ` 最近检查：${skill.lastCheckedAt}` : ""}</Typography.Text>
                                        </>
                                    ) : skill.origin === "github-curated" ? (
                                        <Typography.Text>内置方法 · 随版本更新</Typography.Text>
                                    ) : (
                                        <Typography.Text>本地文件 · 重新上传更新</Typography.Text>
                                    )}
                                    {skill.currentVersionId && (
                                        <Typography.Text className="block" type="secondary">
                                            {skill.license ? `${skill.license} · ` : ""}v{skill.version}
                                            {skill.sourceCommit && <Typography.Text code>{skill.sourceCommit.slice(0, 12)}</Typography.Text>}
                                        </Typography.Text>
                                    )}
                                    {skill.syncError ? <Alert type="warning" title={skill.currentVersionId ? "检查更新失败，继续使用当前版本" : "暂无可用版本"} description={skill.syncError} /> : null}
                                </div>
                            ),
                        },
                        {
                            title: "调用状态",
                            key: "enabled",
                            width: 120,
                            render: (_, skill) => (
                                <Switch
                                    checked={skill.enabled}
                                    checkedChildren="启用"
                                    unCheckedChildren="关闭"
                                    loading={saving === skill.id}
                                    disabled={loading || !skill.currentVersionId || Boolean(saving && saving !== skill.id)}
                                    aria-label={`启用${skill.name}`}
                                    onChange={(enabled) => void toggle(skill, enabled)}
                                />
                            ),
                        },
                        {
                            title: "管理",
                            key: "actions",
                            width: 114,
                            render: (_, skill) => (
                                <div className="flex flex-col items-start gap-1">
                                    {skill.currentVersionId ? (
                                        <Link className="admin-table-primary-link" to={`/admin/skill-updates?catalog=ecommerce&skillId=${encodeURIComponent(skill.id)}`} aria-label={`${skill.name}的版本管理`}>
                                            版本管理
                                        </Link>
                                    ) : (
                                        <Link className="admin-table-primary-link" to="/admin/skill-updates?status=pending&source=ecommerce_curated">
                                            查看待审核版本
                                        </Link>
                                    )}
                                </div>
                            ),
                        },
                    ],
                }}
            />
            <AppModal title="安装电商 Skills" open={installOpen} onCancel={() => !installing && setInstallOpen(false)} closable={!installing} maskClosable={!installing} footer={null}>
                <Space orientation="vertical" size={16} style={{ width: "100%" }}>
                    <Alert type="info" showIcon title="支持 Markdown 和 ZIP，技能包最大 1 GiB" description="SKILL.md 与引用的策划文本合计最多 64 个文件、8 MiB。超出模型容量时按章节选读。ZIP 内的脚本不会执行。本地文件需重新上传更新。" />
                    {installError ? <Alert type="error" showIcon title={installError} /> : null}
                    <Upload
                        accept=".zip,.md,.markdown"
                        showUploadList={false}
                        disabled={installing}
                        beforeUpload={(file) => {
                            void install(file);
                            return false;
                        }}
                    >
                        <Button loading={installing}>选择 ZIP / Markdown 安装</Button>
                    </Upload>
                    {installing ? progress < 0 ? <Typography.Text role="status">正在读取 GitHub 并安装技能…</Typography.Text> : <Progress percent={progress} status="active" format={(value) => (value === 100 ? "解析中" : `${value}%`)} /> : null}
                    <label htmlFor="ecommerce-skill-url">GitHub 仓库或技能目录地址</label>
                    <Input id="ecommerce-skill-url" value={url} onChange={(event) => setUrl(event.target.value)} disabled={installing} placeholder="https://github.com/owner/repo" />
                    <label htmlFor="ecommerce-skill-subdir">技能子目录（合集仓库必填）</label>
                    <Input id="ecommerce-skill-subdir" value={subdir} onChange={(event) => setSubdir(event.target.value)} disabled={installing} placeholder="skills/product-photography" />
                    <Typography.Text type="secondary">
                        GitHub 来源每 6 小时检查一次更新，跟随安装地址的分支；发现新版本时先提醒管理员审核，审核通过后才切换在线版本。请使用分支地址，固定提交或标签不会持续产生新版本。更新保留自定义名称和启用状态。
                    </Typography.Text>
                    <Button type="primary" loading={installing} disabled={!url.trim()} onClick={() => void install()}>
                        从 GitHub 安装
                    </Button>
                </Space>
            </AppModal>
        </EcommerceLibraryPanel>
    );
}
