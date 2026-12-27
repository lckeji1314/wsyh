package app

import (
	"context"
	"strings"

	"yingce/backend/internal/inspirations"
	"yingce/backend/internal/model"
)

// 只缓存与域名、登录状态无关的公开字段。不要把完整外观、作者信息或作品详情传给模板。
type publicHome struct {
	Brand, Title, Description, Keywords string
	ThemeColor, IconRevision           string
	Cards                               []publicHomeCard
}

type publicHomeCard struct {
	Title, Category, Cover string
}

func (s *Service) PublicHome(ctx context.Context) (*publicHome, error) {
	return s.publicHomeCache.Get(ctx, "home", func(ctx context.Context) (*publicHome, int, error) {
		reader := &Service{repo: s.repo.WithContext(ctx)}
		setting, appearance, err := reader.readAppearance()
		if err != nil {
			return nil, 0, err
		}
		// 首页只需要公开外观的文字、主题色和版本，不在 SSI 的等待时间内转换 Logo。
		public := publicAppearanceSetting(setting, appearance)
		home := &publicHome{
			Brand: public.BrandName, Title: public.SEOTitle,
			Description: public.SEODescription, Keywords: public.SEOKeywords,
			ThemeColor: public.ActiveSkin.Tokens.Light.Canvas,
		}
		if public.LogoConfigured {
			home.IconRevision = public.Revision
		}
		size := len(home.Brand) + len(home.Title) + len(home.Description) + len(home.Keywords) + len(home.ThemeColor) + len(home.IconRevision)
		// 沿用灵感大厅的匿名推荐排序，列表最后一条仅用于判断是否有下一页。
		const limit = 24
		entries, err := reader.userInspirationDomain().UserEntries("", model.InspirationQuery{
			Feed: "recommended", Media: "all", Page: 1, PageSize: limit,
		})
		if err != nil {
			// 灵感暂不可用时仍提供已配置的站点信息。
			return home, size, nil
		}
		for _, entry := range entries[:min(limit, len(entries))] {
			if entry.Status != model.InspirationApproved {
				continue
			}
			card := publicHomeCard{Title: entry.Title, Category: entry.Category}
			for _, cover := range []string{entry.Image, entry.PreviewImage} {
				// 不生成存储签名、不公开资源 ID，只收录已有的稳定公开封面。
				if (strings.HasPrefix(cover, "https://") || strings.HasPrefix(cover, "/inspirations/")) &&
					!strings.Contains(cover, "?") && inspirations.ValidUserEntryMediaURL(cover) {
					card.Cover = cover
					break
				}
			}
			size += len(card.Title) + len(card.Category) + len(card.Cover) + 48
			home.Cards = append(home.Cards, card)
		}
		return home, size, nil
	})
}

func (s *Service) invalidatePublicHome() {
	if s.publicHomeCache != nil {
		s.publicHomeCache.Clear()
	}
}
