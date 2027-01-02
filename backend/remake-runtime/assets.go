// Package remakeruntime supplies the reviewed, offline host implementation.
// No interpreter, weights, examples, media, dictionaries or fonts are embedded.
package remakeruntime

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"os"
	"sync"
)

// Keep the peer manifests and license notices alongside their exact source bytes.
// The product adapter is a separate host extension, outside the 5.1 peer manifest.
//
//go:embed *.py */*.py products/v4/*.py all:runtime all:rights all:rights42 CHANGES*.md NOTICE
var files embed.FS

var Version = sync.OnceValue(func() string {
	h := sha256.New()
	err := fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := files.ReadFile(name)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(b)
		h.Write([]byte(name))
		h.Write([]byte{0})
		h.Write(sum[:])
		return nil
	})
	if err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
})

// Install writes only to an empty directory inside the caller's private workspace.
func Install(dir string) error {
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	return os.CopyFS(dir, files)
}
