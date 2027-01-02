package skills

import (
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type SkillPurchaseRequest struct {
	ExpectedPriceMicrocredits int64 `json:"expectedPriceMicrocredits"`
	AutoInstall               *bool `json:"autoInstall"`
}

type SkillPurchaseResult struct {
	Skill           *SkillItem              `json:"skill"`
	Account         *model.CreditAccount    `json:"account,omitempty"`
	Entitlement     *model.SkillEntitlement `json:"entitlement"`
	AlreadyUnlocked bool                    `json:"alreadyUnlocked"`
}

type AdminSkillGrantRequest struct {
	UserIDs     []string `json:"userIds"`
	AutoInstall *bool    `json:"autoInstall"`
	Note        string   `json:"note"`
}

type AdminSkillGrantResult struct {
	GrantedUserIDs         []string `json:"grantedUserIds"`
	AlreadyUnlockedUserIDs []string `json:"alreadyUnlockedUserIds"`
	Installed              []string `json:"installed"`
}

type AdminSkillPurchaseListRequest struct {
	Keyword  string
	Source   string
	Page     int
	PageSize int
}

type AdminSkillPurchasesSummary struct {
	SkillID            string `json:"skillId"`
	SkillName          string `json:"skillName"`
	IsPaid             bool   `json:"isPaid"`
	PriceMicrocredits  int64  `json:"priceMicrocredits"`
	TotalUnlockedCount int64  `json:"totalUnlockedCount"`
	repository.SkillSales
}

type AdminSkillPurchases struct {
	Records  []repository.AdminSkillPurchaseRecord `json:"records"`
	Total    int64                                 `json:"total"`
	Page     int                                   `json:"page"`
	PageSize int                                   `json:"pageSize"`
	Summary  AdminSkillPurchasesSummary            `json:"summary"`
}

// RequireSkillUnlocked 供需要正文的入口使用。详情和商品列表仍允许预览。
func (s *Service) RequireSkillUnlocked(userID, skillID string) error {
	skill, err := s.visibleSkill(userID, skillID)
	if err != nil {
		return err
	}
	return s.requireSkillUnlocked(userID, skill)
}

func (s *Service) requireSkillUnlocked(userID string, skill *model.Skill) error {
	if !skill.Paid() || skill.OwnerID == userID {
		return nil
	}
	admin, err := s.IsAdministrator(userID)
	if err != nil {
		return err
	}
	if admin {
		return nil
	}
	entitlements, err := s.repo.SkillEntitlementsByIDs(userID, []string{skill.ID})
	if err != nil {
		return err
	}
	if skillUnlockSource(*skill, userID, admin, entitlements[skill.ID]) == "" {
		return kernel.SkillPurchaseRequired()
	}
	return nil
}

func skillPurchaseError(err error) error {
	var appErr *kernel.AppError
	switch {
	case errors.Is(err, repository.ErrSkillNotPurchasable):
		appErr = kernel.NewAppError(http.StatusConflict, "当前技能暂不支持购买或授权")
		appErr.Reason = kernel.ReasonSkillNotPurchasable
	case errors.Is(err, repository.ErrSkillAlreadyUnlocked):
		appErr = kernel.NewAppError(http.StatusConflict, "你已有该技能的使用权限，可直接免费安装")
		appErr.Reason = kernel.ReasonSkillAlreadyUnlocked
	case errors.Is(err, repository.ErrSkillPriceChanged):
		appErr = kernel.NewAppError(http.StatusConflict, "技能解锁价格已更新，请刷新并确认最新价格")
		appErr.Reason = kernel.ReasonSkillPriceChanged
	case errors.Is(err, repository.ErrInsufficientTopupCredits):
		appErr = kernel.NewAppError(http.StatusPaymentRequired, "实付充值积分不足，签到与赠送积分不可用于解锁付费技能")
		appErr.Reason = kernel.ReasonInsufficientTopupCredits
	case errors.Is(err, repository.ErrSkillGrantTargetInvalid):
		return kernel.BadAuthRequest("授权用户不存在或已停用")
	case errors.Is(err, repository.ErrSkillActorForbidden):
		return kernel.Forbidden("无权执行此技能操作")
	default:
		return err
	}
	return appErr
}

func (s *Service) PurchaseSkill(userID, id string, req SkillPurchaseRequest) (*SkillPurchaseResult, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	if id == "" || req.ExpectedPriceMicrocredits <= 0 {
		return nil, kernel.BadAuthRequest("请指定技能和已确认的正数解锁价格")
	}
	entitlement, account, already, err := s.repo.PurchaseSkill(userID, id, req.ExpectedPriceMicrocredits, req.AutoInstall == nil || *req.AutoInstall)
	if err != nil {
		return nil, skillPurchaseError(err)
	}
	skill, err := s.SkillDetail(userID, id)
	if err != nil {
		return nil, err
	}
	return &SkillPurchaseResult{Skill: skill, Account: account, Entitlement: entitlement, AlreadyUnlocked: already}, nil
}

func (s *Service) GrantSkill(actor *model.User, id string, req AdminSkillGrantRequest, audit *model.AdminAuditEvent) (*AdminSkillGrantResult, error) {
	if err := s.requireSkillAdmin(actor); err != nil {
		return nil, err
	}
	id, req.Note = strings.TrimSpace(id), strings.TrimSpace(req.Note)
	if id == "" || len(req.UserIDs) == 0 || len(req.UserIDs) > 100 || utf8.RuneCountInString(req.Note) > 120 {
		return nil, kernel.BadAuthRequest("请指定技能和 1–100 名授权用户，备注不超过 120 字")
	}
	ids := make([]string, 0, len(req.UserIDs))
	seen := make(map[string]bool, len(req.UserIDs))
	for _, raw := range req.UserIDs {
		userID := strings.TrimSpace(raw)
		if userID == "" || len(userID) > 36 {
			return nil, kernel.BadAuthRequest("授权用户 ID 无效")
		}
		if !seen[userID] {
			ids = append(ids, userID)
			seen[userID] = true
		}
	}
	granted, already, installed, err := s.repo.GrantSkill(actor.ID, id, ids, req.AutoInstall == nil || *req.AutoInstall, req.Note, audit)
	if err != nil {
		return nil, skillPurchaseError(err)
	}
	return &AdminSkillGrantResult{GrantedUserIDs: granted, AlreadyUnlockedUserIDs: already, Installed: installed}, nil
}

func (s *Service) AdminSkillPurchases(actor *model.User, id string, req AdminSkillPurchaseListRequest) (*AdminSkillPurchases, error) {
	skill, err := s.adminSkill(actor, id)
	if err != nil {
		return nil, err
	}
	req.Source, req.Keyword = strings.TrimSpace(req.Source), strings.TrimSpace(req.Keyword)
	if req.Source != "" && req.Source != model.SkillEntitlementPurchase && req.Source != model.SkillEntitlementAdminGrant {
		return nil, kernel.BadAuthRequest("不支持的技能解锁来源")
	}
	if req.Page < 1 || req.PageSize < 1 || req.PageSize > 100 || req.Page-1 > int(^uint(0)>>1)/req.PageSize {
		return nil, kernel.BadAuthRequest("分页参数无效")
	}
	records, total, err := s.repo.SkillPurchaseRecords(skill.ID, req.Source, req.Keyword, req.Page, req.PageSize)
	if err != nil {
		return nil, err
	}
	sales, err := s.repo.SkillSalesByIDs([]string{skill.ID})
	if err != nil {
		return nil, err
	}
	stats := sales[skill.ID]
	return &AdminSkillPurchases{
		Records: records, Total: total, Page: req.Page, PageSize: req.PageSize,
		Summary: AdminSkillPurchasesSummary{SkillID: skill.ID, SkillName: skill.Name, IsPaid: skill.Paid(), PriceMicrocredits: skill.PriceMicrocredits, TotalUnlockedCount: stats.PurchaseCount + stats.GrantCount, SkillSales: stats},
	}, nil
}
