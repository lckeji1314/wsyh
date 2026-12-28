package prompts

import (
	_ "embed"
	"encoding/json"
	"strings"
)

// 复刻工作台和 MCP 共用一份静态规则。动态证据、用户内容和能力限制由各自调用方绑定。
//
//go:embed remake_rules.json
var remakeRuleData []byte

var remakeRuleBook = func() map[string]string {
	var rules map[string]string
	if err := json.Unmarshal(remakeRuleData, &rules); err != nil {
		panic(err)
	}
	return rules
}()

// RemakeRules 按调用顺序拼接适用的规则，同一条规则只输出一次。
func RemakeRules(keys ...string) string {
	lines := make([]string, 0, len(keys))
	seen := make(map[string]bool, len(keys))
	for _, key := range keys {
		if line := remakeRuleBook[key]; line != "" && !seen[key] {
			lines = append(lines, line)
			seen[key] = true
		}
	}
	return strings.Join(lines, "\n")
}
