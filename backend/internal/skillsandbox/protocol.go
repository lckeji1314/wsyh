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
	"strings"
	"unicode/utf8"
)

const (
	maxText = 128 << 10
	maxWire = 1 << 20
)

var (
	ErrUnavailable = errors.New("脚本隔离服务未启用或暂不可用")
	ErrDenied      = errors.New("本次脚本未获授权")
	errExecution   = errors.New("隔离任务未完成")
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
	if !a.valid() || len(r.Source) == 0 || len(r.Source) > maxText || !utf8.ValidString(r.Source) ||
		strings.IndexByte(r.Source, 0) >= 0 || !ValidObject(r.Input, maxText) {
		return a, false
	}
	sum := sha256.Sum256([]byte(r.Source))
	return a, hex.EncodeToString(sum[:]) == r.SHA256
}

// ValidObject rejects ambiguous objects before crossing the process boundary.
// UseNumber avoids changing precision in the original input and output.
func ValidObject(raw json.RawMessage, maxBytes int) bool {
	if len(raw) == 0 || len(raw) > maxBytes || !utf8.Valid(raw) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	remaining := 65536
	var value func(int) bool
	value = func(depth int) bool {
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
			return true
		}
		if depth >= 24 || (start != '{' && start != '[') {
			return false
		}
		var keys map[string]bool
		if start == '{' {
			keys = make(map[string]bool)
		}
		for d.More() {
			if start == '{' {
				token, err := d.Token()
				key, ok := token.(string)
				if err != nil || !ok || keys[key] {
					return false
				}
				keys[key] = true
			}
			if !value(depth + 1) {
				return false
			}
		}
		end, err := d.Token()
		return err == nil && (start == '{' && end == json.Delim('}') || start == '[' && end == json.Delim(']'))
	}
	if !value(0) {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}

func strictObject(raw []byte, target any) bool {
	if !ValidObject(raw, maxWire) {
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target) == nil
}
