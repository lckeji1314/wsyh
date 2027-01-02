package runtime

import (
	"errors"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Older installations may have left a directory with a permissive inherited
// ACL. Do not change permissions on, or sweep, a pre-existing shared directory.
const defaultRunRoot = "yingce-agent-runs-private"

var (
	agentKernel       = windows.NewLazySystemDLL("kernel32.dll")
	agentMemoryStatus = agentKernel.NewProc("GlobalMemoryStatusEx")
	agentSystemTimes  = agentKernel.NewProc("GetSystemTimes")
)

func init() { readPressure = windowsPressure }

func windowsPressure() pressureSample {
	var status struct {
		Length, MemoryLoad                                                                                   uint32
		TotalPhys, AvailPhys, TotalPageFile, AvailPageFile, TotalVirtual, AvailVirtual, AvailExtendedVirtual uint64
	}
	status.Length = uint32(unsafe.Sizeof(status))
	if ok, _, _ := agentMemoryStatus.Call(uintptr(unsafe.Pointer(&status))); ok == 0 {
		return pressureSample{}
	}
	var idle, kernel, user uint64
	if ok, _, _ := agentSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user))); ok == 0 || kernel < idle {
		return pressureSample{}
	}
	return pressureSample{at: time.Now(), total: status.TotalPhys, available: status.AvailPhys, busy: kernel - idle + user, ticks: kernel + user}
}

func runtimeProcessAlive(pid int) bool {
	if pid <= 0 || uint64(pid) > 1<<32-1 {
		return true
	}
	process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		// Access denied or unknown liveness must never justify deletion.
		return !errors.Is(err, windows.ERROR_INVALID_PARAMETER)
	}
	defer windows.CloseHandle(process)
	status, err := windows.WaitForSingleObject(process, 0)
	return err != nil || status != windows.WAIT_OBJECT_0
}

func ensureRunRoot(path string) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	sid := user.User.Sid.String()
	// Create with the final owner-only DACL atomically. OI/CI extend it to
	// the child session directories and files created by Go and Node.
	sd, err := windows.SecurityDescriptorFromString("O:" + sid + "D:P(A;OICI;FA;;;" + sid + ")")
	if err != nil {
		return err
	}
	sa := &windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	return ensureRunRootComponents(filepath.Clean(path), sa)
}

func ensureRunRootComponents(path string, sa *windows.SecurityAttributes) error {
	if parent := filepath.Dir(path); parent != path {
		if err := ensureRunRootComponents(parent, sa); err != nil {
			return err
		}
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	attr, err := windows.GetFileAttributes(name)
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
		if err = windows.CreateDirectory(name, sa); err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			return err
		}
		attr, err = windows.GetFileAttributes(name)
	}
	if err != nil {
		return err
	}
	if attr&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("Agent temporary path must contain only regular directories")
	}
	return nil
}

// Windows FileMode does not express filesystem access. Reject null DACLs,
// reparse points, and any grant other than the service account itself.
func privateRunPath(path string, info os.FileInfo) bool {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	attr, err := windows.GetFileAttributes(name)
	if err != nil || attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return false
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return false
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(user.User.Sid) {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount == 0 {
		return false
	}
	inheritable := false
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		if !owner.Equals((*windows.SID)(unsafe.Pointer(&ace.SidStart))) {
			return false
		}
		const both = windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
		if ace.Header.AceFlags&both == both && ace.Header.AceFlags&windows.NO_PROPAGATE_INHERIT_ACE == 0 {
			inheritable = true
		}
	}
	return !info.IsDir() || inheritable
}
