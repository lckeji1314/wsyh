package assets

import (
	"encoding/json"
	"slices"
	"yingce/backend/internal/model"
)

// RefreshInspirationPreview derives bounded list media only from the frozen
// snapshot's allowed resources. A list read never needs the full snapshot.
func RefreshInspirationPreview(entry *model.UserInspiration) {
	entry.PreviewImage, entry.PreviewVideo = "", ""
	if entry.CanvasSnapshot == "" {
		return
	}
	var snapshot struct {
		Nodes []struct {
			Type     string `json:"type"`
			Metadata struct {
				Content string `json:"content"`
			} `json:"metadata"`
		} `json:"nodes"`
	}
	if json.Unmarshal([]byte(entry.CanvasSnapshot), &snapshot) != nil {
		return
	}
	for _, node := range snapshot.Nodes {
		value := node.Metadata.Content
		if value == "" || len(value) > 2000 {
			continue
		}
		if id := ResourceID(value); id != "" && !slices.Contains(entry.CanvasResources, id) {
			continue
		}
		if node.Type == "image" && entry.PreviewImage == "" {
			entry.PreviewImage = value
		}
		if node.Type == "video" && entry.PreviewVideo == "" {
			entry.PreviewVideo = value
		}
		if entry.PreviewImage != "" && entry.PreviewVideo != "" {
			break
		}
	}
}
