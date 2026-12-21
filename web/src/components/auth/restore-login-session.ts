import { translate } from "@/i18n";
import { getAuthSession, invalidateAuthSessionCache } from "@/services/api/auth";

// 登录回执只确认该次验证的账号。恢复失败时只重读会话，不能再次消费验证码或创建账号。
export async function restoreLoginSession(expectedUserId: string, signal?: AbortSignal) {
    invalidateAuthSessionCache();
    const session = await getAuthSession();
    if (!expectedUserId || session.user?.id !== expectedUserId || session.user.status !== "active") throw new Error(translate("auth.login.sessionUnavailable"));
    const { applyUserSession } = await import("@/lib/user-session");
    signal?.throwIfAborted();
    await applyUserSession(session);
}
