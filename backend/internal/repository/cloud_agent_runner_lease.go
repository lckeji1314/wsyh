package repository

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// A runner that loses its grant must exit without failing or cancelling the
// successor. This is different from losing a checkpoint CAS to a user action.
var ErrCloudAgentRunnerLost = errors.New("Agent 运行租约已失效")

type cloudAgentRunnerKey struct{}
type cloudAgentRunnerIdentity struct {
	runID string
	token string
	stops []<-chan struct{}
}

// WithCloudAgentRunner binds a single server-created grant to an execution
// context. The bridge's HTTP context has a different lifetime from its runner.
// Keep both cancellation signals without starting a watcher for each query.
func WithCloudAgentRunner(ctx context.Context, runID, token string, owners ...context.Context) context.Context {
	grant := cloudAgentRunnerIdentity{runID: runID, token: token}
	grant.include(ctx)
	for _, owner := range owners {
		grant.include(owner)
	}
	return context.WithValue(ctx, cloudAgentRunnerKey{}, grant)
}

func (grant *cloudAgentRunnerIdentity) include(ctx context.Context) {
	if ctx == nil {
		return
	}
	if old, ok := ctx.Value(cloudAgentRunnerKey{}).(cloudAgentRunnerIdentity); ok {
		if old.runID != grant.runID || old.token != grant.token {
			grant.runID, grant.token = "", ""
		}
		for _, done := range old.stops {
			if !slices.Contains(grant.stops, done) {
				grant.stops = append(grant.stops, done)
			}
		}
	}
	if done := ctx.Done(); done != nil && !slices.Contains(grant.stops, done) {
		grant.stops = append(grant.stops, done)
	}
}

func runnerStopped(ctx context.Context) bool {
	grant, _ := ctx.Value(cloudAgentRunnerKey{}).(cloudAgentRunnerIdentity)
	for _, done := range grant.stops {
		select {
		case <-done:
			return true
		default:
		}
	}
	return ctx.Err() != nil
}

func CloudAgentRunnerFromContext(ctx context.Context) (runID, token string, ok bool) {
	if ctx == nil {
		return "", "", false
	}
	identity, ok := ctx.Value(cloudAgentRunnerKey{}).(cloudAgentRunnerIdentity)
	return identity.runID, identity.token, ok
}

// Preserve the target DB handle's cancellation, deadline and transaction.
// Nested operations can narrow their context but cannot drop a runner fence.
func (r *Repository) WithCloudAgentRunnerContext(ctx context.Context) *Repository {
	id, token, bound := CloudAgentRunnerFromContext(ctx)
	if !bound {
		return r
	}
	copy := *r
	copy.db = r.db.WithContext(WithCloudAgentRunner(r.RequestContext(), id, token, ctx))
	return &copy
}

func validRunnerIdentity(userID, runID, token string) bool {
	return strings.TrimSpace(userID) != "" && strings.TrimSpace(runID) != "" &&
		token != "" && len(token) <= 120 && strings.TrimSpace(token) == token
}

// Use the database clock for both sides of lease comparisons. CURRENT_TIMESTAMP
// on PostgreSQL is frozen at transaction start, including while waiting on locks.
func (r *Repository) runnerClock() string {
	if r.Dialect() == "postgres" {
		return "CAST(floor(extract(epoch FROM clock_timestamp()) * 1000) AS bigint)"
	}
	return "(CAST(strftime('%s','now') AS integer)*1000 + CAST(substr(strftime('%f','now'),4,3) AS integer))"
}

// ClaimCloudAgentRunner does not increment revision or touch updated_at. An
// unexpired claim is non-reentrant, including from the same backend process.
func (r *Repository) ClaimCloudAgentRunner(userID, runID, token string, ttl time.Duration) (bool, error) {
	if !validRunnerIdentity(userID, runID, token) || ttl.Milliseconds() < 1 {
		return false, gorm.ErrInvalidData
	}
	now := r.runnerClock()
	result := r.db.Model(&model.CloudAgentExecution{}).
		Where("user_id = ? AND id = ? AND history_compacted = ?", userID, runID, false).
		Where("(status IN ? OR cleanup_pending = ?)", []string{"running", "queued"}, true).
		Where("runner_expires_at <= " + now).
		UpdateColumns(map[string]any{
			"runner_token":      token,
			"runner_expires_at": gorm.Expr(now+" + ?", ttl.Milliseconds()),
		})
	return result.Error == nil && result.RowsAffected == 1, result.Error
}

func (r *Repository) RenewCloudAgentRunner(userID, runID, token string, ttl time.Duration) error {
	if !validRunnerIdentity(userID, runID, token) || ttl.Milliseconds() < 1 {
		return gorm.ErrInvalidData
	}
	now := r.runnerClock()
	result := r.db.Model(&model.CloudAgentExecution{}).
		Where("user_id = ? AND id = ? AND runner_token = ? AND runner_expires_at > "+now, userID, runID, token).
		UpdateColumn("runner_expires_at", gorm.Expr(now+" + ?", ttl.Milliseconds()))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCloudAgentRunnerLost
	}
	return nil
}

func (r *Repository) ReleaseCloudAgentRunner(userID, runID, token string) error {
	if !validRunnerIdentity(userID, runID, token) {
		return gorm.ErrInvalidData
	}
	return r.db.Model(&model.CloudAgentExecution{}).
		Where("user_id = ? AND id = ? AND runner_token = ?", userID, runID, token).
		UpdateColumns(map[string]any{"runner_token": "", "runner_expires_at": 0}).Error
}

// runnerWrite applies the grant as part of the CAS. Unbound control-plane
// callers still use the original user and revision predicates.
func (r *Repository) runnerWrite(q *gorm.DB, userID, runID string) (*gorm.DB, error) {
	id, token, bound := CloudAgentRunnerFromContext(r.RequestContext())
	if !bound {
		return q, nil
	}
	if id != runID || !validRunnerIdentity(userID, runID, token) || runnerStopped(r.RequestContext()) {
		return nil, ErrCloudAgentRunnerLost
	}
	return q.Where("runner_token = ? AND runner_expires_at > "+r.runnerClock(), token), nil
}

// CheckCloudAgentRunner also protects writes to child tables. Call inside
// the same transaction, after acquiring the normal Agent storage locks.
func (r *Repository) CheckCloudAgentRunner(userID, runID string) error {
	if _, _, bound := CloudAgentRunnerFromContext(r.RequestContext()); !bound {
		return nil
	}
	q, err := r.runnerWrite(r.db.Model(&model.CloudAgentExecution{}), userID, runID)
	if err != nil {
		return err
	}
	var row model.CloudAgentExecution
	err = q.Select("id").Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("id = ? AND user_id = ?", runID, userID).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || runnerStopped(r.RequestContext()) {
		return ErrCloudAgentRunnerLost
	}
	return err
}

// ValidateCloudAgentRunner is for a runner-only entry point. Unlike ordinary
// user operations a callback without an owner is never eligible.
func (r *Repository) ValidateCloudAgentRunner(ctx context.Context, userID, runID string) error {
	if _, _, bound := CloudAgentRunnerFromContext(ctx); !bound {
		return ErrCloudAgentRunnerLost
	}
	return r.WithContext(ctx).CheckCloudAgentRunner(userID, runID)
}
