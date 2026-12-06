// 充值商品：前台可购买的积分档位、存储空间档位与管理端增改。

package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var topupBadgeColorPattern = regexp.MustCompile(`^#[0-9A-F]{6}$`)

func paymentProductChanged() *AppError {
	return &AppError{Status: http.StatusConflict, Code: http.StatusConflict, Reason: "payment_product_changed", Message: "商品价格或权益已更新，请刷新后重新确认"}
}

func (s *Service) TopupProducts(actor *model.User) ([]model.TopupProduct, error) {
	if actor == nil {
		return nil, Unauthorized("请先登录")
	}
	creditsEnabled, err := s.FeatureEnabled(FeatureCredits)
	if err != nil {
		return nil, err
	}
	products, err := s.repo.TopupProducts(false)
	if err != nil {
		return nil, err
	}
	// 积分功能关闭时只隐藏积分商品，存储空间商品照常售卖。
	now := time.Now()
	candidates := make([]model.TopupProduct, 0, len(products))
	var membershipEnabled *bool
	for _, product := range products {
		if product.Kind == model.TopupProductKindMembership {
			if membershipEnabled == nil {
				enabled, err := s.membershipSalesEnabled()
				if err != nil {
					return nil, err
				}
				membershipEnabled = &enabled
			}
			if !*membershipEnabled || (!creditsEnabled && product.CreditsMicrocredits > 0) {
				continue
			}
		}
		if topupProductKind(product.Kind) == model.TopupProductKindCredits && !creditsEnabled {
			continue
		}
		candidates = append(candidates, product)
	}
	periodicCounts, err := s.repo.ActivePeriodicProductOrderCounts(actor.ID, candidates, now)
	if err != nil {
		return nil, err
	}
	decorated := decorateTopupProducts(candidates, now)
	// 前台只返回当前账号真正可购买的套餐：周期限购已满、售罄、限时未开始或已结束均直接关闭显示。
	purchasable := make([]model.TopupProduct, 0, len(decorated))
	for _, product := range decorated {
		if product.SaleStrategy == model.TopupSaleStrategyPeriodic && product.PeriodDays > 0 && product.PeriodPurchaseLimit > 0 {
			if periodicCounts[product.ID] >= int64(product.PeriodPurchaseLimit) {
				product.CanPurchase = false
				product.SaleStatus = "limit_reached"
			}
		}
		if !product.CanPurchase {
			continue
		}
		purchasable = append(purchasable, product)
	}
	settings, err := s.paymentSettings()
	if err != nil {
		return nil, err
	}
	sortTopupProductsByCurrency(purchasable, settings.DefaultCurrency)
	return purchasable, nil
}

func (s *Service) AdminTopupProducts(actor *model.User) ([]model.TopupProduct, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	products, err := s.repo.TopupProducts(true)
	if err != nil {
		return nil, err
	}
	return decorateTopupProducts(products, time.Now()), nil
}

func decorateTopupProduct(product *model.TopupProduct, now time.Time) {
	product.Kind = topupProductKind(product.Kind)
	if product.CardTheme == "" {
		product.CardTheme = model.TopupCardThemeStandard
	}
	var perks []string
	if strings.TrimSpace(product.PerksJSON) != "" {
		_ = json.Unmarshal([]byte(product.PerksJSON), &perks)
	}
	if len(perks) > 0 {
		product.Perks = perks
	} else {
		product.Perks = nil
	}
	if product.SaleStrategy == "" {
		product.SaleStrategy = model.TopupSaleStrategyUnlimited
	}
	product.CanPurchase = product.Enabled
	product.SaleStatus = "on_sale"
	if !product.Enabled {
		product.CanPurchase = false
		product.SaleStatus = "disabled"
	} else if product.SaleStrategy == model.TopupSaleStrategyInventory && product.StockRemaining <= 0 {
		product.CanPurchase = false
		product.SaleStatus = "sold_out"
	} else if product.SaleStrategy == model.TopupSaleStrategyTimed {
		if product.SaleStartAt != nil && now.Before(*product.SaleStartAt) {
			product.CanPurchase = false
			product.SaleStatus = "upcoming"
		} else if product.SaleEndAt != nil && !now.Before(*product.SaleEndAt) {
			product.CanPurchase = false
			product.SaleStatus = "ended"
		}
	}
}

func decorateTopupProducts(products []model.TopupProduct, now time.Time) []model.TopupProduct {
	for index := range products {
		decorateTopupProduct(&products[index], now)
	}
	return products
}

func (s *Service) CreateTopupProduct(actor *model.User, request TopupProductRequest) (*model.TopupProduct, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if strings.TrimSpace(request.Currency) == "" {
		settings, settingsErr := s.paymentSettings()
		if settingsErr != nil {
			return nil, settingsErr
		}
		request.Currency = settings.DefaultCurrency
	}
	product, err := topupProductFromRequest(newID(), actor.ID, request, 0, 0)
	if err != nil {
		return nil, err
	}
	if err := s.repo.CreateTopupProduct(product); err != nil {
		return nil, err
	}
	if err := s.appendAdminAudit(actor, "topup_product.create", "topup_product", product.ID, "创建充值商品", map[string]any{"kind": product.Kind, "amountFen": product.AmountFen, "currency": product.Currency, "creditsMicrocredits": product.CreditsMicrocredits, "storageBytes": product.StorageBytes, "storageDurationDays": product.StorageDurationDays, "saleStrategy": product.SaleStrategy}); err != nil {
		return nil, err
	}
	decorateTopupProduct(product, time.Now())
	return product, nil
}

func (s *Service) UpdateTopupProduct(actor *model.User, id string, request TopupProductRequest) (*model.TopupProduct, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	var product *model.TopupProduct
	// 已售数量必须在锁住商品行之后计算，否则会覆盖并发下单扣减或关单退回的库存。
	err := s.repo.UpdateTopupProduct(id, func(existing *model.TopupProduct) (*model.TopupProduct, error) {
		if request.Revision <= 0 || request.Revision != existing.Revision {
			return nil, repository.ErrPaymentProductChanged
		}
		// 类型决定发放的权益，已上架商品不允许改类型，避免历史订单与后台列表含义错位。
		if topupProductKind(request.Kind) != topupProductKind(existing.Kind) {
			return nil, BadAuthRequest("商品类型创建后不能修改，请新建商品")
		}
		if strings.TrimSpace(request.Currency) == "" {
			request.Currency = firstNonEmpty(existing.Currency, model.PriceCurrencyCNY)
		}
		consumed := existing.StockTotal - existing.StockRemaining
		if existing.SaleStrategy != model.TopupSaleStrategyInventory {
			consumed = 0
		}
		built, buildErr := topupProductFromRequest(id, actor.ID, request, existing.StockTotal, consumed)
		if buildErr != nil {
			return nil, buildErr
		}
		product = built
		product.Revision = existing.Revision
		return built, nil
	})
	if errors.Is(err, repository.ErrPaymentProductChanged) {
		return nil, paymentProductChanged()
	}
	if err != nil {
		return nil, err
	}
	if err := s.appendAdminAudit(actor, "topup_product.update", "topup_product", product.ID, "更新充值商品", map[string]any{"kind": product.Kind, "enabled": product.Enabled, "saleStrategy": product.SaleStrategy}); err != nil {
		return nil, err
	}
	saved, err := s.repo.TopupProduct(product.ID)
	if err != nil {
		return nil, err
	}
	decorateTopupProduct(saved, time.Now())
	return saved, nil
}

func topupProductFromRequest(id, actorID string, request TopupProductRequest, stockArgs ...int64) (*model.TopupProduct, error) {
	var consumed int64
	if len(stockArgs) > 1 {
		consumed = stockArgs[1]
	}
	name := strings.TrimSpace(request.Name)
	if name == "" || len([]rune(name)) > 120 {
		return nil, BadAuthRequest("充值商品名称不能为空且不能超过 120 个字符")
	}
	currency, err := normalizePaymentCurrency(request.Currency)
	if err != nil {
		return nil, err
	}
	// AmountFen 是货币最小单位（分 / 美分），两种货币上限都是 100 万主单位。
	if request.AmountFen <= 0 || request.AmountFen > 100_000_000 {
		return nil, BadAuthRequest("充值金额必须为 0.01 至 1,000,000 " + currency)
	}
	if request.ReferenceAmountFen < 0 || request.ReferenceAmountFen > 100_000_000 || request.ReferenceAmountFen > 0 && request.ReferenceAmountFen < request.AmountFen {
		return nil, BadAuthRequest("参考价不能低于实售价，且不能超过 1,000,000 " + currency)
	}
	promotion := request.PromotionDisplay
	if promotion == "" {
		promotion = model.TopupPromotionNone
	}
	if promotion != model.TopupPromotionNone && promotion != model.TopupPromotionAmount && promotion != model.TopupPromotionDiscount {
		return nil, BadAuthRequest("优惠展示方式无效")
	}
	if promotion != model.TopupPromotionNone && request.ReferenceAmountFen <= request.AmountFen {
		return nil, BadAuthRequest("展示直减或折扣时，参考价必须高于实售价")
	}
	badge := strings.TrimSpace(request.BadgeText)
	color := strings.ToUpper(strings.TrimSpace(request.BadgeColor))
	if utf8.RuneCountInString(badge) > 12 || strings.ContainsAny(badge, "\r\n") {
		return nil, BadAuthRequest("商品徽章最多 12 个字符且不能换行")
	}
	if color != "" && !topupBadgeColorPattern.MatchString(color) || badge != "" && color == "" {
		return nil, BadAuthRequest("徽章颜色必须使用 #RRGGBB 格式")
	}
	cardTheme := model.TopupCardTheme(strings.ToLower(strings.TrimSpace(string(request.CardTheme))))
	if cardTheme == "" {
		cardTheme = model.TopupCardThemeStandard
	}
	if cardTheme != model.TopupCardThemeStandard && cardTheme != model.TopupCardThemePopular && cardTheme != model.TopupCardThemeVIP && cardTheme != model.TopupCardThemeFlash {
		return nil, BadAuthRequest("商品卡面主题无效")
	}
	subtitle := strings.TrimSpace(request.Subtitle)
	if utf8.RuneCountInString(subtitle) > 60 || strings.IndexFunc(subtitle, unicode.IsControl) >= 0 {
		return nil, BadAuthRequest("价值副标题最多 60 个字符且不能包含换行或控制字符")
	}
	urgencyText := strings.TrimSpace(request.UrgencyText)
	if utf8.RuneCountInString(urgencyText) > 24 || strings.IndexFunc(urgencyText, unicode.IsControl) >= 0 {
		return nil, BadAuthRequest("营销提示最多 24 个字符且不能包含换行或控制字符")
	}
	cleanedPerks := make([]string, 0, len(request.Perks))
	for _, rawPerk := range request.Perks {
		perk := strings.TrimSpace(rawPerk)
		if perk == "" {
			continue
		}
		if utf8.RuneCountInString(perk) > 24 || strings.IndexFunc(perk, unicode.IsControl) >= 0 {
			return nil, BadAuthRequest("每条权益卖点最多 24 个字符且不能包含换行或控制字符")
		}
		cleanedPerks = append(cleanedPerks, perk)
	}
	if len(cleanedPerks) > 4 {
		return nil, BadAuthRequest("权益卖点最多填写 4 条")
	}
	perksJSON := "[]"
	if len(cleanedPerks) > 0 {
		encoded, encodeErr := json.Marshal(cleanedPerks)
		if encodeErr != nil {
			return nil, encodeErr
		}
		perksJSON = string(encoded)
	}
	if request.BonusCreditsMicrocredits < 0 || request.BonusStorageBytes < 0 {
		return nil, BadAuthRequest("赠送额度不能小于零")
	}
	kind := topupProductKind(request.Kind)
	if request.Kind != "" && request.Kind != model.TopupProductKindCredits && request.Kind != model.TopupProductKindStorage {
		return nil, BadAuthRequest("商品类型无效")
	}
	switch kind {
	case model.TopupProductKindStorage:
		if request.CreditsMicrocredits != 0 || request.BonusCreditsMicrocredits != 0 {
			return nil, BadAuthRequest("存储空间商品不能同时发放积分")
		}
		if err := validStorageGrantSize(request.StorageBytes, request.StorageDurationDays); err != nil {
			return nil, err
		}
		if request.BonusStorageBytes >= request.StorageBytes || request.BonusStorageBytes%(int64(1)<<30) != 0 {
			return nil, BadAuthRequest("赠送容量必须是总容量中的一部分，且为整数 GB")
		}
	default:
		if request.StorageBytes != 0 || request.StorageDurationDays != 0 || request.BonusStorageBytes != 0 {
			return nil, BadAuthRequest("积分商品不能设置存储空间")
		}
		if request.CreditsMicrocredits <= 0 || request.CreditsMicrocredits > maxTopupCreditsMicrocredits {
			return nil, BadAuthRequest("充值积分必须为 0.000001 至 10 亿积分")
		}
		if request.BonusCreditsMicrocredits >= request.CreditsMicrocredits {
			return nil, BadAuthRequest("赠送积分必须小于总到账积分")
		}
	}
	strategy := request.SaleStrategy
	if strategy == "" {
		strategy = model.TopupSaleStrategyUnlimited
	}
	if strategy != model.TopupSaleStrategyUnlimited && strategy != model.TopupSaleStrategyPeriodic && strategy != model.TopupSaleStrategyInventory && strategy != model.TopupSaleStrategyTimed {
		return nil, BadAuthRequest("上架策略无效")
	}
	if strategy == model.TopupSaleStrategyPeriodic && (request.PeriodDays <= 0 || request.PeriodDays > 3650 || request.PeriodPurchaseLimit <= 0 || request.PeriodPurchaseLimit > 100000) {
		return nil, BadAuthRequest("周期性商品需设置有效的周期天数和购买次数")
	}
	if strategy == model.TopupSaleStrategyInventory && request.StockTotal <= 0 {
		return nil, BadAuthRequest("库存性商品库存必须大于 0")
	}
	if strategy == model.TopupSaleStrategyTimed && (request.SaleStartAt == nil || request.SaleEndAt == nil || !request.SaleEndAt.After(*request.SaleStartAt)) {
		return nil, BadAuthRequest("限时商品必须设置有效的发售和结束时间")
	}
	stockRemaining := int64(0)
	if strategy == model.TopupSaleStrategyInventory {
		if consumed < 0 {
			consumed = 0
		}
		if request.StockTotal < consumed {
			return nil, BadAuthRequest(fmt.Sprintf("库存不能低于已售数量（至少 %d）", consumed))
		}
		stockRemaining = request.StockTotal - consumed
	}
	return &model.TopupProduct{
		Revision: 1, ReferenceAmountFen: request.ReferenceAmountFen, PromotionDisplay: promotion,
		BadgeText: badge, BadgeColor: color, Featured: request.Featured,
		CardTheme: cardTheme, Subtitle: subtitle, Perks: cleanedPerks, PerksJSON: perksJSON,
		UrgencyText: urgencyText, ShowUnitValue: request.ShowUnitValue,
		BonusCreditsMicrocredits: request.BonusCreditsMicrocredits, BonusStorageBytes: request.BonusStorageBytes,
		ID: id, Name: name,
		Kind: kind, AmountFen: request.AmountFen, Currency: currency, CreditsMicrocredits: request.CreditsMicrocredits,
		StorageBytes: request.StorageBytes, StorageDurationDays: request.StorageDurationDays,
		Enabled: request.Enabled, SortOrder: request.SortOrder, SaleStrategy: strategy,
		PeriodDays: request.PeriodDays, PeriodPurchaseLimit: request.PeriodPurchaseLimit,
		StockTotal: request.StockTotal, StockRemaining: stockRemaining,
		SaleStartAt: request.SaleStartAt, SaleEndAt: request.SaleEndAt,
		CreatedBy: actorID, UpdatedBy: actorID,
	}, nil
}
