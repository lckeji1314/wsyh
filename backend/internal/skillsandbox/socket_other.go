//go:build !linux

package skillsandbox

import (
	"context"
	"encoding/json"
)

// Never substitute a native interpreter on unsupported systems.
func Enabled() bool                                  { return false }
func Check(context.Context, Request) (string, error) { return "", ErrUnavailable }
func Execute(context.Context, Request, string, int64) (json.RawMessage, error) {
	return nil, ErrUnavailable
}
func Serve(context.Context) error { return ErrUnavailable }
