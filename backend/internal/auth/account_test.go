package auth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type profileTestHost struct{ permissiveTestHost }

func completeAdminSetup(t *testing.T, s *Service, pending *AuthSessionResult, ctx LoginContext) *AuthSessionResult {
	t.Helper()
	info, err := s.TOTPChallenge(pending.Challenge)
	if err != nil || info.TOTP != "setup" || info.Secret == "" || pending.Session != "" {
		t.Fatalf("missing restricted enrollment: %v", err)
	}
	code, err := totp.GenerateCode(info.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	result, err := s.VerifyTOTPLogin(pending.Challenge, code, ctx)
	if err != nil || len(result.RecoveryCodes) != 10 || result.MaxAgeSecs != 43200 {
		t.Fatalf("admin enrollment: %v", err)
	}
	return result
}

func TestTOTPPolicySessionAndProofLifecycle(t *testing.T) {
	s, db, user, cookie := newProfileTestService(t)
	s.host = captchaSecretHost{}
	user.Role = model.UserRoleUser
	if err := db.Save(user).Error; err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "policy-admin", Role: model.UserRoleAdmin}
	if _, err := s.UpdateTOTPPolicy(user, TOTPPolicy{}); err == nil {
		t.Fatal("user changed policy")
	}
	if _, err := s.UpdateTOTPPolicy(admin, TOTPPolicy{Enabled: true, RequireAdmin: true, RequireUser: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CurrentUser(cookie); err == nil {
		t.Fatal("old session survived mandatory enrollment")
	}
	login := func(want string) string {
		t.Helper()
		pending, err := s.Login(LoginRequest{Username: user.Username, Password: "old-password", AcceptedTerms: true})
		if err != nil || pending.TOTP != want || pending.Session != "" || pending.Challenge == "" {
			t.Fatalf("pending %s login: %v", want, err)
		}
		return pending.Challenge
	}
	token := login("setup")
	for i := 1; i <= 5; i++ {
		_, err := s.VerifyTOTPLogin(token, "invalid", LoginContext{})
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || (i < 5 && appErr.Status != 400) || (i == 5 && appErr.Status != 410) {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if _, err := s.TOTPChallenge(token); err == nil {
		t.Fatal("exhausted challenge still available")
	}
	token = login("setup")
	if err := db.Model(&model.TOTPChallenge{}).Where("token_hash = ?", HashToken(token)).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.TOTPChallenge(token); err == nil {
		t.Fatal("expired challenge still available")
	}
	token = login("setup")
	info, err := s.TOTPChallenge(token)
	if err != nil {
		t.Fatal(err)
	}
	code, err := totp.GenerateCode(info.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	result, err := s.VerifyTOTPLogin(token, code, LoginContext{})
	if err != nil || result.MaxAgeSecs != 2592000 || len(result.RecoveryCodes) != 10 {
		t.Fatalf("member enrollment: %v", err)
	}
	if _, err := s.VerifyTOTPLogin(token, code, LoginContext{}); err == nil {
		t.Fatal("challenge used twice")
	}
	if err := s.DisableProfileTOTP(user, result.Session, TOTPRequest{Code: result.RecoveryCodes[0]}); err == nil {
		t.Fatal("mandatory factor disabled")
	}
	if _, err := s.UpdateTOTPPolicy(admin, TOTPPolicy{AllowUserDisable: true}); err != nil {
		t.Fatal(err)
	}
	token = login("verify")
	if _, err := s.VerifyTOTPLogin(token, code, LoginContext{}); err == nil {
		t.Fatal("enrollment code used twice")
	}
	verified, err := s.VerifyTOTPLogin(token, result.RecoveryCodes[0], LoginContext{})
	if err != nil || verified.Session == "" || len(verified.RecoveryCodes) != 0 {
		t.Fatalf("recovery login: %v", err)
	}
	if _, err := s.VerifyTOTPLogin(login("verify"), result.RecoveryCodes[0], LoginContext{}); err == nil {
		t.Fatal("recovery code used twice")
	}
	rotation, err := s.StartProfileTOTP(user, verified.Session, TOTPRequest{Code: result.RecoveryCodes[1]})
	if err != nil {
		t.Fatal(err)
	}
	nextCode, err := totp.GenerateCode(rotation.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	proof := TOTPRequest{Code: nextCode, Ticket: rotation.Ticket}
	if _, err := s.ConfirmProfileTOTP(user, result.Session, proof); err == nil {
		t.Fatal("profile enrollment moved between sessions")
	}
	if codes, err := s.ConfirmProfileTOTP(user, verified.Session, proof); err != nil || len(codes) != 10 {
		t.Fatalf("rotation: %v", err)
	}
	if _, err := s.CurrentUser(verified.Session); err == nil {
		t.Fatal("rotation did not revoke sessions")
	}
	if _, err := s.VerifyTOTPLogin(login("verify"), result.RecoveryCodes[2], LoginContext{}); err == nil {
		t.Fatal("old recovery code survived rotation")
	}
}

func TestTOTPEnrollmentGrantsStayWithOriginalSession(t *testing.T) {
	s, db, user, oldCookie := newProfileTestService(t)
	s.host = captchaSecretHost{}
	user.PasswordHash = ""
	user.Role = model.UserRoleUser
	if err := db.Save(user).Error; err != nil {
		t.Fatal(err)
	}
	oidcLogin, err := s.createAuthSession(user, NewLoginLog(oidcProvider, "login", LoginContext{}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.StartProfileTOTP(user, oldCookie, TOTPRequest{}); err == nil {
		t.Fatal("OIDC grant was shared with another session")
	}
	setup, err := s.StartProfileTOTP(user, oidcLogin.Session, TOTPRequest{})
	if err != nil {
		t.Fatal(err)
	}
	code, err := totp.GenerateCode(setup.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	codes, err := s.ConfirmProfileTOTP(user, oidcLogin.Session, TOTPRequest{Ticket: setup.Ticket, Code: code})
	if err != nil || len(codes) != 10 {
		t.Fatalf("OIDC enrollment failed: %v", err)
	}
	for index, recovery := range codes {
		pending, err := s.createAuthSession(user, NewLoginLog(oidcProvider, "login", LoginContext{}))
		if err != nil {
			t.Fatal(err)
		}
		login, err := s.VerifyTOTPLogin(pending.Challenge, recovery, LoginContext{})
		if err != nil {
			t.Fatal(err)
		}
		_, session, err := s.profileSession(user, login.Session)
		if err != nil || (session.TOTPSetupUntil != nil) != (index == len(codes)-1) || session.ReauthenticatedAt != nil {
			t.Fatalf("unexpected recovery grant at index %d: %v", index, err)
		}
		if index == len(codes)-1 {
			if err := s.DisableProfileTOTP(user, login.Session, TOTPRequest{}); err == nil {
				t.Fatal("grant allowed disabling the authenticator")
			}
			if _, err := s.StartProfileTOTP(user, login.Session, TOTPRequest{}); err != nil {
				t.Fatal(err)
			}
			if err := db.Model(session).Update("totp_setup_until", time.Now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := s.StartProfileTOTP(user, login.Session, TOTPRequest{}); err == nil {
				t.Fatal("expired setup grant was accepted")
			}
		}
	}
}

func (profileTestHost) SettingsEncryptionKey() ([]byte, error) {
	return []byte("profile-test-key-32-bytes-long!!!"), nil
}

func newProfileTestService(t *testing.T) (*Service, *gorm.DB, *model.User, string) {
	t.Helper()
	s, db := newPasswordResetTestService(t)
	s.host = profileTestHost{}
	if err := db.AutoMigrate(&model.AuthVerification{}, &model.NotificationQuota{}, &model.UserIdentity{}, &model.OAuthState{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	hash, err := HashPassword("old-password")
	if err != nil {
		t.Fatal(err)
	}
	u := &model.User{ID: "profile-user", Username: "profile-user", Email: "old@example.com", Status: model.UserStatusActive, PasswordHash: hash}
	if err := db.Create(u).Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"session-one", "session-two"} {
		if err := db.Create(&model.AuthSession{ID: id, UserID: u.ID, TokenHash: HashToken("token"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	return s, db, u, "session-one.token"
}

func TestVerificationDeliveryCooldownAcrossUTCWindows(t *testing.T) {
	for _, hour := range []int{12, 23} {
		t.Run(time.Date(2026, time.December, 11, hour, 59, 50, 0, time.UTC).Format(time.RFC3339), func(t *testing.T) {
			s, db, user, _ := newProfileTestService(t)
			start := time.Date(2026, time.December, 11, hour, 59, 50, 0, time.UTC)
			reserve := func(now time.Time) error {
				limits, err := s.verificationDeliveryLimits(now, user.Email)
				if err != nil {
					return err
				}
				return s.repo.ReserveNotificationLimits(limits, now)
			}
			if err := reserve(start); err != nil {
				t.Fatal(err)
			}
			if err := reserve(start.Add(20 * time.Second)); !errors.Is(err, repository.ErrNotificationLimit) {
				t.Fatalf("UTC boundary bypassed cooldown: %v", err)
			}
			if err := reserve(start.Add(time.Minute)); err != nil {
				t.Fatalf("elapsed cooldown rejected: %v", err)
			}
			later := start.Add(48*time.Hour - 30*time.Second)
			if err := reserve(later); err != nil {
				t.Fatal(err)
			}
			var cooldown model.NotificationQuota
			if err := db.First(&cooldown, "key LIKE ?", "auth-cooldown:%").Error; err != nil {
				t.Fatal(err)
			}
			if !cooldown.ExpiresAt.After(later.Add(time.Minute)) {
				t.Fatal("active cooldown retains its original cleanup deadline")
			}
			if err := reserve(start.Add(48*time.Hour + 10*time.Second)); !errors.Is(err, repository.ErrNotificationLimit) {
				t.Fatalf("old expiry bypassed cooldown: %v", err)
			}
		})
	}
}

func TestVerificationDeliveryHourlyAndDailyLimits(t *testing.T) {
	s, _, user, _ := newProfileTestService(t)
	start := time.Date(2026, time.December, 11, 10, 0, 0, 0, time.UTC)
	reserve := func(now time.Time) error {
		limits, err := s.verificationDeliveryLimits(now, user.Email)
		if err != nil {
			return err
		}
		return s.repo.ReserveNotificationLimits(limits, now)
	}
	for hour := 0; hour < 4; hour++ {
		for minute := 0; minute < 5; minute++ {
			if err := reserve(start.Add(time.Duration(hour)*time.Hour + time.Duration(minute)*time.Minute)); err != nil {
				t.Fatalf("hour %d send %d: %v", hour, minute+1, err)
			}
		}
		if err := reserve(start.Add(time.Duration(hour)*time.Hour + 5*time.Minute)); !errors.Is(err, repository.ErrNotificationLimit) {
			t.Fatalf("sixth send in hour %d accepted: %v", hour, err)
		}
	}
	if err := reserve(start.Add(4 * time.Hour)); !errors.Is(err, repository.ErrNotificationLimit) {
		t.Fatalf("twenty-first daily send accepted: %v", err)
	}
	if err := reserve(start.Add(24 * time.Hour)); err != nil {
		t.Fatalf("next day quota did not renew: %v", err)
	}
}

func TestProfileAndPublicVerificationShareCooldown(t *testing.T) {
	for _, publicFirst := range []bool{true, false} {
		t.Run(map[bool]string{true: "public-first", false: "profile-first"}[publicFirst], func(t *testing.T) {
			s, db, user, cookie := newProfileTestService(t)
			if err := db.Create(&model.SystemSetting{Key: authPolicyKey, ValueJSON: `{"emailLogin":true}`}).Error; err != nil {
				t.Fatal(err)
			}
			deliveries := 0
			s.SetMailSender(func(_ EmailSettingValue, _ string, _ OutgoingMail) error { deliveries++; return nil })
			public := func() (*VerificationTicket, error) {
				return s.StartVerification(context.Background(), nil, VerificationRequest{Purpose: "login", Method: "email", Email: " OLD@EXAMPLE.COM "})
			}
			profile := func() (*VerificationTicket, error) {
				return s.SendProfileEmailCode(context.Background(), user, cookie, ProfileEmailCodeRequest{Email: user.Email, CurrentPassword: "old-password"})
			}
			first, second := public, profile
			wantDeliveries := 0
			if !publicFirst {
				first, second = profile, public
				wantDeliveries = 1
			}
			if _, err := first(); err != nil {
				t.Fatal(err)
			}
			_, err := second()
			var appErr *kernel.AppError
			if !errors.As(err, &appErr) || appErr.Status != 429 {
				t.Fatalf("second scene bypassed cooldown: %v", err)
			}
			var count int64
			if err := db.Model(&model.AuthVerification{}).Count(&count).Error; err != nil {
				t.Fatal(err)
			}
			if count != 1 || deliveries != wantDeliveries {
				t.Fatalf("tickets=%d deliveries=%d, want 1 and %d", count, deliveries, wantDeliveries)
			}
		})
	}
}

func TestProfilePasswordRequiresCurrentCredentialsAndRevokesAllSessions(t *testing.T) {
	s, db, u, cookie := newProfileTestService(t)
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{CurrentPassword: "wrong", NewPassword: "new-password"}); err == nil {
		t.Fatal("wrong password accepted")
	}
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{CurrentPassword: "old-password", NewPassword: "new-password"}); err != nil {
		t.Fatal(err)
	}
	var updated model.User
	db.First(&updated, "id = ?", u.ID)
	if !verifyPassword("new-password", updated.PasswordHash) {
		t.Fatal("password not changed")
	}
	var count int64
	db.Model(&model.AuthSession{}).Where("user_id = ?", u.ID).Count(&count)
	if count != 0 {
		t.Fatal("sessions not revoked")
	}
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{CurrentPassword: "old-password", NewPassword: "third-password"}); err == nil {
		t.Fatal("stale actor/session accepted")
	}
}

func TestProfileOAuthAccountNeedsRecentSameSessionReauthentication(t *testing.T) {
	s, db, u, cookie := newProfileTestService(t)
	db.Model(u).Update("password_hash", "")
	u.PasswordHash = ""
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{NewPassword: "new-password"}); err == nil {
		t.Fatal("OAuth account accepted without reauthentication")
	}
	now := time.Now()
	db.Model(&model.AuthSession{}).Where("id = ?", "session-two").Update("reauthenticated_at", now)
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{NewPassword: "new-password"}); err == nil {
		t.Fatal("another session reauthentication accepted")
	}
	expired := now.Add(-6 * time.Minute)
	db.Model(&model.AuthSession{}).Where("id = ?", "session-one").Update("reauthenticated_at", expired)
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{NewPassword: "new-password"}); err == nil {
		t.Fatal("expired reauthentication accepted")
	}
	db.Model(&model.AuthSession{}).Where("id = ?", "session-one").Update("reauthenticated_at", now)
	if err := s.ChangeProfilePassword(u, cookie, ProfilePasswordRequest{NewPassword: "new-password"}); err != nil {
		t.Fatal(err)
	}
}

func TestProfileEmailTicketBoundToSessionAndReportsOldMailFailure(t *testing.T) {
	s, db, u, cookie := newProfileTestService(t)
	var code string
	s.SetMailSender(func(_ EmailSettingValue, to string, mailItem OutgoingMail) error {
		if to == "new@external.example" {
			code = codeFromEmailBody(mailItem.Text)
			return nil
		}
		return errors.New("mail unavailable")
	})
	ticket, err := s.SendProfileEmailCode(context.Background(), u, cookie, ProfileEmailCodeRequest{Email: "new@external.example", CurrentPassword: "old-password"})
	if err != nil {
		t.Fatal(err)
	}
	if len(code) != 6 {
		t.Fatal("missing code")
	}
	req := ProfileEmailChangeRequest{Ticket: ticket.Ticket, EmailCode: code, CurrentPassword: "old-password"}
	if _, err := s.ChangeProfileEmail(u, "session-two.token", req); err == nil {
		t.Fatal("another session used ticket")
	}
	result, err := s.ChangeProfileEmail(u, cookie, req)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Changed || result.NotificationStatus != "failed" {
		t.Fatalf("result %#v", result)
	}
	var updated model.User
	db.First(&updated, "id = ?", u.ID)
	if updated.Email != "new@external.example" || updated.EmailVerifiedAt == nil {
		t.Fatalf("updated user %#v", updated)
	}
	var count int64
	db.Model(&model.AuthSession{}).Where("user_id = ?", u.ID).Count(&count)
	if count != 0 {
		t.Fatal("sessions remain")
	}
	if _, err := s.ChangeProfileEmail(u, cookie, req); err == nil {
		t.Fatal("reused ticket accepted")
	}
}

func TestProfileEmailDisabledAndDuplicateAreRejected(t *testing.T) {
	s, db, u, cookie := newProfileTestService(t)
	db.Create(&model.User{ID: "other", Username: "other", Email: "used@example.com", Status: model.UserStatusActive})
	if _, err := s.SendProfileEmailCode(context.Background(), u, cookie, ProfileEmailCodeRequest{Email: "used@example.com", CurrentPassword: "old-password"}); err == nil {
		t.Fatal("duplicate email accepted")
	}
	db.Model(&model.SystemSetting{}).Where("key = ?", emailSettingKey).Update("value_json", `{"enabled":false}`)
	if _, err := s.SendProfileEmailCode(context.Background(), u, cookie, ProfileEmailCodeRequest{Email: "new@example.com", CurrentPassword: "old-password"}); err == nil {
		t.Fatal("disabled SMTP accepted")
	}
}

func TestProfileLinuxDOReauthenticationRequiresMatchingSubjectAndSession(t *testing.T) {
	for _, mode := range []string{"matching", "wrong-subject", "wrong-session", "expired-session"} {
		t.Run(mode, func(t *testing.T) {
			s, db, u, cookie := newProfileTestService(t)
			subject := "linked-subject"
			if mode == "wrong-subject" {
				subject = "another-person"
			}
			t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
			upstreamCalls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamCalls++
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/token" {
					w.Write([]byte(`{"access_token":"test-access-token"}`))
					return
				}
				json.NewEncoder(w).Encode(map[string]string{"id": subject})
			}))
			defer server.Close()
			setting, err := json.Marshal(linuxDOSettingValue{Enabled: true, ClientID: "test", AuthorizationURL: server.URL + "/authorize", TokenURL: server.URL + "/token", UserInfoURL: server.URL + "/userinfo", RedirectURL: "http://localhost/callback"})
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.SystemSetting{Key: linuxDOSettingKey, ValueJSON: string(setting)}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.UserIdentity{ID: "identity", UserID: u.ID, Provider: "linuxdo", Subject: "linked-subject"}).Error; err != nil {
				t.Fatal(err)
			}
			location, err := s.BeginLinuxDOReauthentication(u, cookie)
			if err != nil {
				t.Fatal(err)
			}
			parsed, err := url.Parse(location)
			if err != nil {
				t.Fatal(err)
			}
			state := parsed.Query().Get("state")
			isReauth, err := s.LinuxDOReauthenticationState(state)
			if err != nil || !isReauth {
				t.Fatalf("state marker %v %v", isReauth, err)
			}
			if mode == "wrong-session" {
				cookie = "session-two.token"
			}
			if mode == "expired-session" {
				db.Model(&model.AuthSession{}).Where("id = ?", "session-one").Update("expires_at", time.Now().Add(-time.Minute))
			}
			result, err := s.CompleteLinuxDOLogin(state, "test-code", cookie)
			if mode == "matching" {
				if err != nil {
					t.Fatal(err)
				}
				if !result.Reauthenticated || result.Session != nil || result.Next != "/settings?section=profile&reauth=success" {
					t.Fatalf("result %#v", result)
				}
			} else if err == nil {
				t.Fatal("invalid reauthentication accepted")
			}
			if (mode == "wrong-session" || mode == "expired-session") && upstreamCalls != 0 {
				t.Fatal("invalid session contacted provider")
			}
			var session model.AuthSession
			if err := db.First(&session, "id = ?", "session-one").Error; err != nil {
				t.Fatal(err)
			}
			if (session.ReauthenticatedAt != nil) != (mode == "matching") {
				t.Fatal("incorrect reauthentication marker")
			}
			var count int64
			db.Model(&model.AuthSession{}).Count(&count)
			if count != 2 {
				t.Fatal("reauthentication created a session")
			}
			db.Model(&model.User{}).Count(&count)
			if count != 1 {
				t.Fatal("reauthentication created a user")
			}
			if _, err := s.CompleteLinuxDOLogin(state, "test-code", cookie); err == nil {
				t.Fatal("OAuth state reused")
			}
		})
	}
}
