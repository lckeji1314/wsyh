//go:build !linux

package skillsandbox

import "context"

// RunContainer 只允许在独立的 Linux 执行器中运行。
func RunContainer(context.Context, string, []byte) ([]byte, error) {
	return nil, ErrUnavailable
}
