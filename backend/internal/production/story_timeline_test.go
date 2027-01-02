package production

import (
	"slices"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaTimelineResolvesOnlyCurrentAnchors(t *testing.T) {
	ep := model.DramaEpisode{ProjectID: "p", ID: "e3", Number: 3, ShotCount: 7}
	anchor := func(id, shot string, n, order int, value string) model.DramaStoryFact {
		return model.DramaStoryFact{ProjectID: ep.ProjectID, ID: id, EpisodeID: ep.ID, EpisodeNumber: ep.Number,
			ShotID: shot, ShotNumber: n, StoryOrder: order, Predicate: "timeline", Value: value, Status: "confirmed"}
	}
	first := anchor("a", "s2", 2, 1, "回忆")
	second := anchor("b", "s2", 2, 3, "现实")
	second.Topic, second.SubjectID = "另一标注", "other"
	end := anchor("return", "s5", 5, 3, "现实")
	jump := anchor("jump", "s7", 7, 8, "多年后")
	otherEpisode := anchor("noise", "s2", 2, 20, "其他集")
	otherEpisode.EpisodeID, otherEpisode.EpisodeNumber = "e4", 4
	facts := []model.DramaStoryFact{first, second, end, jump, otherEpisode}
	for i := range 4 {
		if i == 2 {
			facts[0].ID, facts[1].ID = facts[1].ID, facts[0].ID
		}
		slices.Reverse(facts)
		timeline := BuildStoryTimeline(ep, facts)
		for shot, want := range []int{3, 3, 0, 0, 0, 3, 3, 8} {
			at := timeline.Resolve(shot)
			if at.Order != want || at.Conflicted != (want == 0) {
				t.Fatalf("permutation %d, shot %d: got %+v, want %d", i, shot, at, want)
			}
			if at.Conflicted && (len(at.Facts) != 2 || at.FromShot != 2 || at.UntilShot != 4) {
				t.Fatalf("wrong evidence range: %+v", at)
			}
		}
		issues := StoryIssues(facts, 8)
		if len(issues) != 1 || issues[0].Code != "story_timeline_conflict" || issues[0].Severity != "block" || issues[0].ShotID != "s2" || len(issues[0].FactIDs) != 2 {
			t.Fatalf("missing or unstable conflict: %+v", issues)
		}
	}
	for _, status := range []string{"withdrawn", "candidate"} {
		second.Status = status
		if at := BuildStoryTimeline(ep, []model.DramaStoryFact{second, first}).Resolve(4); at.Order != 1 || at.Conflicted || len(at.Facts) != 1 {
			t.Fatalf("%s changed the effective clock: %+v", status, at)
		}
	}
	second.Status, second.Value = "confirmed", first.Value
	if at := BuildStoryTimeline(ep, []model.DramaStoryFact{first, second}).Resolve(2); !at.Conflicted {
		t.Fatal("identical labels hid different orders")
	}
	second.StoryOrder = first.StoryOrder
	if at := BuildStoryTimeline(ep, []model.DramaStoryFact{second, first}).Resolve(2); at.Conflicted || at.Order != 1 || len(at.Facts) != 2 {
		t.Fatal("equivalent evidence must not be lost")
	}
	early, late := anchor("intro", "", 0, 7, "开头"), anchor("alt", "", 0, 3, "现实")
	mixed := BuildStoryTimeline(ep, []model.DramaStoryFact{early, late, first})
	if !mixed.Resolve(0).Conflicted || !mixed.Resolve(1).Conflicted || mixed.Resolve(2).Order != 1 {
		t.Fatal("episode defaults must yield to an explicit shot mark, including a flashback")
	}
	if got := StoryFactsAt(facts, StoryPoint{Episode: 3, Shot: 1, Order: 3}); len(got) != 0 {
		t.Fatalf("a timeline marker escaped as a narrative fact: %+v", got)
	}
}
