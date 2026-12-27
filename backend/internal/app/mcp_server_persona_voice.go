package app

import (
	"context"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

type mcpPersonaVoice struct {
	ID   string `json:"voiceId"`
	Name string `json:"name"`
}

type mcpPersonaVoiceView struct {
	Model         string            `json:"model"`
	Managed       bool              `json:"managed"`
	System        map[string]string `json:"system"`
	Profiles      []mcpPersonaVoice `json:"profiles"`
	DefaultPreset string            `json:"defaultPreset,omitempty"`
	protocol      model.ChannelInterfaceType
}

func (s *Service) mcpPersonaVoices(ctx context.Context, userID string, args map[string]any) (*mcpPersonaVoiceView, error) {
	key, channel, logical, err := mcpParseModelSelection(args)
	if err != nil {
		return nil, err
	}
	webModel, profile, err := s.mcpCreativeModel(userID, args, "audio")
	if err != nil {
		return nil, err
	}
	if audio := profile.Audio.ForModel(key); audio != nil && (logical != "" || len(audio.Parameters) > 0 || audio.References.MinAudios > 0 || (audio.Output != "audio" && audio.Output != "mixed")) {
		return nil, InvalidModelSelection("当前音频模型不支持数字人的文字朗读选项")
	}
	if logical != "" {
		catalog, err := s.routeCatalogSnapshot()
		if err != nil {
			return nil, err
		}
		options := catalog.Models[logical].ProductSpec.Options
		_, voice := options["audioVoice"]
		_, speed := options["audioSpeed"]
		if !voice || !speed {
			return nil, InvalidModelSelection("请选择支持音色和语速的配音模型")
		}
	}
	selection := VoiceSelection{ChannelID: channel, Model: key, LogicalModelID: logical}
	_, item, err := s.voiceSelectionModel(userID, selection)
	if err != nil {
		return nil, err
	}
	view := &mcpPersonaVoiceView{Model: webModel, protocol: item.Protocol, Profiles: []mcpPersonaVoice{}}
	switch item.Protocol {
	case model.ChannelInterfaceOpenAIAudio:
		view.DefaultPreset = "alloy"
	case model.ChannelInterfaceDoubaoStreamingTTS:
		view.DefaultPreset = "zh_male_lengkugege_emo_v2_mars_bigtts"
	case model.ChannelInterfaceMiniMaxSpeech:
		view.DefaultPreset = "male-qn-qingse"
	case model.ChannelInterfaceEvoLinkQwenAudioTTS:
		view.DefaultPreset = "longanhuan_v3.1"
	default:
		return nil, InvalidModelSelection("请选择支持文字朗读的系统配音模型")
	}
	user, err := s.repo.WithContext(ctx).User(userID)
	if err != nil {
		return nil, err
	}
	// 不联机同步上游，也不对外暴露渠道连接、远端音色 ID 和声音样本。
	library, err := s.VoiceLibrary(ctx, user, selection, "")
	if err != nil {
		return nil, err
	}
	view.Managed = library.TargetID != ""
	if view.Managed {
		view.System = make(map[string]string, len(library.System))
		for id, label := range library.System {
			if label != "" && mcpPersonaVoiceID.MatchString(id) && !strings.HasPrefix(id, "profile:") {
				view.System[id] = mcpEcommerceText(label)
			}
		}
		for _, row := range library.Profiles {
			if !row.Expired {
				view.Profiles = append(view.Profiles, mcpPersonaVoice{ID: "profile:" + row.ID, Name: mcpEcommerceText(row.Name)})
			}
		}
	} else if item.Protocol == model.ChannelInterfaceOpenAIAudio {
		view.System = map[string]string{}
		for _, v := range builtinVoiceNames {
			view.System[v] = strings.ToUpper(v[:1]) + v[1:]
		}
	} else {
		view.System = mcpPersonaPresets[item.Protocol]
	}
	if view.System[view.DefaultPreset] == "" {
		view.DefaultPreset = ""
	}
	return view, nil
}

func (v *mcpPersonaVoiceView) check(p mcpPersona) error {
	if p.VoiceModel != "" && v.Model != p.VoiceModel {
		return InvalidModelSelection("配音模型与档案不符，请先在档案中重新选择模型和音色")
	}
	if strings.HasPrefix(p.VoiceID, "profile:") {
		if v.Managed && slices.ContainsFunc(v.Profiles, func(row mcpPersonaVoice) bool { return row.ID == p.VoiceID }) {
			return nil
		}
		return InvalidModelSelection("本人音色已过期、不属于所选渠道或不可用，请重新选择")
	}
	value := firstNonEmpty(p.VoiceID, p.PresetVoice)
	if v.System[value] != "" {
		return nil
	}
	// 非托管渠道允许用户明确授权的自定义 ID。不能把失效的预设或其他协议的默认音色当作自定义 ID。
	if value != "" && !v.Managed && p.VoiceID != "" && mcpPersonaVoiceID.MatchString(value) {
		switch v.protocol {
		case model.ChannelInterfaceEvoLinkQwenAudioTTS:
			if slices.Contains(builtinVoiceNames, value) || mcpPersonaPresets[model.ChannelInterfaceMiniMaxSpeech][value] != "" || mcpPersonaPresets[model.ChannelInterfaceDoubaoStreamingTTS][value] != "" {
				return InvalidModelSelection("该音色不适用于当前配音模型，请重新选择")
			}
		case model.ChannelInterfaceDoubaoStreamingTTS, model.ChannelInterfaceMiniMaxSpeech:
			if value == "alloy" {
				return InvalidModelSelection("该音色不适用于当前配音模型，请重新选择")
			}
		}
		return nil
	}
	return InvalidModelSelection("当前音色不可用，请先在档案中重新选择")
}

// 与 web/src/lib/{audio-generation,doubao-audio-voices}.ts 的非托管预设保持一致。
// 渠道提供音色目录时只认该目录。
var mcpPersonaPresets = map[model.ChannelInterfaceType]map[string]string{
	model.ChannelInterfaceMiniMaxSpeech: {
		"male-qn-qingse":     "青涩青年",
		"male-qn-jingying":   "精英青年",
		"male-qn-badao":      "霸道青年",
		"male-qn-daxuesheng": "青年大学生",
		"female-shaonv":      "少女",
		"female-yujie":       "御姐",
		"female-chengshu":    "成熟女性",
		"female-tianmei":     "甜美女性",
	},
	model.ChannelInterfaceEvoLinkQwenAudioTTS: {
		"longanhuan_v3.1": "龙安欢 · 女 · 多语种",
		"xunanchuan_v3.1": "许南川 · 男 · 多语种",
		"anmingyuan_v3.1": "安明远 · 男 · 自然旁白",
		"yuxiaoyun_v3.1":  "于小云 · 女 · 亲切自然",
		"huozhuoshi_v3.1": "霍拙石 · 男 · 清亮旁白",
		"longsanshu_v3.1": "龙三叔 · 男 · 沉稳有声书",
	},
	model.ChannelInterfaceDoubaoStreamingTTS: {
		"zh_male_lengkugege_emo_v2_mars_bigtts":        "冷酷哥哥",
		"zh_female_tianxinxiaomei_emo_v2_mars_bigtts":  "甜心小美",
		"zh_male_guangzhoudege_emo_mars_bigtts":        "广州德哥",
		"zh_male_jingqiangkanye_emo_mars_bigtts":       "京腔侃爷",
		"zh_female_linjuayi_emo_v2_mars_bigtts":        "邻居阿姨",
		"zh_male_yourougongzi_emo_v2_mars_bigtts":      "优柔公子",
		"zh_male_ruyayichen_emo_v2_mars_bigtts":        "儒雅男友",
		"zh_male_junlangnanyou_emo_v2_mars_bigtts":     "俊朗男友",
		"zh_male_beijingxiaoye_emo_v2_mars_bigtts":     "北京小爷",
		"zh_female_roumeinvyou_emo_v2_mars_bigtts":     "柔美女友",
		"zh_male_yangguangqingnian_emo_v2_mars_bigtts": "阳光青年",
		"zh_female_meilinvyou_emo_v2_mars_bigtts":      "魅力女友",
		"zh_female_shuangkuaisisi_emo_v2_mars_bigtts":  "爽快思思",
		"zh_male_shenyeboke_emo_v2_mars_bigtts":        "深夜播客",
		"en_female_candice_emo_v2_mars_bigtts":         "美式英语 · 坎迪丝",
		"zh_female_yingyujiaoyu_mars_bigtts":           "蒂娜老师",
		"zh_female_qinqienvsheng_moon_bigtts":          "亲切女声",
		"zh_male_qingyiyuxuan_mars_bigtts":             "阳光阿辰",
		"zh_male_xudong_conversation_wvae_bigtts":      "快乐小东",
		"en_male_jason_conversation_wvae_bigtts":       "开朗学长",
		"zh_female_tianmeitaozi_mars_bigtts":           "甜美桃子",
		"zh_female_qingxinnvsheng_mars_bigtts":         "清新女声",
		"zh_female_zhixingnvsheng_mars_bigtts":         "知性女声",
		"zh_male_qingshuangnanda_mars_bigtts":          "清爽男大",
		"zh_female_linjianvhai_moon_bigtts":            "邻家女孩",
		"zh_male_yuanboxiaoshu_moon_bigtts":            "渊博小叔",
		"zh_male_yangguangqingnian_moon_bigtts":        "阳光青年",
		"zh_female_tianmeixiaoyuan_moon_bigtts":        "甜美小源",
		"zh_female_qingchezizi_moon_bigtts":            "清澈梓梓",
		"zh_male_jieshuoxiaoming_moon_bigtts":          "解说小明",
		"zh_female_kailangjiejie_moon_bigtts":          "开朗姐姐",
		"zh_male_linjiananhai_moon_bigtts":             "邻家男孩",
		"zh_female_tianmeiyueyue_moon_bigtts":          "甜美悦悦",
		"zh_female_xinlingjitang_moon_bigtts":          "心灵鸡汤",
		"zh_male_wenrouxiaoge_mars_bigtts":             "温柔小哥",
		"zh_female_cancan_mars_bigtts":                 "灿灿",
		"zh_female_shuangkuaisisi_moon_bigtts":         "爽快思思",
		"zh_male_wennuanahu_moon_bigtts":               "温暖阿虎",
		"zh_male_shaonianzixin_moon_bigtts":            "少年梓辛",
		"zh_female_yueyunv_mars_bigtts":                "粤语小溏",
		"zh_male_yuzhouzixuan_moon_bigtts":             "豫州子轩",
		"zh_female_daimengchuanmei_moon_bigtts":        "呆萌川妹",
		"zh_male_guangxiyuanzhou_moon_bigtts":          "广西远舟",
		"zh_male_zhoujielun_emo_v2_mars_bigtts":        "双节棍小哥",
		"zh_female_wanwanxiaohe_moon_bigtts":           "湾湾小何",
		"zh_female_wanqudashu_moon_bigtts":             "湾区大叔",
		"zh_male_guozhoudege_moon_bigtts":              "广州德哥",
		"zh_male_haoyuxiaoge_moon_bigtts":              "浩宇小哥",
		"zh_male_beijingxiaoye_moon_bigtts":            "北京小爷",
		"zh_male_jingqiangkanye_moon_bigtts":           "京腔侃爷",
		"zh_female_meituojieer_moon_bigtts":            "妹坨洁儿",
		"zh_male_naiqimengwa_mars_bigtts":              "奶气萌娃",
		"zh_female_popo_mars_bigtts":                   "婆婆",
		"zh_female_gaolengyujie_moon_bigtts":           "高冷御姐",
		"zh_male_aojiaobazong_moon_bigtts":             "傲娇霸总",
		"zh_female_meilinvyou_moon_bigtts":             "魅力女友",
		"zh_male_shenyeboke_moon_bigtts":               "深夜播客",
		"zh_female_sajiaonvyou_moon_bigtts":            "柔美女友",
		"zh_female_yuanqinvyou_moon_bigtts":            "撒娇学妹",
		"zh_male_dongfanghaoran_moon_bigtts":           "东方浩然",
		"en_male_adam_mars_bigtts":                     "美式英语 · 亚当",
		"en_female_amanda_mars_bigtts":                 "美式英语 · 阿曼达",
		"en_male_jackson_mars_bigtts":                  "美式英语 · 杰克逊",
		"en_male_smith_mars_bigtts":                    "英式英语 · 史密斯",
		"en_female_anna_mars_bigtts":                   "英式英语 · 安娜",
		"en_female_sarah_mars_bigtts":                  "澳洲英语 · 萨拉",
		"en_male_dryw_mars_bigtts":                     "澳洲英语 · 德鲁",
		"multi_male_M100_conversation_wvae_bigtts":     "西语 · 卢西亚",
		"multi_zh_male_youyoujunzi_moon_bigtts":        "日语 · 光",
		"multi_female_sophie_conversation_wvae_bigtts": "日语 · 智美",
		"multi_male_xudong_conversation_wvae_bigtts":   "日语 · 正男",
		"multi_female_maomao_conversation_wvae_bigtts": "日语 · 月",
		"multi_female_gaolengyujie_moon_bigtts":        "日语 · 朱美",
		"multi_male_jingqiangkanye_moon_bigtts":        "日语 · 和音",
		"multi_female_shuangkuaisisi_moon_bigtts":      "日语 · 晴子",
		"multi_male_wanqudashu_moon_bigtts":            "日语 · 广志",
		"zh_male_M100_conversation_wvae_bigtts":        "悠悠君子",
		"zh_female_maomao_conversation_wvae_bigtts":    "文静毛毛",
		"zh_female_wenrouxiaoya_moon_bigtts":           "温柔小雅",
		"zh_male_tiancaitongsheng_mars_bigtts":         "天才童声",
		"zh_male_sunwukong_mars_bigtts":                "猴哥",
		"zh_male_xionger_mars_bigtts":                  "熊二",
		"zh_female_peiqi_mars_bigtts":                  "佩奇猪",
		"zh_female_wuzetian_mars_bigtts":               "武则天",
		"zh_female_gujie_mars_bigtts":                  "顾姐",
		"zh_female_yingtaowanzi_mars_bigtts":           "樱桃丸子",
		"zh_male_chunhui_mars_bigtts":                  "广告解说",
		"zh_female_shaoergushi_mars_bigtts":            "少儿故事",
		"zh_male_silang_mars_bigtts":                   "四郎",
		"zh_female_qiaopinvsheng_mars_bigtts":          "俏皮女声",
		"zh_male_lanxiaoyang_mars_bigtts":              "懒音绵宝",
		"zh_male_dongmanhaimian_mars_bigtts":           "亮嗓萌仔",
		"zh_female_jitangmeimei_mars_bigtts":           "鸡汤妹妹",
		"zh_female_tiexinnvsheng_mars_bigtts":          "贴心女声",
		"zh_female_mengyatou_mars_bigtts":              "萌丫头",
		"zh_male_changtianyi_mars_bigtts":              "悬疑解说",
		"zh_male_ruyaqingnian_mars_bigtts":             "儒雅青年",
		"zh_male_baqiqingshu_mars_bigtts":              "霸气青叔",
		"zh_male_qingcang_mars_bigtts":                 "擎苍",
		"zh_male_yangguangqingnian_mars_bigtts":        "活力小哥",
		"zh_female_gufengshaoyu_mars_bigtts":           "古风少御",
		"zh_female_wenroushunv_mars_bigtts":            "温柔淑女",
		"zh_male_fanjuanqingnian_mars_bigtts":          "反卷青年",
	},
}
