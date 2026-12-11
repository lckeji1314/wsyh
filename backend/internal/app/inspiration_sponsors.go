package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"log"
	"net/url"
	"path"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"
	"yingce/backend/internal/inspirations"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type InspirationSponsorInput struct {
	Title         string    `json:"title"`
	Description   string    `json:"description"`
	SponsorName   string    `json:"sponsorName"`
	CoverURL      string    `json:"coverUrl"`
	TargetURL     string    `json:"targetUrl"`
	InspirationID string    `json:"inspirationId"`
	Position      int       `json:"position"`
	Enabled       bool      `json:"enabled"`
	StartsAt      time.Time `json:"startsAt"`
	EndsAt        time.Time `json:"endsAt"`
	Revision      int64     `json:"revision"`
}
type InspirationSponsorCard struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	SponsorName string `json:"sponsorName"`
	CoverURL    string `json:"coverUrl"`
	TargetURL   string `json:"targetUrl"`
	Position    int    `json:"position"`
	Revision    int64  `json:"revision"`
	Label       string `json:"label"`
}
type InspirationSponsorPage struct {
	Entries  []model.InspirationSponsor `json:"entries"`
	Total    int64                      `json:"total"`
	Page     int                        `json:"page"`
	PageSize int                        `json:"pageSize"`
}

func (s *Service) InspirationSponsors() ([]InspirationSponsorCard, error) {
	rows, err := s.repo.InspirationSponsors(time.Now())
	if err != nil {
		return nil, err
	}
	cards := make([]InspirationSponsorCard, 0, len(rows))
	for _, r := range rows {
		cards = append(cards, InspirationSponsorCard{ID: r.ID, Title: r.Title, Description: r.Description, SponsorName: r.SponsorName, CoverURL: r.CoverURL, TargetURL: r.TargetURL, Position: r.Position, Revision: r.Revision, Label: "赞助"})
	}
	return cards, nil
}
func (s *Service) AdminInspirationSponsors(actor *model.User, page, size int) (*InspirationSponsorPage, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if page < 1 || page > 10000 || size < 1 || size > 100 {
		return nil, kernel.BadAuthRequest("分页参数无效")
	}
	entries, total, err := s.repo.AdminInspirationSponsors(page, size)
	if err != nil {
		return nil, err
	}
	return &InspirationSponsorPage{entries, total, page, size}, nil
}
func (s *Service) SaveInspirationSponsor(actor *model.User, id string, in InspirationSponsorInput) (*model.InspirationSponsor, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	in.Title = strings.TrimSpace(in.Title)
	in.Description = strings.TrimSpace(in.Description)
	in.SponsorName = strings.TrimSpace(in.SponsorName)
	in.CoverURL = strings.TrimSpace(in.CoverURL)
	in.TargetURL = strings.TrimSpace(in.TargetURL)
	in.InspirationID = strings.TrimSpace(in.InspirationID)
	if in.Title == "" || in.SponsorName == "" || utf8.RuneCountInString(in.Title) > 120 || utf8.RuneCountInString(in.SponsorName) > 120 || utf8.RuneCountInString(in.Description) > 240 || len(in.CoverURL) > 2000 || len(in.TargetURL) > 2000 || len(in.InspirationID) > 64 || in.Position < 0 || in.Position > 100 {
		return nil, kernel.BadAuthRequest("赞助内容或位置无效")
	}
	if !inspirations.ValidUserEntryMediaURL(in.CoverURL) || (!strings.HasPrefix(in.CoverURL, "https://") && !strings.HasPrefix(in.CoverURL, "/inspirations/")) {
		return nil, kernel.BadAuthRequest("封面须为公开 HTTPS 图片地址")
	}
	if !validSponsorTarget(in.TargetURL) {
		return nil, kernel.BadAuthRequest("目标地址须为安全站内路径或公开 HTTPS 地址")
	}
	if in.StartsAt.IsZero() || !in.EndsAt.After(in.StartsAt) || in.EndsAt.Sub(in.StartsAt) > 366*24*time.Hour {
		return nil, kernel.BadAuthRequest("投放时间无效，单次最多366天")
	}
	if in.InspirationID != "" {
		entry, err := s.repo.UserInspiration(in.InspirationID)
		if err != nil {
			return nil, kernel.BadAuthRequest("关联灵感不存在")
		}
		if entry.Status != model.InspirationApproved {
			return nil, kernel.BadAuthRequest("只能关联已审核公开灵感")
		}
		if in.TargetURL != "/inspirations/"+url.PathEscape(in.InspirationID) {
			return nil, kernel.BadAuthRequest("关联灵感时目标地址必须指向该灵感详情")
		}
	}
	now := time.Now().UTC()
	row := &model.InspirationSponsor{ID: kernel.NewID(), Title: in.Title, Description: in.Description, SponsorName: in.SponsorName, CoverURL: in.CoverURL, TargetURL: in.TargetURL, InspirationID: in.InspirationID, Position: in.Position, Enabled: in.Enabled, StartsAt: in.StartsAt.UTC(), EndsAt: in.EndsAt.UTC(), Revision: 1, CreatedAt: now, UpdatedAt: now}
	expected := int64(0)
	if id != "" {
		before, err := s.repo.InspirationSponsor(id)
		if err != nil {
			return nil, sponsorError(err)
		}
		if in.Revision < 1 || in.Revision != before.Revision {
			return nil, kernel.NewAppError(409, "赞助已变更，请刷新")
		}
		row.ID = id
		row.CreatedAt = before.CreatedAt
		expected = in.Revision
		row.Revision = expected + 1
	}
	err := s.repo.SaveInspirationSponsor(row, expected, sponsorAudit(actor, row, "save"))
	return row, sponsorError(err)
}
func validSponsorTarget(raw string) bool {
	if raw == "" || strings.ContainsAny(raw, "\\\r\n\t") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" {
		return false
	}
	if strings.HasPrefix(raw, "/") {
		return !strings.HasPrefix(u.Path, "//") && !strings.ContainsAny(u.Path, "\\\r\n\t") && path.Clean(u.Path) == u.Path && u.Host == "" && u.Scheme == "" && u.Path != "/api" && !strings.HasPrefix(u.Path, "/api/") && !strings.HasPrefix(u.Path, "/admin")
	}
	return u.Scheme == "https" && inspirations.ValidUserEntryMediaURL(raw)
}
func (s *Service) DeleteInspirationSponsor(actor *model.User, id string, revision int64) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	row, err := s.repo.InspirationSponsor(id)
	if err != nil {
		return sponsorError(err)
	}
	if revision < 1 || row.Revision != revision {
		return kernel.NewAppError(409, "赞助已变更，请刷新")
	}
	row.Deleted = true
	row.Enabled = false
	row.Revision++
	row.UpdatedAt = time.Now().UTC()
	return sponsorError(s.repo.SaveInspirationSponsor(row, revision, sponsorAudit(actor, row, "delete")))
}
func sponsorAudit(actor *model.User, row *model.InspirationSponsor, action string) *model.AdminAuditEvent {
	data, _ := json.Marshal(map[string]any{"revision": row.Revision, "enabled": row.Enabled})
	return &model.AdminAuditEvent{ID: kernel.NewID(), ActorUserID: actor.ID, Action: "inspiration.sponsor." + action, TargetType: "inspiration_sponsor", TargetID: row.ID, Summary: "管理灵感赞助", MetadataJSON: string(data), CreatedAt: time.Now().UTC()}
}
func sponsorError(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return kernel.NotFound("赞助不存在或已停止投放")
	}
	if errors.Is(err, repository.ErrInspirationRevisionConflict) {
		return kernel.NewAppError(409, "赞助已变更，请刷新")
	}
	return err
}

var sponsorNextCleanup atomic.Int64
var sponsorTimezone = time.FixedZone("Asia/Shanghai", 8*3600)

func (s *Service) RecordInspirationSponsorEvent(id string, revision int64, kind, visitor string) (bool, error) {
	if len(id) > 36 || id == "" || revision < 1 || (kind != "impression" && kind != "click") || len(visitor) != 64 {
		return false, kernel.BadAuthRequest("赞助事件参数无效")
	}
	now := time.Now()
	day := now.In(sponsorTimezone).Format("2006-01-02")
	sum := sha256.Sum256([]byte(day + "\x00" + id + "\x00" + kind + "\x00" + visitor))
	accepted, err := s.repo.RecordInspirationSponsorEvent(id, revision, kind, day, hex.EncodeToString(sum[:]), now)
	if err != nil {
		return false, sponsorError(err)
	}
	previous := sponsorNextCleanup.Load()
	if now.Unix() > previous && sponsorNextCleanup.CompareAndSwap(previous, now.Add(time.Minute).Unix()) {
		if err := s.repo.PruneInspirationSponsorReceipts(now); err != nil {
			log.Print("inspiration sponsor receipt cleanup failed; retry on next maintenance window")
		}
	}
	return accepted, nil
}
func (s *Service) InspirationSponsorStats(actor *model.User, id, from, to string) ([]model.InspirationSponsorDaily, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	start, e1 := time.Parse("2006-01-02", from)
	end, e2 := time.Parse("2006-01-02", to)
	if len(id) > 36 || id == "" || e1 != nil || e2 != nil || end.Before(start) || end.Sub(start) > 365*24*time.Hour {
		return nil, kernel.BadAuthRequest("统计日期无效，最多366天")
	}
	return s.repo.InspirationSponsorStats([]string{id}, from, to)
}
