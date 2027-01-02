package production

import (
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

func TestDramaStoryThreeEpisodesDifferentKnowledgeClocks(t *testing.T) {
	facts := []model.DramaStoryFact{
		{ID: "a", EpisodeNumber: 1, StoryOrder: 10, SubjectID: "ring", Predicate: "owner", Value: "甲", Status: "confirmed"},
		{ID: "b", EpisodeNumber: 2, StoryOrder: 20, SubjectID: "ring", Predicate: "owner", Value: "乙", Status: "confirmed"},
		{ID: "c", EpisodeNumber: 1, StoryOrder: 10, SubjectID: "man", Predicate: "look", Value: "风衣", Status: "confirmed"},
		{ID: "d", EpisodeNumber: 2, StoryOrder: 20, SubjectID: "man", Predicate: "look", Value: "病号服", UntilOrder: 25, Status: "confirmed"},
		{ID: "e", EpisodeNumber: 2, StoryOrder: 20, SubjectID: "girl", Predicate: "knowledge", Topic: "身份", Value: "知情", Status: "confirmed"},
		{ID: "f", EpisodeNumber: 2, StoryOrder: 20, Predicate: "audience", Topic: "身份", Value: "知情", Status: "confirmed"},
		{ID: "g", EpisodeNumber: 3, ShotNumber: 4, StoryOrder: 5, Predicate: "audience", Topic: "危险", Value: "知情", Status: "confirmed"},
		{ID: "h", EpisodeNumber: 1, StoryOrder: 1, Predicate: "identity", Value: "旧猜想", Status: "withdrawn"},
		{ID: "i", EpisodeNumber: 1, StoryOrder: 1, Predicate: "state", Value: "未确认", Status: "candidate"},
	}
	ids := func(point StoryPoint) string {
		var got []string
		for _, f := range StoryFactsAt(facts, point) {
			got = append(got, f.ID)
		}
		slices.Sort(got)
		return strings.Join(got, "")
	}
	if got := ids(StoryPoint{Order: 10, Episode: 1, Shot: 1}); got != "ac" {
		t.Fatalf("episode one leaked a reveal: %s", got)
	}
	if got := ids(StoryPoint{Order: 22, Episode: 2, Shot: 3}); got != "bdef" {
		t.Fatalf("ownership, costume or knowledge not updated: %s", got)
	}
	if got := ids(StoryPoint{Order: 12, Episode: 3, Shot: 2}); got != "acf" {
		t.Fatalf("flashback should retain audience reveal only: %s", got)
	}
	if got := ids(StoryPoint{Order: 26, Episode: 3, Shot: 6}); got != "bcefg" {
		t.Fatalf("expired temporary costume survived: %s", got)
	}
	ctx := StoryContext(facts, StoryPoint{Order: 12, Episode: 3, Shot: 2}, map[string]bool{"man": true}, 240)
	if !strings.Contains(ctx, "风衣") || strings.Contains(ctx, "病号服") || strings.Contains(ctx, "持有人") || strings.Contains(ctx, "角色知情") || utf8.RuneCountInString(ctx) > 240 {
		t.Fatalf("unscoped story context: %s", ctx)
	}
}

func TestDramaStoryThreadsAndConflicts(t *testing.T) {
	rows := []model.DramaStoryFact{
		{ID: "first", EpisodeID: "one", EpisodeNumber: 1, ShotID: "a", ShotNumber: 1, StoryOrder: 1, SubjectID: "ring", Predicate: "owner", Value: "甲", Status: "confirmed"},
		{ID: "second", EpisodeID: "one", EpisodeNumber: 1, ShotID: "a", ShotNumber: 1, StoryOrder: 1, SubjectID: "ring", Predicate: "owner", Value: "乙", Status: "confirmed"},
		{ID: "early", EpisodeNumber: 1, StoryOrder: 10, Predicate: "payoff", Topic: "戒指", Status: "confirmed"},
		{ID: "later", EpisodeNumber: 2, StoryOrder: 5, Predicate: "thread", Topic: "戒指", UntilOrder: 7, Status: "confirmed"},
	}
	issues := StoryIssues(rows, 8)
	if len(issues) != 3 || issues[0].Code != "story_payoff_early" || issues[1].Severity != "block" || len(issues[1].FactIDs) != 2 || issues[2].Code != "story_thread_overdue" {
		t.Fatalf("issues: %+v", issues)
	}
	rows = append(rows, model.DramaStoryFact{ID: "payoff", EpisodeNumber: 3, StoryOrder: 7, Predicate: "payoff", Topic: "戒指", Status: "confirmed"})
	if got := StoryIssues(rows, 8); len(got) != 2 {
		t.Fatalf("payoff did not close the thread: %+v", got)
	}
}
