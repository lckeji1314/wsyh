package app

import "regexp"

var ecommerceSkillLink = regexp.MustCompile("\\]\\(<?([^\\r\\n)]+)>?\\)|`([^`\\r\\n]+\\.(?:md|markdown|txt))`")

func ecommerceSkillReferences(from, body string, files map[string]bool) []string {
	return skillTextReferences(from, body, files)
}

// ecommerceSkillContext 是 skillContext 的向后兼容别名
func (s *Service) ecommerceSkillContext(userID, id string, entry *SkillPackageFileContent) (string, error) {
	return s.skillContext(userID, id, entry)
}
