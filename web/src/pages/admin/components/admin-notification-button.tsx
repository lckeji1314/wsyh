import { App, Badge, Button, Popover } from "antd";
import dayjs from "dayjs";
import { Bell, CheckCheck, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { cn } from "@/lib/utils";
import { listAdminNotifications, markAdminNotificationRead, markAllAdminNotificationsRead, type AdminNotificationItem } from "@/services/api/admin-governance";
import { AdminTooltip } from "../ui/controls";

const ADMIN_NOTIFICATIONS_CHANGED_EVENT = "admin-notifications-changed";
const notificationPollInterval = 60_000;
const notificationPageSize = 20;

/** 技能更新审核等操作会同时改变提醒状态，页面处理完后通知铃铛立即刷新。 */
export function notifyAdminNotificationsChanged() {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(ADMIN_NOTIFICATIONS_CHANGED_EVENT));
}

function safeAdminLink(link?: string) {
    const target = (link || "").trim();
    if (target !== "/admin" && !target.startsWith("/admin/") && !target.startsWith("/admin?")) return "";
    return target;
}

/** 后台顶栏提醒入口：未读角标 + 最近提醒列表，点击提醒标记已读并跳转到对应审核页。 */
export function AdminNotificationButton({ className = "admin-icon-button shrink-0" }: { className?: string }) {
    const navigate = useNavigate();
    const { message } = App.useApp();
    const [open, setOpen] = useState(false);
    const [items, setItems] = useState<AdminNotificationItem[]>([]);
    const [unreadCount, setUnreadCount] = useState(0);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [mutatingId, setMutatingId] = useState("");
    const [markingAll, setMarkingAll] = useState(false);
    const requestRef = useRef(0);

    const load = useCallback(async (silent = false) => {
        const requestId = ++requestRef.current;
        if (!silent) setLoading(true);
        try {
            const data = await listAdminNotifications({ page: 1, pageSize: notificationPageSize });
            if (requestId !== requestRef.current) return;
            setItems(data.items);
            setUnreadCount(data.unreadCount);
            setError("");
        } catch (cause) {
            if (requestId !== requestRef.current) return;
            setError(cause instanceof Error ? cause.message : "读取后台提醒失败");
        } finally {
            if (requestId === requestRef.current && !silent) setLoading(false);
        }
    }, []);

    useEffect(() => {
        void load(true);
        const timer = window.setInterval(() => {
            if (document.visibilityState === "visible") void load(true);
        }, notificationPollInterval);
        const onChanged = () => void load(true);
        const onVisible = () => {
            if (document.visibilityState === "visible") void load(true);
        };
        window.addEventListener(ADMIN_NOTIFICATIONS_CHANGED_EVENT, onChanged);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener(ADMIN_NOTIFICATIONS_CHANGED_EVENT, onChanged);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [load]);

    const handleOpenChange = useCallback(
        (next: boolean) => {
            setOpen(next);
            if (next) void load(false);
        },
        [load],
    );

    const openNotification = useCallback(
        async (item: AdminNotificationItem) => {
            const target = safeAdminLink(item.link);
            setOpen(false);
            if (item.status === "unread") {
                setMutatingId(item.id);
                setItems((rows) => rows.map((row) => (row.id === item.id ? { ...row, status: "read" } : row)));
                setUnreadCount((count) => Math.max(0, count - 1));
                try {
                    const result = await markAdminNotificationRead(item.id);
                    setUnreadCount(result.unreadCount);
                } catch (cause) {
                    message.error(cause instanceof Error ? cause.message : "标记提醒已读失败");
                    void load(true);
                } finally {
                    setMutatingId("");
                }
            }
            if (target) navigate(target);
        },
        [load, message, navigate],
    );

    const markAll = useCallback(async () => {
        if (markingAll || unreadCount === 0) return;
        setMarkingAll(true);
        try {
            await markAllAdminNotificationsRead();
            setItems((rows) => rows.map((row) => ({ ...row, status: "read" })));
            setUnreadCount(0);
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : "全部标记已读失败");
            void load(true);
        } finally {
            setMarkingAll(false);
        }
    }, [load, markingAll, message, unreadCount]);

    const content = (
        <div className="w-[360px] max-w-[calc(100vw-32px)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--admin-border)] px-3 py-2">
                <span className="text-sm font-medium">后台提醒</span>
                <div className="flex items-center gap-1">
                    <Button type="text" size="small" icon={<RefreshCw className={cn("size-3.5", loading && "animate-spin")} />} aria-label="刷新提醒" onClick={() => void load(false)} />
                    <Button type="text" size="small" icon={<CheckCheck className="size-3.5" />} disabled={unreadCount === 0 || markingAll} loading={markingAll} onClick={() => void markAll()}>
                        全部已读
                    </Button>
                </div>
            </div>
            <div className="max-h-[360px] overflow-y-auto">
                {error ? (
                    <div className="px-3 py-4 text-sm text-[var(--admin-status-error)]" role="status">
                        {error}
                    </div>
                ) : items.length === 0 ? (
                    <div className="px-3 py-8 text-center text-sm text-[var(--admin-text-muted)]">{loading ? "正在读取…" : "暂无提醒"}</div>
                ) : (
                    items.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            disabled={mutatingId === item.id}
                            className={cn(
                                "block w-full border-b border-[var(--admin-divider)] px-3 py-2.5 text-left transition-colors last:border-b-0 hover:bg-[var(--admin-row-hover)]",
                                item.status === "unread" && "bg-[var(--admin-nav-active)]",
                            )}
                            onClick={() => void openNotification(item)}
                        >
                            <div className="flex items-start gap-2">
                                <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", item.status === "unread" ? "bg-[var(--admin-status-info)]" : "bg-transparent")} aria-hidden="true" />
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="truncate text-sm font-medium">{item.title}</span>
                                        <span className="shrink-0 text-[11px] tabular-nums text-[var(--admin-text-muted)]">{dayjs(item.createdAt).format("MM-DD HH:mm")}</span>
                                    </div>
                                    <p className="mt-0.5 line-clamp-2 text-xs text-[var(--admin-text-secondary)]">{item.body}</p>
                                </div>
                            </div>
                        </button>
                    ))
                )}
            </div>
        </div>
    );

    return (
        <Popover trigger="click" placement="bottomRight" open={open} onOpenChange={handleOpenChange} content={content} rootClassName="admin-notification-popover">
            <span className="inline-flex">
                <Badge count={unreadCount} size="small" overflowCount={99} offset={[-3, 3]}>
                    <AdminTooltip title={unreadCount > 0 ? `${unreadCount} 条未读提醒` : "后台提醒"} placement="bottom">
                        <button type="button" className={className} aria-label={unreadCount > 0 ? `后台提醒，${unreadCount} 条未读` : "后台提醒"} aria-expanded={open}>
                            <Bell className="size-4" aria-hidden="true" />
                        </button>
                    </AdminTooltip>
                </Badge>
            </span>
        </Popover>
    );
}
