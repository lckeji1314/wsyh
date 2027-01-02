package auth

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestRegistrationSettingsIgnoreRetiredLoginMode(t *testing.T) {
	db := newAgreementTestDB(t)
	repo := repository.New(db)
	svc := New(repo, testBrandHost{name: "星野"}, nil)
	const legacy = `{"enabled":true,"loginMode":"page","agreementTitle":"协议","agreementContent":"条款","emailRequired":true,"emailVerificationRequired":false}`
	if err := db.Create(&model.SystemSetting{Key: registrationSettingKey, ValueJSON: legacy}).Error; err != nil {
		t.Fatal(err)
	}
	assertNoLoginMode := func(value any) {
		t.Helper()
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(data, &fields); err != nil {
			t.Fatal(err)
		}
		if _, found := fields["loginMode"]; found {
			t.Fatalf("retired login mode in %T: %s", value, data)
		}
	}

	first, err := svc.PublicAuthSettings()
	if err != nil {
		t.Fatal(err)
	}
	if !first.FirstUser || !first.RegistrationEnabled || first.AgreementTitle != "协议" {
		t.Fatalf("first-user settings = %#v", first)
	}
	assertNoLoginMode(first)

	admin := &model.User{ID: "admin", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	if err := db.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	public, err := svc.PublicAuthSettings()
	if err != nil {
		t.Fatal(err)
	}
	if public.FirstUser || !public.RegistrationEnabled || !public.EmailRequired || public.EmailVerificationRequired {
		t.Fatalf("public settings = %#v", public)
	}
	assertNoLoginMode(public)
	current, err := svc.AdminRegistrationSetting(admin)
	if err != nil {
		t.Fatal(err)
	}
	assertNoLoginMode(current)

	saved, err := svc.UpdateRegistrationSetting(admin, RegistrationSettingRequest{Enabled: false})
	if err != nil {
		t.Fatal(err)
	}
	assertNoLoginMode(saved)
	stored, err := repo.SystemSetting(registrationSettingKey)
	if err != nil {
		t.Fatal(err)
	}
	assertNoLoginMode(json.RawMessage(stored.ValueJSON))
	reloaded, err := svc.AdminRegistrationSetting(admin)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.Enabled || reloaded.AgreementTitle != "协议" || reloaded.AgreementContent != "条款" || !reloaded.EmailRequired || reloaded.EmailVerificationRequired {
		t.Fatalf("other registration settings changed: %#v", reloaded)
	}
}
