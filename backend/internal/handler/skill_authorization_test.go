package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

func skillAuthorizationFixture(t *testing.T) (*gin.Engine, *gorm.DB, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dir, "authorization.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.User{}, &model.UserIdentity{}, &model.AuthSession{},
		&model.Skill{}, &model.SkillEntitlement{}, &model.SkillVersion{}, &model.SkillFile{}, &model.UserSkillState{}, &model.SkillLibraryCategory{},
		&model.SkillCurationSetting{}, &model.SkillCurationRoot{}, &model.SkillCurationCategory{}, &model.SkillCurationRootAssignment{}, &model.SkillCurationAssignment{},
		&model.CloudAgentExecution{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.SkillCurationSetting{ID: 1}).Error; err != nil {
		t.Fatal(err)
	}
	for _, actor := range []model.User{
		{ID: "skill-admin", Username: "skill-admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive},
		{ID: "skill-member", Username: "skill-member", Role: model.UserRoleUser, Status: model.UserStatusActive},
	} {
		if err := db.Create(&actor).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.AuthSession{ID: actor.ID, UserID: actor.ID, TokenHash: auth.HashToken("skill-access-token"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	svc := service.New(repository.New(db), dir)
	t.Cleanup(func() { _ = svc.Close() })
	skill, err := svc.CreateSkill("skill-admin", service.SkillMutationRequest{SkillName: "Public skill", Description: "Reusable workflow", Instruction: "# Workflow\n\nUse a clear storyboard.", Tag: "drama"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Skill{ID: "legacy-owned-skill", OwnerID: "skill-member", Name: "Legacy skill", Description: "Previous upload", Instruction: "# Old workflow", IsPrivate: true, Status: 1}).Error; err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	api := router.Group("/api")
	RegisterSkillRoutes(api, svc)
	RegisterAdminSkillRoutes(api, svc)
	RegisterAdminGovernanceRoutes(api, svc)
	RegisterAdminSkillScriptRoutes(api, svc)
	RegisterAgentRoutes(api, svc)
	RegisterEcommerceRoutes(api, svc)
	return router, db, skill.SkillID
}

type skillBodyReadProbe struct{ read bool }

func (b *skillBodyReadProbe) Read(_ []byte) (int, error) {
	b.read = true
	return 0, io.EOF
}

func skillAuthorizationRequest(router *gin.Engine, method, target, actor string, body io.Reader) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, body)
	req.Header.Set("Content-Type", "application/json")
	if actor != "" {
		req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: actor + ".skill-access-token"})
	}
	out := httptest.NewRecorder()
	router.ServeHTTP(out, req)
	return out
}

func TestSkillRoutesRejectUnauthorizedRequestsBeforeReadingInput(t *testing.T) {
	router, _, _ := skillAuthorizationFixture(t)
	management := map[string]bool{
		"POST /api/skills":                true,
		"POST /api/skills/install":        true,
		"POST /api/skills/install/github": true,
		"PUT /api/skills/:id":             true,
		"DELETE /api/skills/:id":          true,
		"PUT /api/skills/:id/files":       true,
		"POST /api/skills/:id/sync":       true,
	}
	critical := map[string]bool{
		"POST /api/skills/install":                       false,
		"POST /api/skills/install/github":                false,
		"GET /api/skills/:id/file/raw":                   false,
		"GET /api/skills/:id/bundle":                     false,
		"PUT /api/skills/:id/files":                      false,
		"POST /api/skills/:id/sync":                      false,
		"GET /api/admin/skills":                          false,
		"POST /api/admin/skills/check-updates":           false,
		"GET /api/admin/skills/:id/versions":             false,
		"POST /api/admin/skills/:id/rollback":            false,
		"POST /api/admin/skill-updates/:id/approve":      false,
		"POST /api/admin/skill-scripts/review":           false,
		"GET /api/admin/skill-scripts/executor-manifest": false,
		"GET /api/admin/skill-scripts/runs":              false,
		"GET /api/admin/notifications":                   false,
		"GET /api/skills/curation":                       false,
		"GET /api/skills/presets":                        false,
		"GET /api/agent/skills/usage":                    false,
		"POST /api/ecommerce/skills/prompt":              false,
		"POST /api/admin/ecommerce/skills/install":       false,
	}
	for _, route := range router.Routes() {
		if !strings.HasPrefix(route.Path, "/api/skills") && !strings.HasPrefix(route.Path, "/api/admin/skill") && !strings.HasPrefix(route.Path, "/api/admin/notifications") && !strings.HasPrefix(route.Path, "/api/admin/ecommerce/skills") && route.Path != "/api/agent/skills/usage" && route.Path != "/api/ecommerce/skills/prompt" {
			continue
		}
		key := route.Method + " " + route.Path
		if _, exists := critical[key]; exists {
			critical[key] = true
		}
		target := strings.NewReplacer(":industryId", "drama", ":id", "legacy-owned-skill").Replace(route.Path)
		actors := []struct {
			id     string
			status int
		}{{"", http.StatusUnauthorized}, {"skill-member", http.StatusForbidden}}
		if !management[key] && !strings.HasPrefix(route.Path, "/api/admin/") {
			actors = actors[:1]
		}
		for _, actor := range actors {
			t.Run(key+"/"+actor.id, func(t *testing.T) {
				probe := &skillBodyReadProbe{}
				out := skillAuthorizationRequest(router, route.Method, target, actor.id, probe)
				if out.Code != actor.status {
					t.Fatalf("status=%d, want %d; body=%s", out.Code, actor.status, out.Body.String())
				}
				if probe.read {
					t.Fatal("unauthorized skill request consumed its body")
				}
				var envelope struct {
					Code int `json:"code"`
				}
				if err := json.Unmarshal(out.Body.Bytes(), &envelope); err != nil || envelope.Code == 0 {
					t.Fatalf("permission denial must be a failed API envelope: %s", out.Body.String())
				}
			})
		}
	}
	for route, covered := range critical {
		if !covered {
			t.Errorf("missing required permission case: %s", route)
		}
	}
}

func TestSkillRoutesPreserveUsageAndRejectManagementAfterDemotion(t *testing.T) {
	router, db, skillID := skillAuthorizationFixture(t)
	out := skillAuthorizationRequest(router, http.MethodGet, "/api/skills/presets", "skill-admin", nil)
	if out.Code != http.StatusOK || !strings.Contains(out.Body.String(), `"presets"`) {
		t.Fatalf("admin could not read presets: %d %s", out.Code, out.Body.String())
	}
	if err := db.Model(&model.User{}).Where("id = ?", "skill-admin").Update("role", model.UserRoleUser).Error; err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"/api/skills/presets", "/api/skills/" + skillID + "/file/raw?path=SKILL.md", "/api/skills/curation"} {
		out := skillAuthorizationRequest(router, http.MethodGet, target, "skill-admin", nil)
		if out.Code != http.StatusOK {
			t.Fatalf("demoted admin lost skill usage: %s %d %s", target, out.Code, out.Body.String())
		}
	}
	for _, request := range []struct{ method, path string }{
		{http.MethodGet, "/api/admin/skills"},
		{http.MethodPost, "/api/skills/install"},
		{http.MethodPut, "/api/skills/" + skillID},
		{http.MethodPut, "/api/skills/" + skillID + "/files"},
		{http.MethodDelete, "/api/skills/" + skillID},
	} {
		out := skillAuthorizationRequest(router, request.method, request.path, "skill-admin", nil)
		if out.Code != http.StatusForbidden {
			t.Fatalf("demoted admin retained management: %s %s %d %s", request.method, request.path, out.Code, out.Body.String())
		}
	}
	if err := db.Model(&model.User{}).Where("id = ?", "skill-admin").Update("status", model.UserStatusDisabled).Error; err != nil {
		t.Fatal(err)
	}
	out = skillAuthorizationRequest(router, http.MethodGet, "/api/skills/"+skillID+"/file/raw?path=SKILL.md", "skill-admin", nil)
	if out.Code != http.StatusForbidden {
		t.Fatalf("disabled user retained skill usage: %d %s", out.Code, out.Body.String())
	}
}

func TestSkillRoutesAllowMembersToBrowseAndUseSkills(t *testing.T) {
	router, _, skillID := skillAuthorizationFixture(t)
	base := "/api/skills/" + skillID
	for _, request := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/skills", ""},
		{http.MethodGet, "/api/skills/presets", ""},
		{http.MethodGet, "/api/skills/recommendations", ""},
		{http.MethodPost, "/api/skills/recommendations/drama/install", `{"skillIds":[]}`},
		{http.MethodGet, "/api/skills/curation", ""},
		{http.MethodGet, "/api/skills/library-categories", ""},
		{http.MethodGet, base, ""},
		{http.MethodGet, base + "/files", ""},
		{http.MethodGet, base + "/file?path=SKILL.md", ""},
		{http.MethodGet, base + "/file/raw?path=SKILL.md", ""},
		{http.MethodGet, base + "/bundle", ""},
		{http.MethodGet, base + "/search?q=storyboard", ""},
		{http.MethodGet, "/api/skills/legacy-owned-skill/file?path=SKILL.md", ""},
		{http.MethodPost, base + "/add", ""},
		{http.MethodGet, "/api/skills/added", ""},
		{http.MethodPost, base + "/like", ""},
		{http.MethodPatch, base + "/agent-mode", `{"mode":"manual"}`},
		{http.MethodPatch, base + "/library-category", `{"categoryId":""}`},
		{http.MethodPost, "/api/ecommerce/skills/prompt", `{"skillIds":["` + skillID + `"]}`},
		{http.MethodGet, "/api/agent/skills/usage", ""},
		{http.MethodDelete, base + "/like", ""},
		{http.MethodDelete, base + "/add", ""},
	} {
		t.Run(request.method+" "+request.path, func(t *testing.T) {
			out := skillAuthorizationRequest(router, request.method, request.path, "skill-member", strings.NewReader(request.body))
			if out.Code != http.StatusOK {
				t.Fatalf("member usage refused: %d %s", out.Code, out.Body.String())
			}
			if out.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatalf("skill response missing private cache policy: %v", out.Header())
			}
		})
	}
	created := skillAuthorizationRequest(router, http.MethodPost, "/api/skills/library-categories", "skill-member", strings.NewReader(`{"name":"Personal"}`))
	var category struct {
		Data struct {
			Category struct{ ID string } `json:"category"`
		} `json:"data"`
	}
	if created.Code != http.StatusOK || json.Unmarshal(created.Body.Bytes(), &category) != nil || category.Data.Category.ID == "" {
		t.Fatalf("create personal category: %d %s", created.Code, created.Body.String())
	}
	deleted := skillAuthorizationRequest(router, http.MethodDelete, "/api/skills/library-categories/"+category.Data.Category.ID, "skill-member", nil)
	if deleted.Code != http.StatusOK {
		t.Fatalf("delete personal category: %d %s", deleted.Code, deleted.Body.String())
	}
	platform := skillAuthorizationRequest(router, http.MethodPost, "/api/skills/library-categories", "skill-member", strings.NewReader(`{"name":"Platform","scope":"platform"}`))
	if platform.Code != http.StatusForbidden {
		t.Fatalf("member created platform category: %d %s", platform.Code, platform.Body.String())
	}
}

func checkSkillHTTP(t *testing.T, router *gin.Engine) func(string, string, string, string, int, ...string) {
	return func(actor, method, path, body string, status int, matches ...string) {
		t.Helper()
		out := skillAuthorizationRequest(router, method, path, actor, strings.NewReader(body))
		if out.Code != status {
			t.Fatalf("%s %s status=%d, want %d: %s", method, path, out.Code, status, out.Body.String())
		}
		for _, match := range matches {
			if !strings.Contains(out.Body.String(), match) {
				t.Fatalf("%s %s missing %q: %s", method, path, match, out.Body.String())
			}
		}
	}
}

func TestPaidSkillUnlockAndGrantHTTP(t *testing.T) {
	router, db, id := skillAuthorizationFixture(t)
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.CreditAccount{}, &model.CreditLedgerEntry{}, &model.BillingOrder{}, &model.PaymentOrder{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	const member, admin = "skill-member", "skill-admin"
	base := "/api/skills/" + id
	manage := "/api/admin/skills/" + id
	call := checkSkillHTTP(t, router)

	// 免费时的安装记录不能代替付费权益。
	call(member, "POST", base+"/add", "", 200)
	call(admin, "PUT", manage, `{"skillName":"Storyboard","description":"Preview","tag":"drama","isPaid":true,"priceMicrocredits":3000000,"markdownUrl":"https://example.com/guide.md"}`, 200, `"isPaid":true`)
	call(member, "GET", base, "", 200, `"isUnlocked":false`, `"isAdded":false`, `"instruction":""`, `"markdownUrl":""`)
	call(member, "GET", "/api/skills?pricingFilter=paid", "", 200, `"totalCount":1`)
	call(member, "GET", "/api/skills?pricingFilter=unlocked", "", 200, `"totalCount":0`)
	call(member, "GET", "/api/skills?search=clear", "", 200, `"totalCount":0`)
	for _, path := range []string{"/files", "/file?path=SKILL.md", "/file/raw?path=SKILL.md", "/search?q=clear", "/bundle"} {
		call(member, "GET", base+path, "", 403, "skill_purchase_required")
	}
	call(member, "POST", base+"/add", "", 403, "skill_purchase_required")
	for _, profile := range []string{"shortDrama", "director", "canvas", "creation"} {
		call(member, "POST", "/api/skills/context", `{"profile":"`+profile+`","roots":[{"skillId":"`+id+`"}]}`, 403, "skill_purchase_required")
	}
	call(member, "GET", manage+"/purchases", "", 403)
	call(member, "POST", manage+"/grants", `{"userIds":["skill-member"]}`, 403)

	account := model.CreditAccount{UserID: member, AvailableMicrocredits: 10000000, GiftAvailableMicrocredits: 9000000, TopupAvailableMicrocredits: 1000000}
	if err := db.Create(&account).Error; err != nil {
		t.Fatal(err)
	}
	const purchase = `{"expectedPriceMicrocredits":3000000,"autoInstall":true}`
	call(member, "POST", base+"/purchase", `{"expectedPriceMicrocredits":1000000}`, 409, "skill_price_changed")
	call(member, "POST", base+"/purchase", purchase, 402, "insufficient_topup_credits")
	if err := db.Model(&account).Updates(map[string]any{"topup_available_microcredits": 5000000, "available_microcredits": 14000000}).Error; err != nil {
		t.Fatal(err)
	}
	call(member, "DELETE", base+"/add", "", 200)
	// 强制最后的安装写入失败，确认扣款、流水和权益全部回滚。
	if err := db.Exec("CREATE TRIGGER reject_install BEFORE INSERT ON user_skill_states BEGIN SELECT RAISE(ABORT, 'install failed'); END").Error; err != nil {
		t.Fatal(err)
	}
	call(member, "POST", base+"/purchase", purchase, 500)
	if err := db.Exec("DROP TRIGGER reject_install").Error; err != nil {
		t.Fatal(err)
	}
	call(member, "GET", base, "", 200, `"isUnlocked":false`)
	call(member, "POST", base+"/purchase", purchase, 200, `"isAdded":true`, `"unlockSource":"purchase"`, `"paidMicrocredits":3000000`, `"alreadyUnlocked":false`)
	call(member, "DELETE", base+"/add", "", 200, `"isAdded":false`, `"isUnlocked":true`)
	call(member, "POST", base+"/add", "", 200, `"isAdded":true`)
	call(member, "GET", base+"/file?path=SKILL.md", "", 200, "Use a clear storyboard")
	call(member, "POST", base+"/purchase", purchase, 200, `"alreadyUnlocked":true`, `"topupAvailableMicrocredits":2000000`, `"availableMicrocredits":11000000`, `"giftAvailableMicrocredits":9000000`)
	call(member, "GET", "/api/skills?pricingFilter=unlocked", "", 200, `"totalCount":1`)
	history, total, err := repository.New(db).WalletHistory(member, "expenses", 20, 0)
	if err != nil || total != 1 || len(history) != 1 || history[0].Type != "skill_purchase" || history[0].AmountMicrocredits != -3000000 || history[0].Metadata == nil || history[0].Metadata.SkillID != id || history[0].Metadata.SkillName != "Storyboard" {
		t.Fatalf("wallet history %+v total=%d err=%v", history, total, err)
	}
	recipient := model.User{ID: "recipient", Username: "guest", Role: model.UserRoleUser, Status: model.UserStatusActive}
	if err := db.Create(&recipient).Error; err != nil {
		t.Fatal(err)
	}
	call(admin, "POST", manage+"/grants", `{"userIds":["recipient","missing"]}`, 400)
	call(admin, "POST", manage+"/grants", `{"userIds":["recipient","skill-member","recipient"],"autoInstall":false,"note":"preview"}`, 200, `"grantedUserIds":["recipient"]`, `"alreadyUnlockedUserIds":["skill-member"]`)
	call(admin, "GET", manage+"/purchases?source=admin_grant&keyword=GUEST", "", 200, `"records":[{`, `"isInstalled":false`, `"total":1`, `"totalUnlockedCount":2`, `"purchaseCount":1`, `"grantCount":1`, `"revenueMicrocredits":3000000`)
	call(admin, "POST", manage+"/grants", `{"userIds":["recipient"]}`, 200, `"grantedUserIds":[]`, `"alreadyUnlockedUserIds":["recipient"]`)
	call(admin, "GET", manage+"/purchases?source=admin_grant", "", 200, `"isInstalled":true`, `"note":"preview"`)
	call(admin, "GET", "/api/admin/skills?pricing=paid", "", 200, `"total":1`, `"grantCount":1`, `"purchaseCount":1`)

	// 修改展示人数和可见性不应改变成交收入、已购权益或赠送记录。
	const info = `{"skillName":"Storyboard","description":"Preview","tag":"drama"`
	call(admin, "PUT", manage, info+`,"initialPurchaseCount":40,"isPrivate":true}`, 200, `"displayPurchaseCount":41`, `"purchaseCount":1`, `"grantCount":1`, `"revenueMicrocredits":3000000`)
	call(member, "GET", base, "", 403)
	call(member, "GET", base+"/file?path=SKILL.md", "", 403)
	call(admin, "GET", manage+"/purchases", "", 200, `"total":2`, `"purchaseCount":1`, `"grantCount":1`, `"revenueMicrocredits":3000000`)
	call(admin, "PUT", manage, info+`,"isPrivate":false}`, 200, `"initialPurchaseCount":40`, `"displayPurchaseCount":41`)
	call(member, "GET", base, "", 200, `"unlockSource":"purchase"`, `"isAdded":true`, `"purchaseCount":1`)
	call(member, "GET", base+"/file?path=SKILL.md", "", 200, "Use a clear storyboard")
}

func TestAdminSkillPresentationHTTP(t *testing.T) {
	router, db, id := skillAuthorizationFixture(t)
	if err := db.AutoMigrate(&model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	const admin, member = "skill-admin", "skill-member"
	const info = `{"skillName":"Storyboard","description":"Preview","tag":"drama"`
	manage := "/api/admin/skills/" + id
	call := checkSkillHTTP(t, router)
	body := info + `,"customAuthorName":"StudioX","initialAddedCount":7,"initialLikeCount":14,"initialPurchaseCount":30}`
	call(member, "PUT", manage, body, 403)
	for _, field := range []string{
		`"customAuthorName":"` + strings.Repeat("字", 121) + `"`,
		`"initialAddedCount":-1`, `"initialLikeCount":2147483648`, `"initialPurchaseCount":-1`, `"initialPurchaseCount":1.5`,
	} {
		call(admin, "PUT", manage, info+","+field+"}", 400)
	}
	call(admin, "PUT", manage, body, 200, `"customAuthorName":"StudioX"`, `"initialAddedCount":7`, `"initialLikeCount":14`, `"displayPurchaseCount":30`, `"purchaseCount":0`)
	call(member, "POST", "/api/skills/"+id+"/like", "", 200, `"likeCount":15`)
	call(admin, "PUT", manage, info+"}", 200, `"customAuthorName":"StudioX"`, `"initialPurchaseCount":30`)
	call(member, "GET", "/api/skills?search=studiox", "", 200, `"totalCount":1`, `"effectiveUser":{"name":"StudioX"`, `"ownerUid":"skill-admin"`, `"addedCount":8`, `"likeCount":15`)
	call(admin, "GET", "/api/admin/skills?keyword=studiox", "", 200, `"total":1`, `"customAuthorName":"StudioX"`)
	call(admin, "PUT", manage, info+`,"customAuthorName":"","initialAddedCount":0,"initialLikeCount":0,"initialPurchaseCount":0}`, 200,
		`"effectiveUser":{"name":"skill-admin"`, `"addedCount":1`, `"likeCount":1`, `"displayPurchaseCount":0`)
}

func TestConcurrentSkillPurchasesChargeOnce(t *testing.T) {
	router, db, id := skillAuthorizationFixture(t)
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.CreditAccount{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Skill{}).Where("id = ?", id).Updates(map[string]any{"is_paid": true, "price_microcredits": 1000000}).Error; err != nil {
		t.Fatal(err)
	}
	account := model.CreditAccount{UserID: "skill-member", AvailableMicrocredits: 3000000, TopupAvailableMicrocredits: 3000000}
	if err := db.Create(&account).Error; err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	responses := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() {
			<-start
			responses <- skillAuthorizationRequest(router, "POST", "/api/skills/"+id+"/purchase", account.UserID, strings.NewReader(`{"expectedPriceMicrocredits":1000000,"autoInstall":false}`))
		}()
	}
	close(start)
	replays := 0
	for range 2 {
		out := <-responses
		if out.Code != http.StatusOK || !strings.Contains(out.Body.String(), `"isAdded":false`) {
			t.Errorf("purchase status=%d: %s", out.Code, out.Body.String())
		}
		if strings.Contains(out.Body.String(), `"alreadyUnlocked":true`) {
			replays++
		}
	}
	if err := db.First(&account, "user_id = ?", account.UserID).Error; err != nil || replays != 1 || account.TopupAvailableMicrocredits != 2000000 {
		t.Fatalf("expected one debit, got replays=%d topup=%d err=%v", replays, account.TopupAvailableMicrocredits, err)
	}
}

func TestAgentCapabilitiesAdvertiseSkillToolsToActiveMembers(t *testing.T) {
	router, _, _ := skillAuthorizationFixture(t)
	for _, actor := range []string{"skill-admin", "skill-member"} {
		out := skillAuthorizationRequest(router, http.MethodGet, "/api/agent/capabilities", actor, nil)
		if out.Code != http.StatusOK {
			t.Fatalf("capabilities: %d %s", out.Code, out.Body.String())
		}
		var result struct {
			Data struct {
				Skills bool     `json:"skills"`
				Tools  []string `json:"tools"`
			} `json:"data"`
		}
		if err := json.Unmarshal(out.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if !result.Data.Skills || len(result.Data.Tools) == 0 {
			t.Fatalf("unexpected agent capabilities: %#v", result.Data)
		}
		foundSkill := false
		for _, name := range result.Data.Tools {
			if strings.HasPrefix(name, "skill_") || name == "skills_load" {
				foundSkill = true
			}
		}
		if !foundSkill {
			t.Fatalf("skill tools for %s: %v", actor, result.Data.Tools)
		}
	}
}
