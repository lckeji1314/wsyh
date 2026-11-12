import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Tree } from "antd";
import type { DataNode } from "antd/es/tree";
import { BookOpen, Check, FileText, Folder, Search, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { buildFileTree, type TreeNode } from "@/lib/skills/skill-workbench-model";
import { getActiveUserScope } from "@/lib/user-scope";
import { getSkillSourceFile, installSkillSource, listSkillSourceFiles, listSkillSources, mergeSkillSourceRefs, skillSourceRefKey, SKILL_SOURCE_MAX_BYTES, SKILL_SOURCE_MAX_REFS, type SkillSource, type SkillSourceRef } from "@/services/api/skill-sources";

import "./skill-source.css";

const SOURCE_LABEL: Record<SkillSource, string> = { ecommerce: "电商 Skills", library: "技能库" };
const SOURCES: SkillSource[] = ["ecommerce", "library"];

function treeNodes(nodes: TreeNode[]): DataNode[] {
    return nodes.map((node) => ({ key: node.path, title: node.name, isLeaf: node.type === "file", icon: node.type === "file" ? <FileText size={14} /> : <Folder size={14} />, ...(node.type === "folder" ? { children: treeNodes(node.children) } : {}) }));
}

export type SkillSourcePickerProps = {
    open: boolean;
    onClose: () => void;
    onPick: (ref: SkillSourceRef, text: string) => void;
    selected?: SkillSourceRef[];
    admin?: boolean;
    sources?: SkillSource[];
    installedOnly?: boolean;
    single?: boolean;
    maxChars?: number;
    title?: string;
    description?: string;
};

/** Shared by drama imports, tool defaults and per-run overrides; source text stays authoritative. */
export function SkillSourcePicker({
    open,
    onClose,
    onPick,
    selected = [],
    admin = false,
    sources = SOURCES,
    installedOnly = false,
    single = false,
    maxChars,
    title = "选择 Skills",
    description = "选择技能中的文件或一段原文，可继续添加不同技能的内容。",
}: SkillSourcePickerProps) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const scope = getActiveUserScope();
    const [source, setSource] = useState<SkillSource>(sources[0]);
    const [keyword, setKeyword] = useState("");
    const [skillId, setSkillId] = useState("");
    const [path, setPath] = useState("");
    const [excerpt, setExcerpt] = useState("");
    const [installing, setInstalling] = useState(false);
    const contentRef = useRef<HTMLTextAreaElement>(null);
    const opened = useRef(false);
    useEffect(() => {
        if (open && !opened.current) {
            setSource(sources[0]);
            setKeyword("");
            setSkillId("");
            setPath("");
            setExcerpt("");
        }
        opened.current = open;
    }, [open, sources]);
    const directory = useInfiniteQuery({
        queryKey: ["skill-sources", scope, admin, source, installedOnly, keyword],
        queryFn: ({ pageParam }) => listSkillSources(source, { admin, installedOnly, query: keyword, page: pageParam }),
        initialPageParam: 1,
        getNextPageParam: (last, pages) => (last.hasMore ? pages.length + 1 : undefined),
        enabled: open,
        staleTime: 15_000,
    });
    const skills = useMemo(() => [...new Map((directory.data?.pages || []).flatMap((page) => page.skills).map((skill) => [skill.skillId, skill])).values()], [directory.data]);
    const skill = skills.find((item) => item.skillId === skillId);
    const canRead = Boolean(skill && (admin || source === "library" || skill.isAdded));
    const filesQuery = useQuery({ queryKey: ["skill-source-files", scope, admin, source, skillId], queryFn: () => listSkillSourceFiles(source, skillId, admin), enabled: open && canRead, staleTime: 30_000 });
    const files = (canRead ? filesQuery.data?.files || [] : []).filter((file) => file.kind === "markdown" || file.kind === "text");
    const activePath = path || files.find((file) => file.path.toLowerCase() === "skill.md")?.path || files[0]?.path || "";
    const fileQuery = useQuery({ queryKey: ["skill-source-file", scope, admin, source, skillId, activePath], queryFn: () => getSkillSourceFile(source, skillId, activePath, admin), enabled: open && canRead && Boolean(activePath), staleTime: 0 });
    const content = fileQuery.data?.file.binary ? "" : fileQuery.data?.file.content || "";
    const fileSha256 = fileQuery.data?.file.file.sha256 || "";
    const tree = useMemo(() => treeNodes(buildFileTree(files.map((file) => file.path))), [filesQuery.data]);
    const error = directory.error || filesQuery.error || fileQuery.error;
    const installed = admin || Boolean(skill?.isAdded);
    useEffect(() => setExcerpt(""), [source, skillId, activePath, fileSha256]);

    const selectText = () => {
        const element = contentRef.current;
        setExcerpt(element && content && !fileQuery.isFetching && !fileQuery.isError ? element.value.slice(element.selectionStart, element.selectionEnd) : "");
    };
    const pick = (part: boolean) => {
        if (!skill || !content || !fileSha256 || !installed || !canRead || fileQuery.isFetching || fileQuery.isError || getActiveUserScope() !== scope) return;
        const text = part ? excerpt : content;
        if (!text.trim()) return;
        const bounded = maxChars ? text.slice(0, maxChars) : text;
        if (maxChars && text.length > maxChars) message.warning(`内容超过 ${maxChars} 字，已截断；可选择更短的段落。`);
        const ref: SkillSourceRef = { source, skillId, skillName: skill.skillName, path: activePath, fileSha256, ...(part || bounded !== text ? { excerpt: bounded } : {}) };
        const key = skillSourceRefKey(ref);
        const existing = selected.find((item) => skillSourceRefKey(item) === key);
        if (!single) {
            if (existing?.fileSha256 === ref.fileSha256) {
                message.info("这份内容已选择");
                return;
            }
            const next = mergeSkillSourceRefs(selected, [ref]);
            if (next.length > SKILL_SOURCE_MAX_REFS) {
                message.warning(`最多选择 ${SKILL_SOURCE_MAX_REFS} 项文件或片段，请先移除不需要的内容。`);
                return;
            }
            const encoder = new TextEncoder();
            const currentBytes = encoder.encode(bounded).byteLength;
            if (currentBytes > SKILL_SOURCE_MAX_BYTES) {
                message.warning("这份内容超过 32KB，请在原文中选择更短的片段。");
                return;
            }
            const knownBytes = next.reduce((total, item) => total + (skillSourceRefKey(item) === key ? currentBytes : item.excerpt !== undefined ? encoder.encode(item.excerpt).byteLength : 0), 0);
            if (knownBytes > SKILL_SOURCE_MAX_BYTES) {
                message.warning("当前内容与已选片段合计超过 32KB，请缩小片段或减少选择。");
                return;
            }
        }
        onPick(ref, bounded);
        if (!single) message.success(existing ? "已更新文件引用" : part ? "已加入选中片段" : "已加入整份文件");
    };
    const install = async () => {
        if (!skill || installing) return;
        setInstalling(true);
        try {
            await installSkillSource(source, skill.skillId);
            if (getActiveUserScope() !== scope) return;
            await Promise.all([queryClient.invalidateQueries({ queryKey: ["skill-sources", scope] }), queryClient.invalidateQueries({ queryKey: ["skill-source-availability", scope] })]);
            message.success(`已安装 ${skill.skillName}`);
        } catch (cause) {
            if (getActiveUserScope() === scope) message.error(cause instanceof Error ? cause.message : "安装失败，请重试");
        } finally {
            setInstalling(false);
        }
    };

    return (
        <AppModal open={open} onCancel={onClose} footer={null} title={null} closable={false} flush centered width="min(1040px, calc(100vw - 24px))" className="skill-source-modal">
            <section className="skill-source-browser" aria-label={title}>
                <header className="skill-source-head">
                    <div>
                        <h2>{title}</h2>
                        <p>{description}</p>
                    </div>
                    <Button type="text" aria-label="关闭 Skills 选择器" icon={<X size={17} />} onClick={onClose} />
                </header>
                <div className="skill-source-toolbar">
                    <div className="skill-source-tabs" role="group" aria-label="技能来源">
                        {sources.map((item) => (
                            <button
                                type="button"
                                key={item}
                                aria-pressed={source === item}
                                onClick={() => {
                                    setSource(item);
                                    setSkillId("");
                                    setPath("");
                                    setExcerpt("");
                                }}
                            >
                                <BookOpen size={14} />
                                {SOURCE_LABEL[item]}
                            </button>
                        ))}
                    </div>
                    <Input
                        aria-label="搜索 Skills"
                        prefix={<Search size={14} />}
                        placeholder="搜索技能名称或说明"
                        allowClear
                        value={keyword}
                        onChange={(event) => {
                            setKeyword(event.target.value);
                            setSkillId("");
                            setPath("");
                            setExcerpt("");
                        }}
                    />
                </div>
                {error ? (
                    <div className="skill-source-error" role="alert">
                        <span>{error instanceof Error ? error.message : "技能读取失败"}</span>
                        <Button
                            size="small"
                            onClick={() => {
                                void directory.refetch();
                                if (canRead) void filesQuery.refetch();
                                if (canRead && activePath) void fileQuery.refetch();
                            }}
                        >
                            重试
                        </Button>
                    </div>
                ) : null}
                <div className="skill-source-columns">
                    <aside className="skill-source-catalog" aria-label="技能目录">
                        {directory.isPending ? (
                            <p className="skill-source-empty" role="status">
                                正在读取技能…
                            </p>
                        ) : skills.length ? (
                            skills.map((item) => (
                                <button
                                    type="button"
                                    key={item.skillId}
                                    aria-pressed={skillId === item.skillId}
                                    onClick={() => {
                                        setSkillId(item.skillId);
                                        setPath("");
                                        setExcerpt("");
                                    }}
                                >
                                    <strong>{item.skillName}</strong>
                                    <small>{item.description || "打开查看技能文件"}</small>
                                    {!admin && !item.isAdded ? (
                                        <span>未安装</span>
                                    ) : selected.some((ref) => ref.source === source && ref.skillId === item.skillId) ? (
                                        <span>
                                            <Check size={12} /> 已选内容
                                        </span>
                                    ) : null}
                                </button>
                            ))
                        ) : (
                            <p className="skill-source-empty">{keyword ? "没有匹配的技能，试试其他关键词。" : installedOnly ? "还没有添加技能，可在「技能」页面添加后再选择。" : "这个目录暂时没有可用技能。"}</p>
                        )}
                        {directory.hasNextPage ? (
                            <Button block type="text" loading={directory.isFetchingNextPage} onClick={() => void directory.fetchNextPage()}>
                                加载更多
                            </Button>
                        ) : null}
                    </aside>
                    <aside className="skill-source-files" aria-label="技能文件">
                        <div className="skill-source-caption">{skill ? `${files.length} 份文本` : "文件目录"}</div>
                        {filesQuery.isFetching ? (
                            <p className="skill-source-empty" role="status">
                                正在读取目录…
                            </p>
                        ) : tree.length ? (
                            <Tree
                                key={`${source}:${skillId}`}
                                showIcon
                                blockNode
                                defaultExpandAll
                                treeData={tree}
                                selectedKeys={activePath ? [activePath] : []}
                                onSelect={(keys) => {
                                    const next = String(keys[0] || "");
                                    if (files.some((file) => file.path === next)) {
                                        setPath(next);
                                        setExcerpt("");
                                    }
                                }}
                            />
                        ) : (
                            <p className="skill-source-empty">{skill ? (canRead ? "没有可选的文本文件。" : "安装后可浏览技能文件。") : "先选择左侧技能。"}</p>
                        )}
                    </aside>
                    <div className="skill-source-reading">
                        <div className="skill-source-caption">
                            <span title={activePath}>{activePath || "原文预览"}</span>
                            {content ? <small>{content.length.toLocaleString("zh-CN")} 字</small> : null}
                        </div>
                        <textarea
                            ref={contentRef}
                            className="skill-source-content"
                            readOnly
                            spellCheck={false}
                            aria-label="Skill 原文，可选中需要的段落"
                            value={fileQuery.isFetching ? "正在读取原文…" : content || "选择文件后查看原文，也可以只选需要的一段。"}
                            onSelect={selectText}
                            onMouseUp={selectText}
                            onKeyUp={selectText}
                        />
                        {skill && !installed ? (
                            <div className="skill-source-install">
                                <span>安装后即可使用「{skill.skillName}」</span>
                                <Button size="small" loading={installing} onClick={() => void install()}>
                                    安装技能
                                </Button>
                            </div>
                        ) : null}
                    </div>
                </div>
                <footer className="skill-source-foot">
                    <span aria-live="polite">{excerpt.trim() ? `已选 ${excerpt.length.toLocaleString("zh-CN")} 字` : single ? "可使用全文，也可在原文中选择一段。" : `已选 ${selected.length} / ${SKILL_SOURCE_MAX_REFS} 份 · 正文合计最多 32KB`}</span>
                    <Button onClick={onClose}>{single ? "取消" : "完成"}</Button>
                    <Button disabled={!content || !fileSha256 || !installed || !canRead || fileQuery.isFetching || fileQuery.isError} onClick={() => pick(false)}>
                        {single ? "导入整份文件" : "加入整份文件"}
                    </Button>
                    <Button type="primary" disabled={!content || !fileSha256 || !installed || !canRead || !excerpt.trim() || fileQuery.isFetching || fileQuery.isError} onClick={() => pick(true)}>
                        {single ? "导入选中内容" : "加入选中片段"}
                    </Button>
                </footer>
            </section>
        </AppModal>
    );
}
