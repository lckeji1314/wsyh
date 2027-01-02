//go:build !linux && !windows

package app

import "os/exec"

func startRemakeProcess(*exec.Cmd) (func(), error) { return nil, errRemakeUnavailable }
