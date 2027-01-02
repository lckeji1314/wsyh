import { productionLabel } from "@/lib/drama/production-labels";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Spin } from "antd";
import { RefreshCw } from "lucide-react";

import { AppDrawer } from "@/components/ui/product/app-drawer";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { acceptDramaQuote, getDramaCosts } from "@/services/api/drama-costs";

const names: Record<string, string> = { text: "文字", image: "图片", video: "视频", audio: "声音" };
const credits = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });

// 小额调价保留六位小数，避免变动前后显示为同一数值。
function amount(microcredits: number) {
    return credits.format(microcredits / 1_000_000);
}

export function ProductionCosts({ projectId, paused }: { projectId: string; paused: boolean }) {
    const [open, setOpen] = useState(false);
    const { message } = App.useApp();
    const client = useQueryClient();
    const key = ["drama", projectId, "costs"] as const;
    const query = useQuery({
        queryKey: key,
        queryFn: ({ signal }) => getDramaCosts(projectId, signal),
        enabled: open || paused,
        refetchOnWindowFocus: !open,
        retry: 1,
    });
    const confirm = useMutation({
        mutationFn: (revision: string) => acceptDramaQuote(projectId, revision),
        onSuccess: (updated) => {
            client.setQueryData(key, updated);
            void client.invalidateQueries({ queryKey: dramaKeys.summary(projectId) });
            void message.success("已确认新报价。请在制作台继续制作。");
        },
        onError: (error) => {
            void message.error(error.message);
            void query.refetch();
        },
    });
    const data = query.data;
    const quote = data?.pendingQuote;
    return (
        <>
            <button type="button" className="drama-text-action" onClick={() => setOpen(true)}>
                {productionLabel(paused && quote ? "priceChange" : "costs")}
            </button>
            <AppDrawer
                title={productionLabel("projectCosts")}
                open={open}
                onClose={() => setOpen(false)}
                size={540}
                extra={
                    <Button icon={<RefreshCw size={15} />} loading={query.isFetching} disabled={confirm.isPending} onClick={() => void query.refetch()}>
                        刷新
                    </Button>
                }
            >
                {query.isError ? (
                    <p role="alert">{query.error.message}，请刷新费用明细。</p>
                ) : !data ? (
                    <Spin aria-label="读取项目费用" />
                ) : (
                    <div className="flex flex-col gap-6 tabular-nums">
                        <dl className="grid grid-cols-2 gap-4">
                            {[
                                ["预算上限", data.budgetMicrocredits > 0 ? amount(data.budgetMicrocredits) : "不限"],
                                ["剩余预算", data.budgetMicrocredits > 0 ? amount(Math.max(0, data.budgetMicrocredits - data.committedMicrocredits)) : "不限"],
                                ["已结算", amount(data.chargedMicrocredits)],
                                ["冻结中", amount(data.heldMicrocredits)],
                            ].map(([label, value]) => (
                                <div key={label}>
                                    <dt className="text-sm text-muted-foreground">{label}</dt>
                                    <dd className="text-lg font-semibold">{value}</dd>
                                </div>
                            ))}
                        </dl>
                        {quote && (
                            <section className="flex flex-col items-start gap-2 border-y border-border py-4">
                                <h3 className="font-semibold">制作已暂停，模型报价发生变化</h3>
                                <p className="break-all">
                                    {names[quote.capability] || quote.capability} · {quote.model}
                                </p>
                                <p>
                                    原报价 {amount(quote.previousMicrocredits)} 积分，本次预计冻结 {amount(quote.amountMicrocredits)} 积分。
                                </p>
                                {quote.externalApproval ? (
                                    <p className="text-sm text-muted-foreground">请从原来的创作连接重新申请费用审批。</p>
                                ) : (
                                    <>
                                        <p className="text-sm text-muted-foreground">确认后将按新费率核算同一模型和计费档位。项目预算保持不变，制作仍需手动继续。</p>
                                        <Button type="primary" loading={confirm.isPending} disabled={!quote.quoteRevision || query.isFetching || !paused} onClick={() => confirm.mutate(quote.quoteRevision)}>
                                            {productionLabel("priceAction")}
                                        </Button>
                                    </>
                                )}
                            </section>
                        )}
                        <section>
                            <h3 className="mb-2 font-semibold">模型用量（积分）</h3>
                            {data.legacyCanvasCount > 0 && <p className="mb-3 text-sm text-muted-foreground">有 {data.legacyCanvasCount} 笔历史订单缺少创建时的项目记录，暂按画布当前归属统计。</p>}
                            {!data.rows?.length ? (
                                <p className="text-sm text-muted-foreground">当前项目还没有计费订单。</p>
                            ) : (
                                <div className="overflow-x-auto">
                                    <table className="w-full text-right text-sm">
                                        <thead className="text-muted-foreground">
                                            <tr>
                                                <th className="text-left">来源与模型</th>
                                                <th>任务数</th>
                                                <th>已结算</th>
                                                <th>冻结中</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {data.rows.map((row) => (
                                                <tr key={JSON.stringify([row.source, row.capability, row.model])} className="border-t border-border">
                                                    <th scope="row" className="max-w-44 break-all py-3 text-left font-normal">
                                                        {row.model || "未记录模型"}
                                                        <div className="text-xs text-muted-foreground">
                                                            {row.source === "canvas" ? "精修画布" : "制作流水线"} · {names[row.capability] || row.capability}
                                                        </div>
                                                    </th>
                                                    <td className="pl-2">{row.taskCount}</td>
                                                    <td className="pl-2">{amount(row.chargedMicrocredits)}</td>
                                                    <td className="pl-2">{amount(row.heldMicrocredits)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </section>
                    </div>
                )}
            </AppDrawer>
        </>
    );
}
