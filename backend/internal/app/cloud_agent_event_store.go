package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"slices"
	"strings"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const (
	// cloudAgentRunEventDeltaLimit 是增量读取（sinceSeq）单次返回的条数上限，
	// 也是 HTTP 上 eventLimit 允许的最大值（越界的请求由 handler 拒绝）。
	// 内部调用方不受它约束：续轮收束按 cloudAgentContinuationEventLimit 显式取更大的页。
	cloudAgentRunEventDeltaLimit = 500
	// cloudAgentRunEventPageLimit 是运行详情默认返回的事件条数：等于内存里的尾部窗口，
	// 因此默认读取不额外查事件表；要更早的记录由客户端通过 eventLimit 显式索取。
	cloudAgentRunEventPageLimit = repository.CloudAgentJournalWindow
	// cloudAgentEventWindowSanityLimit 是内存事件窗口的健全上限（窗口本身加一次转移
	// 新产生的事件），超过它说明窗口没有按 CloudAgentJournalWindow 载入。
	cloudAgentEventWindowSanityLimit = 512
)

// cloudAgentRunEventsForView 组装运行详情要返回的事件。
//
// 事件全量在 cloud_agent_event_records（一行一条 EventJSON，主键 run_id + sequence），
// 内存里只有最近一窗（repository.CloudAgentJournalWindow），所以两条读路径都要显式
// 说明"这一页在整条日志里的位置"：
//
//   - sinceSeq > 0：只返回该序号之后的增量（SSE 断线重连 / 滚动拉取），走
//     `sequence > ? ORDER BY sequence LIMIT ?` 的 keyset 读，不载入更早的行。
//   - sinceSeq == 0：返回最近 cloudAgentRunEventPageLimit 条；窗口不够时（eventLimit
//     大于窗口）再从事件表往前补一页，仍然只按 seq 读。
//
// 事件表里没有该运行的行时（升级前的旧检查点把事件放在 state_json 里），退回内存窗口，
// 保证老运行仍可读。
func (s *Service) cloudAgentRunEventsForView(userID string, run *model.CloudAgentExecution, state *cloudAgentRuntime, sinceSeq, limit int, fromStart bool, cold ...[]model.CloudAgentEventRecord) ([]CloudAgentEvent, error) {
	if len(cold) != 0 && len(cold[0]) != 0 && run.HistoryCompacted && run.CheckpointVersion >= 2 {
		records := cold[0]
		if sinceSeq > 0 || fromStart {
			if limit <= 0 || limit > cloudAgentRunEventDeltaLimit {
				limit = cloudAgentRunEventDeltaLimit
			}
			start := min(max(sinceSeq, 0), len(records))
			records = records[start:min(len(records), start+limit)]
		} else {
			if limit <= 0 {
				limit = cloudAgentRunEventPageLimit
			}
			records = records[max(0, len(records)-limit):]
		}
		events := make([]CloudAgentEvent, 0, len(records))
		for _, row := range records {
			if row.UserID != userID || row.RunID != run.ID {
				return nil, fmt.Errorf("Agent 历史事件归属不匹配")
			}
			events = append(events, cloudAgentEventFromRecord(row))
		}
		return events, nil
	}
	if sinceSeq > 0 || fromStart {
		pageLimit := cloudAgentRunEventDeltaLimit
		if limit > 0 && limit < pageLimit {
			pageLimit = limit
		}
		rows, err := s.repo.CloudAgentEventRecords(userID, run.ID, sinceSeq, pageLimit)
		if err != nil {
			return nil, err
		}
		events := make([]CloudAgentEvent, 0, pageLimit)
		for _, row := range rows {
			events = append(events, cloudAgentEventFromRecord(row))
		}
		// 数据库页已达到上限时不能再拼接内存窗口，否则可能超过请求的页大小，
		// 或在表中间隔着未返回的历史记录直接跳到窗口尾部，制造序号缺口。
		if len(events) == pageLimit {
			return events, nil
		}
		last := sinceSeq
		if len(rows) > 0 {
			last = rows[len(rows)-1].Sequence
		}
		// 表未填满这一页时，内存里可能还有本次转移尚未落库的事件，补在末尾。
		for _, event := range state.Events {
			if event.Seq > last {
				events = append(events, event)
				if len(events) == pageLimit {
					break
				}
			}
		}
		return events, nil
	}
	tail := state.Events
	if limit <= 0 {
		limit = cloudAgentRunEventPageLimit
	}
	if len(tail) >= limit {
		return append([]CloudAgentEvent(nil), tail[len(tail)-limit:]...), nil
	}
	// 窗口已经是全量（水位 0）：没有更早的记录可补，直接返回。
	if state.EventSeqBase == 0 {
		return append([]CloudAgentEvent(nil), tail...), nil
	}
	rows, err := s.repo.CloudAgentEventRecordsBefore(userID, run.ID, state.EventSeqBase+1, limit-len(tail))
	if err != nil {
		return nil, err
	}
	events := make([]CloudAgentEvent, 0, len(rows)+len(tail))
	for _, row := range rows {
		events = append(events, cloudAgentEventFromRecord(row))
	}
	return append(events, tail...), nil
}

// SSE opens on the normal tail window. Once subscribed, even a cursor of
// zero means "send the next event". Only read through this execution revision.
func (s *Service) cloudAgentReplayPage(run *model.CloudAgentExecution, state *cloudAgentRuntime, view CloudAgentRunViewOptions, stateErr error, archived []model.CloudAgentEventRecord) ([]CloudAgentEvent, int, error) {
	watermark := run.EventCount
	after := view.SinceSeq
	if run.CheckpointVersion < 2 {
		// Before the journal, the checkpoint itself held the events. An older
		// policy can fail runtime validation while its retained suffix is intact.
		events := state.Events
		if stateErr != nil {
			var checkpoint struct {
				Events []CloudAgentEvent `json:"events"`
			}
			if err := json.Unmarshal([]byte(run.StateJSON), &checkpoint); err != nil || len(checkpoint.Events) == 0 {
				return nil, 0, NewAppError(409, "旧版 Agent 检查点受损，无法核实事件记录")
			}
			events = checkpoint.Events
		}
		if len(events) == 0 && watermark == 0 {
			return events, 0, nil
		}
		if len(events) == 0 {
			return nil, 0, fmt.Errorf("Agent 事件记录不完整")
		}
		base := events[0].Seq - 1
		for i, event := range events {
			if base < 0 || event.Seq != base+i+1 || event.RunID != run.ID || event.EventID == "" {
				return nil, 0, fmt.Errorf("旧版 Agent 事件序号不连续")
			}
		}
		end := events[len(events)-1].Seq
		if end < watermark {
			return nil, 0, fmt.Errorf("旧版 Agent 事件记录不完整")
		}
		if after == 0 && !view.FromStart && stateErr == nil {
			after = max(base, end-cloudAgentRunEventPageLimit)
		}
		if after < base {
			e := NewAppError(410, fmt.Sprintf("历史事件已截断，可从第 %d 条恢复", base+1))
			e.Details = map[string]any{"earliestSeq": base + 1, "eventCount": end}
			return nil, 0, e
		}
		start := min(after-base, len(events))
		return events[start:min(start+cloudAgentRunEventDeltaLimit, len(events))], end, nil
	}
	if after == 0 && !view.FromStart && stateErr == nil {
		return state.Events, watermark, nil
	}
	count := min(watermark-after, cloudAgentRunEventDeltaLimit)
	if count <= 0 {
		return nil, watermark, nil
	}
	// Compaction atomically moves all journal rows into the archive. The
	// repository reads either location, including a move since the snapshot.
	var rows []model.CloudAgentEventRecord
	if archived != nil {
		if after < 0 || len(archived) != watermark || count > len(archived)-after {
			return nil, 0, fmt.Errorf("Agent 归档事件页未完整读取")
		}
		rows = archived[after : after+count]
	} else {
		var err error
		rows, err = s.repo.CloudAgentEventRecords(run.UserID, run.ID, after, count)
		if err != nil {
			return nil, 0, err
		}
	}
	if len(rows) != count {
		return nil, 0, fmt.Errorf("Agent 事件页未完整读取")
	}
	events := make([]CloudAgentEvent, len(rows))
	for i, row := range rows {
		event := &events[i]
		if err := json.Unmarshal([]byte(row.EventJSON), event); err != nil {
			return nil, 0, err
		}
		if row.UserID != run.UserID || row.RunID != run.ID || row.Sequence != after+i+1 || event.Seq != row.Sequence || event.RunID != run.ID || event.EventID != fmt.Sprintf("%s:%d", run.ID, row.Sequence) {
			return nil, 0, fmt.Errorf("Agent 事件身份或序号不连续")
		}
	}
	return events, watermark, nil
}

// Kept only on the server-issued in-flight stream page. Neither credentials
// nor archive data are serialized or shared between subscriptions.
type cloudAgentReplayState struct {
	skillAdmin    bool
	userID, runID string
	revision      int64
	watermark     int
	version       int
	archived      []model.CloudAgentEventRecord
}

// CloudAgentReplayNextPage replays the same watermarked view without decoding
// the full transcript or calculating budget and recovery options on every page.
// The handler still checks the latest revision before emitting run_snapshot.
func (s *Service) CloudAgentReplayNextPage(userID string, previous *CloudAgentRun, after int) (*CloudAgentRun, error) {
	if previous == nil || previous.replay == nil || userID == "" {
		return nil, kernel.NotFound("Agent 运行不存在")
	}
	cursor := previous.replay
	if cursor.userID != userID || cursor.runID != previous.ID || previous.Revision != cursor.revision ||
		after != previous.LatestSeq || after <= 0 || after >= cursor.watermark {
		return nil, kernel.NotFound("Agent 运行不存在")
	}
	revision, err := s.repo.CloudAgentRevision(userID, cursor.runID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("Agent 运行不存在")
	}
	if err != nil {
		return nil, err
	}
	view := CloudAgentRunViewOptions{SinceSeq: after, EventStream: true, FromStart: true}
	if cursor.version < 2 || revision != cursor.revision {
		return s.CloudAgentRun(userID, cursor.runID, view)
	}
	if cursor.skillAdmin {
		admin, err := s.skillDomain().IsAdministrator(userID)
		if err != nil {
			return nil, err
		}
		if !admin {
			return s.CloudAgentRun(userID, cursor.runID, view)
		}
	}
	run := &model.CloudAgentExecution{ID: cursor.runID, UserID: userID, EventCount: cursor.watermark, CheckpointVersion: cursor.version}
	next := *previous
	next.Events, next.EventCount, err = s.cloudAgentReplayPage(run, nil, view, nil, cursor.archived)
	if err != nil {
		return nil, err
	}
	next.EventSeqBase, next.LatestSeq, next.EventsTruncated = after, after+len(next.Events), false
	next.Events = cloudAgentSkillEventViews(next.Events, cursor.skillAdmin)
	if next.LatestSeq >= next.EventCount {
		next.replay = nil
	}
	return &next, nil
}

// 事件日志还用于归因、续跑与审计。只裁剪发给客户端的副本，历史回放与新事件使用同一投影。
func cloudAgentSkillEventViews(events []CloudAgentEvent, admin bool) []CloudAgentEvent {
	var view []CloudAgentEvent
	for i, event := range events {
		payload := event.Payload
		tool := strings.TrimPrefix(stringField(payload, "toolName"), "functions.")
		result, _ := payload["result"].(map[string]any)
		if tool != agenttool.SkillScript && (admin || tool != agenttool.SkillReadFile && tool != agenttool.SkillSearch &&
			payload["skillEvidence"] == nil && payload["scriptOutputJson"] == nil && result["projectWorkflow"] == nil) {
			continue
		}
		if view == nil {
			view = slices.Clone(events)
		}
		p := maps.Clone(payload)
		view[i].Payload = p
		if tool == agenttool.SkillScript {
			delete(p, "arguments")
			delete(p, "confirmation")
			if raw, ok := p["preview"]; ok {
				delete(p, "preview")
				var preview cloudAgentApprovalPreview
				if encoded, err := json.Marshal(raw); err == nil && json.Unmarshal(encoded, &preview) == nil && preview.SkillScript != nil {
					p["preview"] = cloudAgentApprovalPreviewFor(preview, admin)
				}
			}
		}
		if admin {
			continue
		}
		delete(p, "skillEvidence")
		delete(p, "scriptOutputJson")
		switch tool {
		case agenttool.SkillScript:
			if result != nil {
				p["result"] = skillScriptReceiptForUser(result)
			}
		case agenttool.SkillReadFile, agenttool.SkillSearch:
			delete(p, "arguments")
			delete(p, "path")
			summary := map[string]any{}
			for _, key := range []string{"skillId", "skillName", "total", "fileCount"} {
				if value, ok := result[key]; ok {
					summary[key] = value
				}
			}
			if files, ok := result["files"]; ok {
				summary["fileCount"] = len(cloudAgentEventStringSlice(files))
			}
			p["result"] = summary
			if event.Type == "tool_failed" {
				p["text"] = "本次未能读取技能资料，请检查技能是否仍可用。"
			}
		default:
			if result["projectWorkflow"] != nil {
				filtered := maps.Clone(result)
				delete(filtered, "projectWorkflow")
				p["result"] = filtered
			}
		}
	}
	if view == nil {
		return events
	}
	return view
}

// cloudAgentEventFromRecord 把事件行解析成对外契约结构。
func cloudAgentEventFromRecord(row model.CloudAgentEventRecord) CloudAgentEvent {
	var event CloudAgentEvent
	if err := json.Unmarshal([]byte(row.EventJSON), &event); err != nil || event.EventID == "" {
		// 行存在但解不出来：仍按行给出身份与占位类型，避免整页读取失败。
		// 这条事件不代表运行的真实动作，客户端应以服务端画布与任务状态为准。
		return CloudAgentEvent{
			EventID: fmt.Sprintf("%s:%d", row.RunID, row.Sequence), RunID: row.RunID, Seq: row.Sequence,
			Type: "unreadable_event", Payload: map[string]any{"text": "该事件记录无法解析，请以服务端画布与任务状态为准"}, CreatedAt: row.CreatedAt,
		}
	}
	if event.RunID == "" {
		event.RunID = row.RunID
	}
	if event.Seq == 0 {
		event.Seq = row.Sequence
	}
	if event.CreatedAt.IsZero() {
		event.CreatedAt = row.CreatedAt
	}
	return event
}

// cloudAgentRunEventCount 给出"这个运行一共产生过多少事件"：以事件表条数为准，再补上
// 本次转移还没落库的部分（内存里 seq 高于水位的窗口）与检查点水位，取三者最大值。
func (s *Service) cloudAgentRunEventCount(userID string, run *model.CloudAgentExecution, state *cloudAgentRuntime) int {
	stored, err := s.repo.CloudAgentEventRecordCount(userID, run.ID)
	if err != nil {
		log.Printf("agent event count %s: %v", run.ID, err)
		stored = 0
	}
	total := int(stored)
	if pending := state.EventSeqBase + len(state.Events); pending > total {
		total = pending
	}
	if run != nil && run.EventCount > total {
		total = run.EventCount
	}
	return total
}
