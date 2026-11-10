package app

import (
	"encoding/json"
	"errors"
	"math"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

func validateCreditCostPricing(capability, billingMode string, cost model.CreditCostPricing) error {
	for _, price := range []int64{cost.UnitPriceMicrocredits, cost.InputTokenPriceMicrocredits, cost.OutputTokenPriceMicrocredits, cost.CachedTokenPriceMicrocredits, cost.CacheWriteTokenPriceMicrocredits, cost.ReferenceVideoUnitPriceMicrocredits, cost.ReferenceVideoOutputTokenPriceMicrocredits} {
		if price < 0 || price > 1_000_000_000_000 {
			return BadAuthRequest("积分成本价必须在 0 到 1000000 积分之间")
		}
	}
	if !cost.Configured {
		return nil
	}
	if billingMode != "token" {
		capability = ""
	}
	return validateTokenPrices(capability, cost.InputTokenPriceMicrocredits, cost.OutputTokenPriceMicrocredits, cost.CachedTokenPriceMicrocredits, cost.CacheWriteTokenPriceMicrocredits)
}

func snapshotCreditCost(order *model.BillingOrder, tier *model.ChannelModelPriceTier, quantity int64, estimate tokenBillingEstimate) {
	if tier == nil {
		return
	}
	order.CostPricing = tier.CostPricing
	order.CostBillingMode = tier.BillingMode
	order.CostQuantity = 1
	if tier.BillingMode == "per_second" {
		order.CostQuantity = quantity
	}
	if tier.BillingMode == "token" && estimate.Video != nil {
		order.CostVideoFormulaTokens = estimate.Video.FormulaTokens
	}
	// 参考视频按带参考视频价格计费的订单，成本也换成带参考视频成本价；按秒数量与售价一致，
	// 含参考视频秒数。快照保存实际生效的成本价，结算和日志成本无需再判断参考视频。
	if order.ReferenceVideoBilled {
		switch tier.BillingMode {
		case "per_second":
			order.CostPricing.UnitPriceMicrocredits = order.CostPricing.ReferenceVideoUnitPriceMicrocredits
			order.CostQuantity = order.Quantity
		case "token":
			order.CostPricing.OutputTokenPriceMicrocredits = order.CostPricing.ReferenceVideoOutputTokenPriceMicrocredits
		}
	}
}

// 成本使用下单快照和真实用量，不套用销售倍率或用户扣费上限。
// 未结算、未配置或无法确定用量时不编造金额，历史订单也不反查当前价格。
func billingCreditCost(order model.BillingOrder) (*int64, error) {
	if order.Status != model.BillingStatusSettled {
		return nil, nil
	}
	if order.CostAttemptsJSON != "" {
		var receipts []model.TextAttemptCost
		if err := json.Unmarshal([]byte(order.CostAttemptsJSON), &receipts); err != nil {
			return nil, err
		}
		if len(receipts) == 0 {
			return nil, nil
		}
		var total int64
		seen := make(map[string]bool, len(receipts))
		for _, receipt := range receipts {
			if receipt.AttemptID == "" || seen[receipt.AttemptID] {
				return nil, errors.New("文本调用成本记录标识无效")
			}
			seen[receipt.AttemptID] = true
			amount, err := textAttemptCreditCost(receipt)
			if err != nil || amount == nil {
				return nil, err
			}
			if *amount < 0 || total > math.MaxInt64-*amount {
				return nil, errors.New("文本调用成本超出有效范围")
			}
			total += *amount
		}
		return &total, nil
	}
	if !order.CostPricing.Configured {
		return nil, nil
	}
	cost := order.CostPricing
	var amount int64
	var err error
	switch order.CostBillingMode {
	case "fixed_request", "per_second":
		amount, err = creditAmount(cost.UnitPriceMicrocredits, order.CostQuantity, 10_000)
	case "token":
		input, output, cached, cacheWrite := order.InputTokens, order.OutputTokens, order.CachedTokens, order.CacheWriteTokens
		if !order.UsageAvailable {
			if order.Capability != "video" || order.CostVideoFormulaTokens <= 0 {
				return nil, nil
			}
			input, cached, cacheWrite, output = 0, 0, 0, order.CostVideoFormulaTokens
		}
		amount, err = kernel.TokenBillingAmount(10_000,
			kernel.TokenBillingTerm{Tokens: max(0, input-cached-cacheWrite), PriceMicrocredits: cost.InputTokenPriceMicrocredits},
			kernel.TokenBillingTerm{Tokens: output, PriceMicrocredits: cost.OutputTokenPriceMicrocredits},
			kernel.TokenBillingTerm{Tokens: cached, PriceMicrocredits: cost.CachedTokenPriceMicrocredits},
			kernel.TokenBillingTerm{Tokens: cacheWrite, PriceMicrocredits: cost.CacheWriteTokenPriceMicrocredits},
		)
	default:
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &amount, nil
}

func textAttemptCreditCost(receipt model.TextAttemptCost) (*int64, error) {
	zero := int64(0)
	if receipt.NoCharge || !receipt.Submitted {
		return &zero, nil
	}
	if !receipt.CostPricing.Configured || receipt.Requests <= 0 {
		return nil, nil
	}
	if err := validateCreditCostPricing("text", receipt.BillingMode, receipt.CostPricing); err != nil {
		return nil, err
	}
	switch receipt.BillingMode {
	case "fixed_request":
		if !receipt.ChargeKnown {
			return nil, nil
		}
		amount, err := creditAmount(receipt.CostPricing.UnitPriceMicrocredits, receipt.Requests, 10_000)
		return &amount, err
	case "token":
		if !receipt.UsageKnown {
			return nil, nil
		}
		if receipt.InputTokens < 0 || receipt.OutputTokens < 0 || receipt.CachedTokens < 0 || receipt.CacheWriteTokens < 0 || receipt.CachedTokens > receipt.InputTokens || receipt.CacheWriteTokens > receipt.InputTokens-receipt.CachedTokens {
			return nil, errors.New("文本调用成本的 Token 用量无效")
		}
		amount, err := kernel.TokenBillingAmount(10_000,
			kernel.TokenBillingTerm{Tokens: receipt.InputTokens - receipt.CachedTokens - receipt.CacheWriteTokens, PriceMicrocredits: receipt.CostPricing.InputTokenPriceMicrocredits},
			kernel.TokenBillingTerm{Tokens: receipt.OutputTokens, PriceMicrocredits: receipt.CostPricing.OutputTokenPriceMicrocredits},
			kernel.TokenBillingTerm{Tokens: receipt.CachedTokens, PriceMicrocredits: receipt.CostPricing.CachedTokenPriceMicrocredits},
			kernel.TokenBillingTerm{Tokens: receipt.CacheWriteTokens, PriceMicrocredits: receipt.CostPricing.CacheWriteTokenPriceMicrocredits},
		)
		return &amount, err
	default:
		return nil, nil
	}
}
