import { Button } from "antd";
import { ArrowUp, LoaderCircle, Sparkles } from "lucide-react";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { CreditStar } from "@/components/ui/credit-star";
import { RollingCreditAmount } from "@/components/rolling-credit-text";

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
    const icon = busy ? <LoaderCircle className="commerce-planning-spin" size={15} /> : direct ? <ArrowUp size={15} /> : <Sparkles size={15} />;
    return (
        <div className="ecs-create-actions">
            {supportsDirect ? (
                <div className="ecs-mode">
                    <SegmentedControl<"ai" | "direct">
                        block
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
                <p className="ecs-note">此类图片需要先策划，确认方案后再出图。</p>
            )}
            {groupSummary && <p className="ecs-note">{groupSummary}</p>}
            {issue && (
                <p className="ecs-notice is-error ecs-footer-issue" role="alert">
                    {issue}
                </p>
            )}
            <footer className="ecs-footer">
                <div className="ecs-estimate" aria-live="polite">
                    {price == null ? (
                        <strong className="is-pending">{quoteFailed ? "报价暂不可用" : "正在报价…"}</strong>
                    ) : (
                        <strong>
                            <CreditStar />
                            {direct ? "出图" : "策划"}
                            <RollingCreditAmount value={price} maximumFractionDigits={6} />
                            <span>积分</span>
                        </strong>
                    )}
                    <span>{direct ? (directHint ?? `预计生成 ${count} 张`) : screenCountPending ? "仅策划，识别屏数后再报价" : `策划 ${count} 张，出图另计`}</span>
                    {quoteFailed && (
                        <Button type="link" size="small" onClick={onRetryQuote} disabled={locked}>
                            重新报价
                        </Button>
                    )}
                </div>
                <div className="ecs-create-commands">
                    {!direct && (
                        <Button className="ecs-submit" disabled={!canSubmit || directionPrice == null} aria-busy={busy} onClick={() => onSubmit("quick")}>
                            <span className="ecs-direction-price">推荐视觉方向{directionPrice != null && <small> · {Number(directionPrice.toFixed(6))} 积分</small>}</span>
                        </Button>
                    )}
                    <Button type="primary" className={direct ? "ecs-submit" : "ecommerce-plan-button"} aria-busy={busy} icon={icon} disabled={price == null || (direct ? !canSubmit : !canPlan)} onClick={() => onSubmit(direct ? "quick" : "plan")}>
                        {direct ? `生成 ${count} 张` : "开始策划"}
                    </Button>
                </div>
            </footer>
        </div>
    );
}
