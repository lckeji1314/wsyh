package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"text/tabwriter"

	"yingce/bridge/internal/cloudapi"
	"yingce/bridge/internal/identity"
)

type outputOpts struct {
	JSON  bool
	Quiet bool
}

// extractGlobalFlags strips --json, -q, --quiet anywhere in args so users and agents can write
// either `yc --json canvas list` or `yc canvas list --json`.
func extractGlobalFlags(args []string) (outputOpts, []string) {
	var opts outputOpts
	rest := make([]string, 0, len(args))
	stopParsing := false
	for _, a := range args {
		if stopParsing {
			rest = append(rest, a)
			continue
		}
		switch a {
		case "--":
			stopParsing = true
			rest = append(rest, a)
		case "--json":
			opts.JSON = true
		case "-q", "--quiet":
			opts.Quiet = true
		default:
			rest = append(rest, a)
		}
	}
	return opts, rest
}

// flag.FlagSet stops at the first positional argument. Keep each flag with its
// value so both "get ID --wait" and "get --wait ID" parse the same way.
func parseFlags(fs *flag.FlagSet, args []string, maxPositional int) error {
	var flags, positional []string
	seen := make(map[string]bool)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if arg == "-" || !strings.HasPrefix(arg, "-") {
			positional = append(positional, arg)
			continue
		}
		name, _, inline := strings.Cut(strings.TrimPrefix(arg[1:], "-"), "=")
		f := fs.Lookup(name)
		if f == nil {
			if name == "help" || name == "h" {
				fs.Usage()
				return badArgs("%v", flag.ErrHelp)
			}
			return badArgs("%s 不支持选项 %s", fs.Name(), arg)
		}
		if seen[name] {
			return badArgs("请勿重复指定 --%s", name)
		}
		seen[name] = true
		flags = append(flags, arg)
		if b, ok := f.Value.(interface{ IsBoolFlag() bool }); inline || ok && b.IsBoolFlag() {
			continue
		}
		i++
		if i >= len(args) || strings.HasPrefix(args[i], "--") {
			return badArgs("请为 --%s 指定参数值", name)
		}
		flags = append(flags, args[i])
	}
	if len(positional) > maxPositional {
		return badArgs("%s 最多接受 %d 个位置参数", fs.Name(), maxPositional)
	}
	for _, arg := range positional {
		if strings.TrimSpace(arg) == "" {
			return badArgs("%s 的位置参数不能为空", fs.Name())
		}
	}
	if err := fs.Parse(append(append(flags, "--"), positional...)); err != nil {
		return badArgs("%v", err)
	}
	return nil
}

func printJSON(v any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return err
	}
	_, err := os.Stdout.Write(buf.Bytes())
	return err
}

func printRawJSON(raw json.RawMessage) error {
	var out bytes.Buffer
	if err := json.Indent(&out, raw, "", "  "); err != nil {
		fmt.Println(string(raw))
		return nil
	}
	out.WriteByte('\n')
	_, err := os.Stdout.Write(out.Bytes())
	return err
}

func newTabWriter() *tabwriter.Writer {
	return tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
}

func newCloudClient() (*identity.Store, *cloudapi.Client, error) {
	store, err := openStore()
	if err != nil {
		return nil, nil, err
	}
	return store, cloudapi.New(store), nil
}

func readContentSource(inline, filePath string) (string, error) {
	file := strings.TrimSpace(filePath)
	if file == "" && strings.TrimSpace(inline) != "-" {
		return inline, nil
	}
	input := os.Stdin
	if file != "" && file != "-" {
		f, err := os.Open(filePath)
		if err != nil {
			return "", err
		}
		defer f.Close()
		input = f
	}
	// Read one extra byte so a long piped manuscript is never saved as a partial draft.
	const maxBytes = 8 << 20
	raw, err := io.ReadAll(io.LimitReader(input, maxBytes+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxBytes {
		return "", badArgs("正文超过 8 MiB，请缩短后重试")
	}
	return string(raw), nil
}

func strFromMap(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key]; ok && v != nil {
		switch s := v.(type) {
		case string:
			return s
		case float64:
			if s == float64(int64(s)) {
				return fmt.Sprintf("%d", int64(s))
			}
			return fmt.Sprintf("%.2f", s)
		default:
			return fmt.Sprintf("%v", v)
		}
	}
	return ""
}

func truncateDisplay(s string, maxRunes int) string {
	s = strings.ReplaceAll(strings.TrimSpace(s), "\n", " ")
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}

func badArgs(format string, args ...any) error {
	return &cloudapi.APIError{
		StatusCode: 400,
		Reason:     "INVALID_ARGS",
		Message:    fmt.Sprintf(format, args...),
	}
}
