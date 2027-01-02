package app

import (
	"context"
	"errors"
	"mime/multipart"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/skills"
)

const SkillPackageUploadMaxBytes = skills.SkillPackageUploadMaxBytes
const SkillPackageEditMaxBytes = skills.SkillPackageEditMaxBytes

var ErrNotBuiltinSkill = skills.ErrNotBuiltinSkill

type (
	SkillContextRequest                   = skills.SkillContextRequest
	SkillContextResult                    = skills.SkillContextResult
	SkillContextEntry                     = skills.SkillContextEntry
	SkillContextRef                       = skills.SkillContextRef
	SkillContextFile                      = skills.SkillContextFile
	SkillShowcaseMedia                    = skills.SkillShowcaseMedia
	SkillEffectiveUser                    = skills.SkillEffectiveUser
	SkillItem                             = skills.SkillItem
	AddedSkillReference                   = skills.AddedSkillReference
	SkillCategory                         = skills.SkillCategory
	SkillLibraryCategory                  = skills.SkillLibraryCategory
	SkillLibraryCategoryList              = skills.SkillLibraryCategoryList
	SkillLibraryCategoryMutationRequest   = skills.SkillLibraryCategoryMutationRequest
	SkillLibraryCategoryAssignmentRequest = skills.SkillLibraryCategoryAssignmentRequest
	SkillListRequest                      = skills.SkillListRequest
	SkillList                             = skills.SkillList
	SkillPurchaseRequest                  = skills.SkillPurchaseRequest
	SkillPurchaseResult                   = skills.SkillPurchaseResult
	SkillMutationRequest                  = skills.SkillMutationRequest
	SkillInstallRequest                   = skills.SkillInstallRequest
	SkillGitHubInstallRequest             = skills.SkillGitHubInstallRequest
	SkillGitHubDiscoverRequest            = skills.SkillGitHubDiscoverRequest
	SkillGitHubDiscovery                  = skills.SkillGitHubDiscovery
	SkillPackageFileItem                  = skills.SkillPackageFileItem
	SkillPackageFileContent               = skills.SkillPackageFileContent
	SkillPackageBundleFile                = skills.SkillPackageBundleFile
	SkillPackageBundle                    = skills.SkillPackageBundle
	SkillFileSearchResult                 = skills.SkillFileSearchResult
	SkillPackageFileOperation             = skills.SkillPackageFileOperation
	SkillPackageEditRequest               = skills.SkillPackageEditRequest
	SkillPackageEditResult                = skills.SkillPackageEditResult
	SkillPreset                           = skills.SkillPreset
	SkillRecommendationList               = skills.SkillRecommendationList
	SkillRecommendationIndustry           = skills.SkillRecommendationIndustry
	SkillRecommendationItem               = skills.SkillRecommendationItem
	SkillRecommendationInstallRequest     = skills.SkillRecommendationInstallRequest
	SkillRecommendationInstallResult      = skills.SkillRecommendationInstallResult
)

func (s *Service) DiscoverGitHubSkills(ctx context.Context, userID string, req SkillGitHubDiscoverRequest) (*SkillGitHubDiscovery, error) {
	return s.skillDomain().DiscoverGitHubSkills(ctx, userID, req)
}

// SkillRecommendations 返回按行业分组的推荐技能及当前用户的安装状态。
func (s *Service) SkillRecommendations(userID string) (*SkillRecommendationList, error) {
	return s.skillDomain().SkillRecommendations(userID)
}

// InstallSkillRecommendations 安装某个行业的推荐技能（未指定则全部）。
func (s *Service) InstallSkillRecommendations(userID, industryID string, req SkillRecommendationInstallRequest) (*SkillRecommendationInstallResult, error) {
	return s.skillDomain().InstallSkillRecommendations(userID, industryID, req)
}

// SetSkillAgentMode 设置已安装技能是否允许 Agent 自动发现（auto / manual）。
func (s *Service) SetSkillAgentMode(userID, id, mode string) (*SkillItem, error) {
	return s.skillDomain().SetSkillAgentMode(userID, id, mode)
}

// The HTTP request must never select an internal full-text or chain profile.
func (s *Service) ResolveSkillContext(ctx context.Context, userID string, req SkillContextRequest) (*SkillContextResult, error) {
	switch req.Profile {
	case "creation", "canvas", "shortDrama", "director":
	default:
		return nil, BadAuthRequest("请选择有效的技能读取场景")
	}
	admin, err := s.skillDomain().IsAdministrator(userID)
	if err != nil {
		return nil, err
	}
	req.PublicOnly = !admin
	result, err := s.readSelectedSkills(ctx, userID, req)
	if err != nil || admin {
		return result, err
	}
	for i := range result.Entries {
		entry := &result.Entries[i]
		entry.VersionID, entry.Version = "", ""
		for j := range entry.Files {
			entry.Files[j].SHA256 = ""
		}
	}
	return result, nil
}

func (s *Service) readSelectedSkills(ctx context.Context, userID string, req SkillContextRequest) (*SkillContextResult, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	if s.coordinator != nil {
		allowed, err := s.coordinator.Allow(ctx, "skill-read:user:"+userID, 120, time.Minute)
		if err != nil {
			return nil, NewAppError(503, "暂时无法准备技能资料")
		}
		if !allowed {
			return nil, NewAppError(429, "读取技能过于频繁，请稍后重试")
		}
		release, ok, err := s.coordinator.Acquire(ctx, "skill-read:global", 16, 15*time.Second)
		if err != nil {
			return nil, NewAppError(503, "暂时无法准备技能资料")
		}
		if !ok {
			return nil, NewAppError(429, "技能读取繁忙，请稍后重试")
		}
		defer release()
	}
	return s.skillDomain().ResolveSkillContext(ctx, userID, req)
}

func (s *Service) skillDomain() *skills.Service {
	if s == nil {
		return skills.New(nil, "", nil)
	}
	if s.skills != nil {
		return s.skills
	}
	return skills.New(s.repo, s.dataDir, s.runWorkerLoop)
}

func (s *Service) Skills(userID string, req SkillListRequest) (*SkillList, error) {
	return s.skillDomain().Skills(userID, req)
}

func (s *Service) AddedSkills(userID string) ([]AddedSkillReference, error) {
	return s.skillDomain().AddedSkills(userID)
}

func (s *Service) SkillLibraryCategories(userID string, scope string) (*SkillLibraryCategoryList, error) {
	return s.skillDomain().SkillLibraryCategories(userID, scope)
}

func (s *Service) CreateSkillLibraryCategory(actor *model.User, req SkillLibraryCategoryMutationRequest) (*SkillLibraryCategory, error) {
	return s.skillDomain().CreateSkillLibraryCategory(actor, req)
}

func (s *Service) DeleteSkillLibraryCategory(actor *model.User, id string) error {
	return s.skillDomain().DeleteSkillLibraryCategory(actor, id)
}

func (s *Service) SetSkillLibraryCategory(userID string, skillID string, categoryID string) (*SkillItem, error) {
	return s.skillDomain().SetSkillLibraryCategory(userID, skillID, categoryID)
}

// SkillPresets 返回场景预设目录（只读；数据随技能种子发布，无需用户上下文）。
func (s *Service) SkillPresets() ([]SkillPreset, error) {
	return s.skillDomain().SkillPresets()
}

func (s *Service) SkillDetail(userID string, id string) (*SkillItem, error) {
	return s.skillDomain().SkillDetail(userID, id)
}

func (s *Service) PurchaseSkill(userID, id string, req SkillPurchaseRequest) (*SkillPurchaseResult, error) {
	if err := s.RequireFeature(FeatureCredits); err != nil {
		return nil, err
	}
	return s.skillDomain().PurchaseSkill(userID, id, req)
}

func (s *Service) CreateSkill(userID string, req SkillMutationRequest) (*SkillItem, error) {
	return s.skillDomain().CreateSkill(userID, req)
}

func (s *Service) UpdateSkill(userID string, id string, req SkillMutationRequest) (*SkillItem, error) {
	return s.skillDomain().UpdateSkill(userID, id, req)
}

func (s *Service) DeleteSkill(userID string, id string) error {
	return s.skillDomain().DeleteSkill(userID, id)
}

func (s *Service) DeleteBuiltinSkill(actor *model.User, id string) error {
	return s.skillDomain().DeleteBuiltinSkill(actor, id)
}

func (s *Service) IsNotBuiltinSkill(err error) bool {
	return errors.Is(err, skills.ErrNotBuiltinSkill)
}

func (s *Service) SetSkillAdded(userID string, id string, added bool) (*SkillItem, error) {
	return s.skillDomain().SetSkillAdded(userID, id, added)
}

func (s *Service) SetSkillLiked(userID string, id string, liked bool) (*SkillItem, error) {
	return s.skillDomain().SetSkillLiked(userID, id, liked)
}

func (s *Service) EnsureBuiltinSkills() error {
	if err := s.skillDomain().EnsureBuiltinSkills(); err != nil {
		return err
	}
	// 在同步文件包之后校验预设与行业推荐，确保它们只引用当前启用的稳定技能 ID。
	if _, err := s.SkillPresets(); err != nil {
		return err
	}
	return skills.ValidateSkillRecommendations()
}

func (s *Service) EnsureSkillPackages() error {
	return s.skillDomain().EnsureSkillPackages()
}

func (s *Service) InstallSkillUpload(userID string, sourceType string, header *multipart.FileHeader, req SkillInstallRequest) (*SkillItem, error) {
	return s.skillDomain().InstallSkillUpload(userID, sourceType, header, req)
}

func (s *Service) InstallGitHubSkill(userID string, req SkillGitHubInstallRequest) (*SkillItem, error) {
	return s.skillDomain().InstallGitHubSkill(userID, req)
}

func (s *Service) SyncGitHubSkill(userID string, skillID string) (*SkillItem, error) {
	return s.skillDomain().SyncGitHubSkill(userID, skillID)
}

func (s *Service) SkillPackageFiles(userID string, skillID string) ([]SkillPackageFileItem, error) {
	return s.skillDomain().SkillPackageFiles(userID, skillID)
}

func (s *Service) SkillPackageFile(userID string, skillID string, filePath string) (*SkillPackageFileContent, error) {
	return s.skillDomain().SkillPackageFile(userID, skillID, filePath)
}

func (s *Service) SkillPackageRawFile(userID string, skillID string, filePath string) ([]byte, string, string, error) {
	return s.skillDomain().SkillPackageRawFile(userID, skillID, filePath)
}

func (s *Service) SkillPackageBundle(userID string, skillID string) (*SkillPackageBundle, error) {
	return s.skillDomain().SkillPackageBundle(userID, skillID)
}

// EditSkillPackageFiles 由作者批量修改技能包文本文件并生成新版本（乐观锁基于 baseVersionId）。
func (s *Service) EditSkillPackageFiles(userID string, skillID string, req SkillPackageEditRequest) (*SkillPackageEditResult, error) {
	return s.skillDomain().EditSkillPackageFiles(userID, skillID, req)
}
func (s *Service) SearchSkillPackage(userID string, skillID string, query string) ([]SkillFileSearchResult, error) {
	return s.skillDomain().SearchSkillPackage(userID, skillID, query)
}

func (s *Service) startSkillSyncWorker(ctx context.Context) {
	s.skillDomain().StartSyncWorker(ctx)
}
