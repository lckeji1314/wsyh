package auth

import (
	"context"
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

func seedRegistrationSetting(t *testing.T, db *gorm.DB, valueJSON string) {
	t.Helper()
	if err := db.Create(&model.User{ID: "admin", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.SystemSetting{Key: registrationSettingKey, ValueJSON: valueJSON}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestLoginAutoRegisterSignalsUnknownAccount(t *testing.T) {
	svc, db := newRegistrationTestService(t)
	seedRegistrationSetting(t, db, `{"enabled":true}`)

	_, err := svc.Login(LoginRequest{Username: "member@example.com", Password: "password", AutoRegister: true, AcceptedTerms: true})
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || appErr.Reason != kernel.ReasonAccountNotRegistered || appErr.Details["accountKind"] != "email" {
		t.Fatalf("Login() error = %#v", err)
	}
	// 未声明一体表单的旧客户端保持原有提示。
	_, err = svc.Login(LoginRequest{Username: "member@example.com", Password: "password", AcceptedTerms: true})
	if !errors.As(err, &appErr) || appErr.Status != 401 {
		t.Fatalf("Login() without autoRegister error = %#v", err)
	}
}

func TestLoginAutoRegisterKeepsGenericErrorWhenRegistrationClosed(t *testing.T) {
	svc, db := newRegistrationTestService(t)
	seedRegistrationSetting(t, db, `{"enabled":false}`)
	_, err := svc.Login(LoginRequest{Username: "new-member", Password: "password", AutoRegister: true, AcceptedTerms: true})
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || appErr.Status != 401 || appErr.Reason == kernel.ReasonAccountNotRegistered {
		t.Fatalf("Login() error = %#v", err)
	}
}

func TestRegisterWithoutVerificationWhenDisabled(t *testing.T) {
	svc, db := newRegistrationTestService(t)
	seedRegistrationSetting(t, db, `{"enabled":true,"emailVerificationRequired":false}`)

	result, err := svc.Register(RegisterRequest{Username: "member", Password: "password", AcceptedTerms: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.User.Email != "" || result.User.EmailVerifiedAt != nil {
		t.Fatalf("user = %#v", result.User)
	}
	// 填写的邮箱按未验证保存，后续在账号设置里验证绑定。
	result, err = svc.Register(RegisterRequest{Email: "Writer.One@example.com", Password: "password", AcceptedTerms: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.User.Username != "writer-one" || result.User.Email != "writer.one@example.com" || result.User.EmailVerifiedAt != nil {
		t.Fatalf("email user = %#v", result.User)
	}
}

func TestRegisterRequiresEmailWhenConfigured(t *testing.T) {
	svc, db := newRegistrationTestService(t)
	seedRegistrationSetting(t, db, `{"enabled":true,"emailRequired":true,"emailVerificationRequired":false}`)
	if _, err := svc.Register(RegisterRequest{Username: "member", Password: "password", AcceptedTerms: true}); err == nil {
		t.Fatal("Register() without email succeeded")
	}
	if _, err := svc.Register(RegisterRequest{Email: "member@example.com", Password: "password", AcceptedTerms: true}); err != nil {
		t.Fatal(err)
	}
}

func TestRegisterLegacySettingStillRequiresVerification(t *testing.T) {
	svc, db := newRegistrationTestService(t)
	seedRegistrationSetting(t, db, `{"enabled":true}`)
	if _, err := svc.Register(RegisterRequest{Username: "member", Email: "member@example.com", Password: "password", AcceptedTerms: true}); err == nil {
		t.Fatal("legacy setting registered without verification code")
	}
}

func TestDisablingVerificationRequiresNoSender(t *testing.T) {
	svc, _ := newRegistrationTestService(t)
	admin := &model.User{ID: "root", Username: "root", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	saved, err := svc.UpdateRegistrationSetting(admin, RegistrationSettingRequest{Enabled: true, EmailRequired: boolPtr(true), EmailVerificationRequired: boolPtr(false)})
	if err != nil {
		t.Fatal(err)
	}
	if !saved.EmailRequired || saved.EmailVerificationRequired {
		t.Fatalf("saved = %#v", saved)
	}
	// 只切换注册开关时保留邮箱要求。
	saved, err = svc.UpdateRegistrationSetting(admin, RegistrationSettingRequest{Enabled: false})
	if err != nil || !saved.EmailRequired || saved.EmailVerificationRequired {
		t.Fatalf("toggle = %#v, %v", saved, err)
	}
}

// 同步执行模拟投递，便于同时核对“不发送”和“仅补发另一种验证码”。
type registrationCodeHost struct {
	profileTestHost
	sends        int
	method, code string
}

func (*registrationCodeHost) EnqueueEmail(task func()) error {
	task()
	return nil
}

func (*registrationCodeHost) Available(string) (bool, error) { return true, nil }
func (h *registrationCodeHost) SendCode(_ context.Context, _, _, code string) error {
	h.sends++
	h.method, h.code = "sms", code
	return nil
}

const (
	singleRegistrationPolicy = `{"emailLogin":true,"smsLogin":true,"emailRegistration":true,"smsRegistration":true}`
	dualRegistrationPolicy   = `{"emailLogin":true,"smsLogin":true,"smsAndEmailRegistration":true}`
)

func newCodeRegistrationService(t *testing.T, registration, policy string) (*Service, *gorm.DB, *registrationCodeHost) {
	t.Helper()
	s, db := newRegistrationTestService(t)
	if registration != "" {
		seedRegistrationSetting(t, db, registration)
	} else if err := db.Create(&model.SystemSetting{Key: registrationSettingKey, ValueJSON: `{"enabled":true}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.SystemSetting{Key: authPolicyKey, ValueJSON: policy}).Error; err != nil {
		t.Fatal(err)
	}
	h := &registrationCodeHost{}
	s.host = h
	s.SetSMSDelivery(h)
	s.SetMailSender(func(_ EmailSettingValue, _ string, mail OutgoingMail) error {
		h.sends++
		h.method, h.code = "email", codeFromEmailBody(mail.Text)
		return nil
	})
	return s, db, h
}

func codeRegistrationRequest(method string) VerificationRequest {
	req := VerificationRequest{Purpose: "login", Method: method, AutoRegister: true}
	if method == "email" {
		req.Email = "member@example.com"
	} else {
		req.Phone = "+8613800008866"
	}
	return req
}

func (h *registrationCodeHost) receive(t *testing.T, s *Service, req VerificationRequest) VerificationConfirm {
	t.Helper()
	before := h.sends
	ticket, err := s.StartVerification(t.Context(), nil, req)
	if err != nil || ticket == nil || h.sends != before+1 || h.method != req.Method || len(h.code) != 6 {
		t.Fatalf("%s/%s delivery count=%d, method=%s, err=%v", req.Purpose, req.Method, h.sends-before, h.method, err)
	}
	confirm := VerificationConfirm{Ticket: ticket.Ticket, AcceptedTerms: true}
	if req.Method == "email" {
		confirm.EmailCode = h.code
	} else {
		confirm.SMSCode = h.code
	}
	return confirm
}

func TestVerificationAutoRegister(t *testing.T) {
	for _, tc := range []struct {
		name, first, remaining, registration, policy string
	}{
		{"email", "email", "", `{"enabled":true}`, singleRegistrationPolicy},
		{"sms", "sms", "", `{"enabled":true}`, singleRegistrationPolicy},
		{"sms-email-required", "sms", "", `{"enabled":true,"emailRequired":true}`, singleRegistrationPolicy},
		{"optional-code", "email", "", `{"enabled":true,"emailVerificationRequired":false}`, `{"emailLogin":true}`},
		{"email-then-sms", "email", "sms", `{"enabled":true}`, dualRegistrationPolicy},
		{"sms-then-email", "sms", "email", `{"enabled":true,"emailVerificationRequired":false}`, dualRegistrationPolicy},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, host := newCodeRegistrationService(t, tc.registration, tc.policy)
			start := codeRegistrationRequest(tc.first)
			confirm := host.receive(t, s, start)
			reg := RegisterRequest{Username: "member", Password: "strong-password", Email: start.Email, Phone: start.Phone, AcceptedTerms: true}
			direct := reg
			direct.Ticket, direct.EmailCode, direct.SMSCode = confirm.Ticket, confirm.EmailCode, confirm.SMSCode
			if _, err := s.Register(direct); err == nil {
				t.Fatal("login ticket accepted as an ordinary registration ticket")
			}
			wrong := confirm
			wrong.EmailCode, wrong.SMSCode = "wrong", "wrong"
			if _, err := s.LoginVerification(wrong); err == nil {
				t.Fatal("incorrect code opened registration")
			}
			result, err := s.LoginVerification(confirm)
			if err != nil || result == nil || result.Registration == nil || result.Session != "" || result.Challenge != "" {
				t.Fatalf("expected pending registration without a session: %v", err)
			}
			pending := result.Registration
			if pending.RegistrationTicket == "" || pending.VerifiedMethod != tc.first || pending.RemainingMethod != tc.remaining || pending.Email != start.Email || pending.Phone != start.Phone {
				t.Fatal("pending registration lost its verified contact or requested the wrong next method")
			}
			if count, err := s.repo.UserCount(); err != nil || count != 1 {
				t.Fatalf("verification created account before registration: count=%d err=%v", count, err)
			}
			var sessions int64
			if err := db.Model(&model.AuthSession{}).Count(&sessions).Error; err != nil || sessions != 0 {
				t.Fatalf("unexpected session count=%d err=%v", sessions, err)
			}
			if _, err := s.LoginVerification(confirm); err == nil {
				t.Fatal("login ticket accepted twice")
			}
			reg.RegistrationTicket = pending.RegistrationTicket
			if tc.name == "sms-email-required" {
				if _, err := s.Register(reg); err == nil {
					t.Fatal("required email omitted")
				}
				reg.Email = "extra@example.com"
			}
			if tc.remaining != "" {
				next := codeRegistrationRequest(tc.remaining)
				next.Purpose, next.AutoRegister, next.RegistrationTicket = "register", false, reg.RegistrationTicket
				if tc.remaining == "email" {
					reg.Email = next.Email
				} else {
					reg.Phone = next.Phone
				}
				if _, err := s.Register(reg); err == nil {
					t.Fatal("dual verification accepted a single code")
				}
				second := host.receive(t, s, next)
				reg.Ticket, reg.EmailCode, reg.SMSCode = second.Ticket, second.EmailCode, second.SMSCode
				missingCode := reg
				missingCode.EmailCode, missingCode.SMSCode = "", ""
				if _, err := s.Register(missingCode); err == nil {
					t.Fatal("registration accepted a second ticket without its code")
				}
			}
			mismatch := reg
			if tc.first == "email" {
				mismatch.Email = "another@example.com"
			} else {
				mismatch.Phone = "+8613900008866"
			}
			if _, err := s.Register(mismatch); err == nil {
				t.Fatal("registration accepted a different contact")
			}
			reg.AcceptedTerms = false
			_, err = s.Register(reg)
			assertAgreementRejection(t, err)
			reg.AcceptedTerms = true
			created, err := s.Register(reg)
			if err != nil || created == nil || created.Session == "" || created.User.Role != model.UserRoleUser {
				t.Fatalf("registration did not create a member session: %v", err)
			}
			u := created.User
			wantEmailVerified := tc.first == "email" || tc.remaining == "email"
			if u.Email != reg.Email || u.Phone != reg.Phone || (u.EmailVerifiedAt != nil) != wantEmailVerified || (u.PhoneVerifiedAt != nil) != (reg.Phone != "") {
				t.Fatal("saved contacts or verification states do not match completed steps")
			}
			var unused int64
			if err := db.Model(&model.AuthVerification{}).Where("used_at IS NULL").Count(&unused).Error; err != nil || unused != 0 {
				t.Fatalf("registration left %d unused tickets: %v", unused, err)
			}
			reg.Username = "another-member"
			if _, err := s.Register(reg); err == nil {
				t.Fatal("registration credentials accepted twice")
			}
		})
	}
}

func TestVerificationAutoRegisterEligibility(t *testing.T) {
	for _, method := range []string{"email", "sms"} {
		for _, mode := range []string{"existing", "existing-closed", "disabled", "unverified", "closed", "method-disabled", "no-opt-in", "first-user", "blocked-domain"} {
			if mode == "blocked-domain" && method != "email" {
				continue
			}
			t.Run(method+"/"+mode, func(t *testing.T) {
				start := codeRegistrationRequest(method)
				registration, policy := `{"enabled":true}`, singleRegistrationPolicy
				switch mode {
				case "closed", "existing-closed":
					registration = `{"enabled":false}`
				case "first-user":
					registration = ""
				case "no-opt-in":
					start.AutoRegister = false
				case "blocked-domain":
					start.Email = "member@blocked.example"
				case "method-disabled":
					policy = `{"emailLogin":true,"smsLogin":true}`
					if method == "sms" {
						registration = `{"enabled":true,"emailVerificationRequired":false}`
					}
				}
				s, db, host := newCodeRegistrationService(t, registration, policy)
				canLogin := mode == "existing" || mode == "existing-closed"
				if canLogin || mode == "disabled" || mode == "unverified" {
					now := time.Now()
					user := model.User{ID: "member", Username: "member", Role: model.UserRoleUser, Status: model.UserStatusActive, Email: start.Email, Phone: start.Phone}
					if mode != "unverified" {
						if method == "email" {
							user.EmailVerifiedAt = &now
						} else {
							user.PhoneVerifiedAt = &now
						}
					}
					if mode == "disabled" {
						user.Status = model.UserStatusDisabled
					}
					if err := db.Create(&user).Error; err != nil {
						t.Fatal(err)
					}
				}
				if canLogin {
					loggedIn, err := s.LoginVerification(host.receive(t, s, start))
					if err != nil || loggedIn == nil || loggedIn.User.ID != "member" || loggedIn.Session == "" || loggedIn.Registration != nil {
						t.Fatalf("existing member did not log in directly: %v", err)
					}
					return
				}
				ticket, err := s.StartVerification(t.Context(), nil, start)
				if err != nil || ticket == nil || ticket.Ticket == "" || ticket.RetryAfter != 60 || ticket.ExpiresIn != 600 || host.sends != 0 {
					t.Fatalf("expected generic acceptance without delivery, sends=%d err=%v", host.sends, err)
				}
				if _, err := s.LoginVerification(VerificationConfirm{Ticket: ticket.Ticket, AcceptedTerms: true}); err == nil {
					t.Fatal("undelivered ticket accepted")
				}
			})
		}
	}
}

func TestVerificationAutoRegisterRechecksPolicy(t *testing.T) {
	for _, change := range []string{"close-registration", "change-method", "restrict-domain"} {
		t.Run(change, func(t *testing.T) {
			s, _, host := newCodeRegistrationService(t, `{"enabled":true}`, singleRegistrationPolicy)
			start := codeRegistrationRequest("email")
			result, err := s.LoginVerification(host.receive(t, s, start))
			if err != nil || result == nil || result.Registration == nil {
				t.Fatalf("missing pending registration: %v", err)
			}
			admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
			switch change {
			case "close-registration":
				_, err = s.UpdateRegistrationSetting(admin, RegistrationSettingRequest{Enabled: false})
			case "change-method":
				_, err = s.UpdateVerificationPolicy(admin, VerificationPolicy{EmailLogin: true, SMSRegistration: true})
			case "restrict-domain":
				_, err = s.UpdateEmailSetting(admin, EmailSettingRequest{RegistrationAllowedDomains: []string{"example.org"}})
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.Register(RegisterRequest{Email: start.Email, RegistrationTicket: result.Registration.RegistrationTicket, Password: "strong-password", AcceptedTerms: true}); err == nil {
				t.Fatal("registration ignored the current policy")
			}
		})
	}
}
