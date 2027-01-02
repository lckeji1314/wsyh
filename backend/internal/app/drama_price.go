package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var errDramaPriceChanged = errors.New("模型费率已变化，未扣费。请在制作费用中核对新报价后继续")

// 网页开工必须核对明确的预算方式和当次报价，不能把缺失的数字当作无限额。
// 草稿可在暂时无法报价时保存，外部工作单有独立的批准与快照校验路径。
func (s *Service) CreateDramaFromWeb(userID string, req CreateDramaRequest) (DramaSummary, error) {
	if req.Start && (req.BudgetMode == "" || req.QuoteRevision == "") {
		return DramaSummary{}, BadAuthRequest("请先确认预算方式并重新估算后开工")
	}
	return s.CreateDrama(userID, req)
}

func (s *Service) SaveDramaDraftFromWeb(userID, projectID string, req CreateDramaRequest) (DramaSummary, error) {
	if req.Start && (req.BudgetMode == "" || req.QuoteRevision == "") {
		return DramaSummary{}, BadAuthRequest("请先确认预算方式并重新估算后开工")
	}
	return s.SaveDramaDraft(userID, projectID, req)
}

func (s *Service) bindCreationQuote(userID string, req CreateDramaRequest, settings DramaSettings, chapters []model.ProjectUnit, episodes int, row *model.DramaProduction) error {
	switch req.BudgetMode {
	case "":
		// 内部调用、已有草稿和外部审批有独立的审批凭据。
		if req.QuoteRevision == "" {
			return nil
		}
		return BadAuthRequest("请选择预算方式")
	case "manual":
		if req.BudgetMicrocredits <= 0 {
			return BadAuthRequest("手动预算必须大于零")
		}
	case "unlimited":
		if req.BudgetMicrocredits != 0 {
			return BadAuthRequest("不限预算不能同时设置积分上限")
		}
	case "auto":
	default:
		return BadAuthRequest("不支持的预算方式")
	}
	if !req.Start {
		return nil
	}
	if req.QuoteRevision == "" {
		return BadAuthRequest("请重新估算费用后再开工")
	}
	quoteReq := DramaEstimateRequest{ChapterCount: len(chapters), Settings: settings}
	for _, c := range chapters {
		quoteReq.WordCount += c.WordCount
	}
	if settings.EpisodeMode == DramaEpisodeModeChapter {
		// 不连续的选章不可合并，使用实际分组结果，与网页提交的估算口径一致。
		quoteReq.ChapterCount, quoteReq.Settings.ChaptersPerEpisode = episodes, 1
	}
	estimate, err := s.EstimateDrama(userID, quoteReq)
	if err != nil {
		return err
	}
	if estimate.QuoteRevision != req.QuoteRevision {
		return NewAppError(409, "模型、价格或制作范围已变化，请重新估算后开工")
	}
	if req.BudgetMode == "auto" {
		switch estimate.QuoteStatus {
		case "priced":
			if req.BudgetMicrocredits <= 0 || (estimate.MaxMicrocredits+999_999)/1_000_000*1_000_000 != req.BudgetMicrocredits {
				return BadAuthRequest("自动预算与估算不符，请重新估算")
			}
		case "free":
			if req.BudgetMicrocredits != 0 {
				return BadAuthRequest("本次自动估算无需积分")
			}
		default:
			return BadAuthRequest("报价不完整，请手动设置上限或明确选择不限")
		}
	}
	row.PriceSnapshotJSON = estimate.priceSnapshot()
	return nil
}

func (estimate DramaEstimate) priceSnapshot() string {
	return dramaPriceSnapshot{Rates: estimate.rates, Quoted: true, Free: estimate.QuoteStatus == "free"}.encode()
}

// 费率和请求用量分离。同一计价档的台词长度、输出秒数变化不属于涨价。
type dramaPriceRate struct {
	Mode       string
	Multiplier int64
	Unit       int64
	Input      int64
	Output     int64
	Cached     int64
	CacheWrite int64
	Optimizer  int64
	Rules      string
	Amount     int64
}

func dramaDigest(value any) string {
	data, _ := json.Marshal(value)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func dramaRateKey(logicalID string, o *model.BillingOrder) string {
	identity := []string{o.ChannelID, o.Model}
	if logicalID != "" {
		identity = []string{logicalID}
	}
	return dramaDigest([]any{identity, o.Capability}) + "." + dramaDigest(o.PriceTierID)
}

func dramaRate(o *model.BillingOrder) dramaPriceRate {
	return dramaPriceRate{
		Mode: o.BillingMode, Multiplier: o.MultiplierBasisPoints, Unit: o.UnitPriceMicrocredits,
		Input: o.InputTokenPriceMicrocredits, Output: o.OutputTokenPriceMicrocredits,
		Cached: o.CachedTokenPriceMicrocredits, CacheWrite: o.CacheWriteTokenPriceMicrocredits,
		Optimizer: o.PromptOptimizationFeeMicrocredits,
		Rules:     dramaDigest([]any{o.ImagePricing, strings.TrimSpace(o.TokenPriceRulesJSON)}),
		Amount:    o.AmountMicrocredits,
	}
}

func (p dramaPriceRate) requiresConfirmation(old dramaPriceRate) bool {
	return p.Mode != old.Mode || p.Rules != old.Rules || p.Multiplier > old.Multiplier ||
		p.Unit > old.Unit || p.Input > old.Input || p.Output > old.Output || p.Cached > old.Cached ||
		p.CacheWrite > old.CacheWrite || p.Optimizer > old.Optimizer
}

type DramaPendingQuote struct {
	ExternalApproval     bool   `json:"externalApproval,omitempty"`
	QuoteRevision        string `json:"quoteRevision"`
	Model                string `json:"model"`
	Capability           string `json:"capability"`
	PreviousMicrocredits int64  `json:"previousMicrocredits"`
	AmountMicrocredits   int64  `json:"amountMicrocredits"`
}

type dramaPriceChange struct {
	View DramaPendingQuote
	Key  string
	Rate dramaPriceRate
}

type dramaPriceSnapshot struct {
	Rates   map[string]dramaPriceRate
	Pending *dramaPriceChange `json:",omitempty"`
	Quoted  bool              `json:",omitempty"`
	Free    bool              `json:",omitempty"`
}

func readDramaPriceSnapshot(raw string) (dramaPriceSnapshot, error) {
	var s dramaPriceSnapshot
	if raw != "" && json.Unmarshal([]byte(raw), &s) != nil {
		return s, errDramaApprovalPrice
	}
	if s.Rates == nil {
		s.Rates = map[string]dramaPriceRate{}
	}
	return s, nil
}

func (s dramaPriceSnapshot) encode() string {
	data, _ := json.Marshal(s)
	return string(data)
}

func (s dramaPriceSnapshot) lookup(key string) (dramaPriceRate, bool) {
	if rate, found := s.Rates[key]; found {
		return rate, true
	}
	// 若本次从同模型的新规格档派发，至少核对开工时已有的同模型费率。
	prefix, _, _ := strings.Cut(key, ".")
	var found bool
	var rate dramaPriceRate
	var chosen string
	for k, v := range s.Rates {
		if strings.HasPrefix(k, prefix+".") && (!found || v.Amount < rate.Amount || (v.Amount == rate.Amount && k < chosen)) {
			rate, found = v, true
			chosen = k
		}
	}
	return rate, found
}

// 在持有作品行锁时调用。首次从旧项目派单的基准与订单一并提交。
func checkDramaPrice(tx *repository.Repository, row *model.DramaProduction, task *model.Task, order *model.BillingOrder) error {
	if order == nil {
		return nil
	}
	snapshot, err := readDramaPriceSnapshot(row.PriceSnapshotJSON)
	if err != nil {
		return err
	}
	key, rate := dramaRateKey(task.LogicalModelID, order), dramaRate(order)
	old, found := snapshot.lookup(key)
	// 估价为零时仍需覆盖免费输入张数或免费额度不足导致的首次非零账单。
	if (found && rate.requiresConfirmation(old)) || (snapshot.Quoted && rate.Amount > 0 && (!found || snapshot.Free && old.Amount == 0)) {
		change := &dramaPriceChange{Key: key, Rate: rate, View: DramaPendingQuote{
			Model: order.Model, Capability: order.Capability, PreviousMicrocredits: old.Amount, AmountMicrocredits: rate.Amount,
		}}
		change.View.QuoteRevision = dramaDigest([]any{row.UserID, row.ProjectID, row.SettingsJSON, key, old, rate})
		snapshot.Pending = change
		if err := tx.SaveDramaPriceSnapshot(row.UserID, row.ProjectID, snapshot.encode()); err != nil {
			return err
		}
		return errDramaPriceChanged
	}
	if _, ok := snapshot.Rates[key]; ok {
		return nil
	}
	snapshot.Rates[key] = rate
	return tx.SaveDramaPriceSnapshot(row.UserID, row.ProjectID, snapshot.encode())
}

type DramaCostsView struct {
	BudgetMicrocredits    int64                     `json:"budgetMicrocredits"`
	ChargedMicrocredits   int64                     `json:"chargedMicrocredits"`
	HeldMicrocredits      int64                     `json:"heldMicrocredits"`
	CommittedMicrocredits int64                     `json:"committedMicrocredits"`
	LegacyCanvasCount     int64                     `json:"legacyCanvasCount"`
	Rows                  []repository.DramaCostRow `json:"rows"`
	PendingQuote          *DramaPendingQuote        `json:"pendingQuote,omitempty"`
}

func (s *Service) DramaCosts(userID, projectID string) (DramaCostsView, error) {
	project, row, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaCostsView{}, err
	}
	snapshot, err := readDramaPriceSnapshot(row.PriceSnapshotJSON)
	if err != nil {
		return DramaCostsView{}, err
	}
	rows, err := s.repo.DramaCostRows(userID, project.ID)
	if err != nil {
		return DramaCostsView{}, err
	}
	view := DramaCostsView{BudgetMicrocredits: row.BudgetMicrocredits, Rows: rows}
	for _, item := range rows {
		view.ChargedMicrocredits += item.ChargedMicrocredits
		view.HeldMicrocredits += item.HeldMicrocredits
		view.CommittedMicrocredits += item.CommittedMicrocredits
		view.LegacyCanvasCount += item.LegacyCanvasCount
	}
	if snapshot.Pending != nil {
		view.PendingQuote = &snapshot.Pending.View
		stored, err := readStoredDramaSettings(row.SettingsJSON)
		if err != nil {
			return DramaCostsView{}, err
		}
		view.PendingQuote.ExternalApproval = stored.Approval != nil
	}
	return view, nil
}

// 只确认已展示的一个模型计价档。此动作不启动项目，不扩大其他授权。
func (s *Service) AcceptDramaPrice(userID, projectID, revision string) (DramaCostsView, error) {
	if strings.TrimSpace(revision) == "" {
		return DramaCostsView{}, BadAuthRequest("请先核对当前报价")
	}
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaCostsView{}, err
	}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		row, err := tx.DramaBillingProductionForUpdate(userID, project.ID)
		if err != nil {
			return err
		}
		stored, err := readStoredDramaSettings(row.SettingsJSON)
		if err != nil {
			return err
		}
		if stored.Approval != nil {
			return Forbidden("外部制作需要重新申请费用审批")
		}
		snapshot, err := readDramaPriceSnapshot(row.PriceSnapshotJSON)
		if err != nil {
			return err
		}
		pending := snapshot.Pending
		if (row.Status != model.DramaStatusPaused && row.Status != model.DramaStatusCompleted) || pending == nil || pending.View.QuoteRevision != revision {
			return NewAppError(409, "制作状态或费率已变化，请刷新后确认")
		}
		old, _ := snapshot.lookup(pending.Key)
		if revision != dramaDigest([]any{userID, project.ID, row.SettingsJSON, pending.Key, old, pending.Rate}) {
			return NewAppError(409, "制作配置已变化，请重新核价")
		}
		snapshot.Rates[pending.Key] = pending.Rate
		snapshot.Pending = nil
		if err := tx.SaveDramaPriceSnapshot(row.UserID, row.ProjectID, snapshot.encode()); err != nil {
			return err
		}
		if row.Status == model.DramaStatusPaused && row.PauseReason == errDramaPriceChanged.Error() {
			return tx.UpdateDramaProduction(row.ProjectID, map[string]any{"pause_reason": ""})
		}
		return nil
	})
	if err != nil {
		return DramaCostsView{}, err
	}
	return s.DramaCosts(userID, project.ID)
}
