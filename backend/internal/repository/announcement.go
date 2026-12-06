package repository

import (
	"encoding/json"
	"strings"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (r *Repository) AdminAnnouncements(keyword string, status model.AnnouncementStatus, limit int, offset int) ([]model.Announcement, int64, error) {
	var announcements []model.Announcement
	var total int64
	query := r.db.Model(&model.Announcement{})
	if value := strings.TrimSpace(keyword); value != "" {
		pattern := "%" + strings.ToLower(value) + "%"
		query = query.Where("lower(title) LIKE ? OR lower(content) LIKE ?", pattern, pattern)
	}
	if status == model.AnnouncementStatusActive || status == model.AnnouncementStatusClosed {
		query = query.Where("status = ?", status)
	}
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if err := query.Order("pinned desc, published_at desc").Limit(limit).Offset(offset).Find(&announcements).Error; err != nil {
		return nil, 0, err
	}
	return announcements, total, nil
}

func (r *Repository) AnnouncementFeed(userID string) ([]model.Announcement, int64, error) {
	var announcements []model.Announcement
	var unreadCount int64
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("status = ?", model.AnnouncementStatusActive).Order("pinned desc, published_at desc").Find(&announcements).Error; err != nil {
			return err
		}
		return tx.Model(&model.Announcement{}).
			Joins("LEFT JOIN user_announcement_reads ON user_announcement_reads.announcement_id = announcements.id AND user_announcement_reads.user_id = ?", userID).
			Where("announcements.status = ? AND user_announcement_reads.id IS NULL", model.AnnouncementStatusActive).
			Count(&unreadCount).Error
	})
	return announcements, unreadCount, err
}

func (r *Repository) Announcement(id string) (*model.Announcement, error) {
	var announcement model.Announcement
	if err := r.db.First(&announcement, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &announcement, nil
}

func (r *Repository) CloseAnnouncement(id string, closedAt time.Time) (bool, error) {
	result := r.db.Model(&model.Announcement{}).
		Where("id = ? AND status = ?", id, model.AnnouncementStatusActive).
		Updates(map[string]any{"status": model.AnnouncementStatusClosed, "closed_at": closedAt, "updated_at": closedAt})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) MarkAnnouncementsRead(userID string, announcementIDs []string, readAt time.Time) error {
	if len(announcementIDs) == 0 {
		return nil
	}
	var activeIDs []string
	if err := r.db.Model(&model.Announcement{}).Where("id IN ? AND status = ?", announcementIDs, model.AnnouncementStatusActive).Pluck("id", &activeIDs).Error; err != nil {
		return err
	}
	if len(activeIDs) == 0 {
		return nil
	}
	reads := make([]model.UserAnnouncementRead, 0, len(activeIDs))
	for _, id := range activeIDs {
		reads = append(reads, model.UserAnnouncementRead{ID: newRepositoryID(), UserID: userID, AnnouncementID: id, ReadAt: readAt})
	}
	return r.db.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "announcement_id"}}, DoNothing: true}).Create(&reads).Error
}

func (r *Repository) ActiveBannerAnnouncements(now time.Time) ([]model.BannerAnnouncement, *time.Time, error) {
	var banners []model.BannerAnnouncement
	err := r.db.Model(&model.BannerAnnouncement{}).
		Where("status = ?", "active").
		Order("sort_order asc, created_at desc, id asc").
		Find(&banners).Error
	if err != nil {
		return nil, nil, err
	}
	decodeBannerTitleRuns(banners)
	active := make([]model.BannerAnnouncement, 0, len(banners))
	var nextChange *time.Time
	recordBoundary := func(boundary *time.Time) {
		if boundary != nil && boundary.After(now) && (nextChange == nil || boundary.Before(*nextChange)) {
			value := boundary.UTC()
			nextChange = &value
		}
	}
	for _, banner := range banners {
		// SQLite compares offset timestamps as text; compare instants in Go so legacy offsets remain correct.
		if banner.EndsAt != nil && !banner.EndsAt.After(now) {
			continue
		}
		if banner.CountdownMode == "weekly" && banner.Schedule != nil {
			resolved, visible, phaseBoundary := resolveWeeklyBannerSchedule(banner, now)
			recordBoundary(banner.StartsAt)
			recordBoundary(banner.EndsAt)
			recordBoundary(phaseBoundary)
			if visible && (banner.StartsAt == nil || !banner.StartsAt.After(now)) {
				active = append(active, resolved)
			}
			continue
		}
		if banner.CountdownMode == "auto" {
			recordBoundary(banner.StartsAt)
			recordBoundary(banner.EndsAt)
			recordBoundary(banner.CountdownAt)
			resolved := banner
			switch {
			case banner.CountdownAt != nil && banner.CountdownAt.After(now):
				resolved.CountdownMode = "start"
			case banner.EndsAt != nil && banner.EndsAt.After(now):
				resolved.CountdownMode = "end"
				endTarget := banner.EndsAt.UTC()
				resolved.CountdownAt = &endTarget
			default:
				resolved.CountdownMode = "none"
				resolved.CountdownAt = nil
			}
			if banner.StartsAt == nil || !banner.StartsAt.After(now) {
				active = append(active, resolved)
			}
			continue
		}
		if banner.CountdownMode == "end" && (banner.CountdownAt == nil || !banner.CountdownAt.After(now)) {
			continue
		}
		recordBoundary(banner.StartsAt)
		recordBoundary(banner.EndsAt)
		recordBoundary(banner.CountdownAt)
		if banner.StartsAt == nil || !banner.StartsAt.After(now) {
			active = append(active, banner)
		}
	}
	return active, nextChange, nil
}

var bannerBeijingZone = time.FixedZone("CST", 8*3600)

// resolveWeeklyBannerSchedule 按北京时间计算每周循环通知的当前阶段：
// 若当前处在活动时段内，展示「距结束」；若处在活动开始前的预热期内，展示「距开始」；否则隐藏并在下一边界唤醒。
func resolveWeeklyBannerSchedule(banner model.BannerAnnouncement, now time.Time) (model.BannerAnnouncement, bool, *time.Time) {
	sched := banner.Schedule
	if sched == nil || len(sched.Weekdays) == 0 || sched.StartMinute < 0 || sched.EndMinute <= sched.StartMinute || sched.EndMinute > 1440 {
		return banner, false, nil
	}
	daySet := make(map[int]bool, len(sched.Weekdays))
	for _, wd := range sched.Weekdays {
		if wd >= 1 && wd <= 7 {
			daySet[wd] = true
		}
	}
	if len(daySet) == 0 {
		return banner, false, nil
	}
	bjNow := now.In(bannerBeijingZone)
	todayStart := time.Date(bjNow.Year(), bjNow.Month(), bjNow.Day(), 0, 0, 0, 0, bannerBeijingZone)

	type timeWindow struct {
		start time.Time
		end   time.Time
	}
	raw := make([]timeWindow, 0, 16)
	for offset := -8; offset <= 15; offset++ {
		day := todayStart.AddDate(0, 0, offset)
		isoWeekday := int(day.Weekday())
		if isoWeekday == 0 {
			isoWeekday = 7
		}
		if !daySet[isoWeekday] {
			continue
		}
		winStart := day.Add(time.Duration(sched.StartMinute) * time.Minute)
		winEnd := day.Add(time.Duration(sched.EndMinute) * time.Minute)
		raw = append(raw, timeWindow{start: winStart, end: winEnd})
	}
	if len(raw) == 0 {
		return banner, false, nil
	}
	merged := make([]timeWindow, 0, len(raw))
	canMergeAdjacent := sched.AdjacentContinuous && sched.StartMinute == 0 && sched.EndMinute == 1440
	for _, win := range raw {
		if canMergeAdjacent && len(merged) > 0 && merged[len(merged)-1].end.Equal(win.start) {
			merged[len(merged)-1].end = win.end
			continue
		}
		merged = append(merged, win)
	}

	resolved := banner
	for _, win := range merged {
		if !now.Before(win.start) && now.Before(win.end) {
			endUTC := win.end.UTC()
			resolved.CountdownMode = "end"
			resolved.CountdownAt = &endUTC
			return resolved, true, &endUTC
		}
		if win.start.After(now) {
			startUTC := win.start.UTC()
			if sched.WarmupHours <= 0 {
				return resolved, false, &startUTC
			}
			warmupStart := win.start.Add(-time.Duration(sched.WarmupHours) * time.Hour)
			if !now.Before(warmupStart) {
				resolved.CountdownMode = "start"
				resolved.CountdownAt = &startUTC
				return resolved, true, &startUTC
			}
			warmupUTC := warmupStart.UTC()
			return resolved, false, &warmupUTC
		}
	}
	return banner, false, nil
}

func (r *Repository) AdminBannerAnnouncements(keyword string, status string, limit int, offset int) ([]model.BannerAnnouncement, int64, error) {
	var banners []model.BannerAnnouncement
	var total int64
	query := r.db.Model(&model.BannerAnnouncement{})
	if k := strings.TrimSpace(keyword); k != "" {
		query = query.Where("title LIKE ?", "%"+k+"%")
	}
	if status == "active" || status == "disabled" {
		query = query.Where("status = ?", status)
	}
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if err := query.Order("sort_order asc, created_at desc").Limit(limit).Offset(offset).Find(&banners).Error; err != nil {
		return nil, 0, err
	}
	decodeBannerTitleRuns(banners)
	return banners, total, nil
}

func (r *Repository) BannerAnnouncement(id string) (*model.BannerAnnouncement, error) {
	var banner model.BannerAnnouncement
	if err := r.db.First(&banner, "id = ?", id).Error; err != nil {
		return nil, err
	}
	banner.TitleRuns = bannerTitleRunsFromJSON(banner.TitleRunsJSON)
	return &banner, nil
}

// encodeBannerTitleRuns 把样式分段写入 title_runs 文本列；无分段时写空串，与「纯文本标题」区分。
func encodeBannerTitleRuns(banner *model.BannerAnnouncement) error {
	if len(banner.TitleRuns) == 0 {
		banner.TitleRunsJSON = ""
		return nil
	}
	encoded, err := json.Marshal(banner.TitleRuns)
	if err != nil {
		return err
	}
	banner.TitleRunsJSON = string(encoded)
	return nil
}

// decodeBannerTitleRuns 回填列表项的样式分段。
func decodeBannerTitleRuns(banners []model.BannerAnnouncement) {
	for index := range banners {
		banners[index].TitleRuns = bannerTitleRunsFromJSON(banners[index].TitleRunsJSON)
	}
}

// bannerTitleRunsFromJSON 解析 title_runs 列文本；空值或内容损坏时返回 nil，降级为纯文本标题，不阻断通知条展示。
func bannerTitleRunsFromJSON(raw string) []model.BannerTitleRun {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var runs []model.BannerTitleRun
	if err := json.Unmarshal([]byte(raw), &runs); err != nil {
		return nil
	}
	return runs
}

func (r *Repository) CreateBannerAnnouncement(banner *model.BannerAnnouncement) error {
	if err := encodeBannerTitleRuns(banner); err != nil {
		return err
	}
	return r.db.Create(banner).Error
}

func (r *Repository) UpdateBannerAnnouncement(banner *model.BannerAnnouncement) error {
	if err := encodeBannerTitleRuns(banner); err != nil {
		return err
	}
	var palette any
	if banner.Palette != nil {
		encoded, err := json.Marshal(banner.Palette)
		if err != nil {
			return err
		}
		palette = string(encoded)
	}
	var schedule any
	if banner.Schedule != nil {
		encoded, err := json.Marshal(banner.Schedule)
		if err != nil {
			return err
		}
		schedule = string(encoded)
	}
	updates := map[string]any{
		"style_preset":   banner.StylePreset,
		"palette":        palette,
		"label_text":     banner.LabelText,
		"cta_label":      banner.CTALabel,
		"countdown_mode": banner.CountdownMode,
		"countdown_at":   banner.CountdownAt,
		"schedule_json":  schedule,
		"sort_order":     banner.SortOrder,
		"title":          banner.Title,
		"title_runs":     banner.TitleRunsJSON,
		"notice_type":    banner.NoticeType,
		"link":           banner.Link,
		"status":         banner.Status,
		"updated_at":     banner.UpdatedAt,
		"starts_at":      banner.StartsAt,
		"ends_at":        banner.EndsAt,
	}
	return r.db.Model(&model.BannerAnnouncement{}).
		Where("id = ?", banner.ID).
		Updates(updates).Error
}

func (r *Repository) DeleteBannerAnnouncement(id string) error {
	return r.db.Where("id = ?", id).Delete(&model.BannerAnnouncement{}).Error
}
