package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func TestVisualChannelOrderAtomicSnapshotAndPermissions(t *testing.T) {
	svc, db := newChannelModelTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	for _, id := range []string{"a", "b", "c"} {
		if err := db.Create(&model.ModelChannel{ID: id, Name: id, Scope: model.ChannelScopeSystem, Enabled: true}).Error; err != nil {
			t.Fatal(err)
		}
	}
	rows, err := svc.AdminChannelOrder(admin, "")
	if err != nil {
		t.Fatal(err)
	}
	original := []string{}
	for _, row := range rows {
		if row.Name != row.ID || !row.Enabled {
			t.Fatalf("unexpected channel order item: %+v", row)
		}
		original = append(original, row.ID)
	}
	req := ChannelOrderRequest{IDs: []string{"c", "a", "b"}, ExpectedIDs: original}
	if err := svc.SaveAdminChannelOrder(nil, "", req); err == nil {
		t.Fatal("nonadmin accepted")
	}
	if err := svc.SaveAdminChannelOrder(admin, "", req); err != nil {
		t.Fatal(err)
	}
	if err := svc.SaveAdminChannelOrder(admin, "", req); err == nil {
		t.Fatal("stale snapshot accepted")
	}
	bad := ChannelOrderRequest{IDs: []string{"c", "c", "b"}, ExpectedIDs: []string{"c", "a", "b"}}
	if err := svc.SaveAdminChannelOrder(admin, "", bad); err == nil {
		t.Fatal("duplicate accepted")
	}
	after, _ := svc.AdminChannelOrder(admin, "")
	if after[0].ID != "c" || after[1].ID != "a" {
		t.Fatal("failed save changed order")
	}
	for _, id := range []string{"m1", "m2"} {
		if err := db.Create(&model.ChannelModel{ID: id, ChannelID: "a", ModelKey: id, Enabled: true, PriceVersion: 7, CapabilityVersion: 4, UnitPriceMicrocredits: 123}).Error; err != nil {
			t.Fatal(err)
		}
	}
	models, _ := svc.AdminChannelOrder(admin, "a")
	expected := []string{models[0].ID, models[1].ID}
	if err := svc.SaveAdminChannelOrder(admin, "a", ChannelOrderRequest{IDs: []string{expected[1], expected[0]}, ExpectedIDs: expected}); err != nil {
		t.Fatal(err)
	}
	var stored []model.ChannelModel
	db.Find(&stored)
	for _, item := range stored {
		if item.PriceVersion != 7 || item.CapabilityVersion != 4 || item.UnitPriceMicrocredits != 123 || !item.Enabled {
			t.Fatal("model configuration changed")
		}
	}
	if err := svc.SaveAdminChannelOrder(admin, "b", ChannelOrderRequest{IDs: expected, ExpectedIDs: expected}); err == nil {
		t.Fatal("cross-channel accepted")
	}
}

func TestVisualChannelModelOrderNames(t *testing.T) {
	svc, db := newChannelModelTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	channel := model.ModelChannel{ID: "kimi", Name: "Kimi channel", Scope: model.ChannelScopeSystem, Enabled: true}
	if err := db.Create(&channel).Error; err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		id               string
		channelLabel     string
		providerModelKey string
		wantName         string
		enabled          bool
	}{
		{"m1", "kimi-k3", "upstream-k3", "kimi-k3", true},
		{"m2", "kimi-k3.1", "upstream-k3.1", "kimi-k3.1", true},
		{"m3", "", "kimi-k3.1-pro", "kimi-k3.1-pro", false},
		{"m4", "", "", "m4", true},
	}
	for i, tc := range cases {
		item := model.ChannelModel{
			ID:               tc.id,
			ChannelID:        channel.ID,
			ModelKey:         tc.id,
			ProviderModelKey: tc.providerModelKey,
			DisplayName:      "Kimi",
			ChannelLabel:     tc.channelLabel,
			SortOrder:        i,
			Enabled:          tc.enabled,
		}
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
	}
	rows, err := svc.AdminChannelOrder(admin, channel.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(cases) {
		t.Fatalf("got %d models, want %d", len(rows), len(cases))
	}
	for i, tc := range cases {
		want := ChannelOrderItem{ID: tc.id, Name: tc.wantName, Enabled: tc.enabled}
		if rows[i] != want {
			t.Errorf("model %s: got %+v, want %+v", tc.id, rows[i], want)
		}
	}
}
