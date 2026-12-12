package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"

	"yingce/backend/internal/canvas"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/outbound/outboundtest"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/storage"
)

func TestInspirationPaginationAndSponsorDelivery(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}, &model.InspirationSponsor{}, &model.InspirationSponsorDaily{}, &model.InspirationSponsorReceipt{}); err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Resource{}); err != nil {
		t.Fatal(err)
	}
	svc := newInspirationTestService(t, db)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	input := UserInspirationInput{Mode: "video", Title: "Video", Category: "video", Image: "https://example.com/cover.png", WorkURL: "https://example.com/video.mp4"}
	entry, err := svc.CreateUserInspiration("owner", input)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReviewInspiration(admin, entry.ID, 1, true, ""); err != nil {
		t.Fatal(err)
	}
	template, err := svc.CreateUserInspiration("owner", UserInspirationInput{Mode: "image", Title: "Template", Category: "image", WorkURL: "https://example.com/work.png", Prompt: strings.Repeat("prompt", 2000)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReviewInspiration(admin, template.ID, 1, true, ""); err != nil {
		t.Fatal(err)
	}
	rows, err := svc.UserInspirations("", model.InspirationQuery{Page: 1, PageSize: 24, Search: "Template", Category: "image"})
	if err != nil || len(rows) != 1 || rows[0].Prompt != "" || rows[0].CanvasSnapshot != "" {
		t.Fatalf("list fetched heavy payload: %#v %v", rows, err)
	}
	first, err := svc.UserInspirations("", model.InspirationQuery{Page: 1, PageSize: 1})
	if err != nil || len(first) != 2 {
		t.Fatalf("page must include one lookahead: %#v %v", first, err)
	}
	second, err := svc.UserInspirations("", model.InspirationQuery{Page: 2, PageSize: 1})
	if err != nil || len(second) != 1 || second[0].ID != first[1].ID {
		t.Fatalf("second page: %#v %v", second, err)
	}
	filtered, err := svc.UserInspirations("", model.InspirationQuery{Page: 1, PageSize: 1, Feed: "favorites", FavoriteIDs: []string{entry.ID, template.ID}})
	if err != nil || len(filtered) != 2 || filtered[0].ID != entry.ID {
		t.Fatalf("favorite rank: %#v %v", filtered, err)
	}
	filtered, err = svc.UserInspirations("", model.InspirationQuery{Page: 2, PageSize: 1, Feed: "favorites", FavoriteIDs: []string{entry.ID, template.ID}})
	if err != nil || len(filtered) != 1 || filtered[0].ID != template.ID {
		t.Fatalf("favorite second page: %#v %v", filtered, err)
	}
	filtered, err = svc.UserInspirations("", model.InspirationQuery{Page: 1, PageSize: 1, Media: "image"})
	if err != nil || len(filtered) != 1 || filtered[0].ID != template.ID {
		t.Fatalf("media filtered before pagination: %#v %v", filtered, err)
	}
	hidden, err := svc.CreateUserInspiration("private-owner", input)
	if err != nil {
		t.Fatal(err)
	}
	filtered, err = svc.UserInspirations("", model.InspirationQuery{Page: 1, PageSize: 24, Feed: "favorites", FavoriteIDs: []string{hidden.ID, entry.ID}})
	if err != nil || len(filtered) != 1 || filtered[0].ID != entry.ID {
		t.Fatal("favorite filter bypassed visibility")
	}
	now := time.Now()
	draft := InspirationSponsorInput{Title: "Partner", SponsorName: "Studio", CoverURL: "https://example.com/card.png", TargetURL: "https://example.com/offer", StartsAt: now.Add(-time.Hour), EndsAt: now.Add(time.Hour), Enabled: true}
	if _, err := svc.SaveInspirationSponsor(nil, "", draft); err == nil {
		t.Fatal("non-admin created sponsor")
	}
	sponsor, err := svc.SaveInspirationSponsor(admin, "", draft)
	if err != nil {
		t.Fatal(err)
	}
	cards, err := svc.InspirationSponsors()
	if err != nil || len(cards) != 1 || cards[0].Label != "赞助" {
		t.Fatalf("delivery: %#v %v", cards, err)
	}
	visitor := strings.Repeat("a", 64)
	for i := 0; i < 2; i++ {
		accepted, err := svc.RecordInspirationSponsorEvent(sponsor.ID, 1, "impression", visitor)
		if err != nil || accepted != (i == 0) {
			t.Fatalf("dedupe %d: %v %v", i, accepted, err)
		}
	}
	if accepted, err := svc.RecordInspirationSponsorEvent(sponsor.ID, 1, "click", visitor); err != nil || !accepted {
		t.Fatal(err)
	}
	day := now.In(sponsorTimezone).Format("2006-01-02")
	stats, err := svc.InspirationSponsorStats(admin, sponsor.ID, day, day)
	if err != nil || len(stats) != 1 || stats[0].Impressions != 1 || stats[0].Clicks != 1 {
		t.Fatalf("stats: %#v %v", stats, err)
	}
	draft.InspirationID = entry.ID
	draft.TargetURL = "/inspirations/" + entry.ID
	draft.Revision = sponsor.Revision
	sponsor, err = svc.SaveInspirationSponsor(admin, sponsor.ID, draft)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.UserInspiration{}).Where("id = ?", entry.ID).Update("status", model.InspirationPending).Error; err != nil {
		t.Fatal(err)
	}
	cards, err = svc.InspirationSponsors()
	if err != nil || len(cards) != 0 {
		t.Fatal("sponsor bypassed review")
	}
	if _, err := svc.RecordInspirationSponsorEvent(sponsor.ID, sponsor.Revision, "click", visitor); err == nil {
		t.Fatal("unpublished sponsor accepted event")
	}
}

func TestInspirationFiltersApplyBeforePagination(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}, &model.Resource{}); err != nil {
		t.Fatal(err)
	}
	svc := newInspirationTestService(t, db)
	now := time.Now()
	rows := []model.UserInspiration{
		{ID: "user:new", OwnerID: "other", Title: "new", Category: "Sci-fi", Mode: "image", Status: model.InspirationApproved, CreatedAt: now},
		{ID: "user:video", OwnerID: "other", Title: "video", Mode: "video", WorkURL: "https://example.com/video.mp4", Status: model.InspirationApproved, CreatedAt: now.Add(-time.Hour)},
		{ID: "user:canvas", OwnerID: "owner", Title: "canvas", Mode: "canvas", CanvasID: "canvas", PreviewVideo: "https://example.com/canvas.webm", Status: model.InspirationApproved, CreatedAt: now.Add(-2 * time.Hour)},
		{ID: "user:private", OwnerID: "other", Title: "private", Mode: "canvas", CanvasID: "private", Status: model.InspirationPending, CreatedAt: now},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	check := func(reader string, query model.InspirationQuery, want ...string) {
		t.Helper()
		entries, err := svc.UserInspirations(reader, query)
		if err != nil || len(entries) != len(want) {
			t.Fatalf("query %+v: got %d entries, want %v: %v", query, len(entries), want, err)
		}
		for index, id := range want {
			if entries[index].ID != id {
				t.Fatalf("query %+v: at %d got %s want %s", query, index, entries[index].ID, id)
			}
		}
	}
	check("", model.InspirationQuery{Page: 1, PageSize: 1, Media: "video"}, "user:video", "user:canvas")
	check("", model.InspirationQuery{Page: 2, PageSize: 1, Media: "video"}, "user:canvas")
	check("", model.InspirationQuery{Page: 1, PageSize: 1, Media: "canvas", Feed: "featured"}, "user:canvas")
	check("owner", model.InspirationQuery{Page: 1, PageSize: 1, Feed: "recommended"}, "user:canvas", "user:new")
	check("", model.InspirationQuery{Page: 1, PageSize: 1, Feed: "favorites", FavoriteIDs: []string{"user:canvas", "user:new", "user:private"}}, "user:canvas", "user:new")
	check("", model.InspirationQuery{Page: 1, PageSize: 1, Feed: "favorites", FavoriteIDs: []string{}})
	check("", model.InspirationQuery{Page: 1, PageSize: 1, Feed: "favorites", FavoriteIDs: []string{"user:private"}})
	check("", model.InspirationQuery{Search: "sci-fi"}, "user:new")
	for _, workURL := range []string{"https://example.com/still.png?filename=movie.mp4", "https://example.com/movie.%6Dp4?format=png"} {
		if err := db.Model(&model.UserInspiration{}).Where("id = ?", "user:canvas").Updates(map[string]any{"work_url": workURL, "preview_video": ""}).Error; err != nil {
			t.Fatal(err)
		}
		kind := inferInspirationMediaKind(workURL)
		check("", model.InspirationQuery{Media: kind, Feed: "favorites", FavoriteIDs: []string{"user:canvas"}}, "user:canvas")
		otherKind := "video"
		if kind == "video" {
			otherKind = "image"
		}
		check("", model.InspirationQuery{Media: otherKind, Feed: "favorites", FavoriteIDs: []string{"user:canvas"}})
	}
	for _, query := range []model.InspirationQuery{{Media: "unknown"}, {Feed: "unknown"}, {Feed: "favorites", FavoriteIDs: []string{"invalid"}}} {
		if _, err := svc.UserInspirations("", query); err == nil {
			t.Fatalf("invalid filter accepted: %+v", query)
		}
	}
}

func TestUserInspirationsOwnershipAndImport(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}); err != nil {
		t.Fatal(err)
	}
	svc := newInspirationTestService(t, db)
	input := UserInspirationInput{Title: "灵感", Mode: "image", Image: "https://example.com/cover.png", WorkURL: "https://example.com/work.png", Prompt: "正文", ClientID: "custom:imported"}
	entry, err := svc.CreateUserInspiration("owner", input)
	if err != nil || entry.OwnerID != "owner" || !strings.HasPrefix(entry.ID, "user:") {
		t.Fatalf("create: entry=%#v err=%v", entry, err)
	}
	wantStatus := func(err error, status int) {
		t.Helper()
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Status != status {
			t.Fatalf("status = %v, want %d", err, status)
		}
	}
	_, err = svc.CreateUserInspiration("", input)
	wantStatus(err, 401)
	other, err := svc.CreateUserInspiration("other", input)
	if err != nil || other.ID == entry.ID || other.OwnerID != "other" {
		t.Fatalf("import identities crossed owners: entry=%#v err=%v", other, err)
	}
	if visible, err := svc.UserInspirations(""); err != nil || len(visible) != 0 {
		t.Fatalf("pending entries leaked: %#v %v", visible, err)
	}
	admin := &model.User{ID: "reviewer", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	for _, pending := range []*model.UserInspiration{entry, other} {
		if pending.Status != model.InspirationPending || pending.Revision != 1 {
			t.Fatalf("new entry was not pending: %#v", pending)
		}
		if _, err := svc.ReviewInspiration(admin, pending.ID, pending.Revision, true, ""); err != nil {
			t.Fatal(err)
		}
	}
	for _, reader := range []string{"", "reader", "owner"} {
		visible, err := svc.UserInspirations(reader)
		if err != nil || len(visible) != 2 {
			t.Fatalf("public list for %q: %#v %v", reader, visible, err)
		}
		for _, id := range []string{entry.ID, other.ID} {
			if got, err := svc.UserInspiration(reader, id); err != nil || got.ID != id {
				t.Fatalf("public detail for %q/%s: %#v %v", reader, id, got, err)
			}
		}
	}
	_, err = svc.UpdateUserInspiration("", entry.ID, input)
	wantStatus(err, 401)
	wantStatus(svc.DeleteUserInspiration("", entry.ID), 401)
	_, err = svc.UpdateUserInspiration("reader", entry.ID, input)
	wantStatus(err, 403)
	wantStatus(svc.DeleteUserInspiration("reader", entry.ID), 403)
	_, err = svc.UpdateUserInspiration("other", entry.ID, input)
	wantStatus(err, 403)
	retried, err := svc.CreateUserInspiration("owner", UserInspirationInput{Title: "不应覆盖", Mode: "image", Image: input.Image, WorkURL: input.WorkURL, Prompt: input.Prompt, ClientID: "custom:imported"})
	if err != nil || retried.ID != entry.ID || retried.Title != "灵感" {
		t.Fatalf("retry changed imported entry: entry=%#v err=%v", retried, err)
	}
	updated := input
	updated.Revision = entry.Revision
	updated.Title = "更新灵感"
	updated.ClientID = ""
	if _, err := svc.UpdateUserInspiration("owner", entry.ID, updated); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UserInspiration("", entry.ID); err == nil {
		t.Fatal("unreviewed update remained public")
	}
	if _, err := svc.ReviewInspiration(admin, entry.ID, 1, true, ""); err == nil {
		t.Fatal("stale review accepted")
	}
	if _, err := svc.ReviewInspiration(admin, entry.ID, 2, true, ""); err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteUserInspiration("owner", entry.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UserInspiration("", entry.ID); err == nil {
		t.Fatal("deleted entry still readable")
	}
	if _, err := svc.UserInspiration("", other.ID); err != nil {
		t.Fatalf("other public entry lost: %v", err)
	}
	input.ClientID = ""
	first, err := svc.CreateUserInspiration("owner", input)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.CreateUserInspiration("owner", input)
	if err != nil || first.ID == second.ID {
		t.Fatalf("ordinary creates must not deduplicate empty client IDs: %#v %v", second, err)
	}
}

func TestUserInspirationsRejectUnsafeCovers(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}); err != nil {
		t.Fatal(err)
	}
	svc := newInspirationTestService(t, db)
	for _, image := range []string{
		"data:image/png;base64,aaaa", "blob:https://example.com/id", "/api/resources/private/file",
		"https://example.com/api/resources/private/file", "https://user:pass@example.com/a.png",
		"https://example.com/a.png?X-Amz-Signature=secret", "https://example.com/a.png?accessToken=secret",
		"https://example.com/a.png?sig=secret", "/inspirations/../api/resources/private/file",
		"//example.com/a.png", "http://localhost/a.png", "http://127.0.0.1/a.png", "http://192.168.1.2/a.png",
	} {
		_, err := svc.CreateUserInspiration("owner", UserInspirationInput{Title: "灵感", Mode: "image", WorkURL: image})
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Status != 400 {
			t.Fatalf("unsafe cover accepted: %q, error=%v", image, err)
		}
	}
	for _, image := range []string{"https://example.com/a.png?width=400", "/inspirations/cover.webp"} {
		if _, err := svc.CreateUserInspiration("owner", UserInspirationInput{Title: "灵感", Mode: "image", WorkURL: image}); err != nil {
			t.Fatalf("public cover rejected: %q, error=%v", image, err)
		}
	}
}

func TestUserInspirationReferenceLinksPersistAndValidate(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}, &model.Resource{}); err != nil {
		t.Fatal(err)
	}
	svc := newInspirationTestService(t, db)
	resource := model.Resource{ID: "inspiration-image", UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", MimeType: "image/png"}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	input := UserInspirationInput{Title: "多参考素材", Mode: "video", Image: "https://example.com/cover.png", WorkURL: "https://example.com/work.mp4", Prompt: "正文", References: []model.InspirationReference{
		{Kind: "image", URL: "https://example.com/one.png"},
		{Kind: "video", URL: "https://example.com/clip.mp4"},
		{Kind: "image", ResourceID: "inspiration-image"},
		{Kind: "audio", URL: "https://example.com/music.mp3"},
	}}
	entry, err := svc.CreateUserInspiration("owner", input)
	if err != nil {
		t.Fatal(err)
	}
	input.Revision = entry.Revision
	stored, err := svc.UserInspiration("owner", entry.ID)
	if err != nil || len(stored.References) != 4 || stored.References[2].ResourceID != "inspiration-image" || !strings.HasPrefix(stored.References[2].URL, "/api/public/resources/inspiration-image/file?") {
		t.Fatalf("references lost: %#v %v", stored, err)
	}
	if _, err := svc.UserInspiration("reader", entry.ID); err == nil {
		t.Fatal("pending references leaked")
	}
	for _, invalid := range []struct{ kind, url, resourceID string }{
		{"video", resourceFileURL(resource.ID), ""},
		{"image", "/api/resources/not-owned/file", ""},
		{"image", resourceFileURL(resource.ID), ""},
		{"file", "https://example.com/a.pdf", ""},
		{"image", "javascript:alert(1)", ""},
		{"image", "https://example.com/a?signature=temporary", ""},
		{"image", "", "not-owned"},
	} {
		bad := input
		bad.References = []model.InspirationReference{{Kind: invalid.kind, URL: invalid.url, ResourceID: invalid.resourceID}}
		if _, err := svc.UpdateUserInspiration("owner", entry.ID, bad); err == nil {
			t.Fatalf("invalid reference accepted: %s", invalid.kind)
		}
	}
	input.References = input.References[:2]
	if next, err := svc.UpdateUserInspiration("owner", entry.ID, input); err != nil {
		t.Fatal(err)
	} else {
		input.Revision = next.Revision
	}
	stored, err = svc.UserInspiration("owner", entry.ID)
	if err != nil || len(stored.References) != 2 {
		t.Fatalf("public links lost: %#v %v", stored, err)
	}
	input.References = []model.InspirationReference{}
	if _, err := svc.UpdateUserInspiration("owner", entry.ID, input); err != nil {
		t.Fatal(err)
	}
	stored, err = svc.UserInspiration("owner", entry.ID)
	if err != nil || len(stored.References) != 0 {
		t.Fatalf("references not cleared: %#v %v", stored, err)
	}
}

func TestUserInspirationDirectMediaURLsFollowEditsAndVisibility(t *testing.T) {
	outboundtest.PublicDNS(t, "oss-cn-test.aliyuncs.com", "media.example.com")
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}, &model.Resource{}, &model.SystemSetting{}, &model.UserOSSSetting{}, &model.StorageLocation{}); err != nil {
		t.Fatal(err)
	}
	svc := newInspirationTestService(t, db)
	setting, _ := json.Marshal(ossSettingValue{Enabled: true, Provider: "aliyun", Endpoint: "https://oss-cn-test.aliyuncs.com", Bucket: "media", CDNBaseURL: "https://media.example.com", AccessKeyID: "test-id", AccessKeySecret: "test-secret", Delivery: storage.DeliverySettings{CDNAuthMode: "public"}})
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ossSettingKey, ValueJSON: string(setting)}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"old-cover", "new-cover", "old-video", "new-video", "reference"} {
		kind, mime := "image", "image/png"
		if strings.HasSuffix(id, "video") {
			kind, mime = "video", "video/mp4"
		}
		if err := db.Create(&model.Resource{ID: id, UserID: "owner", Provider: "aliyun", Endpoint: "https://oss-cn-test.aliyuncs.com", Bucket: "media", ObjectKey: id, Kind: kind, MimeType: mime, Status: model.ResourceStatusReady}).Error; err != nil {
			t.Fatal(err)
		}
	}
	input := UserInspirationInput{Title: "直接展示", Mode: "video", CoverResourceID: "old-cover", WorkResourceID: "old-video", References: []model.InspirationReference{{Kind: "image", ResourceID: "reference"}}}
	entry, err := svc.CreateUserInspiration("owner", input)
	if err != nil {
		t.Fatal(err)
	}
	if entry.Image != "https://media.example.com/old-cover" || entry.WorkURL != "https://media.example.com/old-video" || entry.References[0].URL != "https://media.example.com/reference" {
		t.Fatalf("create did not return direct media URLs: %#v", entry)
	}
	if _, err := svc.ReviewInspiration(&model.User{ID: "admin", Role: model.UserRoleAdmin}, entry.ID, 1, true, ""); err != nil {
		t.Fatal(err)
	}
	entries, err := svc.UserInspirations("")
	if err != nil || len(entries) != 1 || entries[0].WorkURL != entry.WorkURL {
		t.Fatalf("public list lost direct URLs: %#v, %v", entries, err)
	}
	input.Revision, input.CoverResourceID, input.WorkResourceID = 1, "new-cover", "new-video"
	updated, err := svc.UpdateUserInspiration("owner", entry.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if updated.Image != "https://media.example.com/new-cover" || updated.WorkURL != "https://media.example.com/new-video" || updated.Status != model.InspirationPending {
		t.Fatalf("edit did not replace media URLs: %#v", updated)
	}
	entries, err = svc.UserInspirations("")
	if err != nil || len(entries) != 0 {
		t.Fatalf("pending edit is publicly visible: %#v, %v", entries, err)
	}
	if _, err := svc.ReviewInspiration(&model.User{ID: "admin", Role: model.UserRoleAdmin}, entry.ID, 2, true, ""); err != nil {
		t.Fatal(err)
	}
	detail, err := svc.UserInspiration("", entry.ID)
	if err != nil || detail.WorkURL != updated.WorkURL || detail.Image != updated.Image {
		t.Fatalf("public detail did not show edited media: %#v, %v", detail, err)
	}
	persisted, err := svc.repo.UserInspiration(entry.ID)
	if err != nil || persisted.WorkURL != "" || persisted.Image != "" || persisted.WorkResourceID != "new-video" {
		t.Fatalf("display URLs leaked into persistence: %#v, %v", persisted, err)
	}
	if _, err := svc.repo.Resource("old-video"); err != nil {
		t.Fatalf("editing removed the previous file: %v", err)
	}
	template := &model.UserInspiration{ID: "user:canvas", OwnerID: "owner", Mode: "canvas", CanvasID: "canvas", Status: model.InspirationApproved, Revision: 1,
		CanvasSnapshot:  `{"title":"流程","nodes":[{"type":"image","metadata":{"content":"resource:reference"}},{"type":"video","metadata":{"content":"resource:new-video"}}]}`,
		CanvasResources: []string{"reference", "new-video"}}
	if _, err := svc.repo.CreateUserInspiration(template); err != nil {
		t.Fatal(err)
	}
	detail, err = svc.UserInspiration("", template.ID)
	if err != nil || !detail.WorkFromCanvas || !detail.CoverFromCanvas || detail.WorkURL != updated.WorkURL || detail.Image != "https://media.example.com/reference" {
		t.Fatalf("automatic canvas media lost source or direct URLs: %#v, %v", detail, err)
	}
	preview, err := svc.InspirationCanvas(nil, template.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(preview.Project)
	if strings.Contains(string(payload), "resource:") || !strings.Contains(string(payload), detail.WorkURL) || !strings.Contains(string(payload), detail.Image) {
		t.Fatalf("canvas preview did not use direct media URLs: %s", payload)
	}
	t.Run("LibTV canvas showcase follows the sanitized snapshot", func(t *testing.T) {
		const imageURL = "https://libtv-res.liblib.art/media/image.png"
		const videoURL = "https://libtv-res.liblib.art/media/video.mp4"
		snapshot, resources, err := canvas.CaptureInspirationCanvas(&model.CanvasProject{ID: "libtv", PayloadJSON: `{"nodes":[{"id":"image","type":"image","metadata":{"content":"` + imageURL + `"}},{"id":"video","type":"video","metadata":{"content":"` + videoURL + `"}}]}`})
		if err != nil {
			t.Fatal(err)
		}
		template := &model.UserInspiration{ID: "user:libtv", OwnerID: "owner", Mode: "canvas", CanvasID: "libtv", Status: model.InspirationApproved, Revision: 1, CanvasSnapshot: snapshot, CanvasResources: resources}
		if _, err := svc.repo.CreateUserInspiration(template); err != nil {
			t.Fatal(err)
		}
		detail, err := svc.UserInspiration("", template.ID)
		if err != nil || detail.Image != imageURL || detail.WorkURL != videoURL || detail.WorkKind != "video" || !detail.CoverFromCanvas || !detail.WorkFromCanvas {
			t.Fatalf("LibTV canvas showcase lost its direct media: %#v, %v", detail, err)
		}
		preview, err := svc.InspirationCanvas(nil, template.ID, 1)
		if err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(preview.Project)
		if !strings.Contains(string(payload), detail.Image) || !strings.Contains(string(payload), detail.WorkURL) {
			t.Fatalf("LibTV showcase differs from its canvas snapshot: %s", payload)
		}
	})
	t.Run("mixed canvas media keeps managed resource authorization", func(t *testing.T) {
		const imageURL = "https://libtv-res.liblib.art/media/image.png"
		entry := &model.UserInspiration{Mode: "canvas", CanvasID: "mixed", Revision: 1,
			CanvasSnapshot:  `{"nodes":[{"type":"image","metadata":{"content":"resource:unlisted"}},{"type":"image","metadata":{"content":"resource:missing"}},{"type":"image","metadata":{"content":"` + imageURL + `"}},{"type":"video","metadata":{"content":"resource:new-video"}}]}`,
			CanvasResources: []string{"missing", "new-video"}}
		resources := map[string]model.Resource{"unlisted": {PublicURL: "https://media.example.com/private"}, "new-video": {PublicURL: "https://media.example.com/new-video"}}
		decorateUserInspiration(entry, resources)
		if entry.Image != imageURL || entry.WorkURL != resources["new-video"].PublicURL || entry.WorkKind != "video" || !entry.CoverFromCanvas || !entry.WorkFromCanvas {
			t.Fatalf("mixed canvas selected unavailable or unauthorized media: %#v", entry)
		}
	})
}

func newInspirationTestService(t *testing.T, db *gorm.DB) *Service {
	t.Helper()
	if err := db.AutoMigrate(&model.User{}, &model.UserIdentity{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dataDir, ".settings-key"), make([]byte, 32), 0o600); err != nil {
		t.Fatal(err)
	}
	return &Service{repo: repository.New(db), dataDir: dataDir}
}

func newInspirationReferenceTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	return db
}

func testUserAssetPayload(kind string, extra map[string]any) map[string]any {
	payload := map[string]any{
		"id":       "asset-1",
		"kind":     kind,
		"title":    "测试资产",
		"coverUrl": "",
		"tags":     []string{},
	}
	switch kind {
	case "image":
		payload["data"] = map[string]any{"dataUrl": "https://example.com/a.png", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"}
	case "video":
		payload["data"] = map[string]any{"url": "https://example.com/a.mp4", "width": 1, "height": 1, "bytes": 1, "mimeType": "video/mp4"}
	case "audio":
		payload["data"] = map[string]any{"url": "https://example.com/a.mp3", "bytes": 1, "mimeType": "audio/mpeg"}
	case "model":
		payload["data"] = map[string]any{"url": "https://example.com/a.glb", "bytes": 1, "mimeType": "model/gltf-binary", "fileName": "a.glb"}
	case "text":
		payload["data"] = map[string]any{"content": "正文"}
	default:
		payload["data"] = map[string]any{"definition": map[string]any{}}
	}
	for key, value := range extra {
		payload[key] = value
	}
	return payload
}

func TestAssetFromJSONAcceptsDeterministicGenerationID(t *testing.T) {
	id := "generation_" + strings.Repeat("a", 64)
	raw, err := json.Marshal(testUserAssetPayload("image", map[string]any{"id": id, "title": "生成图片"}))
	if err != nil {
		t.Fatalf("marshal asset: %v", err)
	}

	asset, err := assetFromJSON("user-1", raw)
	if err != nil {
		t.Fatalf("assetFromJSON: %v", err)
	}
	if asset.ID != id {
		t.Fatalf("asset ID = %q, want %q", asset.ID, id)
	}
	if len([]rune(asset.ID)) > model.AssetIDMaxLength {
		t.Fatalf("generation asset ID length = %d, limit %d", len([]rune(asset.ID)), model.AssetIDMaxLength)
	}
}

func TestAssetFromJSONNormalizesLegacyAndUnclassifiedMediaCategories(t *testing.T) {
	tests := []struct {
		name     string
		kind     string
		category string
		want     model.AssetCategory
	}{
		{name: "legacy accessory", kind: "image", category: "accessory", want: model.AssetCategoryProp},
		{name: "legacy style", kind: "image", category: "style", want: model.AssetCategoryMaterial},
		{name: "unclassified video", kind: "video", want: model.AssetCategoryMaterial},
		{name: "unclassified entity", kind: "entity", want: model.AssetCategoryCharacter},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			raw, err := json.Marshal(testUserAssetPayload(test.kind, map[string]any{"category": test.category}))
			if err != nil {
				t.Fatal(err)
			}
			asset, err := assetFromJSON("user-1", raw)
			if err != nil {
				t.Fatal(err)
			}
			if asset.Category != test.want {
				t.Fatalf("category = %q, want %q", asset.Category, test.want)
			}
		})
	}
}

func TestAssetFromJSONRejectsIncompleteLibraryPayload(t *testing.T) {
	tests := []struct {
		name    string
		payload map[string]any
		want    string
	}{
		{name: "missing tags", payload: testUserAssetPayload("image", map[string]any{"tags": nil}), want: "tags"},
		{name: "malformed tags", payload: testUserAssetPayload("image", map[string]any{"tags": []any{"角色", 1}}), want: "tags"},
		{name: "missing data", payload: testUserAssetPayload("image", map[string]any{"data": nil}), want: "data"},
		{name: "image missing locator", payload: testUserAssetPayload("image", map[string]any{"data": map[string]any{"dataUrl": "", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"}}), want: "dataUrl 或 storageKey"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if test.name == "missing tags" {
				delete(test.payload, "tags")
			}
			if test.name == "missing data" {
				delete(test.payload, "data")
			}
			raw, err := json.Marshal(test.payload)
			if err != nil {
				t.Fatal(err)
			}
			_, err = assetFromJSON("user-1", raw)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("assetFromJSON error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestAssetFromJSONRejectsIDOverLimit(t *testing.T) {
	raw, err := json.Marshal(map[string]any{"id": strings.Repeat("a", model.AssetIDMaxLength+1), "kind": "image"})
	if err != nil {
		t.Fatalf("marshal asset: %v", err)
	}

	_, err = assetFromJSON("user-1", raw)
	if err == nil || !strings.Contains(err.Error(), "素材 ID 不能超过 80 个字符") {
		t.Fatalf("assetFromJSON error = %v", err)
	}
}

func TestAssetFromJSONRejectsPrimaryVersionIDOverLimit(t *testing.T) {
	raw, err := json.Marshal(map[string]any{"id": "asset-1", "primaryVersionId": strings.Repeat("v", 37)})
	if err != nil {
		t.Fatalf("marshal asset: %v", err)
	}

	_, err = assetFromJSON("user-1", raw)
	if err == nil || !strings.Contains(err.Error(), "素材主版本 ID 不能超过 36 个字符") {
		t.Fatalf("assetFromJSON error = %v", err)
	}
}

func TestValidateSyncedPayloadAllowsDataURLMentionInErrorMessage(t *testing.T) {
	raw, err := json.Marshal(map[string]interface{}{
		"nodes": []interface{}{
			map[string]interface{}{
				"metadata": map[string]interface{}{
					"errorDetails": "Expected a base64 image such as data:image/png;base64,aW1n, but received application/octet-stream",
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := validateSyncedPayload(raw, "画布"); err != nil {
		t.Fatalf("validateSyncedPayload() error = %v", err)
	}
}

func TestValidateSyncedPayloadRejectsNestedInlineMedia(t *testing.T) {
	for _, content := range []string{
		"data:image/png;base64,aW1n",
		"  DATA:VIDEO/mp4;base64,dmlkZW8=",
		"data:audio/mpeg;base64,YXVkaW8=",
	} {
		raw, err := json.Marshal(map[string]interface{}{
			"nodes": []interface{}{
				map[string]interface{}{"metadata": map[string]interface{}{"content": content}},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := validateSyncedPayload(raw, "画布"); err == nil {
			t.Fatalf("validateSyncedPayload(%q) error = nil", content)
		}
	}
}

func TestCanvasMediaAssetReferencesCollectsNodesAndTimeline(t *testing.T) {
	raw := json.RawMessage(`{
		"nodes":[
			{"type":"image","metadata":{"assetId":"asset-image","storageKey":"resource:resource-image"}},
			{"type":"text","metadata":{"assetId":"asset-text","content":"/api/resources/not-media/file"}},
			{"type":"video","metadata":{"content":"https://cdn.example.com/external.mp4"}}
		],
		"timeline":{"clips":[
			{"directMedia":{"kind":"audio","assetId":"asset-audio","url":"/api/resources/resource-audio/file"}},
			{"directMedia":{"kind":"text","content":"/api/resources/not-timeline-media/file"}}
		]}
	}`)

	references, err := canvas.MediaAssetReferences(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(references) != 2 {
		t.Fatalf("references = %#v", references)
	}
	if references[0].AssetID != "asset-image" || references[0].ResourceID != "resource-image" {
		t.Fatalf("node reference = %#v", references[0])
	}
	if references[1].AssetID != "asset-audio" || references[1].ResourceID != "resource-audio" {
		t.Fatalf("timeline reference = %#v", references[1])
	}
}

func TestValidateCanvasMediaAssetsRejectsResourceWithoutAsset(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resource := model.Resource{
		ID: "resource-canvas-orphan", UserID: "user-1", Status: model.ResourceStatusReady,
		Provider: "local", ObjectKey: "users/user-1/image/orphan.png",
	}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(`{
		"id":"canvas-1",
		"nodes":[{"id":"node-1","type":"image","metadata":{"storageKey":"resource:resource-canvas-orphan","content":"/api/resources/resource-canvas-orphan/file"}}]
	}`)

	err := svc.validateCanvasMediaAssets("user-1", raw)
	if err == nil || !strings.Contains(err.Error(), "尚未进入素材库") {
		t.Fatalf("validateCanvasMediaAssets() error = %v", err)
	}
}

func TestValidateCanvasMediaAssetsAcceptsMatchingNodeAndTimelineAssets(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resources := []model.Resource{
		{ID: "resource-node", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/image/node.png"},
		{ID: "resource-timeline", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/video/timeline.mp4"},
	}
	assets := []model.Asset{
		{ID: "asset-node", UserID: "user-1", PayloadJSON: `{"id":"asset-node","data":{"storageKey":"resource:resource-node"}}`},
		{ID: "asset-timeline", UserID: "user-1", PayloadJSON: `{"id":"asset-timeline","data":{"url":"/api/resources/resource-timeline/file"}}`},
	}
	for index := range resources {
		if err := db.Create(&resources[index]).Error; err != nil {
			t.Fatal(err)
		}
	}
	for index := range assets {
		if err := db.Create(&assets[index]).Error; err != nil {
			t.Fatal(err)
		}
	}
	raw := json.RawMessage(`{
		"id":"canvas-1",
		"nodes":[{"id":"node-1","type":"image","metadata":{"assetId":"asset-node","storageKey":"resource:resource-node"}}],
		"timeline":{"clips":[{"id":"clip-1","directMedia":{"kind":"video","assetId":"asset-timeline","storageKey":"resource:resource-timeline"}}]}
	}`)

	if err := svc.validateCanvasMediaAssets("user-1", raw); err != nil {
		t.Fatalf("validateCanvasMediaAssets() error = %v", err)
	}
}

func TestValidateCanvasMediaAssetsRejectsMismatchedAsset(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resources := []model.Resource{
		{ID: "resource-canvas", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/image/canvas.png"},
		{ID: "resource-other", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/image/other.png"},
	}
	for index := range resources {
		if err := db.Create(&resources[index]).Error; err != nil {
			t.Fatal(err)
		}
	}
	asset := model.Asset{ID: "asset-wrong", UserID: "user-1", PayloadJSON: `{"data":{"storageKey":"resource:resource-other"}}`}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(`{"nodes":[{"type":"image","metadata":{"assetId":"asset-wrong","storageKey":"resource:resource-canvas"}}]}`)

	err := svc.validateCanvasMediaAssets("user-1", raw)
	if appErr, ok := err.(*AppError); !ok || appErr.Reason != "canvas_media_assets_pending" {
		t.Fatalf("validateCanvasMediaAssets() error = %v", err)
	}
}
