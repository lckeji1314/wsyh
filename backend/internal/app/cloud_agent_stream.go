package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Publish upstream deltas to the same durable, revisioned transcript used by
// Agent SSE/replay. Each flush re-reads state; never overwrite a scheduler's
// checkpoint with the snapshot from when the model request started.
func newCloudAgentStreamPublisher(s *Service, userID, taskID, kind string) *taskTextStreamPublisher {
	p := newTaskTextStreamPublisher(s, userID, taskID)
	p.firstText = kind == "assistant_delta"
	first := p.firstText
	written := 0
	p.sink = func(delta string) error {
		remaining := 32000 - written
		if remaining <= 0 {
			return nil
		}
		if len(delta) > remaining {
			delta = delta[:remaining]
			for !utf8.ValidString(delta) {
				delta = delta[:len(delta)-1]
			}
		}
		if delta == "" {
			return nil
		}
		measure := first && strings.TrimSpace(delta) != ""
		if measure {
			s.RecordAgentStage(taskID, "delta_flush_start")
		}
		for attempt := 0; attempt < 3; attempt++ {
			run, err := s.repo.CloudAgentVersionForActiveTask(userID, taskID)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			emitted := false
			err = s.repo.MutateCloudAgent(userID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
				state, err := cloudAgentDecode(current)
				if err != nil {
					return err
				}
				if state.ActiveTaskID != taskID || (current.Status != "running" && current.Status != "queued") {
					return nil
				}
				messageID := taskID
				if kind == "reasoning_delta" {
					messageID += ":reasoning"
				}
				state.event(run.ID, kind, map[string]any{"messageId": messageID, "text": delta})
				emitted = true
				return cloudAgentSave(current, &state)
			})
			if errors.Is(err, repository.ErrCreationConflict) {
				continue
			}
			if err == nil && emitted {
				written += len(delta)
				if measure {
					s.RecordAgentStage(taskID, "delta_committed")
					first = false
				}
			}
			return err
		}
		return repository.ErrCreationConflict
	}
	return p
}

// A signal only asks the subscriber to read its own authoritative revision.
// No event text, user identity, grants or cursor can arrive via this channel.
const agentStreamTopic = "yingce:agent:wake:v1"

type agentStreamHub struct {
	mu     sync.Mutex
	rooms  map[string]map[chan struct{}]struct{}
	id     string
	out    chan string
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func agentStreamRoom(userID, runID string) string {
	digest := sha256.Sum256([]byte(userID + "\x00" + runID))
	return hex.EncodeToString(digest[:])
}

func (s *Service) initAgentStream() {
	h := &agentStreamHub{rooms: make(map[string]map[chan struct{}]struct{}), id: newID()}
	s.agentStream = h
	s.repo = s.repo.WithAgentChangeNotifier(h.changed)
	if client := s.coordinator.Redis(); client != nil {
		ctx, cancel := context.WithCancel(context.Background())
		h.cancel, h.out = cancel, make(chan string, 128)
		h.wg.Go(func() { h.receive(ctx, client) })
		h.wg.Go(func() { h.publish(ctx, client) })
	}
}

func (h *agentStreamHub) close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.rooms = nil
	h.mu.Unlock()
	if h.cancel != nil {
		h.cancel()
		h.wg.Wait()
	}
}

// WatchCloudAgentRun is called after the initial authorized read. The handler
// rechecks the revision before waiting, including on the very first page.
func (s *Service) WatchCloudAgentRun(userID, runID string) (<-chan struct{}, func()) {
	h := s.agentStream
	if h == nil || userID == "" || runID == "" {
		return nil, func() {}
	}
	room := agentStreamRoom(userID, runID)
	ch := make(chan struct{}, 1)
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.rooms == nil {
		return nil, func() {}
	}
	if h.rooms[room] == nil {
		h.rooms[room] = make(map[chan struct{}]struct{})
	}
	h.rooms[room][ch] = struct{}{}
	return ch, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.rooms[room], ch)
		if len(h.rooms[room]) == 0 {
			delete(h.rooms, room)
		}
	}
}

func (h *agentStreamHub) wake(room string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.rooms[room] {
		select {
		case ch <- struct{}{}:
		default: // one pending revision check covers any number of new events
		}
	}
}

func (h *agentStreamHub) changed(userID, runID string, revision int64) {
	room := agentStreamRoom(userID, runID)
	h.wake(room)
	if h.out != nil {
		select {
		case h.out <- h.id + ":" + room + ":" + strconv.FormatInt(revision, 10):
		default: // bounded, best effort; database polling remains authoritative
		}
	}
}

func (h *agentStreamHub) publish(ctx context.Context, client *redis.Client) {
	for {
		select {
		case <-ctx.Done():
			return
		case data := <-h.out:
			send, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
			_ = client.Publish(send, agentStreamTopic, data).Err()
			cancel()
		}
	}
}

func (h *agentStreamHub) receive(ctx context.Context, client *redis.Client) {
	sub := client.Subscribe(ctx, agentStreamTopic)
	defer sub.Close()
	messages := sub.Channel()
	for {
		select {
		case <-ctx.Done():
			return
		case message, ok := <-messages:
			if !ok {
				return
			}
			source, rest, ok := strings.Cut(message.Payload, ":")
			if !ok || source == h.id {
				continue
			}
			room, version, ok := strings.Cut(rest, ":")
			if revision, err := strconv.ParseInt(version, 10, 64); ok && len(room) == 64 && err == nil && revision > 0 {
				h.wake(room)
			}
		}
	}
}
