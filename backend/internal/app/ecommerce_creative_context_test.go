package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/ecommerceagent"
	"yingce/backend/internal/model"
)

func TestEcommerceCreativeKnowledgeRetrievesReviewedApplicableMethods(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	t.Setenv("AI_MODE", "live")
	now := time.Now().UTC()
	expired := now.Add(-time.Hour)
	for _, source := range []model.EcommerceKnowledgeSource{{ID: "ready", Name: "审核库", Status: "ready"}, {ID: "disabled", Name: "停用库", Status: "disabled"}} {
		if err := db.Create(&source).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		id, source, review, category, platform string
		until                                  *time.Time
	}{
		{"耳机已审核文案", "ready", "approved", "tech", "[]", nil},
		{"未审核内容", "ready", "pending", "tech", "[]", nil},
		{"已拒绝内容", "ready", "rejected", "tech", "[]", nil},
		{"停用来源内容", "disabled", "approved", "tech", "[]", nil},
		{"过期内容", "ready", "approved", "tech", "[]", &expired},
		{"其他品类内容", "ready", "approved", "beauty", "[]", nil},
		{"其他平台内容", "ready", "approved", "tech", `["amazon"]`, nil},
	} {
		entry := model.EcommerceKnowledgeEntry{ID: tc.id, DedupHash: tc.id, SourceID: tc.source, Title: tc.id, KnowledgeType: "copywriting_pattern", Category: tc.category, ReviewStatus: tc.review, PlatformsJSON: tc.platform, TrustLevel: "reviewed_community", ContentJSON: `{"guidance":"` + tc.id + `"}`, ValidUntil: tc.until}
		if err := db.Create(&entry).Error; err != nil {
			t.Fatal(err)
		}
	}
	context, entries, err := svc.ecommerceCreativeContext(EcommerceCreativeDirectionsRequest{ProductName: "头戴式耳机", Instruction: "生成详情页", ImageType: "detail", Platform: "taobao"})
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) == 0 {
		t.Fatal("no methods retrieved")
	}
	for _, text := range []string{"耳机已审核文案", "赛博朋克", "潮流穿搭", "潮酷电音", "日系唱片", "极简科技棚拍", "商业摄影执行标准", "4–10字主题标题", "字体", "letterbox"} {
		if !strings.Contains(context, text) {
			t.Fatalf("missing creative method %s", text)
		}
	}
	for _, text := range []string{"未审核内容", "已拒绝内容", "停用来源内容", "过期内容", "其他品类内容", "其他平台内容"} {
		if strings.Contains(context, text) {
			t.Fatalf("inapplicable source reached prompt: %s", text)
		}
	}
}

func TestEcommerceCreativeAdmissionPreservesOwnershipChargesAndSelectedStyle(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	t.Setenv("AI_MODE", "mock")
	project, _ := svc.CreateEcommerceProject("user")
	draft := EcommerceDraft{ProductName: "耳机", Instruction: "生成详情页", ImageType: "detail", Count: 9, Ratio: "9:16"}
	raw, _ := json.Marshal(draft)
	db.Model(project).Update("draft_json", string(raw))
	response, err := svc.RecommendEcommerceCreativeDirectionsContext(t.Context(), "user", EcommerceCreativeDirectionsRequest{ProjectID: project.ID, ProductName: "耳机", Count: 9, ImageType: "detail"})
	if err != nil {
		t.Fatal(err)
	}
	selection, err := svc.SelectEcommerceCreativeDirection("user", response.RecommendationID, response.Directions[1].ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.CreativeRecommendationID, draft.CreativeDirectionID = response.RecommendationID, selection.DirectionID
	raw, _ = json.Marshal(draft)
	db.Model(project).Update("draft_json", string(raw))
	input := map[string]any{"mode": "text", "metadata": map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceProjectId": project.ID}}
	prompt, err := svc.prepareEcommerceWorkbenchTask("user", input, "最终返回工作台JSON")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(prompt, response.Directions[1].Name) || !strings.Contains(prompt, ecommerceagent.CreativeKnowledgeVersion) || strings.Contains(prompt, "无需检索知识库") || !strings.Contains(prompt, "4–10字主题标题") || !strings.Contains(prompt, "布光") {
		t.Fatal("selected style or sparse-brief knowledge lost at task admission")
	}
	var before, after int64
	db.Model(&model.BillingOrder{}).Count(&before)
	if _, err := svc.CreateEcommercePlanningTask("other", project.ID, creationTextRequest()); err == nil {
		t.Fatal("cross-owner task admitted")
	}
	bad := creationTextRequest()
	bad.Type = "canvas_image"
	if _, err := svc.CreateEcommercePlanningTask("user", project.ID, bad); err == nil {
		t.Fatal("image accepted by text-only admission")
	}
	db.Model(&model.BillingOrder{}).Count(&after)
	if before != after {
		t.Fatal("rejected requests reserved credits")
	}
	req := creationTextRequest()
	req.Input["metadata"] = map[string]any{"source": "untrusted-client", "stage": "planning", "ecommerceProjectId": "untrusted-project"}
	task, err := svc.CreateEcommercePlanningTask("user", project.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(task.Prompt, ecommerceagent.CreativeKnowledgeVersion) {
		t.Fatal("queued task lost knowledge")
	}
	var saved map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &saved); err != nil {
		t.Fatal(err)
	}
	metadata := saved["metadata"].(map[string]any)
	if stringValue(metadata["ecommerceProjectId"]) != project.ID || stringValue(metadata["source"]) != "ecommerce-agent" {
		t.Fatal("client changed ownership snapshot")
	}
	db.Model(&model.BillingOrder{}).Where("task_id = ?", task.ID).Count(&after)
	if after != 1 {
		t.Fatalf("expected one shared order, got %d", after)
	}
}

func TestEcommerceGuideRetrievalAndLegacyPlanning(t *testing.T) {
	t.Setenv("AI_MODE", "disabled")
	svc, db, _, _ := ecommerceCreationTestService(t)
	if _, err := svc.EnsureBuiltinEcommerceKnowledge(); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EnsureIndustryTaxonomyKnowledge(); err != nil {
		t.Fatal(err)
	}
	check := func(draft EcommerceDraft, want []string, avoid ...string) {
		t.Helper()
		prompt, _, err := svc.ecommerceCreativeContext(ecommerceDraftKnowledgeRequest(draft))
		if err != nil {
			t.Fatal(err)
		}
		for _, term := range want {
			if !strings.Contains(prompt, term) {
				t.Errorf("%s / %s missing %s", draft.ProductName, draft.Platform, term)
			}
		}
		for _, term := range avoid {
			if strings.Contains(prompt, term) {
				t.Errorf("%s / %s unexpectedly received %s", draft.ProductName, draft.Platform, term)
			}
		}
	}
	draft := EcommerceDraft{ProductName: "蓝牙耳机", Category: "耳机", ImageType: "set", Count: 3, Platform: "taobao", Instruction: "转台环拍 360°"}
	check(draft, []string{"降噪技术", "待核对", "kb06-guide-gs1-rotation", "kb10-guide-gs1-rotation-check", "kb08-taobao-tmall-rules"}, "-guide-google-", "-guide-douyin-", "-guide-mrhi-")
	draft.Instruction = "包装和随附配件清单"
	check(draft, []string{"kb06-guide-gs1-contents"}, "gs1-rotation")
	draft.Instruction = "Google Merchant 附加图与生活场景，核对 IPTC 元数据"
	check(draft, []string{"kb10-guide-google-provenance", "kb04-guide-google-gallery", "kb06-guide-google-lifestyle"}, "kb08-taobao-tmall-rules", "-guide-douyin-")
	draft = EcommerceDraft{ProductName: "连衣裙", Category: "服饰", ImageType: "main", Count: 1, Platform: "douyin", Ratio: "3:4"}
	check(draft, []string{"kb04-guide-douyin-portrait-layout"}, "kb08-douyin-tiktok-visual", "-guide-google-")
	draft.Ratio = "1:1"
	check(draft, []string{"kb08-guide-douyin-apparel-main"}, "douyin-portrait")
	draft.Platform = "tiktok"
	check(draft, []string{"kb08-douyin-tiktok-visual"}, "-guide-douyin-")
	draft = EcommerceDraft{ProductName: "咖啡", Category: "食品", Platform: "tmall", ImageType: "main", Count: 1, Instruction: "快消复购包装在小屏上展示"}
	check(draft, []string{"kb04-guide-mrhi-identity", "kb10-guide-mrhi-clarity"}, "-guide-google-", "-guide-douyin-")
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(project).Update("draft_json", mustJSON(draft)).Error; err != nil {
		t.Fatal(err)
	}
	plan := func() string {
		t.Helper()
		input := map[string]any{"mode": "text", "metadata": map[string]any{"stage": "planning", "source": "ecommerce-agent", "ecommerceProjectId": project.ID}}
		prompt, err := svc.prepareEcommerceWorkbenchTask("user", input, "按商品资料策划")
		if err != nil {
			t.Fatal(err)
		}
		return prompt
	}
	if prompt := plan(); !strings.Contains(prompt, "kb04-guide-mrhi-identity") || !strings.Contains(prompt, "industry-taxonomy-fb-1-3") {
		t.Fatal("legacy planning did not use reviewed rules and category")
	}
	local := EcommerceDraft{ProductName: "入耳式耳机清洁笔", Category: "数码", Platform: "tmall", ImageType: "main", Count: 1}
	check(local, []string{"具体对象：入耳式耳机清洁笔", "industry-taxonomy-el-2-1-2-6"}, "industry-taxonomy-el-2-1-2-6-3", "具体对象：耳机清洁套装")
	if err := db.Model(project).Update("draft_json", mustJSON(local)).Error; err != nil {
		t.Fatal(err)
	}
	if prompt := plan(); !strings.Contains(prompt, "本地细分词「入耳式耳机清洁笔」") || !strings.Contains(prompt, "industry-taxonomy-el-2-1-2-6") || strings.Contains(prompt, "industry-taxonomy-el-2-1-2-6-3") {
		t.Fatal("legacy planning lost the product name or used the historical ID")
	}
	if err := svc.repo.ReviewEcommerceKnowledgeEntry("industry-taxonomy-el-2-1-2-6", "rejected"); err != nil {
		t.Fatal(err)
	}
	if prompt := plan(); strings.Contains(prompt, "本地细分词「入耳式耳机清洁笔」") || strings.Contains(prompt, "industry-taxonomy-el-2-1-2-6") {
		t.Fatal("reviewed-out category returned via local term")
	}
	if err := db.Model(project).Update("draft_json", mustJSON(draft)).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.ReviewEcommerceKnowledgeEntry("kb04-guide-mrhi-identity", "rejected"); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SetEcommerceKnowledgeSourceStatus("meiye-kb10", "disabled"); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SetEcommerceKnowledgeSourceStatus(industryTaxonomySourceID, "disabled"); err != nil {
		t.Fatal(err)
	}
	if prompt := plan(); strings.Contains(prompt, "kb04-guide-mrhi-identity") || strings.Contains(prompt, "kb10-guide-mrhi-clarity") || strings.Contains(prompt, "industry-taxonomy-fb-1-3") {
		t.Fatal("legacy planning reused disabled or rejected knowledge")
	}
}
