package skillsandbox

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

const lintInput = `{"schemaVersion":"1","type":"h3_lint","requestId":"r1","params":{"duration":10},"documents":[{"name":"draft.md","content":"第一镜\n第二镜"}],"resources":["references/guide.md"]}`

func TestPackagedProgramsStayPaused(t *testing.T) {
	t.Setenv("CANVAS_SKILL_PYTHON_ENABLED", "true")
	if Enabled() || Serve(context.Background()) != ErrUnavailable {
		t.Fatal("a previous deployment setting enabled package execution")
	}
	if _, err := Check(t.Context(), Request{}); err != ErrUnavailable {
		t.Fatalf("preflight: %v", err)
	}
	if _, err := Execute(t.Context(), Request{}, strings.Repeat("a", 64), 4102444800); err != ErrUnavailable {
		t.Fatalf("dispatch: %v", err)
	}
}

func TestScriptProtocolInput(t *testing.T) {
	input, ok := ParseEnvelopeInput([]byte(lintInput))
	if !ok || input.RequestID != "r1" || input.Type != "h3_lint" || string(input.Params) != `{"duration":10}` ||
		len(input.Documents) != 1 || input.Documents[0].Content != "第一镜\n第二镜" ||
		len(input.Resources) != 1 || input.Resources[0] != "references/guide.md" {
		t.Fatalf("input lost content: %+v", input)
	}
	const head = `{"schemaVersion":"1","type":"check","requestId":"r1",`
	for name, fields := range map[string]string{
		"old version":  `"schemaVersion":"0","params":{}`,
		"wrong case":   `"Params":{}`,
		"case alias":   `"params":{},"RequestId":"r2"`,
		"duplicate":    `"params":{"duration":10,"duration":20}`,
		"unknown":      `"params":{},"other":1`,
		"params array": `"params":[]`,
		"params null":  `"params":null`,
		"doc alias":    `"params":{},"documents":[{"content":"A","Content":"B"}]`,
		"doc names":    `"params":{},"documents":[{"name":"a","content":"x"},{"name":"a","content":"y"}]`,
		"doc blank":    `"params":{},"documents":[{"content":""}]`,
		"doc control":  `"params":{},"documents":[{"content":"a\u0000b"}]`,
		"resource":     `"params":{},"resources":["scripts/main.py"]`,
		"traversal":    `"params":{},"resources":["references/../script.py"]`,
		"repeated":     `"params":{},"resources":["assets/a","assets/a"]`,
		"oversized":    `"params":{"text":"` + strings.Repeat("a", 8192) + `"}`,
		"deep":         `"params":{"nested":` + strings.Repeat("[", 24) + strings.Repeat("]", 24) + `}`,
		"trailing":     `"params":{}} {`,
	} {
		if _, ok := ParseEnvelopeInput([]byte(head + fields + "}")); ok {
			t.Errorf("accepted invalid %s", name)
		}
	}
}

func TestScriptProtocolBusinessDocument(t *testing.T) {
	const prefix = `{"schemaVersion":"1","type":"check","requestId":"r1","params":`
	const suffix = `"}]}`
	wrap := func(params, doc string) []byte {
		return []byte(prefix + params + `,"documents":[{"content":"` + doc + suffix)
	}
	draft := strings.Repeat("镜", 12000)
	raw := wrap("{}", draft)
	in, ok := ParseBusinessEnvelopeInput(raw)
	if !ok || len(in.Documents) != 1 || in.Documents[0].Content != draft {
		t.Fatal("business review lost the complete draft")
	}
	if _, ok := ParseEnvelopeInput(raw); ok {
		t.Fatal("ordinary agent input exceeded 8 KiB")
	}
	const source = "# reviewed"
	sum := sha256.Sum256([]byte(source))
	req := Request{
		SkillID: "director", VersionID: "v1", Path: "scripts/check.py",
		SHA256: hex.EncodeToString(sum[:]), Source: source, Input: raw, Business: true,
	}
	result := []byte(`{"schemaVersion":"1","type":"check","requestId":"r1","status":"ok"}`)
	wire, err := json.Marshal(req)
	var received Request
	if err != nil || !DecodeStrictObject(wire, maxWire, &received) {
		t.Fatalf("cannot transmit review: %v", err)
	}
	if _, ok := received.verified(); !ok || !received.acceptsOutput(result) {
		t.Fatal("worker rejected the server-supplied review or its bound output")
	}
	received.Business = false
	if _, ok := received.verified(); ok || received.acceptsOutput(result) {
		t.Fatal("ordinary request inherited the business limit")
	}
	full := strings.Repeat("a", (128<<10)-len(wrap("{}", "")))
	if _, ok := ParseBusinessEnvelopeInput(wrap("{}", full)); !ok {
		t.Fatal("rejected a 128 KiB review")
	}
	for name, data := range map[string][]byte{
		"over limit":       wrap("{}", full+"a"),
		"oversized params": wrap(`{"body":"`+strings.Repeat("b", 8192)+`"}`, "x"),
		"missing draft":    []byte(prefix + `{}}`),
		"two drafts":       []byte(prefix + `{},"documents":[{"content":"a"},{"content":"b"}]}`),
		"empty draft":      wrap("{}", ""),
		"mode in envelope": []byte(prefix + `{},"business":true,"documents":[{"content":"a"}]}`),
	} {
		if _, ok := ParseBusinessEnvelopeInput(data); ok {
			t.Errorf("accepted invalid business input: %s", name)
		}
	}
}

func TestScriptProtocolOutput(t *testing.T) {
	const head = `{"schemaVersion":"1","type":"h3_lint","requestId":"r1",`
	const finding = `{"code":"H2","severity":"error","message":"缺少切点","location":"3"}`
	const failure = `"error":{"code":"E_INPUT","message":"缺少文档"}`
	req := Request{Input: json.RawMessage(lintInput)}
	business := []byte(head + `"status":"failed","issues":[` + finding + `],"metrics":{"fail":1},"data":{"shotIds":[3]}}`)
	out, ok := ParseEnvelopeOutput(business, "h3_lint", "r1")
	if !ok || out.Status != "failed" || out.Error != nil || len(out.Issues) != 1 || out.Issues[0].Code != "H2" ||
		string(out.Metrics) != `{"fail":1}` || string(out.Data) != `{"shotIds":[3]}` || !req.acceptsOutput(business) {
		t.Fatalf("business finding was lost: %+v", out)
	}
	fault := []byte(head + `"status":"error",` + failure + "}")
	if out, ok := ParseEnvelopeOutput(fault, "h3_lint", "r1"); !ok || out.Error == nil || out.Error.Code != "E_INPUT" {
		t.Fatalf("execution error lost: %+v", out)
	}
	for name, raw := range map[string]string{
		"other type":    strings.Replace(string(business), "h3_lint", "other", 1),
		"other run":     strings.Replace(string(business), "r1", "r2", 1),
		"bad version":   strings.Replace(string(business), `"1"`, `"2"`, 1),
		"issue alias":   strings.Replace(string(business), "severity", "Severity", 1),
		"bad severity":  strings.Replace(string(business), "error", "fatal", 1),
		"empty error":   head + `"status":"error"}`,
		"contradiction": head + `"status":"ok",` + failure + "}",
		"unknown":       head + `"status":"done"}`,
		"status alias":  head + `"status":"ok","Status":"error"}`,
		"bad metrics":   head + `"status":"ok","metrics":[]}`,
		"oversized":     head + `"status":"ok","data":{"a":"` + strings.Repeat("a", 32768) + `"}}`,
		"issue limit":   head + `"status":"warning","issues":[` + strings.Repeat(finding+",", 200) + finding + "]}",
		"message limit": strings.Replace(string(business), "缺少切点", strings.Repeat("a", 501), 1),
	} {
		if req.acceptsOutput([]byte(raw)) {
			t.Errorf("accepted invalid %s", name)
		}
	}
}

func TestScriptProtocolRequestBindsSourceAndResources(t *testing.T) {
	digest := func(text string) string {
		sum := sha256.Sum256([]byte(text))
		return hex.EncodeToString(sum[:])
	}
	const source = "# reviewed"
	guide := Resource{Path: "references/guide.md", Content: "指南", SHA256: digest("指南")}
	template := Resource{Path: "assets/template.txt", Content: "模板", SHA256: digest("模板")}
	req := Request{
		SkillID: "director", VersionID: "v1", Path: "scripts/h3_lint.py", SHA256: digest(source),
		Adapter: AdapterH3Lint, Source: source, Input: json.RawMessage(lintInput), Resources: []Resource{template, guide},
	}
	if approval, ok := req.verified(); !ok || approval.VersionID != "v1" || approval.SHA256 != digest(source) {
		t.Fatal("valid approval not recognized")
	}
	for name, modify := range map[string]func(*Request){
		"changed source":    func(r *Request) { r.Source += " " },
		"changed resource":  func(r *Request) { r.Resources[0].Content += " " },
		"unknown adapter":   func(r *Request) { r.Adapter = "other" },
		"wrong script":      func(r *Request) { r.Path = "scripts/other.py" },
		"test script":       func(r *Request) { r.Path = "scripts/tests/h3_lint.py" },
		"wrong type":        func(r *Request) { r.Input = []byte(strings.Replace(lintInput, "h3_lint", "other", 1)) },
		"unbound input":     func(r *Request) { r.Input = []byte(`{"params":{}}`) },
		"missing resource":  func(r *Request) { r.Resources = []Resource{template} },
		"resource order":    func(r *Request) { r.Resources = []Resource{guide, template} },
		"repeated resource": func(r *Request) { r.Resources = []Resource{guide, guide} },
		"invalid directory": func(r *Request) { r.Resources[0].Path = "scripts/template.txt" },
	} {
		other := req
		other.Resources = append([]Resource(nil), req.Resources...)
		modify(&other)
		if _, ok := other.verified(); ok {
			t.Errorf("accepted %s", name)
		}
	}
	updated := guide
	updated.Content, updated.SHA256 = "新版", digest("新版")
	renamed := guide
	renamed.Path = "references/changed.md"
	base := ResourcesDigest([]Resource{guide})
	for _, resources := range [][]Resource{nil, {updated}, {renamed}, {template, guide}} {
		if ResourcesDigest(resources) == base {
			t.Error("different resource set did not change approval digest")
		}
	}
}
