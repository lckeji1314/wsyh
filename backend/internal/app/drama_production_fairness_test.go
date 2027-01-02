package app

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// 即使前一页的作品都由另一个健康实例持续续租，新作品仍应占到本轮空闲的排产名额。
func TestDramaProductionStressReservedWindowAllowsNextProject(t *testing.T) {
	s, fake := newDramaTestService(t)
	const busyUser = "leased-drama-owner"
	if err := fake.db.Create(&model.User{ID: busyUser, Username: busyUser, Email: "leased-drama@example.com", Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour)
	leased := make([]string, dramaProjectsPerTick)
	for i := range leased {
		id := newID()
		leased[i] = id
		stamp := past.Add(time.Duration(i) * time.Second)
		project := model.Project{ID: id, UserID: busyUser, Name: fmt.Sprintf("持租作品%d", i+1), Type: "short-drama", Status: model.ProjectStatusActive, Revision: 1, CreatedAt: stamp, UpdatedAt: stamp}
		row := model.DramaProduction{ProjectID: id, UserID: busyUser, Status: model.DramaStatusRunning, Stage: model.DramaStageBible, Revision: 1, CreatedAt: stamp, UpdatedAt: stamp}
		if err := s.repo.CreateDramaProject(&project, nil, &row); err != nil {
			t.Fatal(err)
		}
		if ok, err := s.repo.ClaimDramaSchedule(id, "holder", time.Now().Add(dramaLeaseTTL)); err != nil || !ok {
			t.Fatalf("claim %d: ok=%v err=%v", i, ok, err)
		}
	}
	next := createProductionStressBoard(t, s, fake, "usr-drama", 1, 1, DramaMediaAuto)
	for range 2 {
		for _, id := range leased {
			if err := s.repo.RenewDramaSchedule(id, "holder", time.Now().Add(dramaLeaseTTL)); err != nil {
				t.Fatal(err)
			}
		}
		s.tickDramaProductions(context.Background())
	}
	p, err := s.repo.DramaProduction(next.Project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if p.LastTickAt == nil {
		t.Fatalf("project %d starved behind %d valid schedule leases after two scans", len(leased)+1, len(leased))
	}
	for _, req := range fake.requests {
		if req.ProjectID != next.Project.ID {
			t.Fatalf("dispatched another owner's leased project %s", req.ProjectID)
		}
	}
	if err := s.repo.ReleaseDramaSchedule(leased[0], "holder"); err != nil {
		t.Fatal(err)
	}
	ready, err := s.repo.RunningDramaProductions(dramaProjectsPerTick)
	if err != nil || len(ready) != 2 || ready[0].ProjectID != leased[0] || ready[1].ProjectID != next.Project.ID {
		t.Fatalf("released lease must restore eligibility in original order: ready=%d err=%v", len(ready), err)
	}
}

// 两名用户各有同名作品，排产扫描数超过一页。只串行化替身记录和 SQLite 写连接；
// 取作品、认领、规划与回填由两个并发的真实调度循环竞争。
func TestDramaProductionStressConcurrentProjects(t *testing.T) {
	s, fake := newDramaTestService(t)
	const second = "second-drama"
	if err := fake.db.Create(&model.User{ID: second, Username: second, Email: "second-drama@example.com", Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	const pairs = 2
	var projects []DramaSummary
	owners := make(map[string]string)
	for i := range dramaProjectsPerTick/2 + 1 {
		media := DramaMediaAuto
		if i == 0 {
			media = DramaMediaManual
		}
		for _, owner := range []string{"usr-drama", second} {
			summary := createNamedDramaStressBoard(t, s, fake, owner, fmt.Sprintf("双线%d", i), 1, pairs, media)
			projects = append(projects, summary)
			if media == DramaMediaAuto {
				owners[summary.Project.ID] = owner
			}
		}
	}
	pool, err := fake.db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	var mu sync.Mutex
	s.dramaTaskHook = func(user string, req CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
		mu.Lock()
		defer mu.Unlock()
		return fake.submit(user, req, timeline)
	}
	started := time.Now()
	for round := range 10 {
		gate := make(chan struct{})
		var group sync.WaitGroup
		for range 2 {
			group.Go(func() {
				<-gate
				s.tickDramaProductions(t.Context())
			})
		}
		close(gate)
		group.Wait()
		if round == 2 {
			var untouched int64
			if err := fake.db.Model(&model.DramaProduction{}).Where("last_tick_at IS NULL").Count(&untouched).Error; err != nil || untouched != 0 {
				t.Fatalf("%d projects still starved after six scans: %v", untouched, err)
			}
		}
	}
	for _, p := range projects {
		segments, err := s.repo.DramaSegments(p.Episodes[0].ID)
		if err != nil || len(segments) != pairs {
			t.Fatalf("missing segments: %s: %d, %v", p.Project.ID, len(segments), err)
		}
		owner, authorized := owners[p.Project.ID]
		for _, segment := range segments {
			if !authorized {
				if segment.VideoResourceID != "" || segment.VideoStatus == model.DramaMediaRunning || segment.VideoStatus == model.DramaMediaQueued {
					t.Fatalf("manual project generated without release: %s", p.Project.ID)
				}
				continue
			}
			if !dramaSegmentVideoDone(segment) {
				t.Fatalf("starved project %s, segment %d state=%s", p.Project.ID, segment.SegmentIndex, segment.VideoStatus)
			}
			if _, err := s.repo.ResourceForUser(owner, segment.VideoResourceID); err != nil {
				t.Fatalf("output ownership: %v", err)
			}
		}
	}
	t.Logf("fairness projects=%d users=2 manual=%d schedulers=2 elapsed=%s", len(projects), len(projects)-len(owners), time.Since(started))
	assertDramaStressDispatches(t, fake, owners, pairs*len(owners))
}
