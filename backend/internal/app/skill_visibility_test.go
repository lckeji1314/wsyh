package app

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"yingce/backend/internal/skills"
	"yingce/backend/internal/skillsandbox"
)

func TestBusinessSkillPausedDuringReplay(t *testing.T) {
	t.Setenv("CANVAS_SKILL_PYTHON_ENABLED", "true")
	s := &Service{}
	for _, stage := range []string{"remake_analysis", "drama_prompt", "ecommerce_plan", "ecommerce_video"} {
		refs, err := s.businessSkillRefs(t.Context(), "actor", "laoli-h3-director", "old", stage)
		if len(refs) != 0 || err != nil {
			t.Fatalf("offered check for %s: %v", stage, err)
		}
		old := []businessSkillRef{{SkillID: "legacy", VersionID: "old"}}
		text, note, err := s.reviewBusinessText(t.Context(), "actor", "old-task", stage, "草稿", old, businessReviewScope{}, func(context.Context, string, string) (string, error) {
			t.Fatal("revision was triggered")
			return "", nil
		})
		if err != nil || text != "草稿" || note != businessReviewPaused {
			t.Fatalf("unexpected replay: %s %s %v", text, note, err)
		}
	}
}

func TestBusinessSkillReviewBoundedAndRetainsDraft(t *testing.T) {
	for _, tc := range []struct {
		name     string
		counts   []int
		drafts   []string
		wantText string
		review   bool
	}{
		{"ready", []int{0}, nil, "稿一", false},
		{"corrected", []int{2, 1, 0}, []string{"稿二", "稿三"}, "稿三", false},
		{"two revisions", []int{3, 2, 1}, []string{"稿二", "稿三"}, "稿三", true},
		{"not improving", []int{2, 2}, []string{"稿二"}, "稿二", true},
		{"duplicate", []int{1}, []string{" 稿一 "}, "稿一", true},
		{"revision failed", []int{1}, []string{""}, "稿一", true},
		{"checker failed", []int{-1}, nil, "稿一", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checks, revisions := 0, 0
			text, note, err := runBusinessReview(context.Background(), "稿一", func(ctx context.Context, draft string, attempt int) (businessCheckResult, error) {
				if attempt != checks || attempt >= len(tc.counts) {
					t.Fatalf("unexpected check %d", attempt)
				}
				checks++
				n := tc.counts[attempt]
				if n < 0 {
					return businessCheckResult{}, errors.New("private detail")
				}
				if n == 0 {
					return businessCheckResult{Status: "ok"}, nil
				}
				return businessCheckResult{Status: "failed", Count: n, Message: "缺少切点"}, nil
			}, func(ctx context.Context, draft, msg string) (string, error) {
				if revisions >= len(tc.drafts) || msg != "缺少切点" {
					t.Fatalf("unexpected revision %d", revisions)
				}
				revisions++
				next := tc.drafts[revisions-1]
				if next == "" {
					return "", errors.New("private detail")
				}
				return next, nil
			})
			if err != nil || text != tc.wantText || (note != "") != tc.review || strings.Contains(note, "private") || checks != len(tc.counts) || revisions != len(tc.drafts) {
				t.Fatalf("got %q, %q, %v, %d checks %d revisions", text, note, err, checks, revisions)
			}
		})
	}
	ctx, cancel := context.WithCancel(context.Background())
	_, _, err := runBusinessReview(ctx, "draft", func(context.Context, string, int) (businessCheckResult, error) {
		cancel()
		return businessCheckResult{Status: "failed", Message: "fix"}, nil
	}, func(context.Context, string, string) (string, error) {
		t.Fatal("cancelled task retried")
		return "", nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation lost: %v", err)
	}
}

func TestBusinessSkillScopeAndEnvelope(t *testing.T) {
	raw := []byte(`{"protocol":"1","scripts":[{"path":"scripts/check.py","title":"检查","type":"inspect","stages":["remake_analysis"],"when":"视频分析"}]}`)
	m, err := skills.ParseSkillScriptManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	d := m.Scripts[0]
	if !d.AllowsStage("remake_analysis") || d.AllowsStage("agent") || d.AllowsStage("drama_prompt") || !d.Documented("用 \"scripts/check.py\" 检查") || d.Documented("scripts/tests/check.py 和 recheck.py") {
		t.Fatal("scope or document check does not match the declared operation")
	}
	for _, stages := range []string{`"unknown"`, `"agent","agent"`} {
		if _, err := skills.ParseSkillScriptManifest([]byte(strings.Replace(string(raw), `"remake_analysis"`, stages, 1))); err == nil {
			t.Error("accepted invalid scope", stages)
		}
	}
	src := &skills.SkillScriptSource{SkillID: "review", VersionID: "v1", Declaration: d}
	req, err := businessScriptRequest(src, "req-1", strings.Repeat("提示词", 3000), nil)
	if err != nil || !req.Business {
		t.Fatalf("long document: %v", err)
	}
	if _, ok := skillsandbox.ParseEnvelopeInput(req.Input); ok {
		t.Error("agent accepted long business input")
	}
	if _, err := businessScriptRequest(src, "req-2", "https://example.test/?token=private", nil); err == nil {
		t.Error("private URL passed into script")
	}
	if providerRequestIsBillable(http.MethodPost, businessSkillRevisionKind) {
		t.Error("internal text revision started a second charge")
	}
}

func TestBusinessSkillVideoRevisionPreservesOriginal(t *testing.T) {
	const source = `{"shots":[{"source":1,"seconds":3,"original":"red","originalCamera":"left","sourceStartSeconds":1.5,"sourceEndSeconds":4.5,"description":"draft"}]}`
	good := strings.Replace(source, "draft", "revision", 1)
	if !ecommerceRevisionMatches(source, good) {
		t.Fatal("same shot evidence rejected")
	}
	for _, next := range []string{
		strings.Replace(good, "4.5", "3.5", 1),
		strings.Replace(good, "red", "blue", 1),
		strings.Replace(good, "left", "right", 1),
		strings.Replace(good, "3", "5", 1),
		strings.Replace(good, "1", "2", 1),
		`{"shots":[]}`,
	} {
		if ecommerceRevisionMatches(source, next) {
			t.Fatalf("accepted altered evidence %s", next)
		}
	}
}

func TestBusinessSkillReviewKeepsEvidenceScope(t *testing.T) {
	scope := businessReviewScope{project: "p", inputHash: "shot1"}
	a := businessSkillRef{SkillID: "A", ScriptType: "draft", VersionID: "first"}
	b := businessSkillRef{SkillID: "B", ScriptType: "dialogue"}
	key := scope.reference([]businessSkillRef{a, b})
	a.VersionID = "new"
	if key != scope.reference([]businessSkillRef{b, a}) {
		t.Fatal("item order or an approved fix broke the review reference")
	}
	if key == scope.reference([]businessSkillRef{a}) {
		t.Fatal("missing check should not confirm the same evidence")
	}
	scope.inputHash = "shot2"
	if key == scope.reference([]businessSkillRef{a, b}) {
		t.Fatal("new source closed previous review")
	}
}

func TestSkillVisibilityPreservesReviewedExecutionSource(t *testing.T) {
	s, admin := skillGovernanceFixture(t)
	const script = "scripts/check.py"
	const source = "# internal_marker\nprint('{}')\n"
	const resource = "references/guide.md"
	const guide = "检查对白中的停顿"
	files := map[string]string{
		"SKILL.md":              "---\nname: 对白校验\ndescription: 读入分镜稿并核对对白\n---\n# 对白校验",
		resource:                guide,
		"references/data.json":  `{"limit":6}`,
		"scripts/manifest.json": `{"protocol":"1","scripts":[{"path":"scripts/check.py","title":"核对对白","type":"dialogue_check","readPackageFiles":["references/guide.md"]}]}`,
		script:                  source,
		"scripts/other.py":      "# internal_marker",
		"tests/case.md":         "internal_marker",
		"templates/worker.mjs":  "// internal_marker",
		"assets/preview.tsx":    "// internal_marker",
	}
	var archive bytes.Buffer
	w := zip.NewWriter(&archive)
	for path, text := range files {
		entry, err := w.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(text)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	uploaded, err := s.InstallSkillUpload("yingce-system", "zip", multipartFileHeader(t, "dialogue.zip", "application/zip", archive.Bytes()), SkillInstallRequest{Tag: "drama"})
	if err != nil {
		t.Fatal(err)
	}
	id := uploaded.SkillID
	public, err := s.SetSkillAdded("user", id, true)
	if err != nil || public.ReadRef == "" || public.ReadRef == uploaded.VersionID || public.Instruction != files["SKILL.md"] {
		t.Fatalf("reader lost the skill document or its opaque reference: %+v, %v", public, err)
	}
	detail, err := s.SkillDetail("user", id)
	if err != nil || detail.ReadRef != public.ReadRef {
		t.Fatalf("detail has inconsistent read reference: %v", err)
	}
	raw, err := json.Marshal(detail)
	if err != nil {
		t.Fatal(err)
	}
	var metadata map[string]json.RawMessage
	if err := json.Unmarshal(raw, &metadata); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"versionId", "version", "contentHash", "sourceType", "sourceCommit", "syncStatus", "autoUpdate", "lastCheckedAt", "lastSyncedAt", "sortWeight"} {
		if _, exists := metadata[field]; exists {
			t.Errorf("public skill detail exposes %s", field)
		}
	}
	added, err := s.AddedSkills("user")
	if err != nil || len(added) != 1 || added[0].ReadRef != public.ReadRef || added[0].VersionID != "" || added[0].Version != "" {
		t.Fatalf("library references: %+v, %v", added, err)
	}
	list, err := s.SkillPackageFiles("user", id)
	if err != nil || len(list) != 2 {
		t.Fatalf("reader directory: %+v, %v", list, err)
	}
	for _, file := range list {
		if file.SHA256 != "" || (file.Path != "SKILL.md" && file.Path != resource) {
			t.Errorf("unexpected directory entry: %+v", file)
		}
	}
	if doc, err := s.SkillPackageFile("user", id, resource); err != nil || doc.Content != guide {
		t.Fatalf("guide unavailable: %v", err)
	}
	for _, path := range []string{script, "scripts/manifest.json", "tests/case.md", "templates/worker.mjs", "assets/preview.tsx"} {
		_, err := s.SkillPackageFile("user", id, path)
		assertSkillRuntimeStatus(t, err, http.StatusBadRequest)
		_, _, _, err = s.SkillPackageRawFile("user", id, path)
		assertSkillRuntimeStatus(t, err, http.StatusBadRequest)
	}
	bundle, err := s.SkillPackageBundle("user", id)
	if err != nil || len(bundle.Files) != 2 || bundle.VersionID != "" || bundle.ContentHash != "" {
		t.Fatalf("public bundle: %+v, %v", bundle, err)
	}
	for _, file := range bundle.Files {
		if file.Path != "SKILL.md" && file.Path != resource {
			t.Errorf("bundle exposed %q", file.Path)
		}
	}
	if hits, err := s.SearchSkillPackage("user", id, "internal_marker"); err != nil || len(hits) != 0 {
		t.Fatalf("search exposed internal content: %+v, %v", hits, err)
	}
	if hits, err := s.SearchSkillPackage(admin.ID, id, "internal_marker"); err != nil || len(hits) == 0 {
		t.Fatalf("admin cannot search scripts: %v", err)
	}
	full, err := s.SkillPackageBundle(admin.ID, id)
	if err != nil || len(full.Files) != len(files) || full.VersionID == "" || full.ContentHash == "" {
		t.Fatalf("admin cannot inspect the full package: %v", err)
	}
	domain := s.skillDomain()
	frozen, err := domain.SkillDetailForAgent("user", id)
	if err != nil || frozen.VersionID != full.VersionID || frozen.ContentHash != full.ContentHash {
		t.Fatalf("server lost the frozen version: %v", err)
	}
	if data, err := domain.SkillDocumentForAgent("user", id, "references/data.json"); err != nil || data.Content != files["references/data.json"] {
		t.Fatalf("agent lost its reference data: %v", err)
	}
	for _, path := range []string{"scripts/manifest.json", "tests/case.md"} {
		_, err := domain.SkillDocumentForAgent("user", id, path)
		assertSkillRuntimeStatus(t, err, http.StatusBadRequest)
	}
	snapshot, err := domain.SkillScriptSource("user", id, script)
	if err != nil || snapshot.Source != source || snapshot.VersionID != frozen.VersionID || len(snapshot.Resources) != 1 || snapshot.Resources[0].Path != resource || snapshot.Resources[0].Content != guide {
		t.Fatalf("sandbox did not receive the declared script and resource: %v", err)
	}
	_, err = domain.SkillScriptSource("user", id, "scripts/other.py")
	assertSkillRuntimeStatus(t, err, http.StatusBadRequest)
}
