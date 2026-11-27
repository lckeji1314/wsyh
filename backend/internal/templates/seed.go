package templates

import (
	"fmt"
	"time"

	"yingce/backend/internal/model"

	"github.com/google/uuid"
)

type builtinTemplate struct {
	Key           string
	Title         string
	Description   string
	CoverURL      string
	Area          string
	Target        string
	WorkbenchTool string
	Config        string
	HomepageOrder int
	SortOrder     int
}

var builtinTemplates = []builtinTemplate{
	{
		Key: "drama-character", Title: "短剧角色定妆", Description: "拆解人物气质与造型，生成角色定妆参考。", CoverURL: "/short-drama-styles/period-live-action.jpg",
		Area: "image", Target: model.CreationTemplateTargetWorkbench, WorkbenchTool: "drama-character-bible",
		HomepageOrder: 1, SortOrder: 10,
	},
	{
		Key: "cinematic-portrait", Title: "电影感人物海报", Description: "35mm 胶片质感，留白构图与电影光影。", CoverURL: "/short-drama-styles/real-life.jpg",
		Area: "image", Target: model.CreationTemplateTargetCreate,
		Config:        `{"mode":"image","ratio":"3:4","prompt":"电影感人物海报，半身近景，人物位于画面偏侧位置，背景留出干净的负空间。使用 35mm 胶片质感、柔和侧逆光与克制的冷暖对比，皮肤保留真实纹理，发丝和衣料有自然层次；表情安静但有故事感，画面不出现文字、水印和多余人物。"}`,
		HomepageOrder: 2, SortOrder: 20,
	},
	{
		Key: "cyber-neon", Title: "赛博霓虹分镜", Description: "雨夜霓虹推进镜头，生成 5 秒电影分镜。", CoverURL: "/short-drama-styles/cyberpunk-neon.jpg",
		Area: "video", Target: model.CreationTemplateTargetCreate,
		Config:        `{"mode":"video","ratio":"16:9","seconds":"5","prompt":"赛博朋克未来城市的雨夜街巷，霓虹灯牌在湿地面上形成反射，镜头从人物背后缓慢向前推进，人物撑伞走入画面深处。保持单一主体、稳定构图和连续光源，雨丝、烟雾与霓虹颜色自然变化，不切镜、不变形、不生成文字。"}`,
		HomepageOrder: 3, SortOrder: 30,
	},
	{
		Key: "hk-retro-poster", Title: "港风复古海报", Description: "九十年代港片色调，旧街区霓虹与胶片颗粒。", CoverURL: "/short-drama-styles/retro-hong-kong.jpg",
		Area: "image", Target: model.CreationTemplateTargetCreate,
		Config:        `{"mode":"image","ratio":"3:4","prompt":"九十年代港风电影海报，人物半身站在旧街区骑楼下，暖黄路灯与霓虹招牌形成层次光，轻微胶片颗粒、低饱和青绿色暗部与暖色肤色。构图保留上方标题留白，不生成任何文字、logo 或水印，人物五官和服装结构清晰稳定。"}`,
		HomepageOrder: 4, SortOrder: 40,
	},
	{
		Key: "ecommerce-hero", Title: "电商商品主图", Description: "棚拍光与真实阴影，保留商品包装和材质。", CoverURL: "/commerce/examples/diffuser-white-v1.png",
		Area: "ecommerce", Target: model.CreationTemplateTargetEcommerce,
		Config:        `{"instruction":"分析商品主体，生成一张干净、有品牌感的电商主图：保留商品轮廓、颜色、材质、包装和标签，不虚构卖点或文字；使用柔和棚拍光、真实接触阴影和简洁背景，主体占画面主要区域。","platform":"taobao","count":2}`,
		HomepageOrder: 5, SortOrder: 50,
	},
	{
		Key: "noir-scene", Title: "黑色电影场景", Description: "低调布光与百叶窗光束，生成悬疑场景。", CoverURL: "/short-drama-styles/suspense-noir.jpg",
		Area: "video", Target: model.CreationTemplateTargetCreate,
		Config:        `{"mode":"video","ratio":"16:9","seconds":"5","prompt":"黑色电影风格的深夜办公室，百叶窗把冷白月光切成条带投在墙面上，人物坐在桌后缓慢抬头看向镜头，烟雾在光束中漂浮。镜头轻微前推，保持低调布光、稳定人物身份和空间轴线；不切镜、不新增人物、不生成文字。"}`,
		HomepageOrder: 6, SortOrder: 60,
	},
	{
		Key: "neo-chinese-scene", Title: "新中式场景概念", Description: "薄雾庭院与木质回廊，低饱和东方空间。", CoverURL: "/short-drama-styles/neo-chinese.jpg",
		Area: "image", Target: model.CreationTemplateTargetCreate,
		Config:    `{"mode":"image","ratio":"16:9","prompt":"新中式电影场景概念图，清晨薄雾中的庭院与远处山影，木质回廊、青石地面和少量竹影形成前中后景层次。使用低饱和青绿与暖灰、自然漫射光，画面安静克制，不出现人物、文字、水印和现代物件。"}`,
		SortOrder: 70,
	},
	{
		Key: "ink-storyboard", Title: "水墨分镜", Description: "墨色层次与宣纸留白，生成东方分镜。", CoverURL: "/short-drama-styles/ink-narrative.jpg",
		Area: "image", Target: model.CreationTemplateTargetCreate,
		Config:    `{"mode":"image","ratio":"16:9","prompt":"水墨电影分镜，远景山峦与近景人物剪影形成留白层次，墨色从浓到淡自然过渡，局部保留宣纸纹理与飞白笔触。构图克制、视线方向明确，不生成文字、印章或水印。"}`,
		SortOrder: 80,
	},
}

func (s *Service) EnsureBuiltinCatalog() error {
	existing, err := s.repo.CreationTemplates(false)
	if err != nil {
		return fmt.Errorf("inspect creation templates: %w", err)
	}
	// 已存在的目录只补齐内置模板新增的描述，不恢复管理员删除或替换的模板。
	if len(existing) > 0 {
		byID := make(map[string]*model.CreationTemplate, len(existing))
		for index := range existing {
			byID[existing[index].ID] = &existing[index]
		}
		for _, seed := range builtinTemplates {
			item := byID[builtinTemplateID(seed.Key)]
			if item == nil || item.Description != "" || seed.Description == "" {
				continue
			}
			item.Description = seed.Description
			if err := s.repo.SaveCreationTemplate(item); err != nil {
				return fmt.Errorf("backfill creation template description %s: %w", seed.Key, err)
			}
		}
		return nil
	}
	now := time.Now().UTC()
	for _, seed := range builtinTemplates {
		config := seed.Config
		if config == "" {
			config = "{}"
		}
		item := &model.CreationTemplate{
			ID:              builtinTemplateID(seed.Key),
			Title:           seed.Title,
			Description:     seed.Description,
			CoverURL:        seed.CoverURL,
			Area:            seed.Area,
			LaunchTarget:    seed.Target,
			WorkbenchToolID: builtinWorkbenchToolID(seed.WorkbenchTool),
			ConfigJSON:      config,
			OwnerType:       model.CreationTemplateOwnerOfficial,
			Visibility:      model.CreationTemplateVisibilityPublic,
			Status:          model.CreationTemplateStatusPublished,
			HomepageVisible: seed.HomepageOrder > 0,
			HomepageOrder:   seed.HomepageOrder,
			SortOrder:       seed.SortOrder,
			Enabled:         true,
			Version:         1,
			CreatedBy:       "system",
			UpdatedBy:       "system",
			CreatedAt:       now,
			UpdatedAt:       now,
		}
		if seed.WorkbenchTool == "" {
			item.WorkbenchToolID = ""
		}
		if err := s.repo.CreateCreationTemplateIfMissing(item); err != nil {
			return fmt.Errorf("seed creation template %s: %w", seed.Key, err)
		}
	}
	return nil
}

func builtinTemplateID(key string) string {
	return uuid.NewSHA1(uuid.NameSpaceURL, []byte("yingce/creation-template/"+key)).String()
}

func builtinWorkbenchToolID(key string) string {
	if key == "" {
		return ""
	}
	return uuid.NewSHA1(uuid.NameSpaceURL, []byte("yingce/workbench/tool/"+key)).String()
}
