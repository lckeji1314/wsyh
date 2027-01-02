package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"math"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// This digest identifies the exact authorized, ordered tool definitions for
// one run. The provider still receives its tool schema from the Go checkpoint.
func agentBridgeSchemaID(userID, runID string, tools []map[string]any) string {
	return creationHash([]any{cloudAgentToolSchemaVersion, userID, runID, tools})
}

func validateAgentBridgeTools(userID, runID string, request cloudAgentPiModelRequest, canonical []map[string]any) error {
	if request.ToolSchemaID == "" && request.ToolNames == nil {
		return nil // Legacy callback. Its tools never replace the server contract.
	}
	if os.Getenv("YINGCE_AGENT_TOOL_SCHEMA_REF") != "1" || request.Tools != nil || len(canonical) == 0 ||
		len(request.ToolNames) != len(canonical) || request.ToolSchemaID != agentBridgeSchemaID(userID, runID, piToolDefinitions(canonical)) {
		return errors.New("模型步骤工具合同已变化")
	}
	for i, tool := range canonical {
		fn, _ := tool["function"].(map[string]any)
		if request.ToolNames[i] == "" || request.ToolNames[i] != stringValue(fn["name"]) {
			return errors.New("模型步骤工具顺序与当前合同不一致")
		}
	}
	return nil
}

// Keep only a rolling digest in this one authenticated callback closure. No
// cache is addressable by a user-controlled ID or shared between processes.
type piSnapshotCursorKey struct{}
type piSnapshotCursor struct {
	mu              sync.Mutex
	userID, runID   string
	revision, bytes int64
	negotiated      bool
	appendable      bool
	prefix          hash.Hash
}

func (c *piSnapshotCursor) reset(revision int64, content string) {
	c.revision, c.bytes, c.prefix, c.appendable = 0, 0, nil, false
	if revision < 0 || content == "" || !utf8.ValidString(content) {
		return
	}
	c.revision, c.bytes, c.prefix = revision, int64(len(content)), sha256.New()
	_, _ = c.prefix.Write([]byte(content))
	if !c.negotiated || revision == 0 || !strings.HasSuffix(content, "\n") {
		return
	}
	header, _, _ := strings.Cut(content, "\n")
	var h struct {
		Type, ID string
		Version  int
	}
	if json.Unmarshal([]byte(header), &h) != nil || h.Type != "session" || h.Version != 3 || h.ID == "" {
		return
	}
	c.appendable = true
}

// Pair each model result with the native session that initiated it. The
// parent history of a continuation has a digest but no local revision yet.
func piSnapshotWatermark(ctx context.Context, userID, runID string) (int64, string, bool) {
	c, _ := ctx.Value(piSnapshotCursorKey{}).(*piSnapshotCursor)
	if c == nil || c.userID != userID || c.runID != runID {
		return 0, "", false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.prefix == nil {
		return 0, "", false
	}
	return c.revision, hex.EncodeToString(c.prefix.Sum(nil)), true
}

func bindPiSnapshotCursor(request cloudAgentPiProcessRequest, bridge cloudAgentPiBridge) cloudAgentPiBridge {
	cursor := &piSnapshotCursor{userID: request.UserId, runID: request.RunId, negotiated: request.Features["snapshotDelta"] == true}
	cursor.reset(request.sessionRevision, request.SessionJSONL)
	wrap := func(next func(context.Context, map[string]json.RawMessage) (any, error)) func(context.Context, map[string]json.RawMessage) (any, error) {
		if next == nil {
			return nil
		}
		return func(ctx context.Context, payload map[string]json.RawMessage) (any, error) {
			return next(context.WithValue(ctx, piSnapshotCursorKey{}, cursor), payload)
		}
	}
	bridge.Model, bridge.Event = wrap(bridge.Model), wrap(bridge.Event)
	return bridge
}

type piSessionDelta struct {
	baseRevision, baseBytes int64
	baseHash, suffix        string
}

func readPiSessionDelta(payload map[string]json.RawMessage) (piSessionDelta, error) {
	var d piSessionDelta
	if payload["sessionJSONL"] != nil || json.Unmarshal(payload["baseRevision"], &d.baseRevision) != nil ||
		json.Unmarshal(payload["baseBytes"], &d.baseBytes) != nil || json.Unmarshal(payload["baseHash"], &d.baseHash) != nil ||
		!utf8.Valid(payload["append"]) || json.Unmarshal(payload["append"], &d.suffix) != nil || d.baseRevision < 1 ||
		d.baseRevision >= math.MaxInt64 || d.baseBytes < 1 || d.baseBytes > (32<<20)-int64(len(d.suffix)) ||
		len(d.baseHash) != sha256.Size*2 || !strings.HasSuffix(d.suffix, "\n") {
		return d, errors.New("invalid Pi snapshot delta")
	}
	for line := range strings.SplitSeq(strings.TrimSuffix(d.suffix, "\n"), "\n") {
		var entry struct {
			Type string `json:"type"`
		}
		if json.Unmarshal([]byte(line), &entry) != nil || entry.Type == "" || entry.Type == "session" {
			return d, errors.New("invalid Pi snapshot entry")
		}
	}
	return d, nil
}

func (c *piSnapshotCursor) matches(d piSessionDelta) bool {
	return c.appendable && c.prefix != nil && c.revision == d.baseRevision && c.bytes == d.baseBytes && hex.EncodeToString(c.prefix.Sum(nil)) == d.baseHash
}

func (s *Service) appendPiSessionDelta(ctx context.Context, userID, runID string, payload map[string]json.RawMessage) (any, error) {
	c, _ := ctx.Value(piSnapshotCursorKey{}).(*piSnapshotCursor)
	if c == nil || !c.negotiated || c.userID != userID || c.runID != runID {
		return nil, errors.New("unnegotiated Pi snapshot delta")
	}
	d, err := readPiSessionDelta(payload)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	repo := s.repo.WithContext(ctx)
	if c.matches(d) {
		err = repo.AppendCloudAgentPiSession(userID, runID, d.baseRevision, d.baseBytes, d.suffix)
		if err == nil {
			_, _ = c.prefix.Write([]byte(d.suffix))
			c.revision++
			c.bytes += int64(len(d.suffix))
			return map[string]any{"ok": true, "revision": c.revision}, nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
	}
	// If the acknowledgement was lost, only an exact already committed
	// suffix is a replay. Never replace a different prefix or a newer tail.
	stored, err := repo.CloudAgentPiSession(userID, runID)
	if err != nil {
		return nil, err
	}
	if stored.Revision != d.baseRevision+1 || int64(len(stored.SessionJSONL)) != d.baseBytes+int64(len(d.suffix)) ||
		!strings.HasSuffix(stored.SessionJSONL, d.suffix) || hashContentSHA256(stored.SessionJSONL[:d.baseBytes]) != d.baseHash {
		return nil, repository.ErrCreationConflict
	}
	c.reset(stored.Revision, stored.SessionJSONL)
	return map[string]any{"ok": true, "revision": stored.Revision}, nil
}

func (s *Service) savePiFullSnapshot(ctx context.Context, userID, runID, content string) (any, error) {
	if content == "" {
		return map[string]any{"ok": true}, nil
	}
	if !utf8.ValidString(content) || len(content) > 32<<20 {
		return nil, errors.New("invalid Pi snapshot text")
	}
	c, _ := ctx.Value(piSnapshotCursorKey{}).(*piSnapshotCursor)
	if c != nil {
		if c.userID != userID || c.runID != runID {
			return nil, repository.ErrCreationConflict
		}
		c.mu.Lock()
		defer c.mu.Unlock()
	}
	repo := s.repo.WithContext(ctx)
	for attempt := 0; attempt < 4; attempt++ {
		var revision int64
		var previous string
		existing, err := repo.CloudAgentPiSession(userID, runID)
		if err == nil {
			revision, previous = existing.Revision, existing.SessionJSONL
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		advance, err := piSnapshotProgress(previous, content)
		if err != nil {
			return nil, err
		}
		if advance {
			session := &model.CloudAgentPiSession{RunID: runID, UserID: userID, SessionJSONL: content, UpdatedAt: time.Now()}
			if err = repo.SaveCloudAgentPiSession(session, revision); errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			if err != nil {
				return nil, err
			}
			revision = session.Revision
		} else if previous != content {
			return map[string]any{"ok": true}, nil
		}
		if c != nil {
			c.reset(revision, content)
		}
		return map[string]any{"ok": true, "revision": revision}, nil
	}
	return nil, repository.ErrCreationConflict
}
