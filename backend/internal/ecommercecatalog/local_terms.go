package ecommercecatalog

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// The historical IDs and original parent chain stay in the embedded source
// for audit. Only the stable category can enter Lookup, Lineage or a plan.
type localTerm struct {
	category string
	label    string
}

var localTerms map[string][]localTerm

func loadLocalTerms() {
	data, err := files.ReadFile("data/local_terms.json.gz")
	if err != nil {
		panic(err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		panic(err)
	}
	defer reader.Close()
	var bundle struct {
		TargetVersion string
		Terms         []struct{ Category, Name, NameEn string }
	}
	if err := json.NewDecoder(reader).Decode(&bundle); err != nil {
		panic(err)
	}
	if bundle.TargetVersion != source.Version {
		panic("local product terms target a different taxonomy release")
	}
	localTerms = make(map[string][]localTerm, 2*len(bundle.Terms))
	for _, t := range bundle.Terms {
		if _, ok := byID[t.Category]; !ok {
			panic("local product term has no stable category: " + t.Category)
		}
		for _, name := range []string{t.Name, t.NameEn} {
			key := normalize(name)
			localTerms[key] = append(localTerms[key], localTerm{category: t.Category, label: name})
		}
	}
}

// Subject retains the item named by the seller, e.g. an earbud cleaning pen
// rather than every item in the official cleaning kit category.
func (m Match) Subject() string {
	if m.localName != "" {
		return m.localName
	}
	return m.Node.Name
}

func (m Match) LocalHint() string {
	if m.localName == "" {
		return ""
	}
	return "本地细分词「" + m.localName + "」仅辅助识别。以上级分类检索方法，按实际商品展示，不推断套装、配件或规格。\n"
}

func withinCategory(id, scope string) bool {
	if scope == "" {
		return true
	}
	for id != "" {
		if id == scope {
			return true
		}
		i, ok := byID[id]
		if !ok {
			return false
		}
		id = nodes[i].ParentID
	}
	return false
}

// Never split historical names into standalone aliases. A short or generic
// term needs a specific branch, and a tie across branches stays unresolved.
func localCandidate(term, scope string) (localTerm, bool) {
	items := localTerms[term]
	if len(items) == 0 {
		return localTerm{}, false
	}
	if n := utf8.RuneCountInString(term); n < 2 || (n < 3 && scope == "") {
		return localTerm{}, false
	}
	switch term {
	case "收纳盒", "storage cases", "一字拖", "slides":
		if scope == "" || nodes[byID[scope]].Depth < 3 {
			return localTerm{}, false
		}
	}
	for _, id := range byTerm[term] {
		if withinCategory(id, scope) {
			return localTerm{}, false
		}
	}
	if id, ok := aliases[term]; ok && withinCategory(id, scope) {
		return localTerm{}, false
	}
	var found localTerm
	for _, item := range items {
		if !withinCategory(item.category, scope) {
			continue
		}
		if found.category != "" && found.category != item.category {
			return localTerm{}, false
		}
		found = item
	}
	return found, found.category != ""
}

// A search may show multiple possible parents. Exactly one result per stable
// ID is returned even when many fine-grained labels match the query.
func localSearchRanks(query string) map[string]int {
	ranks := make(map[string]int)
	if query == "" {
		return ranks
	}
	for key, items := range localTerms {
		if !strings.Contains(key, query) {
			continue
		}
		rank := 1
		if key == query {
			rank = 3
		}
		for _, item := range items {
			ranks[item.category] = max(ranks[item.category], rank)
		}
	}
	return ranks
}
