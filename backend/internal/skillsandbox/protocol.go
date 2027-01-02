// Package skillsandbox defines the narrow interface between the authenticated
// service and the separately installed, fail-closed skill worker.
package skillsandbox

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// ProtocolVersion is the site-wide script input/output envelope version.
	// Every package manifest and every envelope must declare the same version.
	ProtocolVersion = "1"

	// AdapterNone runs the script directly against the envelope protocol.
	AdapterNone = ""
	// AdapterH3Lint converts the envelope to the legacy h3_lint.py CLI.
	AdapterH3Lint = "h3_lint"

	maxText          = 128 << 10
	maxInput         = 8 << 10
	maxBusinessInput = 128 << 10
	maxOutput        = 32 << 10
	maxWire          = 2 << 20
	maxResources     = 16
	maxResourceLen   = 128 << 10
	maxResourceSum   = 256 << 10
	maxIssues        = 200
	maxIssueText     = 500
	maxDocuments     = 8
)

var (
	ErrUnavailable = errors.New("脚本隔离服务未启用或暂不可用")
	ErrDenied      = errors.New("本次脚本未获授权")
	errExecution   = errors.New("隔离任务未完成")

	envelopeType      = regexp.MustCompile(`^[a-z][a-z0-9_]{0,47}$`)
	envelopeRequestID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	issueCode         = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.-]{0,47}$`)
	issueSeverity     = regexp.MustCompile(`^(info|warning|error)$`)
	envelopeErrorCode = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,47}$`)
)

// Source is supplied only by the application after reading the installed package.
// The HTTP input type does not have this field.
type Request struct {
	SkillID   string          `json:"skillId"`
	VersionID string          `json:"versionId"`
	Path      string          `json:"path"`
	SHA256    string          `json:"sha256"`
	Source    string          `json:"source"`
	Input     json.RawMessage `json:"input"`
	Resources []Resource      `json:"resources,omitempty"`
	Adapter   string          `json:"adapter,omitempty"`
	Business  bool            `json:"business,omitempty"`
}

// Resource is one declared package text file the script asked to read. The
// application injects it after checking the manifest; the script never sees
// the package directory itself.
type Resource struct {
	Path    string `json:"path"`
	SHA256  string `json:"sha256"`
	Content string `json:"content"`
}

type approval struct {
	SkillID   string `json:"skillId"`
	VersionID string `json:"versionId"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
}

func (a approval) valid() bool {
	if a.SkillID == "" || a.VersionID == "" || len(a.SkillID) > 128 || len(a.VersionID) > 160 ||
		strings.ContainsAny(a.SkillID+a.VersionID+a.Path, "\x00\r\n\\") ||
		len(a.Path) > 512 || !fs.ValidPath(a.Path) || !strings.HasPrefix(a.Path, "scripts/") ||
		strings.HasPrefix(a.Path, "scripts/tests/") || !strings.HasSuffix(a.Path, ".py") ||
		len(a.SHA256) != 64 || strings.ToLower(a.SHA256) != a.SHA256 {
		return false
	}
	_, err := hex.DecodeString(a.SHA256)
	return err == nil
}

func (r Request) verified() (approval, bool) {
	a := approval{r.SkillID, r.VersionID, r.Path, r.SHA256}
	input, ok := parseEnvelopeInput(r.Input, r.Business)
	if !a.valid() || len(r.Source) == 0 || len(r.Source) > maxText || !utf8.ValidString(r.Source) ||
		strings.IndexByte(r.Source, 0) >= 0 || !ok ||
		!validAdapter(r.Adapter, r.Path, input.Type) || !validResources(r.Resources) {
		return a, false
	}
	for _, name := range input.Resources {
		if !slices.ContainsFunc(r.Resources, func(res Resource) bool { return res.Path == name }) {
			return a, false
		}
	}
	sum := sha256.Sum256([]byte(r.Source))
	return a, hex.EncodeToString(sum[:]) == r.SHA256
}

func (r Request) acceptsOutput(raw json.RawMessage) bool {
	input, ok := parseEnvelopeInput(r.Input, r.Business)
	if !ok {
		return false
	}
	_, ok = ParseEnvelopeOutput(raw, input.Type, input.RequestID)
	return ok
}

func validAdapter(adapter, scriptPath, inputType string) bool {
	switch adapter {
	case AdapterNone:
		return true
	case AdapterH3Lint:
		return inputType == AdapterH3Lint && strings.HasSuffix(scriptPath, "/h3_lint.py")
	default:
		return false
	}
}

// ValidResourcePath limits injected resources to the two text directories a
// package may declare. The runner maps them under a fixed scratch directory.
func ValidResourcePath(p string) bool {
	return len(p) <= 512 && fs.ValidPath(p) &&
		(strings.HasPrefix(p, "references/") || strings.HasPrefix(p, "assets/")) &&
		plainText(p) && !strings.ContainsAny(p, "\\:")
}

func validResources(resources []Resource) bool {
	if len(resources) > maxResources {
		return false
	}
	total := 0
	for i, res := range resources {
		if !ValidResourcePath(res.Path) || (i > 0 && res.Path <= resources[i-1].Path) ||
			len(res.Content) == 0 || len(res.Content) > maxResourceLen || !plainText(res.Content) ||
			len(res.SHA256) != 64 || strings.ToLower(res.SHA256) != res.SHA256 {
			return false
		}
		if _, err := hex.DecodeString(res.SHA256); err != nil {
			return false
		}
		sum := sha256.Sum256([]byte(res.Content))
		if hex.EncodeToString(sum[:]) != res.SHA256 {
			return false
		}
		total += len(res.Content)
		if total > maxResourceSum {
			return false
		}
	}
	return true
}

// ResourcesDigest binds the exact injected resource set into an approval.
func ResourcesDigest(resources []Resource) string {
	sum := sha256.New()
	for _, res := range resources {
		sum.Write([]byte(res.Path))
		sum.Write([]byte{0})
		sum.Write([]byte(res.SHA256))
		sum.Write([]byte{'\n'})
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// EnvelopeDocument is model-supplied text passed to the script, such as the
// prompt document a linter should check.
type EnvelopeDocument struct {
	Name    string `json:"name,omitempty"`
	Content string `json:"content"`
}

// EnvelopeInput is the single input contract for every skill script.
type EnvelopeInput struct {
	SchemaVersion string             `json:"schemaVersion"`
	Type          string             `json:"type"`
	RequestID     string             `json:"requestId"`
	Params        json.RawMessage    `json:"params"`
	Documents     []EnvelopeDocument `json:"documents,omitempty"`
	Resources     []string           `json:"resources,omitempty"`
}

// EnvelopeIssue is one finding reported by a script.
type EnvelopeIssue struct {
	Code     string `json:"code"`
	Severity string `json:"severity"`
	Message  string `json:"message"`
	Location string `json:"location,omitempty"`
}

// EnvelopeError explains why the script could not complete the request.
type EnvelopeError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// EnvelopeOutput is the single output contract for every skill script.
// Status is one of ok, warning, failed (business check did not pass while the
// script itself finished) or error (the script could not complete).
type EnvelopeOutput struct {
	SchemaVersion string          `json:"schemaVersion"`
	Type          string          `json:"type"`
	RequestID     string          `json:"requestId"`
	Status        string          `json:"status"`
	Issues        []EnvelopeIssue `json:"issues"`
	Metrics       json.RawMessage `json:"metrics,omitempty"`
	Data          json.RawMessage `json:"data,omitempty"`
	Error         *EnvelopeError  `json:"error,omitempty"`
}

// ParseEnvelopeInput validates a model-supplied input against protocol v1.
func ParseEnvelopeInput(raw json.RawMessage) (EnvelopeInput, bool) {
	return parseEnvelopeInput(raw, false)
}

// ParseBusinessEnvelopeInput allows a single complete, server-selected draft.
// The caller must verify task ownership. Only the outer IPC request chooses this mode.
func ParseBusinessEnvelopeInput(raw json.RawMessage) (EnvelopeInput, bool) {
	return parseEnvelopeInput(raw, true)
}

func parseEnvelopeInput(raw json.RawMessage, business bool) (EnvelopeInput, bool) {
	limit := maxInput
	if business {
		limit = maxBusinessInput
	}
	var in EnvelopeInput
	if !DecodeStrictObject(raw, limit, &in) || in.SchemaVersion != ProtocolVersion ||
		!envelopeType.MatchString(in.Type) || !envelopeRequestID.MatchString(in.RequestID) ||
		len(in.Params) == 0 || !ValidObject(in.Params, maxInput) ||
		(business && len(in.Documents) != 1) ||
		len(in.Documents) > maxDocuments || len(in.Resources) > maxResources {
		return EnvelopeInput{}, false
	}
	names := make(map[string]bool, len(in.Documents))
	for _, doc := range in.Documents {
		if doc.Name != "" && (!envelopeRequestID.MatchString(doc.Name) || names[doc.Name]) {
			return EnvelopeInput{}, false
		}
		if len(doc.Content) == 0 || len(doc.Content) > limit || !plainText(doc.Content) {
			return EnvelopeInput{}, false
		}
		if doc.Name != "" {
			names[doc.Name] = true
		}
	}
	seen := make(map[string]bool, len(in.Resources))
	for _, path := range in.Resources {
		if !ValidResourcePath(path) || seen[path] {
			return EnvelopeInput{}, false
		}
		seen[path] = true
	}
	return in, true
}

// ParseEnvelopeOutput validates script output and binds it to the request.
func ParseEnvelopeOutput(raw json.RawMessage, inputType, requestID string) (EnvelopeOutput, bool) {
	var out EnvelopeOutput
	if !envelopeType.MatchString(inputType) || !envelopeRequestID.MatchString(requestID) ||
		!DecodeStrictObject(raw, maxOutput, &out) || out.SchemaVersion != ProtocolVersion ||
		out.Type != inputType || out.RequestID != requestID || len(out.Issues) > maxIssues {
		return EnvelopeOutput{}, false
	}
	switch out.Status {
	case "ok", "warning", "failed", "error":
	default:
		return EnvelopeOutput{}, false
	}
	for _, issue := range out.Issues {
		if !issueCode.MatchString(issue.Code) || !issueSeverity.MatchString(issue.Severity) ||
			len(issue.Message) == 0 || len(issue.Message) > maxIssueText || !plainText(issue.Message) ||
			len(issue.Location) > 200 || (issue.Location != "" && !plainText(issue.Location)) {
			return EnvelopeOutput{}, false
		}
	}
	if len(out.Metrics) > 0 && !ValidObject(out.Metrics, maxOutput) {
		return EnvelopeOutput{}, false
	}
	if len(out.Data) > 0 && !ValidObject(out.Data, maxOutput) {
		return EnvelopeOutput{}, false
	}
	if out.Status == "error" {
		if out.Error == nil || !envelopeErrorCode.MatchString(out.Error.Code) ||
			len(out.Error.Message) == 0 || len(out.Error.Message) > maxIssueText || !plainText(out.Error.Message) {
			return EnvelopeOutput{}, false
		}
	} else if out.Error != nil {
		return EnvelopeOutput{}, false
	}
	return out, true
}

// plainText rejects control characters except the usual text whitespace.
func plainText(s string) bool {
	if !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if r == '\n' || r == '\r' || r == '\t' {
			continue
		}
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// ValidObject rejects ambiguous objects before crossing the process boundary.
// UseNumber avoids changing precision in the original input and output.
func ValidObject(raw json.RawMessage, maxBytes int) bool {
	return validObject(raw, maxBytes, nil)
}

// Go's JSON decoder also matches struct fields case-insensitively. Check the
// exact wire names at every typed level, leaving RawMessage business keys open.
func wireField(t reflect.Type, key string) reflect.Type {
	if t.Kind() != reflect.Struct || key == "" {
		return nil
	}
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		if f.IsExported() && name != "-" && name == key {
			return f.Type
		}
	}
	return nil
}

func validObject(raw json.RawMessage, maxBytes int, root reflect.Type) bool {
	if len(raw) == 0 || len(raw) > maxBytes || !utf8.Valid(raw) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	remaining := 65536
	var value func(int, reflect.Type) bool
	value = func(depth int, shape reflect.Type) bool {
		remaining--
		if remaining < 0 {
			return false
		}
		t, err := d.Token()
		if err != nil || (depth == 0 && t != json.Delim('{')) {
			return false
		}
		start, group := t.(json.Delim)
		if !group {
			return t != nil || shape == nil || shape.Kind() == reflect.Pointer || shape.Kind() == reflect.Slice
		}
		if depth >= 24 || (start != '{' && start != '[') {
			return false
		}
		if shape == reflect.TypeFor[json.RawMessage]() {
			shape = nil
		} else if shape != nil && shape.Kind() == reflect.Pointer {
			shape = shape.Elem()
		}
		var keys map[string]bool
		if start == '{' {
			keys = make(map[string]bool)
		}
		for d.More() {
			var child reflect.Type
			if start == '{' {
				token, err := d.Token()
				key, ok := token.(string)
				if err != nil || !ok || keys[key] {
					return false
				}
				keys[key] = true
				if shape != nil {
					child = wireField(shape, key)
					if child == nil {
						return false
					}
				}
			} else if shape != nil {
				if shape.Kind() != reflect.Slice {
					return false
				}
				child = shape.Elem()
			}
			if !value(depth+1, child) {
				return false
			}
		}
		end, err := d.Token()
		return err == nil && (start == '{' && end == json.Delim('}') || start == '[' && end == json.Delim(']'))
	}
	if !value(0, root) {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}

func strictObject(raw []byte, target any) bool {
	return DecodeStrictObject(raw, maxWire, target)
}

// DecodeStrictObject parses a bounded protocol object with explicitly tagged fields.
func DecodeStrictObject(raw []byte, limit int, target any) bool {
	t := reflect.TypeOf(target)
	if t == nil || t.Kind() != reflect.Pointer || t.Elem().Kind() != reflect.Struct ||
		!validObject(raw, limit, t.Elem()) {
		return false
	}
	return json.Unmarshal(raw, target) == nil
}
