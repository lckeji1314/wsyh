package database

import (
	"errors"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

func migrateSkillCurationRoots(tx *gorm.DB) error {
	if err := tx.AutoMigrate(&model.SkillCurationRoot{}, &model.SkillCurationRootAssignment{}); err != nil {
		return err
	}
	roots := model.DefaultSkillCurationRoots()
	return tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&roots).Error
}

func migrateNovelSkillCurationRoot(tx *gorm.DB) error {
	var existing model.SkillCurationRoot
	if err := tx.Where("id = ?", "novel").First(&existing).Error; err == nil {
		return nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}

	err := tx.Where("normalized_name = ?", "小说创作").First(&existing).Error
	if err == nil {
		// 同名自定义分类保留所有显示配置，只规范标识并迁移关联，避免唯一名称冲突。
		if err := tx.Model(&model.SkillCurationCategory{}).Where("root_tag = ?", existing.ID).Update("root_tag", "novel").Error; err != nil {
			return err
		}
		if err := tx.Model(&model.SkillCurationRootAssignment{}).Where("root_id = ?", existing.ID).Update("root_id", "novel").Error; err != nil {
			return err
		}
		if err := tx.Model(&model.SkillCurationRoot{}).Where("id = ?", existing.ID).Update("id", "novel").Error; err != nil {
			return err
		}
	} else if errors.Is(err, gorm.ErrRecordNotFound) {
		root := model.SkillCurationRoot{ID: "novel", Name: "小说创作", NormalizedName: "小说创作", IconKey: "shapes", SortOrder: 15, Enabled: true}
		if err := tx.Create(&root).Error; err != nil {
			return err
		}
	} else {
		return err
	}
	return tx.Model(&model.SkillCurationSetting{}).Where("id = ?", 1).UpdateColumn("revision", gorm.Expr("revision + 1")).Error
}
