package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/prompts"
	"yingce/backend/internal/repository"
)

const videoSeriesQuoteTTL = 30 * time.Minute

// 原片只计入成片时长，已完成的原片不重复计入本批生成档位。
const maxVideoSeriesSeconds = 120

func videoSeriesConflict() error {
	return NewAppError(409, "制作进度已变化，请刷新后重试")
}

func (s *Service) videoSeriesScope(userID, source, projectID string, generate bool) error {
	if strings.TrimSpace(userID) == "" {
		return Unauthorized("请先登录")
	}
	switch source {
	case "digital-human":
		if projectID != "" {
			return BadAuthRequest("数字人作品不属于商品项目")
		}
	case "ecommerce":
		if strings.TrimSpace(projectID) == "" {
			return BadAuthRequest("请先选择商品")
		}
		if generate {
			return s.requireWorkbenchGeneration(userID, WorkbenchKindVideo, projectID)
		}
		if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
			return NotFound("找不到对应的商品项目")
		}
	default:
		return BadAuthRequest("未知的长视频来源")
	}
	return nil
}

func (s *Service) authorizeVideoSeries(userID string, p VideoSeriesPlan) error {
	if err := s.videoSeriesScope(userID, p.Source, p.ProjectID, true); err != nil {
		return err
	}
	user, err := s.repo.User(userID)
	if err != nil || user.Status != model.UserStatusActive {
		return Forbidden("当前账号不可用，已停止后续生成")
	}
	if p.PersonaID == "" && p.PersonaVersion == 0 {
		return nil
	}
	if p.PersonaID == "" || p.PersonaVersion < 1 {
		return BadAuthRequest("数字人档案版本无效")
	}
	records, err := s.repo.CreativeRecords(userID, "", p.PersonaID)
	if err != nil {
		return err
	}
	// 复用制作时的档案版本，另存新版不应改变已经授权的提示词和造型。
	for _, record := range records {
		if record.Kind != "persona" || record.Version != p.PersonaVersion {
			continue
		}
		var person map[string]any
		if json.Unmarshal([]byte(record.DataJSON), &person) != nil {
			return BadAuthRequest("数字人档案数据无效")
		}
		return validateCreativePersona(person)
	}
	return NewAppError(409, "找不到原数字人档案版本，请重新选择档案")
}

func validateVideoSeriesPlan(p VideoSeriesPlan) error {
	if strings.TrimSpace(p.Title) == "" || utf8.RuneCountInString(p.Title) > 120 ||
		strings.TrimSpace(p.Model) == "" || (p.ChannelID == "") == (p.LogicalModelID == "") || strings.TrimSpace(p.Ratio) == "" {
		return BadAuthRequest("请检查作品名称、视频模型和画幅")
	}
	if p.Mode != "continuous" && p.Mode != "independent" && p.Mode != "smart" {
		return BadAuthRequest("请选择可用的衔接方式")
	}
	if perf := p.Performance; perf != nil {
		if p.Source != "digital-human" || strings.TrimSpace(perf.Prompt) == "" || utf8.RuneCountInString(perf.Prompt) > 32000 {
			return BadAuthRequest("请检查数字人续拍设定")
		}
		switch perf.Format {
		case "act", "silent", "speak", "drive":
		default:
			return BadAuthRequest("请选择可用的数字人表演方式")
		}
		if err := validateCreationContent(perf.Prompt); err != nil {
			return err
		}
		if mcpRecordPrivate(perf.Prompt) {
			return BadAuthRequest("请移除数字人续拍设定中的链接或凭据")
		}
	}
	if p.TotalSeconds < 1 || p.TotalSeconds > maxVideoSeriesSeconds || len(p.Parts) < 1 || len(p.Parts) > 60 {
		return BadAuthRequest(fmt.Sprintf("总时长需为 1–%d 秒，每次最多制作 60 段", maxVideoSeriesSeconds))
	}
	var total int64
	generated := 0
	for i, part := range p.Parts {
		if part.Seconds < 1 || part.Seconds > maxVideoSeriesSeconds || part.UseMs < 1000 || part.UseMs > int64(part.Seconds)*1000 ||
			strings.TrimSpace(part.Prompt) == "" || utf8.RuneCountInString(part.Prompt) > 32000 {
			return BadAuthRequest(fmt.Sprintf("请检查第 %d 段的描述和时长", i+1))
		}
		if part.AutoLinkPrompt && (p.Performance == nil || p.Mode != "smart" || !part.Link || i == 0) {
			return BadAuthRequest(fmt.Sprintf("第 %d 段的自动衔接设定无效", i+1))
		}
		canLink := i > 0 || p.BaseResourceID != ""
		if part.Link && (!canLink || p.Mode == "independent") || p.Mode == "continuous" && canLink && !part.Link {
			return BadAuthRequest(fmt.Sprintf("第 %d 段与所选衔接方式不符", i+1))
		}
		generated += part.Seconds
		if generated > maxVideoSeriesSeconds {
			return BadAuthRequest(fmt.Sprintf("按模型档位合计最多生成 %d 秒，请减少分镜或缩短时长", maxVideoSeriesSeconds))
		}
		total += part.UseMs
		for _, ref := range part.References {
			if strings.TrimSpace(ref.ResourceID) == "" || len(ref.ResourceID) > 64 || ref.Kind != "image" && ref.Kind != "audio" && ref.Kind != "video" {
				return BadAuthRequest("分段参考素材无效")
			}
		}
	}
	if total != int64(p.TotalSeconds)*1000 {
		return BadAuthRequest("各段保留时长与目标总时长不符")
	}
	return nil
}

func videoSeriesView(row *model.VideoSeries) (*VideoSeriesView, error) {
	v := &VideoSeriesView{ID: row.ID, Status: row.Status, Version: row.Version, UpdatedAt: row.UpdatedAt.UTC().Format(time.RFC3339Nano)}
	if json.Unmarshal([]byte(row.PlanJSON), &v.Plan) != nil || json.Unmarshal([]byte(row.StateJSON), &v.State) != nil ||
		v.Plan.Source != row.Source || v.Plan.ProjectID != row.ProjectID || len(v.Plan.Parts) == 0 || len(v.Plan.Parts) != len(v.State.Parts) {
		return nil, NewAppError(409, "长视频制作记录不完整，请重新打开")
	}
	return v, nil
}

func (s *Service) GetVideoSeries(userID, id string) (*VideoSeriesView, error) {
	if userID == "" || id == "" {
		return nil, BadAuthRequest("请指定制作记录")
	}
	row, err := s.repo.VideoSeries(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("未找到长视频记录")
	}
	if err != nil {
		return nil, err
	}
	if err = s.videoSeriesScope(userID, row.Source, row.ProjectID, false); err != nil {
		return nil, err
	}
	return videoSeriesView(row)
}

func (s *Service) ListVideoSeries(userID, source, projectID string, page int) ([]VideoSeriesView, error) {
	if page < 1 || page > math.MaxInt/20 {
		return nil, BadAuthRequest("页码无效")
	}
	if err := s.videoSeriesScope(userID, source, projectID, false); err != nil {
		return nil, err
	}
	rows, err := s.repo.ListVideoSeries(userID, source, projectID, 20, (page-1)*20)
	if err != nil {
		return nil, err
	}
	out := make([]VideoSeriesView, 0, len(rows))
	for i := range rows {
		v, err := videoSeriesView(&rows[i])
		if err != nil {
			return nil, err
		}
		out = append(out, *v)
	}
	return out, nil
}

// 报价只绑定服务端解析出的执行配置。尾帧资源编号在上一段完成前尚不存在。
func videoSeriesBinding(task *model.Task, order *model.BillingOrder) string {
	fields := []any{task.Model, task.Type, task.Operation, task.ChannelModelID, task.LogicalModelRevisionID, task.RouteID, task.ProtocolBindingJSON}
	if order != nil {
		fields = append(fields, order.ChannelID, order.ChannelModelID, order.PriceTierID, order.PriceTierVersion, order.PriceVersion, order.BillingMode, order.UnitPriceMicrocredits, order.Quantity)
	}
	b, _ := json.Marshal(fields)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func videoSeriesStageError(err error, fallback string) string {
	var app *AppError
	if errors.As(err, &app) && app.Status >= 400 && app.Status < 500 && app.Message != "" {
		return app.Message
	}
	return fallback
}

// 报价、重新核价和确认时都按同一规则核对。旧报价或关闭自动合并都不能绕过原片时长。
func (s *Service) checkVideoSeriesSubmission(userID string, p VideoSeriesPlan) error {
	if err := validateVideoSeriesPlan(p); err != nil {
		return err
	}
	if err := s.authorizeVideoSeries(userID, p); err != nil {
		return err
	}
	if p.BaseResourceID == "" {
		return nil
	}
	info, err := s.videoSeriesVideoInfo(userID, p.BaseResourceID)
	if err != nil {
		return err
	}
	return checkVideoSeriesContinuation(info.DurationMs, p.TotalSeconds)
}

func checkVideoSeriesContinuation(baseMs int64, seconds int) error {
	if baseMs <= 0 {
		return BadAuthRequest("无法核实原片时长，请重新选择视频")
	}
	remaining := (maxVideoSeriesSeconds*1000 - baseMs) / 1000
	if remaining < 1 {
		return BadAuthRequest(fmt.Sprintf("成片最长 %d 秒，剩余不足 1 秒，无法继续生成", maxVideoSeriesSeconds))
	}
	if int64(seconds) > remaining {
		return BadAuthRequest(fmt.Sprintf("含原片最长 %d 秒，最多还能追加 %d 秒", maxVideoSeriesSeconds, remaining))
	}
	return nil
}

// 链路降级只处理未编辑的自动提示。规则已变化或存在相同的手写整行时保留全文。
func (part *VideoSeriesPart) unlink() {
	part.Link = false
	if !part.AutoLinkPrompt {
		return
	}
	part.AutoLinkPrompt = false
	rule := prompts.PersonaRules("link")
	if rule == "" {
		return
	}
	lines := strings.Split(part.Prompt, "\n")
	found := -1
	for i, line := range lines {
		if line == rule {
			if found >= 0 {
				return
			}
			found = i
		}
	}
	if found >= 0 {
		part.Prompt = strings.Join(append(lines[:found], lines[found+1:]...), "\n")
	}
}

func (s *Service) priceVideoSeries(userID string, p VideoSeriesPlan, state *VideoSeriesState, initial bool) error {
	if err := s.checkVideoSeriesSubmission(userID, p); err != nil {
		return err
	}
	state.AmountMicrocredits = 0
	state.Stage = "等待确认"
	state.Error = ""
	for i := range p.Parts {
		item := &state.Parts[i]
		if item.Status == "done" {
			continue
		}
		if item.TaskID != "" {
			return videoSeriesConflict()
		}
		task, order, err := s.prepareVideoSeriesPart(userID, p, i, item.TailResourceID, newID(), nil)
		// 仅在首次确认前允许智能模式改为独立起镜。重试沿用原计划，绝不暗改已批准的镜头。
		if initial && p.Mode == "smart" && i > 0 && p.Parts[i].Link && isVideoSeriesLinkUnsupported(err) {
			p.Parts[i].unlink()
			task, order, err = s.prepareVideoSeriesPart(userID, p, i, "", newID(), nil)
			state.Stage = "部分片段的素材组合不支持续接，已改为独立起镜，请核对"
		}
		if err != nil {
			return BadAuthRequest(fmt.Sprintf("第 %d 段：%s", i+1, videoSeriesStageError(err, "暂时无法核价，请检查模型和素材")))
		}
		amount := task.AuthorizedChargeMicrocredits
		if amount < 0 || amount > (1<<53-1)-state.AmountMicrocredits || order != nil && amount != order.AmountMicrocredits {
			return BadAuthRequest("分段报价无效，请重新核价")
		}
		item.AmountMicrocredits = amount
		item.ModelBinding = videoSeriesBinding(task, order)
		item.Status = "waiting"
		state.AmountMicrocredits += amount
	}
	return nil
}

func (s *Service) QuoteVideoSeries(userID string, plan VideoSeriesPlan) (*VideoSeriesView, error) {
	return s.newVideoSeriesQuote(userID, plan, "")
}
func (s *Service) newVideoSeriesQuote(userID string, plan VideoSeriesPlan, replaceID string) (*VideoSeriesView, error) {
	plan.Parts = append([]VideoSeriesPart(nil), plan.Parts...)
	state := VideoSeriesState{Parts: make([]VideoSeriesPartState, len(plan.Parts))}
	if err := s.priceVideoSeries(userID, plan, &state, true); err != nil {
		return nil, err
	}
	planBytes, err := json.Marshal(plan)
	if err != nil {
		return nil, err
	}
	stateBytes, err := json.Marshal(state)
	if err != nil {
		return nil, err
	}
	row := &model.VideoSeries{ID: newID(), UserID: userID, ProjectID: plan.ProjectID, Source: plan.Source, Version: 1, Status: "quoted", PlanJSON: string(planBytes), StateJSON: string(stateBytes)}
	if replaceID == "" {
		err = s.repo.CreateVideoSeries(row)
	} else {
		err = s.repo.ReplaceVideoSeriesQuote(userID, replaceID, row)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, videoSeriesConflict()
		}
	}
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, BadAuthRequest("素材尚未就绪或已移除")
		}
		return nil, err
	}
	return videoSeriesView(row)
}

func writeVideoSeries(repo *repository.Repository, row *model.VideoSeries, state VideoSeriesState) error {
	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}
	row.StateJSON = string(encoded)
	ok, err := repo.UpdateVideoSeries(row, row.Version)
	if err != nil {
		return err
	}
	if !ok {
		return videoSeriesConflict()
	}
	return nil
}

func (s *Service) ControlVideoSeries(userID, id, action string, version int64) (*VideoSeriesView, error) {
	if userID == "" || id == "" || version < 1 {
		return nil, BadAuthRequest("请选择有效的制作记录")
	}
	row, err := s.repo.VideoSeries(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("未找到长视频记录")
	}
	if err != nil {
		return nil, err
	}
	if row.Version != version {
		return nil, videoSeriesConflict()
	}
	v, err := videoSeriesView(row)
	if err != nil {
		return nil, err
	}
	switch action {
	case "pause":
		if row.Status != "running" {
			return nil, videoSeriesConflict()
		}
		row.Status = "paused"
		v.State.Stage = "已暂停后续提交，已提交任务继续执行"
	case "start":
		if row.Status != "quoted" {
			return nil, videoSeriesConflict()
		}
		if time.Since(row.UpdatedAt) > videoSeriesQuoteTTL {
			return nil, NewAppError(409, "报价已过期，请重新核价")
		}
		if err = s.checkVideoSeriesSubmission(userID, v.Plan); err != nil {
			return nil, err
		}
		// 固化确认时的上限，不中断升级前已经在运行的批次。
		v.State.DurationLimitMs = maxVideoSeriesSeconds * 1000
		row.Status = "running"
		v.State.Stage = "等待后台生成"
	case "requote":
		if row.Status == "quoted" && row.Version == 1 {
			return s.newVideoSeriesQuote(userID, v.Plan, row.ID)
		}
		if row.Status != "paused" && row.Status != "failed" && row.Status != "quoted" {
			return nil, videoSeriesConflict()
		}
		// 暂停期间原有任务可能已经完成。先对账，再决定哪些片段可以重新下单。
		if err = s.reconcileSeriesRetry(row, &v.State); err != nil {
			return nil, err
		}
		if err = s.priceVideoSeries(userID, v.Plan, &v.State, false); err != nil {
			return nil, err
		}
		row.Status = "quoted"
	default:
		return nil, BadAuthRequest("未知的制作操作")
	}
	row.LeaseID = ""
	row.LeaseUntil = time.Time{}
	if err = writeVideoSeries(s.repo, row, v.State); err != nil {
		return nil, err
	}
	return videoSeriesView(row)
}
