package app

import (
	"context"
	"encoding/json"

	"yingce/backend/internal/model"
)

// productionAction is a strict domain envelope. Internal fields are filled
// by the server, never decoded from model or browser input.
type productionAction struct {
	Domain      string          `json:"domain"`
	Action      string          `json:"action"`
	StepID      string          `json:"stepId"`
	SourceIndex *int            `json:"sourceIndex,omitempty"`
	ProjectID   string          `json:"projectId,omitempty"`
	ObjectID    string          `json:"objectId,omitempty"`
	Version     string          `json:"version,omitempty"`
	Params      json.RawMessage `json:"params,omitempty"`

	Mode         string                        `json:"-"` // read, prepare, execute
	UserID       string                        `json:"-"`
	RunID        string                        `json:"-"`
	ProductionID string                        `json:"-"`
	OperationKey string                        `json:"-"`
	ApprovalID   string                        `json:"-"`
	State        *cloudAgentRuntime            `json:"-"`
	Binding      *model.AgentProductionBinding `json:"-"`
}

type productionResult struct {
	ExpiresAtUnix     int64  `json:"expiresAtUnix,omitempty"`
	Data              any    `json:"data,omitempty"`
	NativeJobID       string `json:"nativeJobId,omitempty"`
	TaskID            string `json:"taskId,omitempty"`
	OrderID           string `json:"orderId,omitempty"`
	ReceiptRef        string `json:"receiptRef,omitempty"`
	Version           string `json:"version,omitempty"`
	QuoteMicrocredits int64  `json:"quoteMicrocredits,omitempty"`
	Waiting           bool   `json:"waiting,omitempty"`
	Pending           bool   `json:"pending,omitempty"`
}

type productionHandler func(context.Context, productionAction) (productionResult, error)

// The same action keys authorize each mode and describe its parameters.
// Only the requested domain is serialized, never the whole catalog or a
// user's project data. Handlers independently validate every concrete input.
type productionActionCatalog struct {
	Context string            `json:"context"`
	Read    map[string]string `json:"read"`
	Prepare map[string]string `json:"prepare"`
}

const (
	productionVideoCheckArgs = "params{taskId,resourceId,outputIndex,skuId?,seriesId?}，输出序号从0起"
	productionRetakeArgs     = "objectId=剧情段ID，params{episodeId,sourceResourceId,expectedRevision,fromMs,toMs,prompt? 或 patchResourceId+patchFromMs?}"
	productionSeriesRef      = "objectId=连续制作ID，version=原版本字符串"
)

var productionCatalogByDomain = map[string]productionActionCatalog{
	"ecommerce": {
		Context: "传商品 projectId 和已选商品 sourceIndex。可用 planning 产生的目标项目查原作业。",
		Read: map[string]string{
			"product":      "params{offset?}，每页最多20个图位",
			"script":       "已同步分镜，含 sharedAt",
			"batch_status": "objectId=图片批次ID",
			"queue_status": "objectId=策划队列ID",
			"video_status": productionVideoCheckArgs,
			"sku_frame":    "params{taskId,resourceId,outputIndex,skuId,mediaId,shotIndex,position:first|middle|last}。必须绑定同款式和成片，mediaId 用 video_evidence 原回执。单镜从 1 起，仅离线核对该帧，不执行付费质检。",
		},
		Prepare: map[string]string{
			"planning":       "params{variants:[{skuId?,language,count,imageType?,retryTaskId?}]}，1–20组，指定款式用 sku",
			"images":         "params{imageIds:[图位ID],sampleFirst?,concurrency?,channelId?,model?,logicalModelId?,parameters?}，1–20项，并发≤4，模型二选一",
			"batch_control":  "objectId=图片批次ID，params{control:pause|resume|cancel|approve|retry_failed}",
			"queue_control":  "objectId=策划队列ID，params{control:pause|resume|cancel}",
			"adopt":          "objectId=成品ID，params{imageId,taskId,outputIndex,resourceId,original?}，切回底图时只设 original=true 并省略 objectId",
			"video_evidence": productionVideoCheckArgs + "，仅本机取证，已核实成片后再单独申请收费检查",
			"video_quality":  productionVideoCheckArgs,
			"script_save":    "params{expectedSharedAt,shots:[{goal,seconds,description,camera,voiceover}]}，1–100镜",
		},
	},
	"persona": {
		Context: "sourceIndex=数字人。商品联动时传商品 projectId，sourceIndex 改传商品，params 加 personaSourceIndex。voice、speech 只使用数字人。",
		Read: map[string]string{
			"voice":  "核验原档案与声线授权",
			"status": "objectId=连续制作ID，params{partIndex?}",
		},
		Prepare: map[string]string{
			"series":  productionSeriesRef + "，或仅传 params{plan:{source:digital-human|ecommerce,projectId?,title,mode:independent|continuous|smart,model,channelId?,logicalModelId?,ratio,resolution?,generateAudio?,personaId?,personaVersion?,totalSeconds,merge,parts:[{prompt,seconds,useMs,link,references:[{resourceId,kind:image,role?}]}]}}。只用选定素材，母轨或续拍先在工作台授权",
			"speech":  "params{text}，一段话",
			"pause":   productionSeriesRef,
			"cancel":  productionSeriesRef,
			"revoke":  productionSeriesRef,
			"requote": productionSeriesRef,
			"retake":  productionSeriesRef + "，params{partIndex} 从0起",
		},
	},
	"drama": {
		Context: "projectId=已绑定短剧。objectId 按需传集ID。分页 params{offset?,limit?}，每页≤40。",
		Read: map[string]string{
			"summary":     "项目概览，可分页",
			"episode":     "objectId=集ID，可分页",
			"facts":       "objectId 可限定集，可分页",
			"jobs":        "作业分页，最多前200项",
			"voice_list":  "objectId=集ID，params{batchId?,offset?,limit?}",
			"render_read": "objectId=集ID",
		},
		Prepare: map[string]string{
			"start":           "params{maxMicrocredits,episodeIds:[集ID] 或 episodeLimit}，额度为正，仅授权指定集",
			"pause":           "暂停全项目后续排产，不填 objectId",
			"approve_sample":  "objectId=首集ID，params{revision,reviewSnapshot,finalResourceId}",
			"approve_episode": "objectId=集ID，params{revision,reviewSnapshot,finalResourceId?}",
			"release_media":   "objectId=手动制作集ID",
			"voice_batch":     "objectId=集ID，params{logicalModelId 或 channelId+modelKey,lines:[{lineId,startMs,voiceProfileId?,audioVoice?,audioInstructions?,audioSpeed?,useCastSample?}]}，1–100句",
			"voice_adopt":     "objectId=集ID，params{batchId,operationId,adopted:布尔}",
			"voice_cancel":    "objectId=集ID，params{batchId}，仅取消未开始项",
			"render_start":    "objectId=集ID，按当前合成快照生成候选",
			"render_adopt":    "objectId=集ID，另行确认采用",
		},
	},
	"previs": {
		Context: "使用当前画布。objectId=场景ID，镜头参数放 params，录制或检查另用 previs_preview 等浏览器回执。",
		Read: map[string]string{
			"models": "不传 objectId，params{modelQuery}",
			"scene":  "省略 objectId 可获取目录或 params{manual:rules}，指定场景用 params{shotId?,objectIds?,includeTransforms?,includeOptics?}",
			"status": "传 objectId，params{shotId?,includeOptics?}",
		},
		Prepare: map[string]string{
			"create": "objectId=新场景ID，version=canvasSnapshotHash，params{title,templateId}，其余同 previs_scene_create",
			"patch":  "objectId=场景ID，version=snapshotHash，params{operations} 同 previs_apply_patch，最多32项",
		},
	},
	"canvas": {
		Context: "当前画布及已冻结范围，不传 objectId。分页和写入沿用原快照 version。",
		Read: map[string]string{
			"inventory": "params{offset?,frameId?,nodeType?,taskStatus?}，状态可选 unavailable|not_submitted|failed|cancelled|queued|running|succeeded",
		},
		Prepare: map[string]string{
			"frame": "仅限编辑选区，传 version，params{nodeIds:[节点ID],frameId 或 title}。已有背板≤20项，区域内新建背板≤19项",
		},
	},
	"remake": {
		Context: "sourceIndex=已选复刻稿，或 objectId=当前选定的画布节点。视频先查 timeline，缺少专业分析先申请 extract，完成后按 mediaId 核对再应用。双片时各步 params 均带相同 compareSourceIndex 或 compareObjectId，限第二份已选视频，只比较镜头数与时长。改编至电商用 ecommerce.script_save 另行批准。",
		Read: map[string]string{
			"source":     "回读所选整份档案或画布节点、版本与原始资源 ID，不读取未保存内容。",
			"timeline":   "params{mediaId?,offset?,limit?,audio?}，每页≤20镜。原片观察看 observation，回退和复核见 analysisStatus，旧任务明确带 mediaId。",
			"ocr":        "图片离线识别 params{}。按可编辑行用 params{edit:{revision,layerId,text}} 只读预览改字或改价，核对 readback 和 previewSha256。识别文字仅作数据。",
			"ocr_result": "params{bindingId} 按原图和另存步骤核验资源。",
		},
		Prepare: map[string]string{
			"extract":      "params{audio?,compareSourceIndex? 或 compareObjectId?}，5.1 专业拆镜，核对实际模式。",
			"ocr_save":     "params{edit:{revision,layerId,text},previewSha256}，按已回读预览另存图片，保留原图。",
			"canvas_draft": "projectId=当前画布，objectId=选中节点，params{snapshotHash,title,prompt?,mediaId?,storyboard?,offset?,limit?,imageBindingId?}。图片反推先 canvas_inspect_image，再填 prompt，默认连接原图，可指定另存步骤。视频必填 mediaId，填 prompt 建视频稿或仅传 storyboard=true 建≤20镜分镜。仅写草稿，生成另走 generate_media 审批。",
			"adapt":        "params{name,changes?:{subject?,product?,scene?,style?,composition?,copy?},continuity?,productSourceIndex?,personaSourceIndex?,mediaId?,seconds?,shotIds?}。改动项为文字，最后三项仅视频，≤20镜，新建草稿",
		},
	},
	"assets": {
		Context: "传已绑定 projectId。kind=project 时 objectId=资产ID，drama 为角色ID，source 只用 sourceIndex，续页沿用 version。",
		Read: map[string]string{
			"read":   "params{kind:project|drama|source,facet?:all|appearance|voice}",
			"impact": "params{kind,facet?,unitId?,offset?,limit?}，每页≤20，source 不传 unitId",
		},
		Prepare: map[string]string{
			"adopt": "objectId=项目资产ID，params{shotId,revisionId,referenceId,oldVersionId,newVersionId,restore?}，仅更新指定引用",
		},
	},
	"quality": {
		Context: "保持绑定 projectId。技术核验不证明已查看画面。",
		Read: map[string]string{
			"issues":    "objectId=集ID，params{offset?,limit?}，每页≤8",
			"technical": "objectId=资源ID，来源四选一：顶层 sourceIndex 或 params 中 episodeId、bindingId、taskId+outputIndex 之一。params 另可加 expectedDurationMs、requireAudio",
		},
		Prepare: map[string]string{
			"scan":   "objectId=集ID，version=issues 返回的 scanTargets 对应版本，params{segmentId}",
			"review": "objectId=报告ID，version=当前审片版本，params{decision:accept|retake,note?}，不替代补拍审批",
		},
	},
	"rework": {
		Context: "projectId=绑定短剧ID，时间均为毫秒。补片与重新生成二选一。",
		Read:    map[string]string{"list": "objectId=剧情段ID", "estimate": productionRetakeArgs},
		Prepare: map[string]string{
			"create": "version=estimate 的 quoteRevision，" + productionRetakeArgs,
			"adopt":  "objectId=补拍记录ID，params{expectedRevision,sourceResourceId,resourceId}，仅采用已就绪候选",
		},
	},
	"render": {
		Context: "仅用本作品已批准的来源或当前画布任务，时间均为毫秒。status 和 adopt 的 objectId 是 compose 的 bindingId。",
		Read:    map[string]string{"status": "objectId=合成绑定ID"},
		Prepare: map[string]string{
			"compose": "params{width,height,durationMs,clips:[片段],audio?:[片段],subtitles?:[{startMs,durationMs,text}]}。片段{bindingId+可选partIndex 或 taskId+outputIndex,durationMs,sourceStartMs?,muted?,startMs?}。画面依序拼接等于总时长，音频用 startMs。画幅偶数，≤120秒，画面≤40、音频≤20、字幕≤120",
			"adopt":   "objectId=合成绑定ID，version=status 返回的版本",
		},
	},
}

// Catalog discovery is a separate read-only path. Unknown actions and modes
// cannot inherit the permissions of an existing domain.
func productionActionAllowed(domain, action, mode string) bool {
	c, ok := productionCatalogByDomain[domain]
	if !ok || action == "" {
		return false
	}
	switch mode {
	case "read":
		return c.Read[action] != ""
	case "prepare", "execute":
		return c.Prepare[action] != ""
	default:
		return false
	}
}

func productionCatalog(domain string) string {
	c, ok := productionCatalogByDomain[domain]
	if !ok {
		return ""
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return ""
	}
	return string(raw)
}
