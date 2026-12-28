// Separate host service. Never launched by the application or the Agent.
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"

	"yingce/backend/internal/skillsandbox"
)

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := skillsandbox.Serve(ctx); err != nil {
		log.Fatal("skill sandbox unavailable: verify the isolation runtime, socket, and approvals")
	}
}
