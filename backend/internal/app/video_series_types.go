package app

// VideoSeriesPlan is a fixed list of requested clips. Seconds is a model tier,
// UseMs is the part kept in the finished cut. A continuation adds to the base.
type VideoSeriesPlan struct {
	Source         string                  `json:"source"`
	ProjectID      string                  `json:"projectId,omitempty"`
	Title          string                  `json:"title"`
	Mode           string                  `json:"mode"`
	Model          string                  `json:"model"`
	ChannelID      string                  `json:"channelId,omitempty"`
	LogicalModelID string                  `json:"logicalModelId,omitempty"`
	Ratio          string                  `json:"ratio"`
	Resolution     string                  `json:"resolution,omitempty"`
	GenerateAudio  *bool                   `json:"generateAudio,omitempty"`
	PersonaID      string                  `json:"personaId,omitempty"`
	PersonaVersion int64                   `json:"personaVersion,omitempty"`
	Performance    *VideoSeriesPerformance `json:"performance,omitempty"`
	Narration      *VideoSeriesNarration   `json:"narration,omitempty"`
	TotalSeconds   int                     `json:"totalSeconds"`
	BaseResourceID string                  `json:"baseResourceId,omitempty"`
	Merge          bool                    `json:"merge"`
	Parts          []VideoSeriesPart       `json:"parts"`
}

// 续拍只保存可复用的表演设定，旧台词、动作素材和音轨由原分段单独维护。
type VideoSeriesPerformance struct {
	Format string `json:"format"`
	Prompt string `json:"prompt"`
}

type VideoSeriesPart struct {
	Prompt         string                 `json:"prompt"`
	Seconds        int                    `json:"seconds"`
	UseMs          int64                  `json:"useMs"`
	GenerateAudio  *bool                  `json:"generateAudio,omitempty"`
	Link           bool                   `json:"link"`
	AutoLinkPrompt bool                   `json:"autoLinkPrompt,omitempty"`
	References     []VideoSeriesReference `json:"references,omitempty"`
}

type VideoSeriesReference struct {
	ResourceID string `json:"resourceId"`
	Kind       string `json:"kind"`
	Role       string `json:"role,omitempty"`
}

type VideoSeriesPartState struct {
	Status             string `json:"status"`
	AmountMicrocredits int64  `json:"amountMicrocredits"`
	TaskID             string `json:"taskId,omitempty"`
	ResourceID         string `json:"resourceId,omitempty"`
	TailResourceID     string `json:"tailResourceId,omitempty"`
	ModelBinding       string `json:"modelBinding,omitempty"`
}

type VideoSeriesState struct {
	ConsentWithdrawn bool `json:"consentWithdrawn,omitempty"`
	// 已重核并让出当前片段的旧回执，不能再从任务中心直接重新提交。
	PreviousTaskIDs []string `json:"previousTaskIds,omitempty"`
	// 数字人配音计划的各批末段序号从 1 开始。重新报价时总预算还包含保留的成功段。
	BatchEnds          []int                  `json:"batchEnds,omitempty"`
	BudgetMicrocredits int64                  `json:"budgetMicrocredits,omitempty"`
	DurationLimitMs    int64                  `json:"durationLimitMs,omitempty"`
	Parts              []VideoSeriesPartState `json:"parts"`
	OutputResourceID   string                 `json:"outputResourceId,omitempty"`
	MergeTaskID        string                 `json:"mergeTaskId,omitempty"`
	Stage              string                 `json:"stage"`
	Error              string                 `json:"error,omitempty"`
	AmountMicrocredits int64                  `json:"amountMicrocredits"`
}

type VideoSeriesView struct {
	ID        string           `json:"id"`
	Version   int64            `json:"version"`
	Status    string           `json:"status"`
	Plan      VideoSeriesPlan  `json:"plan"`
	State     VideoSeriesState `json:"state"`
	UpdatedAt string           `json:"updatedAt"`
}
