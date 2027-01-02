package app

import (
	"context"
	"time"
)

// 补片需要读取媒体，不在持有作品排产租约时执行。重启后先核查已派出的任务。
func (s *Service) startDramaRetakeScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(dramaTickInterval)
		defer ticker.Stop()
		for ctx.Err() == nil {
			if !s.IsDraining() {
				s.tickDramaRetakes(ctx)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}
