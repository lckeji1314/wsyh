package app

import (
	"os/exec"
	"unsafe"

	"golang.org/x/sys/windows"
)

// A venv executable can itself be a launcher. Suspend it before assignment,
// so neither the interpreter nor any decoder can escape the job.
func startRemakeProcess(cmd *exec.Cmd) (func(), error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	release := func() { _ = windows.TerminateJobObject(job, 137); _ = windows.CloseHandle(job) }
	var limit windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limit.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_JOB_MEMORY
	limit.JobMemoryLimit = 1 << 30
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limit)), uint32(unsafe.Sizeof(limit))); err != nil {
		release()
		return nil, err
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED | windows.BELOW_NORMAL_PRIORITY_CLASS
	if err = cmd.Start(); err != nil {
		release()
		return nil, err
	}
	if err = attachRemakeProcess(job, uint32(cmd.Process.Pid)); err != nil {
		_ = cmd.Process.Kill()
		release()
		_ = cmd.Wait()
		return nil, err
	}
	return release, nil
}

func attachRemakeProcess(job windows.Handle, pid uint32) error {
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	if err = windows.AssignProcessToJobObject(job, process); err != nil {
		return err
	}
	threads, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(threads)
	var t windows.ThreadEntry32
	t.Size = uint32(unsafe.Sizeof(t))
	for err = windows.Thread32First(threads, &t); err == nil; err = windows.Thread32Next(threads, &t) {
		if t.OwnerProcessID != pid {
			continue
		}
		thread, e := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, t.ThreadID)
		if e != nil {
			return e
		}
		defer windows.CloseHandle(thread)
		_, e = windows.ResumeThread(thread)
		return e
	}
	return err
}
