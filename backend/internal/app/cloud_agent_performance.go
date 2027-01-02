package app

import (
	"os"
	"testing"
)

// The observer is scoped to one isolated service. No prompts, credentials,
// event bodies or SQL statements pass through this interface.
type agentStageObserver func(id, stage string)

// SetAgentStageObserverForTest is enabled only by the opt-in local benchmark.
func (s *Service) SetAgentStageObserverForTest(fn func(string, string)) func() {
	if s == nil || !testing.Testing() || os.Getenv("YINGCE_AGENT_METRICS") != "1" || fn == nil {
		return func() {}
	}
	observer := agentStageObserver(fn)
	previous := s.agentStageObserver.Swap(&observer)
	return func() { s.agentStageObserver.CompareAndSwap(&observer, previous) }
}

func (s *Service) RecordAgentStage(id, stage string) {
	if s != nil {
		if observer := s.agentStageObserver.Load(); observer != nil {
			(*observer)(id, stage)
		}
	}
}
