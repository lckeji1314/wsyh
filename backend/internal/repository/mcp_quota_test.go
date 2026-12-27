package repository

import (
	"errors"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
)

func TestMCPReceiptBudgetAcrossDatabaseConnections(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			if err := a.db.AutoMigrate(&model.MCPConnection{}, &model.MCPConnectionGrant{}, &model.MCPToolExecution{}, &model.MCPStorageUsage{}); err != nil {
				t.Fatal(err)
			}
			initial := MCPStorageLimitBytes - MCPResultLimitBytes - 1024
			if err := a.db.Create(&model.MCPStorageUsage{UserID: "user", Bytes: initial}).Error; err != nil {
				t.Fatal(err)
			}
			start := make(chan struct{})
			results := make(chan error, 2)
			var wg sync.WaitGroup
			for i, repo := range []*Repository{a, b} {
				wg.Go(func() {
					<-start
					results <- repo.Transaction(func(tx *Repository) error {
						if err := tx.LockMCPQuota("user"); err != nil {
							return err
						}
						_, _, err := tx.ClaimMCPExecution(&model.MCPToolExecution{ID: string(rune('a' + i)), UserID: "user", RunID: "run", ConnectionID: "connection", Status: "running"})
						return err
					})
				})
			}
			close(start)
			wg.Wait()
			close(results)
			var succeeded, rejected int
			for err := range results {
				if err == nil {
					succeeded++
				} else if errors.Is(err, ErrMCPStorageQuota) {
					rejected++
				} else {
					t.Fatal(err)
				}
			}
			var count int64
			if err := a.db.Model(&model.MCPToolExecution{}).Count(&count).Error; err != nil {
				t.Fatal(err)
			}
			used, err := a.MCPStoredBytes("user")
			if err != nil || succeeded != 1 || rejected != 1 || count != 1 || used != MCPStorageLimitBytes {
				t.Fatalf("budget race: successful=%d rejected=%d count=%d used=%d err=%v", succeeded, rejected, count, used, err)
			}
		})
	}
}

func TestMCPClientConsentIsolation(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			r, other := agentLifecycleRepositories(t, driver)
			if err := r.db.AutoMigrate(&model.MCPAccessToken{}, &model.MCPClientCredential{}, &model.MCPClientConsent{}, &model.MCPWorkAction{}); err != nil {
				t.Fatal(err)
			}
			now := time.Now().UTC().Truncate(time.Second)
			expiry := now.Add(time.Hour)
			policy := model.MCPAccessToken{ID: "source", UserID: "owner", Name: "test", TrustMode: true, Revision: 3, TokenHash: "source", ScopesJSON: "[]", ExpiresAt: expiry}
			if err := r.db.Create(&policy).Error; err != nil {
				t.Fatal(err)
			}
			for _, id := range []string{"a", "b"} {
				client := model.MCPClientCredential{ID: id, UserID: "owner", TokenID: "source", Name: "agent", TokenHash: id}
				if err := r.db.Create(&client).Error; err != nil {
					t.Fatal(err)
				}
			}
			pending := model.MCPClientConsent{ID: "first", UserID: "owner", TokenID: "source", CredentialID: "a", TokenRevision: 3, Feature: "connection", Status: "pending", ExpiresAt: expiry}
			if err := r.CreateMCPClientConsent(&pending); err != nil {
				t.Fatal(err)
			}
			if _, err := other.MCPClientConsent("another", pending.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("unexpected cross-user result: %v", err)
			}
			for _, id := range []string{"a", "b"} {
				rows, err := other.MCPClientConsents("owner", "source", id, 3, now)
				if err != nil || len(rows) != map[string]int{"a": 1, "b": 0}[id] {
					t.Fatalf("credential %s consents: %d %v", id, len(rows), err)
				}
			}
			pending.Status, pending.DecidedAt = "once", &now
			if err := r.UpdateMCPClientConsent(&pending, "pending"); err != nil {
				t.Fatal(err)
			}
			if err := other.UpdateMCPClientConsent(&pending, "pending"); !errors.Is(err, ErrCreationConflict) {
				t.Fatalf("replayed decision: %v", err)
			}
			pending.Status = "consumed"
			if err := other.UpdateMCPClientConsent(&pending, "once"); err != nil {
				t.Fatal(err)
			}
			if err := r.UpdateMCPClientConsent(&pending, "once"); !errors.Is(err, ErrCreationConflict) {
				t.Fatalf("replayed one-use grant: %v", err)
			}
			pending.ID, pending.Status, pending.DecidedAt = "second", "pending", nil
			if err := r.CreateMCPClientConsent(&pending); err != nil {
				t.Fatal(err)
			}
			visible, err := other.MCPUserClientConsents("owner", now)
			if err != nil || len(visible) != 1 || visible[0].ID != "second" {
				t.Fatalf("owner consent inventory: count=%d err=%v", len(visible), err)
			}
			for _, work := range []model.MCPWorkAction{
				{ID: "cancel", CredentialID: "a", Status: "pending"},
				{ID: "file", CredentialID: "a", Status: "awaiting_web"},
				{ID: "paid", CredentialID: "a", Status: "submitted"},
				{ID: "unrelated", CredentialID: "b", Status: "pending"},
			} {
				work.UserID, work.SourceID, work.SourceType = "owner", "source", "mcp"
				work.IdempotencyKey, work.ArgumentsJSON, work.ExpiresAt = work.ID, "{}", expiry
				if err := r.db.Create(&work).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := other.RevokeMCPTrustClient("owner", "wrong", "a", now); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("wrong parent credential: %v", err)
			}
			if err := r.RevokeMCPTrustClient("owner", "source", "a", now); err != nil {
				t.Fatal(err)
			}
			clients, err := other.MCPTrustClients("owner")
			if err != nil || len(clients) != 1 || clients[0].ID != "b" || clients[0].TokenHash != "" {
				t.Fatalf("expected only the other installation: %d %v", len(clients), err)
			}
			row, err := other.MCPClientConsent("owner", pending.ID)
			if err != nil || row.Status != "revoked" {
				t.Fatalf("request not revoked: %v", err)
			}
			for id, want := range map[string]string{"cancel": "revoked", "file": "revoked", "paid": "submitted", "unrelated": "pending"} {
				got, err := other.MCPWorkAction("owner", id)
				if err != nil || got.Status != want || (got.ArgumentsJSON == "") != (want == "revoked") {
					t.Fatalf("unexpected %s work after revocation: %v", id, err)
				}
			}
			pending.ID, pending.CredentialID = "new", "b"
			if err := r.CreateMCPClientConsent(&pending); err != nil {
				t.Fatal(err)
			}
			if err := r.db.Model(&policy).UpdateColumn("revision", 4).Error; err != nil {
				t.Fatal(err)
			}
			rows, err := other.MCPClientConsents("owner", "source", "b", 3, now)
			if err != nil || len(rows) != 0 {
				t.Fatalf("old policy still grants access: %d %v", len(rows), err)
			}
			if err := r.CleanupMCPClientConsents(expiry, 5); err != nil {
				t.Fatal(err)
			}
			row, err = other.MCPClientConsent("owner", "new")
			if err != nil || row.Status != "expired" {
				t.Fatalf("expired request not retired: %v", err)
			}
			if err := r.CleanupMCPClientConsents(expiry.Add(8*24*time.Hour), 1); err != nil {
				t.Fatal(err)
			}
			var count int64
			if err := other.db.Model(&model.MCPClientConsent{}).Count(&count).Error; err != nil || count != 2 {
				t.Fatalf("cleanup should remove one old row: %d %v", count, err)
			}
		})
	}
}

func TestMCPClientCredentialReceiptScope(t *testing.T) {
	r, _ := agentLifecycleRepositories(t, "sqlite")
	if err := r.db.AutoMigrate(&model.MCPOperation{}, &model.MCPWorkAction{}); err != nil {
		t.Fatal(err)
	}
	if err := r.db.Create(&model.CanvasProject{ID: "canvas", UserID: "owner", Title: "canvas", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	for _, id := range []string{"legacy", "a", "b", "website"} {
		receipt := model.MCPOperation{ID: id, UserID: "owner", TokenID: "token", CredentialID: id, CanvasID: "canvas",
			ToolName: "generate_media", IdempotencyKey: id, Status: model.MCPOperationPendingApproval, ExpiresAt: now.Add(time.Hour)}
		if id == "legacy" {
			receipt.CredentialID = ""
		}
		if id != "website" {
			if err := r.db.Create(&receipt).Error; err != nil {
				t.Fatal(err)
			}
		}
		if err := r.db.Create(&model.Task{ID: id, UserID: "owner", ProjectID: "canvas", GenerationID: id, Type: "canvas_image"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, client := range []string{"a", "b", ""} {
		want := client
		if client == "" {
			want = "legacy"
		}
		page, err := r.ListMCPOperations("owner", "token", nil, false, 1, client)
		if err != nil || len(page.Items) != 1 || page.PendingCount != 1 || page.Items[0].ID != want {
			t.Fatalf("wrong operation page for %q: %+v err=%v", client, page, err)
		}
		tasks, err := r.MCPTaskSummaries("owner", "canvas", nil, 1, client)
		if err != nil || len(tasks) != 2 {
			t.Fatalf("task count for %q: %d err=%v", client, len(tasks), err)
		}
		for _, task := range tasks {
			if task.ID != "website" && task.ID != want {
				t.Fatalf("client %q could read another installation's task", client)
			}
		}
	}
	ids, err := r.MCPUnsubmittedGenerationIDs("owner", "token", "a")
	if err != nil || len(ids) != 1 || ids[0] != "a" {
		t.Fatalf("wrong credential invalidation set: %v %v", ids, err)
	}
	ids, err = r.MCPUnsubmittedGenerationIDs("owner", "token")
	if err != nil || len(ids) != 3 {
		t.Fatalf("wrong policy invalidation set: %v %v", ids, err)
	}
	for _, work := range []model.MCPWorkAction{
		{ID: "waiting", CredentialID: "a", SourceRevision: 2, ToolName: "transfer_export", Status: "awaiting_web"},
		{ID: "other", CredentialID: "b", SourceRevision: 2, ToolName: "transfer_export", Status: "pending"},
		{ID: "previous", CredentialID: "a", SourceRevision: 1, ToolName: "transfer_export", Status: "pending"},
		{ID: "different", CredentialID: "a", SourceRevision: 2, ToolName: "persona_save", Status: "pending"},
		{ID: "accepted", CredentialID: "a", SourceRevision: 2, ToolName: "transfer_export", Status: "submitted"},
	} {
		work.UserID, work.SourceType, work.SourceID = "owner", "mcp", "token"
		work.IdempotencyKey, work.ArgumentsJSON, work.ExpiresAt = work.ID, "{}", now.Add(time.Hour)
		if err := r.db.Create(&work).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := r.RevokeMCPFeatureWork("owner", "token", "a", 2, []string{"transfer_export"}, now); err != nil {
		t.Fatal(err)
	}
	for id, status := range map[string]string{"waiting": "revoked", "other": "pending", "previous": "pending", "different": "pending", "accepted": "submitted"} {
		row, err := r.MCPWorkAction("owner", id)
		if err != nil || row.Status != status || (row.ArgumentsJSON == "") != (status == "revoked") {
			t.Fatalf("unexpected feature revocation for %s: %v", id, err)
		}
	}
}
