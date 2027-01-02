import type { TopupProductKind } from "@/services/api/payments";
import { workspacePath, workspaceTeamId } from "./workspace-routes";

export const WORKSPACE_WALLET_OPEN_EVENT = "wallet:open";

export type WorkspaceWalletOpenDetail = {
    paymentOrderId?: string;
    paymentInvalid?: boolean;
    /** 打开后所在的标签，默认“套餐购买”。 */
    tab?: "topup" | "redeem" | "income" | "history" | "orders";
    /** 默认积分充值，积分功能关闭时使用存储扩容。 */
    category?: TopupProductKind;
};

/** 打开个人积分中心悬浮页，团队空间仍进入团队钱包。 */
export function openWorkspaceWallet(detail: WorkspaceWalletOpenDetail = {}) {
    if (workspaceTeamId) {
        window.location.assign(workspacePath("/wallet"));
        return;
    }
    window.dispatchEvent(new CustomEvent<WorkspaceWalletOpenDetail>(WORKSPACE_WALLET_OPEN_EVENT, { detail }));
}
