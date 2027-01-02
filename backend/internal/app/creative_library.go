package app

import (
	"encoding/json"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type CreativeRecordInput struct {
	Kind    string          `json:"kind"`
	Name    string          `json:"name"`
	Version int64           `json:"version"`
	Data    json.RawMessage `json:"data"`
}

type CreativeRecordOutput struct {
	CreativeRecordInput
	ID        string    `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func creativeKind(kind string) bool {
	switch kind {
	case "persona", "performance", "template", "remake":
		return true
	}
	return false
}

func (s *Service) ListCreativeRecords(userID, kind, recordID string) ([]CreativeRecordOutput, error) {
	if userID == "" || (recordID == "" && !creativeKind(kind)) || (recordID != "" && kind != "") {
		return nil, BadAuthRequest("请选择记录类型或档案")
	}
	rows, err := s.repo.CreativeRecords(userID, kind, recordID)
	if err != nil {
		return nil, err
	}
	if recordID != "" && len(rows) == 0 {
		return nil, &AppError{Status: 404, Code: 404, Message: "记录不存在或无权访问"}
	}
	out := make([]CreativeRecordOutput, 0, len(rows))
	for _, row := range rows {
		out = append(out, CreativeRecordOutput{
			ID: row.ID, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
			CreativeRecordInput: CreativeRecordInput{Kind: row.Kind, Name: row.Name, Version: row.Version, Data: json.RawMessage(row.DataJSON)},
		})
	}
	return out, nil
}

func validateCreativePersona(person map[string]any) error {
	if person["source"] != "original" && person["source"] != "authorized" {
		return BadAuthRequest("请选择数字人来源")
	}
	outfits, ok := person["outfits"].([]any)
	if !ok {
		return BadAuthRequest("数字人造型清单格式无效")
	}
	primary, _ := person["imageResourceId"].(string)
	found := primary == ""
	for _, item := range outfits {
		look, _ := item.(map[string]any)
		image, _ := look["imageResourceId"].(string)
		if image == "" {
			return BadAuthRequest("请重新选择造型图片")
		}
		found = found || image == primary
	}
	if !found {
		return BadAuthRequest("主形象不在当前造型清单中")
	}
	requiresConsent := person["source"] == "authorized"
	for _, field := range []string{"voiceId", "sampleResourceId", "motionResourceId"} {
		if person[field] != nil && person[field] != "" {
			requiresConsent = true
		}
	}
	if requiresConsent && person["consent"] != true {
		return BadAuthRequest("请确认已获得肖像或声音的使用授权")
	}
	return nil
}

// 档案只存媒体 ID。拒绝把模型密钥、浏览器临时链接和完整媒体编码写进版本记录。
func creativeResourceIDs(input CreativeRecordInput) ([]string, error) {
	var data map[string]any
	if len(input.Data) > 2<<20 || json.Unmarshal(input.Data, &data) != nil || len(data) == 0 {
		return nil, BadAuthRequest("档案内容无效或超过 2 MB")
	}
	if err := validateCreationContent(data); err != nil {
		return nil, err
	}
	switch input.Kind {
	case "persona":
		if err := validateCreativePersona(data); err != nil {
			return nil, err
		}
	case "performance":
		person, _ := data["person"].(map[string]any)
		if err := validateCreativePersona(person); err != nil {
			return nil, err
		}
		segments, _ := data["segments"].([]any)
		for _, raw := range segments {
			segment, _ := raw.(map[string]any)
			if segment["person"] != nil {
				actor, _ := segment["person"].(map[string]any)
				if err := validateCreativePersona(actor); err != nil {
					return nil, err
				}
			}
			if product, _ := segment["productResourceId"].(string); product != "" && segment["productConsent"] != true {
				return nil, BadAuthRequest("请确认本段商品图的使用授权")
			}
		}
	case "remake":
		draft, _ := data["draft"].(map[string]any)
		if draft["persona"] != nil {
			person, _ := draft["persona"].(map[string]any)
			if err := validateCreativePersona(person); err != nil {
				return nil, err
			}
		}
	}
	refs := map[string]bool{}
	var visit func(string, any, int) error
	visit = func(key string, value any, depth int) error {
		if depth > 40 {
			return BadAuthRequest("档案内容嵌套层级过多")
		}
		key = strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(key, "_", ""), "-", ""))
		switch key {
		case "apikey", "secret", "secretkey", "password", "authorization", "cookie", "headers", "baseurl", "token", "accesstoken", "refreshtoken":
			return BadAuthRequest("请移除凭证和渠道配置")
		}
		isRef := strings.HasSuffix(key, "resourceid") || strings.HasSuffix(key, "resourceids") || key == "storagekey"
		switch v := value.(type) {
		case map[string]any:
			if isRef {
				return BadAuthRequest("媒体引用应为已保存的素材编号")
			}
			for k, child := range v {
				if err := visit(k, child, depth+1); err != nil {
					return err
				}
			}
		case []any:
			for _, child := range v {
				if err := visit(key, child, depth+1); err != nil {
					return err
				}
			}
		case string:
			lower := strings.ToLower(strings.TrimSpace(v))
			if strings.HasPrefix(lower, "data:") || strings.HasPrefix(lower, "blob:") || strings.Contains(lower, "signature=") || strings.Contains(lower, "x-goog-credential=") {
				return BadAuthRequest("请先将临时媒体保存到素材库")
			}
			if isRef && v != "" {
				id := strings.TrimPrefix(strings.TrimPrefix(v, "resource://"), "resource:")
				if id == "" || len(id) > 64 || strings.ContainsAny(id, " /?#:") {
					return BadAuthRequest("媒体编号无效，请重新选择素材")
				}
				refs[id] = true
			}
		default:
			if isRef && value != nil {
				return BadAuthRequest("媒体编号格式不正确")
			}
		}
		return nil
	}
	if err := visit("", data, 0); err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(refs))
	for id := range refs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids, nil
}

func (s *Service) SaveCreativeRecord(userID, id string, req CreativeRecordInput) (*CreativeRecordOutput, error) {
	ids, err := validateCreativeRecordInput(userID, id, &req)
	if err != nil {
		return nil, err
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	var result *CreativeRecordOutput
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		var saveErr error
		result, saveErr = persistCreativeRecordTx(tx, userID, id, req, ids, policy)
		return saveErr
	})
	if err != nil {
		return nil, creationError(err)
	}
	return result, nil
}

// 网页和 MCP 共用版本、素材归属和容量校验。调用方持有 storageMu，可与任务和回执一起提交。
func saveCreativeRecordTx(tx *repository.Repository, userID, id string, req CreativeRecordInput, policy RuntimePolicySetting) (*CreativeRecordOutput, error) {
	ids, err := validateCreativeRecordInput(userID, id, &req)
	if err != nil {
		return nil, err
	}
	return persistCreativeRecordTx(tx, userID, id, req, ids, policy)
}

func validateCreativeRecordInput(userID, id string, req *CreativeRecordInput) ([]string, error) {
	req.Name = strings.TrimSpace(req.Name)
	if userID == "" || !creativeKind(req.Kind) || req.Name == "" || utf8.RuneCountInString(req.Name) > 120 {
		return nil, BadAuthRequest("请选择记录类型，名称填写 1 至 120 个字符")
	}
	if (id == "" && req.Version != 0) || (id != "" && req.Version < 1) {
		return nil, BadAuthRequest("保存前请核对当前版本")
	}
	return creativeResourceIDs(*req)
}

func persistCreativeRecordTx(tx *repository.Repository, userID, id string, req CreativeRecordInput, ids []string, policy RuntimePolicySetting) (*CreativeRecordOutput, error) {
	now := time.Now().UTC()
	record := model.CreativeRecord{ID: id, UserID: userID, Kind: req.Kind, Version: req.Version + 1, CreatedAt: now, UpdatedAt: now}
	keepHistory := req.Kind == "persona" || req.Kind == "template"
	if err := tx.LockCreativeOwner(userID); err != nil {
		return nil, err
	}
	size := int64(len(req.Name) + len(req.Data))
	delta := size
	if id == "" {
		record.ID = newID()
	} else {
		current, err := tx.CreativeRecordForUpdate(userID, id)
		if err != nil {
			return nil, err
		}
		if current.Kind != req.Kind || current.Version != req.Version {
			return nil, repository.ErrCreationConflict
		}
		record.CreatedAt = current.CreatedAt
		if !keepHistory {
			oldSize, err := tx.CreativeRevisionBytes(userID, id, current.Version)
			if err != nil {
				return nil, err
			}
			delta -= oldSize
		}
	}
	ready, err := tx.CreativeResourcesReady(userID, ids)
	if err != nil {
		return nil, err
	}
	if !ready {
		return nil, BadAuthRequest("有素材尚未就绪、已删除或不属于当前账号，请重新选择")
	}
	usage, err := tx.UserStructuredStorageUsage(userID)
	if err != nil {
		return nil, err
	}
	_, creationBytes, err := tx.CreationStorageUsage(userID)
	if err != nil {
		return nil, err
	}
	if err := validateStructuredStorageQuotaWithPolicy(usage, "creative", false, creationBytes+delta, policy.Resource); err != nil {
		return nil, err
	}
	revision := model.CreativeRevision{RecordID: record.ID, UserID: userID, Version: record.Version, Name: req.Name, DataJSON: string(req.Data), ByteCount: size, CreatedAt: now}
	if err := tx.SaveCreativeRevision(record, revision, ids, keepHistory); err != nil {
		return nil, err
	}
	req.Version = record.Version
	return &CreativeRecordOutput{CreativeRecordInput: req, ID: record.ID, CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt}, nil
}

func (s *Service) DeleteCreativeRecord(userID, id string, version int64) error {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return creationError(s.repo.Transaction(func(tx *repository.Repository) error {
		return deleteCreativeRecordTx(tx, userID, id, version)
	}))
}

func deleteCreativeRecordTx(tx *repository.Repository, userID, id string, version int64) error {
	if userID == "" || id == "" || version < 1 {
		return BadAuthRequest("删除前请核对档案和版本")
	}
	current, err := tx.CreativeRecordForUpdate(userID, id)
	if err != nil {
		return err
	}
	if current.Version != version {
		return repository.ErrCreationConflict
	}
	return tx.DeleteCreativeRecord(userID, id, version)
}
