package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

// Skill usage telemetry. Every Agent tool call already lands in the durable
// journal, so attribution needs no new table and no write path: we only read
// back what the runs already recorded. This answers the question the skill
// ecosystem otherwise cannot: after a skill is installed, is it ever used?

const (
	// A run window keeps the aggregation bounded; older runs stay in the journal
	// but are not re-scanned on every request.
	cloudAgentSkillUsageRunWindow = 200
	// Card paths are unbounded per pack, so the response only carries the hottest.
	cloudAgentSkillUsageTopCards = 5
)

// CloudAgentSkillUsage aggregates skill adoption for one user.
type CloudAgentSkillUsage struct {
	Evaluations      []AgentSkillEvaluation `json:"evaluations"`
	UnattributedRuns int                    `json:"unattributedRuns"`
	ScannedRuns      int                    `json:"scannedRuns"`
	// SearchCalls counts retrieval rounds, which are not attributable to a single
	// skill: one call ranks every enabled skill at once.
	SearchCalls int                         `json:"searchCalls"`
	Skills      []CloudAgentSkillUsageEntry `json:"skills"`
}

// CloudAgentSkillUsageEntry is one skill's adoption across the scanned runs.
type CloudAgentSkillUsageEntry struct {
	SkillID   string `json:"skillId"`
	SkillName string `json:"skillName,omitempty"`
	// RunsEnabled counts runs that loaded this skill.
	RunsEnabled int `json:"runsEnabled"`
	// SearchHits counts rounds in which this skill was returned as a match.
	SearchHits int `json:"searchHits"`
	ReadCalls  int `json:"readCalls"`
	// ReadFailures separates rejected reads (bad path, wrong skill) from reads
	// that actually returned content.
	ReadFailures int `json:"readFailures"`
	// EntryReads counts SKILL.md / directory listings; CardReads counts cards.
	// The ratio is the cost signal: entry reads mean the pack outline is still
	// being paid for even when only one card was wanted.
	EntryReads int                        `json:"entryReads"`
	CardReads  int                        `json:"cardReads"`
	TopCards   []CloudAgentSkillCardUsage `json:"topCards,omitempty"`
}

// CloudAgentSkillCardUsage is one card path and how often it was read.
type CloudAgentSkillCardUsage struct {
	Path  string `json:"path"`
	Count int    `json:"count"`
}

// CloudAgentSkillUsage reports how the caller's skills were actually used.
func (s *Service) CloudAgentSkillUsage(userID string, inRunScope ...string) (*CloudAgentSkillUsage, error) {
	admin, err := s.skillDomain().IsAdministrator(userID)
	if err != nil {
		return nil, err
	}
	if len(inRunScope) > 1 {
		return nil, BadAuthRequest("请指定一个对话轮次")
	}
	if len(inRunScope) == 1 {
		if err := validateCloudAgentID(inRunScope[0], "对话轮次", 80); err != nil {
			return nil, err
		}
	}
	counter := newSkillUsageCounter()
	samples := map[string]*skillEvaluationRun{}
	err = s.repo.VisitRecentCloudAgentEvents(userID, cloudAgentSkillUsageRunWindow, func(record model.CloudAgentEventRecord) error {
		var event CloudAgentEvent
		if err := json.Unmarshal([]byte(record.EventJSON), &event); err != nil {
			// A corrupt receipt makes the aggregate incomplete; do not report it as valid usage.
			return fmt.Errorf("decode Agent skill usage receipt: %w", err)
		}
		if event.RunID != "" && event.RunID != record.RunID {
			return fmt.Errorf("Agent 技能回执与执行轮次不匹配")
		}
		if event.Type != "tool_completed" && event.Type != "tool_failed" && event.Type != "delivery_updated" {
			return nil
		}
		event.RunID, event.Seq, event.CreatedAt = record.RunID, record.Sequence, record.CreatedAt
		counter.consume(event)
		recordSkillSamples(samples, event)
		return nil
	}, inRunScope...)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("对话轮次不存在")
	}
	if err != nil {
		return nil, err
	}
	usage := counter.result()
	if !admin {
		for i := range usage.Skills {
			usage.Skills[i].TopCards = nil
		}
		usage.Evaluations, usage.UnattributedRuns = aggregateAgentSkillSamples(samples, nil, false)
		return usage, nil
	}
	var billed []string
	for id, sample := range samples {
		if sample.singleVersion() {
			billed = append(billed, id)
		}
	}
	var totals map[string]CloudAgentBudgetTotals
	if len(billed) > 0 {
		totals, err = s.cloudAgentBudgetUsage(userID, billed)
		if err != nil {
			return nil, err
		}
	}
	usage.Evaluations, usage.UnattributedRuns = aggregateAgentSkillSamples(samples, totals, true)
	return usage, nil
}

// cloudAgentSkillUsageFromEvents aggregates one user's journal into per-skill
// adoption. It is pure so the attribution rules can be tested without a database.
func cloudAgentSkillUsageFromEvents(events []CloudAgentEvent) *CloudAgentSkillUsage {
	counter := newSkillUsageCounter()
	counter.consume(events...)
	return counter.result()
}

type skillUsageCounter struct {
	usage       *CloudAgentSkillUsage
	entries     map[string]*CloudAgentSkillUsageEntry
	cardCounts  map[string]map[string]int
	scannedRuns map[string]bool
	enabled     map[[2]string]bool
	lastLabel   map[string]skillLabelPosition
}

// Hot and archived runs use separate cursors. Match the chronological
// journal's tie break even when two labels share the same timestamp.
type skillLabelPosition struct {
	at  time.Time
	run string
	seq int
}

func (p skillLabelPosition) accepts(event CloudAgentEvent) bool {
	if !event.CreatedAt.Equal(p.at) {
		return event.CreatedAt.After(p.at)
	}
	return event.RunID > p.run || event.RunID == p.run && event.Seq >= p.seq
}

func newSkillUsageCounter() *skillUsageCounter {
	return &skillUsageCounter{
		usage:       &CloudAgentSkillUsage{Skills: []CloudAgentSkillUsageEntry{}, Evaluations: []AgentSkillEvaluation{}},
		entries:     map[string]*CloudAgentSkillUsageEntry{},
		cardCounts:  map[string]map[string]int{},
		scannedRuns: map[string]bool{},
		enabled:     map[[2]string]bool{},
		lastLabel:   map[string]skillLabelPosition{},
	}
}

func (c *skillUsageCounter) consume(events ...CloudAgentEvent) {
	usage, entries, cardCounts, scannedRuns, enabled := c.usage, c.entries, c.cardCounts, c.scannedRuns, c.enabled
	entry := func(skillID string) *CloudAgentSkillUsageEntry {
		if existing, ok := entries[skillID]; ok {
			return existing
		}
		created := &CloudAgentSkillUsageEntry{SkillID: skillID}
		entries[skillID] = created
		return created
	}
	markEnabled := func(runID, skillID string) {
		key := [2]string{runID, skillID}
		if !enabled[key] {
			enabled[key] = true
			entry(skillID).RunsEnabled++
		}
	}

	for _, event := range events {
		if event.Type != "tool_completed" && event.Type != "tool_failed" {
			continue
		}
		payload := event.Payload
		name, _ := payload["toolName"].(string)
		readFailed := event.Type == "tool_failed"
		if name == "drama_get_context" || name == "model_list" {
			result, _ := payload["result"].(map[string]any)
			card, _ := result["projectWorkflow"].(map[string]any)
			if card["source"] != "installed_project_skill" || (card["status"] != "read" && card["status"] != "unavailable") {
				continue
			}
			name, payload = "skill_read_file", card
			readFailed = card["status"] == "unavailable"
			if !readFailed {
				markEnabled(event.RunID, cloudAgentEventString(card["skillId"]))
			}
		}
		switch name {
		case "skills_load":
			scannedRuns[event.RunID] = true
			for _, id := range cloudAgentEventStringSlice(payload["skillIds"]) {
				markEnabled(event.RunID, id)
			}
		case "skill_search":
			scannedRuns[event.RunID] = true
			usage.SearchCalls++
			result, _ := payload["result"].(map[string]any)
			matches, _ := result["matches"].([]any)
			for _, raw := range matches {
				match, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				id, _ := match["skillId"].(string)
				if strings.TrimSpace(id) == "" {
					continue
				}
				entry(id).SearchHits++
			}
		case "skill_read_file":
			scannedRuns[event.RunID] = true
			if result, _ := payload["result"].(map[string]any); result["cacheReplay"] == true {
				continue
			}
			if evidence, _ := payload["skillEvidence"].(map[string]any); evidence["stage"] == "restored" {
				continue
			}
			id, _ := payload["skillId"].(string)
			if strings.TrimSpace(id) == "" {
				continue
			}
			target := entry(id)
			if readFailed {
				target.ReadFailures++
				continue
			}
			target.ReadCalls++
			if label := cloudAgentEventString(payload["skillName"]); label != "" && c.lastLabel[id].accepts(event) {
				target.SkillName = label
				c.lastLabel[id] = skillLabelPosition{event.CreatedAt, event.RunID, event.Seq}
			}
			path := cloudAgentEventString(payload["path"])
			if path == "" || path == cloudAgentSkillEntryPath {
				target.EntryReads++
				continue
			}
			target.CardReads++
			if cardCounts[id] == nil {
				cardCounts[id] = map[string]int{}
			}
			cardCounts[id][path]++
		}
	}
}

func (c *skillUsageCounter) result() *CloudAgentSkillUsage {
	usage, entries, cardCounts := c.usage, c.entries, c.cardCounts
	usage.ScannedRuns = len(c.scannedRuns)

	for id, target := range entries {
		counts := cardCounts[id]
		if len(counts) == 0 {
			continue
		}
		cards := make([]CloudAgentSkillCardUsage, 0, len(counts))
		for path, count := range counts {
			cards = append(cards, CloudAgentSkillCardUsage{Path: path, Count: count})
		}
		sort.Slice(cards, func(i, j int) bool {
			if cards[i].Count != cards[j].Count {
				return cards[i].Count > cards[j].Count
			}
			return cards[i].Path < cards[j].Path
		})
		if len(cards) > cloudAgentSkillUsageTopCards {
			cards = cards[:cloudAgentSkillUsageTopCards]
		}
		target.TopCards = cards
	}

	for _, target := range entries {
		usage.Skills = append(usage.Skills, *target)
	}
	// Busiest first: the skills a user actually leans on should not be buried.
	sort.Slice(usage.Skills, func(i, j int) bool {
		left, right := usage.Skills[i], usage.Skills[j]
		if left.RunsEnabled != right.RunsEnabled {
			return left.RunsEnabled > right.RunsEnabled
		}
		if left.ReadCalls != right.ReadCalls {
			return left.ReadCalls > right.ReadCalls
		}
		return left.SkillID < right.SkillID
	})
	return usage
}

func cloudAgentEventString(value any) string {
	text, _ := value.(string)
	return strings.TrimSpace(text)
}

func cloudAgentEventStringSlice(value any) []string {
	if stringsList, ok := value.([]string); ok {
		return stringsList
	}
	raw, ok := value.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if text, ok := item.(string); ok && strings.TrimSpace(text) != "" {
			out = append(out, text)
		}
	}
	return out
}
