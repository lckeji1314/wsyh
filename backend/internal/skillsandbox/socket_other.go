//go:build !linux

package skillsandbox

import (
	"context"
	"encoding/json"
)

// Never substitute a native interpreter on unsupported systems.
func Execute(context.Context, Request) (json.RawMessage, error) { return nil, ErrUnavailable }
func Serve(context.Context) error                               { return ErrUnavailable }
