package app

import (
	"encoding/json"
	"maps"
	"slices"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Moving an unchanged image between storage backends must not invalidate its
// translation. Legacy resources without a content digest use object identity.
func translationFileVersion(file *model.Resource) string {
	if file.ContentSHA256 == "" {
		return productResourceVersion(file)
	}
	return creationHash([]any{file.ID, file.ContentSHA256, file.Size, file.MimeType, file.Width, file.Height})
}

func validateTranslationSource(repo *repository.Repository, row *model.EcommerceTranslation, resourceID string) error {
	links, err := repo.EcommerceTranslationLinks(row.UserID, row.ID)
	if err != nil {
		return err
	}
	files, err := repo.EcommerceTranslationFiles(row.UserID, []string{resourceID})
	if err != nil {
		return creationError(err)
	}
	if len(files) != 1 || links[resourceID] != translationFileVersion(&files[0]) {
		return creationConflict("原图或资源版本有变化，请重新选择翻译图片")
	}
	return nil
}

func persistTranslation(tx *repository.Repository, row *model.EcommerceTranslation, p *EcommerceTranslationPayload) error {
	ids := make(map[string]bool)
	for _, img := range p.Images {
		ids[img.ResourceID] = true
		for _, target := range img.Targets {
			if target.ResultResourceID != "" {
				ids[target.ResultResourceID] = true
			}
		}
	}
	links, err := tx.EcommerceTranslationLinks(row.UserID, row.ID)
	if err != nil {
		return err
	}
	files, err := tx.EcommerceTranslationFiles(row.UserID, slices.Sorted(maps.Keys(ids)))
	if err != nil {
		return err
	}
	added := make([]model.EcommerceTranslationResource, 0)
	for _, file := range files {
		if file.Size <= 0 {
			return BadAuthRequest("图片内容不可用，请重新选择")
		}
		version := translationFileVersion(&file)
		if old, found := links[file.ID]; found {
			if old != version {
				return creationConflict("图片版本已变化，请先重新核对翻译批次")
			}
			delete(links, file.ID)
		} else {
			added = append(added, model.EcommerceTranslationResource{UserID: row.UserID, BatchID: row.ID, ResourceID: file.ID, Version: version})
		}
	}
	encoded, err := json.Marshal(p)
	if err != nil {
		return err
	}
	if len(encoded) > 16<<20 {
		return BadAuthRequest("翻译文字过多，请分批处理")
	}
	var content any
	if err := json.Unmarshal(encoded, &content); err != nil {
		return err
	}
	if err := validateCreationContent(content); err != nil {
		return err
	}
	row.ImagesJSON = string(encoded)
	return tx.SaveEcommerceTranslation(row, added, slices.Sorted(maps.Keys(links)))
}
