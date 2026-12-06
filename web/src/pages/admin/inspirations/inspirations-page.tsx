import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, App, Avatar, Button, Image, Input, Select } from "antd";
import type { ColumnsType } from "antd/es/table";
import { ExternalLink, RefreshCw, UserRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { getAdminInspiration, listAdminInspirations, prepareAdminInspirationCanvas, reviewAdminInspiration, type InspirationReviewStatus, type UserInspiration } from "@/services/api/inspirations";
import { useUserStore } from "@/stores/use-user-store";
import { AdminPageFrame } from "../components/admin-shell";
import { AdminSearchInput } from "../components/admin-search-input";
import { AdminDataTable, AdminStatusBadge, PaginationBar, type AdminStatusTone } from "../components/admin-ui";
import { AdminDrawer } from "../ui/overlays";
import "./inspirations-page.css";

const statusLabels: Record<InspirationReviewStatus, string> = { pending: "待审核", approved: "已通过", rejected: "未通过" };
const statusTones: Record<InspirationReviewStatus, AdminStatusTone> = { pending: "warning", approved: "success", rejected: "error" };
const modeLabels: Record<UserInspiration["mode"], string> = { image: "图片", video: "视频", canvas: "画布", text: "文本" };

function Author({ entry }: { entry: UserInspiration }) {
    return (
        <div className="admin-inspiration-author">
            <Avatar size={28} src={entry.author.avatarUrl} icon={<UserRound size={16} />} />
            <span>
                <strong>{entry.author.name}</strong>
                <small>{entry.ownerId}</small>
            </span>
        </div>
    );
}

function ReviewContent({ entry }: { entry: UserInspiration }) {
    return (
        <div className="admin-inspiration-content">
            <div className="admin-inspiration-review-heading">
                <Author entry={entry} />
                <AdminStatusBadge label={statusLabels[entry.status]} tone={statusTones[entry.status]} />
            </div>
            <dl className="admin-inspiration-metadata">
                <div>
                    <dt>标题</dt>
                    <dd>{entry.title}</dd>
                </div>
                <div>
                    <dt>分类</dt>
                    <dd>{entry.category || "未分类"}</dd>
                </div>
                <div>
                    <dt>创建时间</dt>
                    <dd>{new Date(entry.createdAt).toLocaleString()}</dd>
                </div>
                <div>
                    <dt>提交版本</dt>
                    <dd>{entry.revision}</dd>
                </div>
            </dl>
            {entry.canvasId ? (
                <section>
                    <h3>画布模板</h3>
                    {entry.canvasPrepared && entry.canvas ? (
                        <a className="admin-inspiration-link" href={`/inspirations/${encodeURIComponent(entry.id)}/canvas?revision=${entry.revision}`} target="_blank" rel="noreferrer">
                            查看本次提交的画布
                            <ExternalLink size={14} />
                        </a>
                    ) : (
                        <p>这条旧灵感尚未准备审核画布，请先准备，再检查画布内容。</p>
                    )}
                </section>
            ) : null}
            {entry.workUrl ? (
                <section>
                    <h3>作品</h3>
                    <div className="admin-inspiration-work">
                        {entry.mode === "video" || entry.workKind === "video" ? (
                            <video key={entry.workUrl} src={entry.workUrl} poster={entry.image} controls preload="metadata" playsInline />
                        ) : entry.mode === "image" || entry.workKind === "image" ? (
                            <Image src={entry.workUrl} alt={entry.title} />
                        ) : (
                            <a href={entry.workUrl} target="_blank" rel="noreferrer">
                                打开作品
                            </a>
                        )}
                    </div>
                    <a className="admin-inspiration-link" href={entry.workUrl} target="_blank" rel="noreferrer">
                        打开原作品
                        <ExternalLink size={14} />
                    </a>
                </section>
            ) : null}
            {entry.image && entry.mode !== "image" ? (
                <section>
                    <h3>封面</h3>
                    <Image className="admin-inspiration-cover" src={entry.image} alt={`${entry.title}封面`} />
                </section>
            ) : null}
            {entry.references?.length ? (
                <section>
                    <h3>参考素材（{entry.references.length}）</h3>
                    <div className="admin-inspiration-references">
                        {entry.references.map((reference, index) => (
                            <div key={`${reference.kind}:${reference.resourceId || reference.url}`}>
                                <span>{index + 1}</span>
                                {reference.kind === "image" ? (
                                    <Image src={reference.url} alt={`参考素材 ${index + 1}`} />
                                ) : reference.kind === "video" ? (
                                    <video src={reference.url} controls preload="none" playsInline />
                                ) : (
                                    <audio src={reference.url} controls preload="none" />
                                )}
                                <a href={reference.url} target="_blank" rel="noreferrer" aria-label={`打开参考素材 ${index + 1}`}>
                                    <ExternalLink size={14} />
                                </a>
                            </div>
                        ))}
                    </div>
                </section>
            ) : null}
            {entry.prompt ? (
                <section>
                    <h3>提示词</h3>
                    <pre className="admin-inspiration-prompt">{entry.prompt}</pre>
                </section>
            ) : null}
            {entry.reviewNote ? (
                <section>
                    <h3>审核意见</h3>
                    <p>{entry.reviewNote}</p>
                </section>
            ) : null}
        </div>
    );
}

export default function AdminInspirationsPage() {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const userId = useUserStore((state) => state.user?.id);
    const [status, setStatus] = useState<InspirationReviewStatus | "all">("pending");
    const [search, setSearch] = useState("");
    const keyword = useDebouncedValue(search.trim(), 250);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [selectedId, setSelectedId] = useState<string>();
    const [note, setNote] = useState("");
    const [saving, setSaving] = useState(false);
    const savingRef = useRef(false);
    const query = useQuery({
        queryKey: ["admin-inspirations", userId, status, keyword, page, pageSize],
        queryFn: ({ signal }) => listAdminInspirations({ status: status === "all" ? undefined : status, q: keyword || undefined, page, pageSize }, signal),
        enabled: Boolean(userId),
    });
    const detailKey = ["admin-inspiration", userId, selectedId];
    const detail = useQuery({ queryKey: detailKey, queryFn: ({ signal }) => getAdminInspiration(selectedId!, signal), enabled: Boolean(userId && selectedId), staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false });
    const entry = detail.data;
    useEffect(() => {
        setSelectedId(undefined);
        setPage(1);
    }, [userId]);
    useEffect(() => {
        setNote("");
    }, [selectedId, entry?.revision]);
    useEffect(() => {
        if (query.data) setPage((current) => Math.min(current, Math.max(1, Math.ceil(query.data.total / pageSize))));
    }, [query.data, pageSize]);

    const perform = async (action: "prepare" | "approve" | "reject") => {
        if (!entry || savingRef.current || detail.isFetching) return;
        if (action === "reject" && !note.trim()) {
            message.warning("请填写拒绝原因，方便作者修改");
            return;
        }
        const actor = userId;
        savingRef.current = true;
        setSaving(true);
        try {
            const updated = action === "prepare" ? await prepareAdminInspirationCanvas(entry.id, entry.revision) : await reviewAdminInspiration(entry.id, { revision: entry.revision, approved: action === "approve", note: note.trim() });
            if (useUserStore.getState().user?.id !== actor) return;
            queryClient.setQueryData(detailKey, updated);
            void queryClient.invalidateQueries({ queryKey: ["admin-inspirations"] });
            void queryClient.invalidateQueries({ queryKey: ["user-inspirations"] });
            message.success(action === "prepare" ? "画布已准备，请查看后再审核" : action === "approve" ? "审核通过，灵感已公开" : "已退回作者修改");
        } catch (error) {
            if (useUserStore.getState().user?.id !== actor) return;
            message.error(error instanceof Error ? error.message : "操作失败，请重试");
        } finally {
            savingRef.current = false;
            setSaving(false);
        }
    };

    const columns: ColumnsType<UserInspiration> = [
        {
            title: "作品",
            key: "work",
            render: (_, row) => (
                <button type="button" className="admin-inspiration-open" onClick={() => setSelectedId(row.id)}>
                    {row.image ? <img src={row.image} alt="" loading="lazy" /> : null}
                    <span>{row.title}</span>
                </button>
            ),
        },
        { title: "创建者", key: "author", width: 220, render: (_, row) => <Author entry={row} /> },
        { title: "类型", dataIndex: "mode", width: 80, render: (mode: UserInspiration["mode"]) => modeLabels[mode] },
        { title: "状态", dataIndex: "status", width: 100, render: (value: InspirationReviewStatus) => <AdminStatusBadge label={statusLabels[value]} tone={statusTones[value]} /> },
        { title: "提交时间", dataIndex: "updatedAt", width: 180, render: (value: string) => new Date(value).toLocaleString() },
        {
            title: "操作",
            key: "action",
            width: 100,
            render: (_, row) => (
                <Button size="small" onClick={() => setSelectedId(row.id)}>
                    {row.status === "pending" ? "查看并审核" : "查看详情"}
                </Button>
            ),
        },
    ];

    return (
        <AdminPageFrame
            title="灵感审核"
            description="核对作品、参考素材与创建者；通过审核后才会公开。"
            actions={
                <Button icon={<RefreshCw size={14} />} onClick={() => void query.refetch()} loading={query.isFetching}>
                    刷新
                </Button>
            }
        >
            {query.isError ? <Alert type="error" showIcon title="灵感列表加载失败" description={query.error.message} action={<Button onClick={() => void query.refetch()}>重试</Button>} /> : null}
            <AdminDataTable
                toolbar={
                    <>
                        <Select
                            aria-label="审核状态"
                            value={status}
                            onChange={(value: InspirationReviewStatus | "all") => {
                                setStatus(value);
                                setPage(1);
                            }}
                            options={[{ value: "all", label: "全部状态" }, ...Object.entries(statusLabels).map(([value, label]) => ({ value, label }))]}
                        />
                        <AdminSearchInput
                            value={search}
                            onValueChange={(value) => {
                                setSearch(value);
                                setPage(1);
                            }}
                            placeholder="搜索标题"
                            aria-label="搜索灵感标题"
                        />
                    </>
                }
                table={{ rowKey: "id", columns, dataSource: query.data?.entries || [], loading: query.isPending, pagination: false, scroll: { x: 900 } }}
                empty={<span>没有符合条件的灵感</span>}
                footer={
                    query.data ? (
                        <PaginationBar
                            current={page}
                            pageSize={pageSize}
                            total={query.data.total}
                            pageSizeOptions={[20, 50, 100]}
                            onChange={(next, size) => {
                                setPage(next);
                                setPageSize(size);
                            }}
                        />
                    ) : null
                }
            />
            <AdminDrawer
                title="灵感审核详情"
                open={Boolean(selectedId)}
                onClose={() => !saving && setSelectedId(undefined)}
                width={780}
                maskClosable={!saving}
                closable={!saving}
                keyboard={!saving}
                loading={detail.isPending}
                footer={
                    entry && !detail.isError ? (
                        <div className="admin-inspiration-review-actions">
                            <Button
                                disabled={saving}
                                loading={detail.isFetching}
                                onClick={() =>
                                    void detail.refetch().then((result) => {
                                        if (result.isSuccess) message.info("内容已重新读取，请检查后再审核");
                                    })
                                }
                            >
                                重新读取
                            </Button>
                            <Button disabled={saving} onClick={() => setSelectedId(undefined)}>
                                关闭
                            </Button>
                            {entry.status === "pending" ? (
                                <>
                                    {entry.canvasId && !entry.canvasPrepared ? (
                                        <Button loading={saving} disabled={detail.isFetching} onClick={() => void perform("prepare")}>
                                            准备审核画布
                                        </Button>
                                    ) : null}
                                    <Button danger loading={saving} disabled={detail.isFetching} onClick={() => void perform("reject")}>
                                        拒绝
                                    </Button>
                                    <Button type="primary" loading={saving} disabled={detail.isFetching || Boolean(entry.canvasId && !entry.canvasPrepared)} onClick={() => void perform("approve")}>
                                        审核通过
                                    </Button>
                                </>
                            ) : null}
                        </div>
                    ) : null
                }
            >
                {detail.isError ? (
                    <Alert type="error" showIcon title="详情加载失败" description={detail.error.message} action={<Button onClick={() => void detail.refetch()}>重试</Button>} />
                ) : entry ? (
                    <>
                        <ReviewContent entry={entry} />
                        {entry.status === "pending" ? (
                            <label className="admin-inspiration-note">
                                <span>审核意见</span>
                                <Input.TextArea value={note} onChange={(event) => setNote(event.target.value)} rows={3} maxLength={500} showCount placeholder="拒绝时填写原因；通过时可选填" disabled={saving} />
                            </label>
                        ) : null}
                    </>
                ) : null}
            </AdminDrawer>
        </AdminPageFrame>
    );
}
