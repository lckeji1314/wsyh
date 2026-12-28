package app

import (
	"encoding/json"
	"yingce/backend/internal/model"
)

// KB08: 国内外电商平台知识库 - 平台规则、尺寸要求、合规要点
// 提供主流电商平台的规则和规范,帮助 Agent 制定符合平台要求的视觉方案
func kb08PlatformRulesKnowledge() []model.EcommerceKnowledgeEntry {
	specs := []struct {
		id, title string
		platforms []string
		guidance  string
	}{
		{
			"kb08-taobao-tmall-rules", "淘宝天猫主图与详情页规范", []string{"taobao", "tmall"},
			"主图要求：尺寸800x800px起(支持放大镜功能需1200x1200px以上),正方形1:1,白底或场景底,主体占比70%以上,前五张主图不能有牛皮癣文字(促销/水印/拼接)。详情页：宽度750px(适配移动端),长度不限但建议单屏高度1200-1600px,图片单张不超过3MB,总大小不超过5MB(建议分段加载)。禁止内容：禁用'最''第一''国家级'等绝对化用词,不得使用国旗国徽,不得暗示医疗功效,不得虚假宣传认证和检测。特殊品类：食品需展示生产许可证,美妆需备案证明,医疗器械需注册证。注意：规则持续更新,以平台最新公告为准。",
		},
		{
			"kb08-jd-platform-standards", "京东商品图片规范", []string{"jd"},
			"主图规范：尺寸800x800px或1000x1000px,纯白底(RGB 255,255,255),商品居中占比60-85%,不得有水印LOGO边框文字,不得拼接多张图或多角度。详情页：PC端宽度990px,移动端宽度750px,需同时提供两套或使用响应式设计,图片清晰度高,单张大小控制在500KB以内。主图要求：第一张必须白底纯商品图,第二到五张可以是场景图或细节图,六到八张可适当增加文字说明。合规要点：不得出现其他平台元素(淘宝/天猫等),不得出现非京东的促销信息,特殊品类需提供资质证明。",
		},
		{
			"kb08-douyin-tiktok-visual", "TikTok Shop 商品图与短视频封面分工", []string{"tiktok", "tiktok-shop"},
			"先核对 TikTok Shop 销售站点。美国站主图使用白色背景清晰展示本款商品，商品图不添加文字、角标、水印或边框，保留商品本身已有的印刷。短视频封面单独策划。站点未明确时用简洁无字方案并标记需复核，其他站点以当地规则为准。",
		},
		{
			"kb08-amazon-image-requirements", "Amazon 商品图片要求", []string{"amazon"},
			"主图(Main Image)：纯白底(RGB 255,255,255),商品占画面至少85%,不得有文字/水印/边框/其他物品,需展示整个商品,JPEG格式,最长边至少1000px(推荐2000px以上启用缩放功能)。附图(Additional Images)：可以有场景/细节/使用图,可以有文字说明(但需克制),展示不同角度和使用方式,保持专业摄影品质。图片规范：文件名包含产品标识符(ASIN/SKU),sRGB色彩空间,准确展示商品颜色和尺寸,不得误导消费者。禁止内容：不得有促销徽章/限时优惠,不得有Amazon logo,不得展示裸露内容,儿童商品需符合儿童安全法规。",
		},
		{
			"kb08-shopify-best-practices", "Shopify 独立站图片最佳实践", []string{"shopify"},
			"图片尺寸：主图推荐2048x2048px(支持高清放大),保持1:1或4:5比例,JPEG/PNG格式,单张控制在200-500KB(优化加载速度)。展示策略：第一张白底或简洁背景突出商品,第二张生活场景图,第三到第五张多角度和细节图,第六到第八张使用图或氛围图。详情页设计：自由度高,可设计品牌化的详情页(无750px宽度限制),注重加载速度和移动端体验,建议使用2-3倍图(Retina屏适配)。SEO优化：文件名使用描述性关键词,填写Alt文本,压缩图片体积,使用WebP格式(更小体积更高质量)。无平台限制但需注意：各国广告法规,支付网关图片要求,社交媒体分享缩略图(1200x630px)。",
		},
		{
			"kb08-xiaohongshu-content", "小红书商品笔记图片规范", []string{"xiaohongshu"},
			"图片尺寸：首图3:4竖图(1080x1440px)或1:1方图(1080x1080px),最多9张,JPEG/PNG,单张不超过20MB。内容风格：真实生活场景,个人使用体验,自然光摄影,生活化构图(非精修商业图)。封面图要求：有吸引力的场景或使用效果,可适当添加标题文字(但不要满屏文字),真实不过度美颜,第一眼就能看懂内容。详情图：展示使用前后对比,多角度展示,真实使用场景,适当标注重点(箭头/圈注)。禁止内容：纯商品白底图(太硬广),过度P图失真,夸大效果,虚假对比,诱导关注的文字。注意：小红书用户更看重真实分享而非广告感,建议UGC风格而非传统电商图风格。",
		},
		{
			"kb08-pinduoduo-requirements", "拼多多商品图片规范", []string{"pdd", "pinduoduo"},
			"主图要求：尺寸750x750px以上,正方形,白底或场景底,商品清晰完整,可适当添加促销文字(但不要过度)。详情页：宽度750px(移动端),图片清晰展示商品信息,突出性价比和实用性,可以有价格对比和促销信息(需真实)。内容特点：拼多多用户对价格敏感,图片可以更直接地展示优惠和实惠,但必须真实不夸大,商品主体清晰,使用场景接地气。合规要点：不得虚假宣传,不得使用'最低价''全网最便宜'等绝对化用词,食品/美妆/母婴等特殊品类需提供资质。注意：拼多多图片审核相对宽松,但仍需保证真实性和合规性。",
		},
		{
			"kb08-etsy-listing-images", "Etsy 手作商品图片要求", []string{"etsy"},
			"图片要求：最多10张,最小尺寸2000x2000px,主图必须展示实际出售的商品,需展示商品尺寸感(与常见物品对比或手持展示)。内容策略：第一张清晰商品全貌(白底或简洁背景),第二张展示尺寸/细节,第三到五张不同角度和使用场景,第六到十张可以是包装/细节/制作过程。手工特色：可以展示制作过程和手工细节,强调独特性和定制服务,展示材质质感和工艺。禁止内容：不得使用他人图片,不得展示非出售商品,不得虚假宣传手工制作,不得误导尺寸和颜色。注意：Etsy买家重视独特性和手工价值,图片需传递artisan感而非工业化批量感。",
		},
		{
			"kb08-cross-platform-adaptation", "跨平台图片适配策略", []string{},
			"先确认本次发布的平台、地区、商品类目和图片位置。主图突出实际销售的商品，场景与细节分别给附图和详情。尺寸、占画幅比例、背景和文字限制逐个入口核对。换平台导出时重新取景并预览裁切，不沿用其他站点的硬性要求。",
		},
		{
			"kb08-compliance-checklist", "电商图片合规自查清单", []string{},
			"交付前分别核对商品外观、随附清单、图片内文案和素材授权。出现参数、功能、认证或对比结论时逐项查找本款证据，缺少依据就移除对应表达。各地与各类目的限制、资质和图片审核以目标平台当前要求为准。",
		},
	}

	entries := make([]model.EcommerceKnowledgeEntry, 0, len(specs))
	for _, spec := range specs {
		content, _ := json.Marshal(map[string]string{
			"guidance":    spec.guidance,
			"domain":      "KB08",
			"application": "平台规则遵循、图片尺寸规范、合规性检查",
		})
		entries = append(entries, model.EcommerceKnowledgeEntry{
			ID:              spec.id,
			SourceID:        "meiye-kb08",
			KnowledgeDomain: "KB08",
			KnowledgeType:   "platform_rule",
			Title:           spec.title,
			ContentJSON:     string(content),
			Category:        "general",
			TagsJSON:        "[]",
			PlatformsJSON:   mustJSON(spec.platforms),
			LanguagesJSON:   "[]",
			SourceURL:       "builtin://meiyeai/kb08-platform-rules",
			Version:         "kb08-v2-20261228",
			TrustLevel:      "first_party",
			ReviewStatus:    "approved",
			License:         "MeiYeAI KB08 Original",
		})
	}
	guides := ecommerceGuideEntries("KB08", "platform_rule", []ecommerceGuideRule{
		{
			source: googleImageGuide, slug: "main", section: "图片要求 · 促销元素、占位图和边框",
			title:      "Google Merchant 主图的售卖主体",
			guidance:   "image_link 使用实际销售的这一款商品，保留实物自带标识，完整展示外轮廓。清除后期加上的促销文字、价格、店铺标记、水印和边框，移走不随货交付的物品。不要提交占位图。图标、插图或纯色块限 Google 明示允许的对应类目。",
			imageTypes: []string{"main", "white", "single", "sku", "set"},
			tags:       []string{"主图", "首图", "白底", "image_link", "促销", "水印"},
		},
		{
			source: googleGalleryGuide, slug: "additional", section: "Feed 属性 · 附加图",
			title:      "Google Merchant 附加图与局部视角",
			guidance:   "additional_image_link 可分配给侧背面、使用比例、材质近照和包装等补充视图。每张回答不同的问题，避免重复首图。提交时最多提供十个附加图网址，文件大小、分辨率和链接需按主图技术要求核对。该数量上限不改变本轮创作张数。",
			imageTypes: []string{"secondary", "set", "detail", "material", "package", "size", "three-view"},
			tags:       []string{"附加图", "辅图", "副图", "多角度", "细节图", "additional_image_link"},
		},
		{
			source: googleImageGuide, slug: "variant", section: "最佳实践 · 款式与规格",
			title:      "Google Merchant 分款上图与颜色核对",
			guidance:   "按 SKU 分开匹配照片、图案、色号和表面处理。同款有多种颜色时，给每个销售选项单独准备能看清该款差异的图片。避免用一张混色合照代替各自的变体图，也不要依据色名改绘未经确认的实物颜色。",
			imageTypes: []string{"sku", "single", "main", "white", "set", "secondary"},
			tags:       []string{"sku", "变体", "款式", "色号", "颜色", "规格", "图案", "饰面"},
		},
		{
			source: douyinListingGuide, slug: "main", section: "§3.4.1、3.4.5",
			title:      "抖音电商商品首图与实物依据",
			guidance:   "按抖音电商通用要求，首图以实际售卖商品的正面完整实物图为准。主图除品牌标识外不叠加文字或水印。局部、试色示意、宣传海报或空包装都不能代替售卖主体。生成图不能当作实拍凭证，发布前核对类目特殊要求。",
			imageTypes: []string{"main", "white", "single", "sku", "set"},
			tags:       []string{"主图", "首图", "实物", "正面", "商品展示", "白底"},
		},
		{
			source: douyinListingGuide, slug: "gallery", section: "§3.4.1–3.4.2",
			title:      "抖音电商主图组的角度分配",
			guidance:   "抖音通用发布要求主图组至少三张，具体按商品页面和类目提示复核。完整正面之后，结合已有参考安排侧面、背面、平铺或细节，避免同一角度换背景凑数。实际制作仍按本轮指定张数执行，缺少视角时提示补拍。",
			imageTypes: []string{"set", "secondary", "three-view"},
			tags:       []string{"套图", "主副图", "辅图", "多角度", "图组", "三视图"},
		},
		{
			source: douyinPortraitGuide, slug: "portrait-format", section: "§3.1–3.3",
			title:      "抖音电商 3:4 主图与导购图的交付尺寸",
			guidance:   "先确定 3:4 图片的上传入口。商品主图最低 375×500，建议 750×1000。导购图最低 300×400，建议 600×800。两者均核对 JPG、JPEG 或 PNG 文件，大小不超过 3 MB。此项只适用于对应的竖图入口，另核对具体类目要求。",
			imageTypes: []string{"main", "single", "set", "secondary"},
			tags:       []string{"3:4", "主图", "竖图", "导购图", "长图", "尺寸", "格式"},
		},
		{
			source: douyinApparelGuide, slug: "apparel-main", section: "§6.2.2",
			title:      "抖音服装鞋包主图的展示顺序",
			guidance:   "服装鞋包常规主图建议用方图，宽高均至少 600 像素，格式为 PNG 或 JPEG。第一张交代本款正面全貌，其余用不同角度、场景和细节说明版型或做工。特殊服饰另核对展示范围，3:4 素材按对应入口检查。",
			imageTypes: []string{"main", "white", "single", "set", "sku", "secondary"},
			tags:       []string{"服装", "服饰", "鞋包", "鞋靴", "连衣裙", "版型", "主图"},
		},
		{
			source: douyinListingGuide, slug: "detail", section: "§3.4.4、3.5.1",
			title:      "抖音电商详情图与尺码资料",
			guidance:   "为商品详情安排能看清实际款式的图片，不能只交纯文字说明。需要尺码信息时，先确认当前类目的必填尺寸，再把本款已核对的尺码、单位和测量位置对应到图中。资料缺失放入待确认项，不套用同类商品数值。",
			imageTypes: []string{"detail", "size", "set"},
			tags:       []string{"详情页", "商品详情", "尺码", "尺寸", "规格表"},
		},
	})
	return append(entries, guides...)
}
