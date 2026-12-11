package model

type InspirationQuery struct {
	Feed        string   `json:"feed" form:"feed"`
	Media       string   `json:"media" form:"media"`
	FavoriteIDs []string `json:"favoriteIds" form:"-"`
	Page        int      `json:"page" form:"page"`
	PageSize    int      `json:"pageSize" form:"pageSize"`
	Search      string   `json:"q" form:"q"`
	Category    string   `json:"category" form:"category"`
}
