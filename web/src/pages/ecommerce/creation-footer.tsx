import { Button } from "antd";
import { AlertCircle, ArrowUp, LoaderCircle, RotateCcw, Sparkles } from "lucide-react";
import { RollingCreditAmount } from "@/components/rolling-credit-text";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { CreditStar } from "@/components/ui/credit-star";

type Props = {
    mode: "ai" | "direct";
    onMode: (mode: "ai" | "direct") => void;
    supportsDirect: boolean;
    count: number;
    groupSummary?: string;
    screenCountPending: boolean;
    price: number | null;
    directionPrice: number | null;
    canPlan: boolean;
    canSubmit: boolean;
    busy: boolean;
    locked: boolean;
    issue?: string;
    directHint?: string;
    onSubmit: (action: "quick" | "plan") => void;
    onRetryQuote: () => void;
    quoteFailed: boolean;
};

export function CreationFooter({ mode, onMode, supportsDirect, count, groupSummary, screenCountPending, price, directionPrice, canPlan, canSubmit, busy, locked, issue, directHint, onSubmit, onRetryQuote, quoteFailed }: Props) {
    const direct = mode === "direct";
    const icon = busy ? <LoaderCircle size={15} className="commerce-planning-spin animate-spin motion-reduce:animate-none" /> : direct ? <ArrowUp size={15} /> : <Sparkles size={15} />;

    return (
        <div className="ecs-create-actions">
            {groupSummary ? (
                <div className="ecs-group-pill">
                    <span>{groupSummary}</span>
                </div>
            ) : null}

            {issue ? (
                <div className="ecs-notice is-error" role="alert">
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>{issue}</span>
                </div>
            ) : null}

            <div className="ecs-dock-meta">
                {supportsDirect ? (
                    <div className="ecs-mode">
                        <SegmentedControl<"ai" | "direct">
                            block
                            size="sm"
                            disabled={locked}
                            ariaLabel="商品创作方式"
                            value={mode}
                            options={[
                                { value: "ai", label: "智能创作" },
                                { value: "direct", label: "精准出图" },
                            ]}
                            onChange={onMode}
                        />
                    </div>
                ) : groupSummary ? null : (
                    <p className="ecs-note">先完成视觉策划，确认画面方案后再出图</p>
                )}

                <div className="ecs-estimate" aria-live="polite">
                    <div className="ecs-estimate-line">
                        {price == null ? (
                            <strong className="is-pending">{quoteFailed ? "报价暂不可用" : "正在计算积分…"}</strong>
                        ) : (
                            <strong className="ecs-estimate-amount">
                                <CreditStar />
                                <span>{direct ? "出图" : "策划"}</span>
                                <RollingCreditAmount value={price} maximumFractionDigits={6} />
                                <span className="ecs-estimate-unit">积分</span>
                            </strong>
                        )}
                        {quoteFailed ? (
                            <Button size="small" type="link" icon={<RotateCcw size={12} />} className="ecs-retry-quote" disabled={locked} onClick={onRetryQuote}>
                                重新报价
                            </Button>
                        ) : null}
                    </div>
                    <span className="ecs-estimate-hint">{direct ? (directHint ?? `预计生成 ${count} 张商品图`) : screenCountPending ? "仅计策划积分，识别屏数后再核算成图" : `策划 ${count} 张方案，成图确认后另计`}</span>
                </div>
            </div>

            <footer className="ecs-footer">
                <div className="ecs-create-commands">
                    {!direct ? (
                        <Button className="ecs-submit" disabled={!canSubmit || directionPrice == null} aria-busy={busy} onClick={() => onSubmit("quick")}>
                            <span className="ecs-direction-price">
                                <span>推荐视觉方向</span>
                                {directionPrice != null && directionPrice !== price ? <small>· {Number(directionPrice.toFixed(6))} 积分</small> : null}
                            </span>
                        </Button>
                    ) : null}
                    <Button type="primary" className={direct ? "ecs-submit" : "ecommerce-plan-button"} aria-busy={busy} icon={icon} disabled={price == null || (direct ? !canSubmit : !canPlan)} onClick={() => onSubmit(direct ? "quick" : "plan")}>
                        {direct ? `生成 ${count} 张` : "开始策划"}
                    </Button>
                </div>
            </footer>
        </div>
    );
}
