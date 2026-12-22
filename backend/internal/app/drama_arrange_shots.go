package app

import (
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// 只接受切点、合并关系和排序。台词、原文、资产和持久化 ID 一律从本集快照推导。
type DramaArrangeRequest struct {
	Revision     *int64              `json:"revision"`
	Edits        []DramaArrangeEdit  `json:"edits"`
	Segments     []DramaArrangeGroup `json:"segments"`
	Confirmation string              `json:"confirmation"`
}

type DramaArrangeEdit struct {
	Kind       string `json:"kind"`
	ShotID     string `json:"shotId"`
	OtherID    string `json:"otherId,omitempty"`
	NewID      string `json:"newId,omitempty"`
	AtMs       int64  `json:"atMs,omitempty"`
	DialogueAt int    `json:"dialogueAt,omitempty"`
	ActionAt   int    `json:"actionAt,omitempty"`
}

type DramaArrangeGroup struct {
	SourceID string   `json:"sourceId"`
	ShotIDs  []string `json:"shotIds"`
}

func mergeDramaShots(left, right model.DramaShot, cast map[string]model.DramaCast) (model.DramaShot, error) {
	if left.SceneCastID != "" && right.SceneCastID != "" && left.SceneCastID != right.SceneCastID ||
		left.Scene != "" && right.Scene != "" && left.Scene != right.Scene {
		return left, BadAuthRequest("这两镜的场景不同，请保留独立镜头或合为一段")
	}
	leftText, rightText := strings.TrimSpace(left.Dialogue), strings.TrimSpace(right.Dialogue)
	if leftText != "" && rightText != "" && firstNonEmpty(strings.TrimSpace(left.Speaker), "旁白") != firstNonEmpty(strings.TrimSpace(right.Speaker), "旁白") {
		return left, BadAuthRequest("两镜的说话人不同，请合为一段以保留各自的配音")
	}
	if left.DurationMs+right.DurationMs > production.MaxStoryboardShotSeconds*1000 {
		return left, BadAuthRequest("合并后超过单镜时长上限")
	}
	join := func(a, b, separator string) string {
		if b == "" || a == b {
			return a
		}
		if a == "" {
			return b
		}
		return a + separator + b
	}
	if leftText == "" && rightText != "" {
		left.Speaker = right.Speaker
	}
	left.Scene = firstNonEmpty(left.Scene, right.Scene)
	left.SceneCastID = firstNonEmpty(left.SceneCastID, right.SceneCastID)
	left.Dialogue = strings.TrimSpace(left.Dialogue + "\n" + right.Dialogue)
	left.Action = strings.TrimSpace(left.Action + "\n" + right.Action)
	left.SourceQuote = join(left.SourceQuote, right.SourceQuote, "\n")
	left.SourceNumber = join(left.SourceNumber, right.SourceNumber, " / ")
	left.Camera = join(left.Camera, right.Camera, " → ")
	left.ShotSize = join(left.ShotSize, right.ShotSize, " → ")
	left.VideoPrompt = join(left.VideoPrompt, right.VideoPrompt, "\n")
	left.ImagePrompt = join(left.ImagePrompt, right.ImagePrompt, "\n")
	if utf8.RuneCountInString(left.Dialogue) > dramaMaxDialogueRunes || utf8.RuneCountInString(left.Action) > 1000 ||
		utf8.RuneCountInString(left.Camera) > 60 || utf8.RuneCountInString(left.ShotSize) > 30 ||
		utf8.RuneCountInString(left.VideoPrompt) > 2000 || utf8.RuneCountInString(left.ImagePrompt) > 2000 {
		return left, BadAuthRequest("合并内容超过单镜字数上限，请缩短内容或合为一段")
	}
	union := func(a, b string) string {
		ids := decodeStringList(a)
		for _, id := range decodeStringList(b) {
			if !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
		return encodeStringList(ids)
	}
	left.CastIDsJSON = union(left.CastIDsJSON, right.CastIDsJSON)
	left.PropIDsJSON = union(left.PropIDsJSON, right.PropIDsJSON)
	left.LookCastIDsJSON = union(left.LookCastIDsJSON, right.LookCastIDsJSON)
	looks := map[string]bool{}
	for _, id := range decodeStringList(left.LookCastIDsJSON) {
		parent := cast[id].ParentID
		if parent == "" || looks[parent] {
			return left, BadAuthRequest("同一镜头无法保留冲突的造型，请先核对角色造型")
		}
		looks[parent] = true
	}
	left.DurationMs += right.DurationMs
	return left, nil
}

func arrangeDramaShots(req DramaArrangeRequest, source []model.DramaShot, cast map[string]model.DramaCast) ([]model.DramaShot, error) {
	slots := make(map[string]model.DramaShot, len(source))
	used := map[string]bool{}
	for _, shot := range source {
		if shot.DeleteAfter != nil {
			return nil, NewAppError(409, "本集有待删除镜头，请先撤销删除或等待删除生效")
		}
		slots[shot.ID], used[shot.ID] = shot, true
	}
	for _, edit := range req.Edits {
		shot, ok := slots[edit.ShotID]
		if !ok {
			return nil, BadAuthRequest("所选镜头不在当前分镜稿中")
		}
		switch edit.Kind {
		case "split":
			if used[edit.NewID] || edit.NewID == "" || len(edit.NewID) > 80 || edit.AtMs < 1000 || edit.AtMs > shot.DurationMs-1000 {
				return nil, BadAuthRequest("拆镜需要独立编号，前后镜头各保留至少 1 秒")
			}
			dialogue, action := []rune(shot.Dialogue), []rune(shot.Action)
			if edit.DialogueAt < 0 || edit.DialogueAt > len(dialogue) || edit.ActionAt < 0 || edit.ActionAt > len(action) {
				return nil, BadAuthRequest("切点已超出台词或动作范围")
			}
			right := shot
			right.ID, right.CreatedAt, right.Transition = newID(), time.Now(), production.TransitionCut
			right.DurationMs, shot.DurationMs = shot.DurationMs-edit.AtMs, edit.AtMs
			shot.Dialogue, right.Dialogue = string(dialogue[:edit.DialogueAt]), string(dialogue[edit.DialogueAt:])
			shot.Action, right.Action = string(action[:edit.ActionAt]), string(action[edit.ActionAt:])
			slots[edit.ShotID], slots[edit.NewID], used[edit.NewID] = shot, right, true
		case "merge":
			right, ok := slots[edit.OtherID]
			if !ok || edit.OtherID == edit.ShotID {
				return nil, BadAuthRequest("请选两个不同的镜头合并")
			}
			merged, err := mergeDramaShots(shot, right, cast)
			if err != nil {
				return nil, err
			}
			slots[edit.ShotID] = merged
			delete(slots, edit.OtherID)
		default:
			return nil, BadAuthRequest("未知的分镜操作")
		}
		if len(slots) > production.MaxScriptShots {
			return nil, BadAuthRequest(fmt.Sprintf("单集最多 %d 个镜头", production.MaxScriptShots))
		}
	}
	shots := make([]model.DramaShot, 0, len(slots))
	for index, group := range req.Segments {
		if len(group.ShotIDs) == 0 {
			return nil, BadAuthRequest("每段至少保留一个镜头")
		}
		for _, key := range group.ShotIDs {
			shot, ok := slots[key]
			if !ok {
				return nil, BadAuthRequest("镜头重复或不属于本集")
			}
			delete(slots, key)
			shot.Position, shot.SegmentIndex = len(shots), index
			shots = append(shots, shot)
		}
	}
	if len(slots) != 0 {
		return nil, BadAuthRequest("编排稿遗漏镜头，请刷新后重试")
	}
	return shots, nil
}
