package prompts

import (
	_ "embed"
	"encoding/json"
	"strings"
)

// 数字人网页与 MCP 共用静态制作规则。人物、素材和台词只从本次创作快照读取。
//
//go:embed persona_rules.json
var personaRuleData []byte

var personaRuleBook = func() map[string]string {
	var rules map[string]string
	if err := json.Unmarshal(personaRuleData, &rules); err != nil {
		panic(err)
	}
	return rules
}()

// PersonaRules 按当前制作方式选择规则，不把形象描述或参考资料带入配音原文。
func PersonaRules(keys ...string) string {
	lines := make([]string, 0, len(keys))
	for _, key := range keys {
		if line := personaRuleBook[key]; line != "" {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}
