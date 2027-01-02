package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type productionCanvasDraft struct {
	productionComparison
	SnapshotHash   string `json:"snapshotHash"`
	Title          string `json:"title"`
	Prompt         string `json:"prompt,omitempty"`
	MediaID        string `json:"mediaId,omitempty"`
	Storyboard     bool   `json:"storyboard,omitempty"`
	Offset         int    `json:"offset,omitempty"`
	Limit          int    `json:"limit,omitempty"`
	ImageBindingID string `json:"imageBindingId,omitempty"`
}

// A draft is a native, editable node with an edge to its source. It never
// submits generation and accepts no provider settings or arbitrary metadata.
func (s *Service) productionCanvasRemake(ctx context.Context, a productionAction, src productionRemakeSource) (productionResult, error) {
	var out productionResult
	req := a.State.Request
	if src.record != nil || req.TargetScope != nil || req.CanvasID == "" || a.ProjectID != req.CanvasID || !cloudAgentToolAllowed(req, agenttool.CanvasApplyOps) {
		return out, Forbidden("请在当前个人画布选择已保存的原图或视频，并授权画布编辑")
	}
	var p productionCanvasDraft
	if err := commerceParams(a, &p); err != nil {
		return out, err
	}
	p.Title, p.Prompt = strings.TrimSpace(p.Title), strings.TrimSpace(p.Prompt)
	if p.Title == "" || utf8.RuneCountInString(p.Title) > 120 || utf8.RuneCountInString(p.Prompt) > 4000 || mcpRecordPrivate([]string{p.Title, p.Prompt}) ||
		p.SnapshotHash == "" || !p.Storyboard && (p.Prompt == "" || p.Offset != 0 || p.Limit != 0) {
		return out, BadAuthRequest("请核对画布快照、草稿名称和提示词")
	}
	repo := s.runnerRepo(a.State).WithContext(ctx)
	canvas, err := repo.CanvasProjectForUser(a.UserID, req.CanvasID)
	if err != nil {
		return out, projectMemoryLookup(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return out, err
	}
	if cloudAgentCanvasHash(doc) != p.SnapshotHash {
		return out, creationConflict("画布已变化，请读取新快照")
	}
	kind := src.media.Kind
	nodeID := cloudAgentID(a.UserID, a.OperationKey+":draft")
	referenceID := a.ObjectID
	data := map[string]any{"canvasId": canvas.ID, "sourceNodeId": a.ObjectID, "resourceId": src.media.ResourceID, "title": p.Title, "nodeId": nodeID, "modelCalls": 0, "submitted": false}
	var evidence *RemakeMediaAnalysis
	var rows []any
	if kind == "video" {
		if p.MediaID == "" || p.ImageBindingID != "" {
			return out, BadAuthRequest("请先分析视频并指定完成的拆镜任务")
		}
		status, err := s.productionRemakeManifest(ctx, a, src, p.MediaID, productionExtractOptions{productionComparison: p.productionComparison})
		if err != nil {
			return out, err
		}
		if status == nil || status.Status != "completed" {
			return out, creationConflict("拆镜尚未完成，不能应用到画布")
		}
		evidence = status.Result
		data["mediaId"], data["durationMs"] = status.ID, evidence.DurationMs
		describeProductionMedia(data, evidence)
		if p.Storyboard {
			if !cloudAgentToolAllowed(req, agenttool.CanvasCreateStoryboard) {
				return out, Forbidden("当前未授权创建分镜")
			}
			if p.Offset < 0 || p.Offset >= len(evidence.Shots) || p.Limit < 0 || p.Limit > 20 || p.Prompt != "" {
				return out, BadAuthRequest("分镜按原片取时，每次最多 20 镜，请核对范围")
			}
			if p.Limit == 0 {
				p.Limit = 20
			}
			var inputs []map[string]any
			for _, cut := range evidence.Shots[p.Offset:min(len(evidence.Shots), p.Offset+p.Limit)] {
				row := map[string]any{"durationSeconds": float64(cut.EndMs-cut.StartMs) / 1000, "plotDescription": fmt.Sprintf("原片第 %d 镜 · %d–%d 毫秒", cut.Index, cut.StartMs, cut.EndMs)}
				if e := evidence.Enhancement; e != nil && e.ActualMode == "professional" {
					v := e.Shots[cut.Index-1]
					row["camera"], row["motion"] = professionalText(v.Camera), professionalText(v.SubjectMotion)
					if len(v.ReviewReasons) > 0 {
						row["plotDescription"] = fmt.Sprint(row["plotDescription"], " · 待复核")
					}
				}
				inputs = append(inputs, row)
			}
			rows, err = normalizeCloudAgentStoryboardRows(inputs, a.UserID, nodeID, a.OperationKey)
			if err != nil {
				return out, err
			}
			kind = "script"
			data["shots"], data["firstShot"] = len(rows), p.Offset+1
		}
	} else if p.Storyboard || p.MediaID != "" || p.CompareSourceIndex != nil || p.CompareObjectID != "" {
		return out, BadAuthRequest("图片草稿不接受视频取证参数")
	}
	var ops []agentCanvasOp
	var saved *model.Resource
	if p.ImageBindingID != "" {
		savedResult, err := s.productionOCRByID(ctx, a, src, p.ImageBindingID)
		if err != nil {
			return out, err
		}
		saved, err = repo.ResourceForUser(a.UserID, savedResult.ReceiptRef)
		if err != nil {
			return out, projectMemoryLookup(err)
		}
		referenceID = cloudAgentID(a.UserID, a.OperationKey+":edited")
		name := "改字另存图"
		ops = append(ops, agentCanvasOp{Type: "add_node", ID: referenceID, NodeType: "image", Title: &name})
		data["savedResourceId"] = saved.ID
	}
	data["kind"], data["referenceNodeId"] = kind, referenceID
	ops = append(ops, agentCanvasOp{Type: "add_node", ID: nodeID, NodeType: kind, Title: &p.Title, Content: &p.Prompt},
		agentCanvasOp{Type: "connect_nodes", ID: cloudAgentID(a.UserID, a.OperationKey+":reference"), FromNodeID: referenceID, ToNodeID: nodeID})
	if p.Storyboard {
		ops[len(ops)-1].ToHandleID = "storyboard:context"
	}
	items, err := applyCloudAgentCanvasPlan(doc, ops)
	if err != nil {
		return out, err
	}
	nodes := creationMaps(doc["nodes"])
	if saved != nil {
		cloudAgentNodeByID(nodes, referenceID)["metadata"] = map[string]any{"storageKey": "resource:" + saved.ID, "status": "completed", "mimeType": saved.MimeType, "width": saved.Width, "height": saved.Height}
	}
	if p.Storyboard {
		meta, _ := cloudAgentNodeByID(nodes, nodeID)["metadata"].(map[string]any)
		board, _ := meta["storyboard"].(map[string]any)
		if board == nil {
			return out, creationConflict("分镜节点不支持当前结构")
		}
		board["rows"] = rows
	}
	out.Data = data
	out.Version = creationHash([]any{src.version, p, data, evidence})
	if a.Mode == "prepare" {
		return out, nil
	}
	if err := validateProductionReworkBinding(a, out.Version, 0); err != nil {
		return productionResult{}, err
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return productionResult{}, err
	}
	next := *a.Binding
	before := canvas.PayloadJSON
	preview := cloudAgentCanvasApprovalPreview(items)
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = repo.Transaction(func(tx *repository.Repository) error {
		if err := checkProductionRemakeGrant(tx, a); err != nil {
			return err
		}
		if err := tx.LockCanvasMutation(a.UserID, canvas.ID); err != nil {
			return err
		}
		current, err := tx.CanvasProjectForUser(a.UserID, canvas.ID)
		if err != nil {
			return err
		}
		r, err := tx.ResourceForUser(a.UserID, src.media.ResourceID)
		if err != nil {
			return err
		}
		if current.Revision != canvas.Revision || current.PayloadJSON != before || creationHash([]any{creationHash([]any{current.ID, current.ProjectID, cloudAgentNodeByID(nodes, a.ObjectID)}), cloudAgentResourceSignature(r)}) != src.version {
			return creationConflict("原片节点或画布版本已变化")
		}
		if evidence != nil {
			if err := checkProductionManifest(tx, a.UserID, p.MediaID, evidence); err != nil {
				return err
			}
		}
		if saved != nil {
			live, err := tx.ResourceForUser(a.UserID, saved.ID)
			if err != nil || !projectVisionImage(live) || projectVisionImageSignature(live) != projectVisionImageSignature(saved) {
				return creationConflict("另存图已变化")
			}
		}
		if err := saveCloudAgentDocument(tx, canvas, doc, policy); err != nil {
			return err
		}
		after := cloudAgentCanvasHash(doc)
		if after == p.SnapshotHash {
			return creationConflict("未核实画布草稿")
		}
		if err := cloudAgentCanvasEventRecorder(a.RunID, a.State)(tx, cloudAgentMutationInput{UserID: a.UserID, CanvasID: canvas.ID, StepID: next.ID, Operation: agenttool.CanvasApplyOps, BeforeSnapshotHash: p.SnapshotHash, AfterSnapshotHash: after, BeforeJSON: before, Preview: &preview}); err != nil {
			return err
		}
		data["committed"], data["snapshotHash"], data["canvasRevision"] = true, after, canvas.Revision
		out.ReceiptRef = nodeID
		return saveRemakeReceipt(tx, &next, out)
	})
	if err != nil {
		return productionResult{}, creationError(err)
	}
	*a.Binding = next
	cloudAgentInvalidateReadCache(a.State)
	return out, nil
}

func checkProductionManifest(tx *repository.Repository, userID, id string, ev *RemakeMediaAnalysis) error {
	job, err := tx.RemakeMediaByID(userID, id)
	if err != nil {
		return err
	}
	var evidence RemakeMediaAnalysis
	if job.ResourceID != ev.ResourceID || job.Status != "completed" || json.Unmarshal([]byte(job.ResultJSON), &evidence) != nil || !jsonValuesEqual(evidence, ev) {
		return creationConflict("拆镜清单已变化")
	}
	return nil
}
