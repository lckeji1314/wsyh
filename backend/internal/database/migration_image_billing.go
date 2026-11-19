package database

import (
	"gorm.io/gorm"
)

// These schemas intentionally expose only the columns introduced by this
// migration. Using explicit field names avoids GORM's ambiguity when a
// top-level ImagePricing field and an embedded cost pricing field coexist.
type imageBillingChannelModelPriceTierColumns struct {
	ImagePricing     string `gorm:"column:image_pricing;type:text"`
	CostImagePricing string `gorm:"column:cost_image_pricing;type:text"`
}

func (imageBillingChannelModelPriceTierColumns) TableName() string {
	return "channel_model_price_tiers"
}

type imageBillingOrderColumns struct {
	ImagePricing         string `gorm:"column:image_pricing;type:text"`
	CostImagePricing     string `gorm:"column:cost_image_pricing;type:text"`
	ImageUsage           string `gorm:"column:image_usage;type:text"`
	ImageInputImages     int64  `gorm:"column:image_input_images;not null;default:0"`
	ImageMaxOutputImages int64  `gorm:"column:image_max_output_images;not null;default:0"`
}

func (imageBillingOrderColumns) TableName() string {
	return "billing_orders"
}

type imageBillingLogicalModelColumns struct {
	ImagePricing string `gorm:"column:image_pricing;type:text"`
}

func (imageBillingLogicalModelColumns) TableName() string {
	return "logical_models"
}

func migrateImageUsageBilling(tx *gorm.DB) error {
	for _, change := range []struct {
		entity  any
		columns []string
	}{
		{&imageBillingChannelModelPriceTierColumns{}, []string{"ImagePricing", "CostImagePricing"}},
		{&imageBillingOrderColumns{}, []string{"ImagePricing", "CostImagePricing", "ImageUsage", "ImageInputImages", "ImageMaxOutputImages"}},
		{&imageBillingLogicalModelColumns{}, []string{"ImagePricing"}},
	} {
		if !tx.Migrator().HasTable(change.entity) {
			continue
		}
		for _, column := range change.columns {
			if !tx.Migrator().HasColumn(change.entity, column) {
				if err := tx.Migrator().AddColumn(change.entity, column); err != nil {
					return err
				}
			}
		}
	}
	return nil
}
