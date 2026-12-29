package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"gorm.io/gorm"
	"log"
	"strings"
	"time"
	"yingce/backend/internal/emailtpl"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/sms"
)

type VerificationRequest struct {
	CaptchaProof
	RemoteIP           string `json:"-"`
	Purpose            string `json:"purpose"`
	Method             string `json:"method"`
	Email              string `json:"email"`
	Phone              string `json:"phone"`
	Password           string `json:"password"`
	AutoRegister       bool   `json:"autoRegister"`
	RegistrationTicket string `json:"registrationTicket"`
}

const verifiedRegistrationPurpose = "register_verified"

// PendingRegistration 只证明用户已验证一项联系方式，不是登录会话。
type PendingRegistration struct {
	RegistrationTicket string `json:"registrationTicket"`
	VerifiedMethod     string `json:"verifiedMethod"`
	RemainingMethod    string `json:"remainingMethod,omitempty"`
	Email              string `json:"email,omitempty"`
	Phone              string `json:"phone,omitempty"`
}

type VerificationTicket struct {
	Ticket     string `json:"ticket"`
	ExpiresIn  int    `json:"expiresIn"`
	RetryAfter int    `json:"retryAfter"`
}
type VerificationConfirm struct {
	CaptchaProof
	Context      context.Context `json:"-"`
	LoginContext LoginContext    `json:"-"`
	Ticket       string          `json:"ticket"`
	EmailCode    string          `json:"emailCode"`
	SMSCode      string          `json:"smsCode"`
	// AcceptedTerms 只由验证码登录校验；同结构的绑定、找回密码和注册票据不要求该字段。
	AcceptedTerms bool `json:"acceptedTerms"`
}

func (s *Service) verificationHash(value string) (string, error) {
	key, err := s.host.SettingsEncryptionKey()
	if err != nil {
		return "", err
	}
	if len(key) < 16 {
		return "", kernel.NewAppError(503, "验证码加密密钥不可用")
	}
	h := hmac.New(sha256.New, key)
	h.Write([]byte(value))
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (s *Service) verificationDeliveryLimits(now time.Time, targets ...string) ([]repository.NotificationLimit, error) {
	limits := make([]repository.NotificationLimit, 0, len(targets)*3)
	for _, target := range targets {
		if target == "" {
			continue
		}
		hash, err := s.verificationHash("delivery:" + target)
		if err != nil {
			return nil, err
		}
		limits = append(limits,
			repository.NotificationLimit{Key: "auth-cooldown:" + hash, CooldownOnly: true, Cooldown: time.Minute, ExpiresAt: now.Add(48 * time.Hour)},
			repository.NotificationLimit{Key: "auth-day:" + hash + ":" + now.UTC().Format("2006-01-02"), Limit: 20, ExpiresAt: now.Add(48 * time.Hour)},
			repository.NotificationLimit{Key: "auth-hour:" + hash + ":" + now.UTC().Format("2006-01-02T15"), Limit: 5, ExpiresAt: now.Add(2 * time.Hour)},
		)
	}
	return limits, nil
}

func (s *Service) checkVerificationPolicy(p VerificationPolicy, purpose, method string) error {
	if !p.allows(purpose, method) {
		return kernel.Forbidden("此验证方式未开启，请刷新页面")
	}
	if purpose == "register" {
		enabled, err := s.RegistrationEnabled()
		if err != nil {
			return err
		}
		if !enabled {
			return kernel.Forbidden("管理员未开放新用户注册")
		}
	}
	return nil
}

// 验证码登录转注册仍受原注册方式、邮箱域名和账号占用约束。首个管理员走原初始化流程。
func (s *Service) checkLoginRegistration(p VerificationPolicy, method, email, phone string) error {
	_, registration, err := s.readRegistrationSetting()
	if err != nil {
		return err
	}
	if !registration.Enabled || !p.allows("login", method) {
		return kernel.Forbidden("当前未开放此方式注册")
	}
	if !p.SMSAndEmailRegistration && !p.allows("register", method) && !(method == "email" && !registration.verificationRequired()) {
		return kernel.Forbidden("当前未开放此方式注册")
	}
	count, err := s.repo.UserCount()
	if err != nil {
		return err
	}
	if count == 0 {
		return kernel.Forbidden("请先创建本地管理员账号")
	}
	if method == "sms" || p.SMSAndEmailRegistration {
		available, err := s.smsAvailable("register")
		if err != nil {
			return err
		}
		if !available {
			return kernel.Forbidden("短信注册暂不可用")
		}
	}
	if method == "sms" && p.SMSAndEmailRegistration {
		available, err := s.EmailEnabled()
		if err != nil {
			return err
		}
		if !available {
			return kernel.Forbidden("邮箱注册暂不可用")
		}
	}
	if email != "" {
		if err := s.validateRegistrationEmailDomain(email); err != nil {
			return err
		}
	}
	return s.contactAvailable(email, phone, "")
}

func (s *Service) StartVerification(ctx context.Context, actor *model.User, req VerificationRequest) (*VerificationTicket, error) {
	if req.Purpose == "login" || req.Purpose == "register" || req.Purpose == passwordResetPurpose {
		if err := s.VerifyCaptcha(ctx, req.CaptchaProof, req.RemoteIP); err != nil {
			return nil, err
		}
	}
	p, err := s.verificationPolicy()
	if err != nil {
		return nil, err
	}
	registrationSessionID := ""
	if req.RegistrationTicket != "" {
		if req.Purpose != "register" || !p.SMSAndEmailRegistration {
			return nil, invalidVerification()
		}
		verified, err := s.loadRegistrationTicket(p, req.RegistrationTicket)
		if err != nil {
			return nil, err
		}
		if req.Method != remainingRegistrationMethod(p, verified.Method) {
			return nil, invalidVerification()
		}
		registrationSessionID = verified.ID
	} else if err := s.checkVerificationPolicy(p, req.Purpose, req.Method); err != nil {
		return nil, err
	}
	email, phone := "", ""
	if req.Method == "email" || req.Method == "sms_email" {
		email = NormalizeEmail(req.Email)
		if err := ValidateEmail(email); err != nil {
			return nil, err
		}
		enabled, err := s.EmailEnabled()
		if err != nil {
			return nil, err
		}
		if !enabled {
			return nil, kernel.NewAppError(503, "邮件服务未启用")
		}
		if req.Purpose == "register" {
			if err := s.validateRegistrationEmailDomain(email); err != nil {
				return nil, err
			}
		}
	}
	if req.Method == "sms" || req.Method == "sms_email" {
		phone, err = sms.NormalizePhone(req.Phone)
		if err != nil {
			return nil, err
		}
		enabled, err := s.smsAvailable(req.Purpose)
		if err != nil {
			return nil, err
		}
		if !enabled {
			return nil, kernel.NewAppError(503, "此场景短信服务未启用")
		}
	}
	userID, credentialHash := "", ""
	if req.Purpose == "bind" {
		if actor == nil || actor.Status != model.UserStatusActive {
			return nil, kernel.Unauthorized("请先登录")
		}
		if !verifyPassword(req.Password, actor.PasswordHash) {
			return nil, kernel.Unauthorized("当前密码不正确")
		}
		userID = actor.ID
		credentialHash = repository.ProfileCredentialHash(actor.PasswordHash)
	}
	// 仅“确实不存在”可以转注册。已占用但停用、未验证的联系方式仍只返回不可用票据。
	accountRequest := req.Purpose == "login" || req.Purpose == passwordResetPurpose
	forRegistration := false
	if accountRequest {
		var user *model.User
		if email != "" {
			user, err = s.repo.UserByEmail(email)
		} else {
			user, err = s.repo.UserByPhone(phone)
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		if errors.Is(err, gorm.ErrRecordNotFound) && req.Purpose == "login" && req.AutoRegister {
			eligibilityErr := s.checkLoginRegistration(p, req.Method, email, phone)
			var appErr *kernel.AppError
			if eligibilityErr != nil && (!errors.As(eligibilityErr, &appErr) || (appErr.Status != 400 && appErr.Status != 403)) {
				return nil, eligibilityErr
			}
			forRegistration = eligibilityErr == nil
		} else if err == nil && user.Status == model.UserStatusActive && ((email != "" && user.EmailVerifiedAt != nil) || (phone != "" && user.PhoneVerifiedAt != nil)) {
			if req.Purpose != passwordResetPurpose || user.PasswordHash != "" {
				userID = user.ID
				credentialHash = repository.ProfileCredentialHash(user.PasswordHash)
			}
		}
	} else {
		if err := s.contactAvailable(email, phone, userID); err != nil {
			return nil, err
		}
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, err
	}
	now := time.Now()
	v := &model.AuthVerification{ID: kernel.NewID(), TokenHash: HashToken(hex.EncodeToString(secret)), Purpose: req.Purpose, Method: req.Method, UserID: userID, CredentialHash: credentialHash, Email: email, Phone: phone, PolicyHash: p.hash(), CreatedAt: now, ExpiresAt: now.Add(10 * time.Minute)}
	v.SessionID = registrationSessionID
	var emailCode, smsCode string
	if email != "" {
		emailCode, err = randomNumericCode(6)
		if err != nil {
			return nil, err
		}
		v.EmailHash, err = s.verificationHash(v.ID + ":email:" + email + ":" + emailCode)
		if err != nil {
			return nil, err
		}
	}
	if phone != "" {
		smsCode, err = randomNumericCode(6)
		if err != nil {
			return nil, err
		}
		v.PhoneHash, err = s.verificationHash(v.ID + ":sms:" + phone + ":" + smsCode)
		if err != nil {
			return nil, err
		}
	}
	limits, err := s.verificationDeliveryLimits(now, email, phone)
	if err != nil {
		return nil, err
	}
	if err := s.repo.CreateAuthVerification(v, limits); err != nil {
		if errors.Is(err, repository.ErrNotificationLimit) {
			return nil, kernel.RateLimited("发送过于频繁，请至少等待 60 秒后重试（每小时最多 5 次）")
		}
		return nil, err
	}
	ticket := &VerificationTicket{Ticket: v.ID + "." + hex.EncodeToString(secret), ExpiresIn: 600, RetryAfter: 60}
	if accountRequest {
		// 公开登录和找回密码始终返回相同的受理结果。只有投递成功的票据才可验证。
		if userID != "" || forRegistration {
			s.dispatchAccountVerificationAsync(ctx, v, emailCode, smsCode)
		}
		return ticket, nil
	}
	if err := s.deliverVerification(ctx, v, emailCode, smsCode); err != nil {
		return nil, err
	}
	return ticket, nil
}

func (s *Service) deliverVerification(ctx context.Context, v *model.AuthVerification, emailCode, smsCode string) error {
	if v.Phone != "" {
		if s.sms == nil {
			return kernel.NewAppError(503, "此场景短信服务未启用")
		}
		if err := s.sms.SendCode(ctx, v.Purpose, v.Phone, smsCode); err != nil {
			return err
		}
	}
	if v.Email != "" {
		_, setting, err := s.readEmailSetting()
		if err != nil {
			return err
		}
		setting = resolveEmailSender(setting, s.host.BrandName())
		rendered, err := codeMail(emailtpl.CodeEmail{Brand: setting.FromName, Heading: verificationHeading(v.Purpose), Intro: "你正在" + setting.FromName + "进行" + verificationHeading(v.Purpose) + "。请在页面中输入下方验证码完成身份验证。", Code: emailCode, TTLMinutes: 10, Recipient: v.Email})
		if err != nil {
			return err
		}
		if err := s.deliverEmail(setting, EmailDelivery{Purpose: EmailPurposeVerification, UserID: v.UserID, Recipient: v.Email, Mail: rendered}); err != nil {
			return kernel.NewAppError(503, "邮件发送失败，请稍后重试")
		}
	}
	return s.repo.SetAuthVerificationReady(v.ID)
}

func (s *Service) dispatchAccountVerificationAsync(ctx context.Context, v *model.AuthVerification, emailCode, smsCode string) {
	base := context.Background()
	if ctx != nil {
		base = context.WithoutCancel(ctx)
	}
	if err := s.host.EnqueueEmail(func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				log.Printf("account verification delivery panic: purpose=%s error_type=%T", v.Purpose, recovered)
			}
		}()
		deliveryCtx, cancel := context.WithTimeout(base, smtpSessionTimeout)
		defer cancel()
		if err := s.deliverVerification(deliveryCtx, v, emailCode, smsCode); err != nil {
			log.Printf("account verification delivery failed: purpose=%s method=%s error_type=%T", v.Purpose, v.Method, err)
		}
	}); err != nil {
		log.Printf("account verification enqueue failed: purpose=%s method=%s error_type=%T", v.Purpose, v.Method, err)
	}
}

func (s *Service) contactAvailable(email, phone, ownID string) error {
	for _, kind := range []string{"email", "sms"} {
		var user *model.User
		var err error
		if kind == "email" {
			if email == "" {
				continue
			}
			if err := s.repo.CheckEmailAvailable(email, ownID); err != nil {
				return err
			}
			continue
		} else {
			if phone == "" {
				continue
			}
			user, err = s.repo.UserByPhone(phone)
		}
		if err == nil && user.ID != ownID {
			return kernel.BadAuthRequest("该邮箱或手机号已被使用")
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
	}
	return nil
}
func invalidVerification() error {
	return kernel.BadAuthRequest("验证码错误、已失效或验证次数已用尽，请重新获取")
}
func (s *Service) loadVerificationTicket(purpose, ticket string) (*model.AuthVerification, error) {
	id, secret, ok := strings.Cut(ticket, ".")
	if !ok || len(secret) != 64 || len(id) > 36 {
		return nil, invalidVerification()
	}
	v, err := s.repo.AuthVerification(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, invalidVerification()
	}
	if err != nil {
		return nil, err
	}
	if !hmac.Equal([]byte(v.TokenHash), []byte(HashToken(secret))) || v.Purpose != purpose {
		return nil, invalidVerification()
	}
	return v, nil
}

func (s *Service) verifyTicket(purpose string, req VerificationConfirm) (*model.AuthVerification, error) {
	v, err := s.loadVerificationTicket(purpose, req.Ticket)
	if err != nil {
		return nil, err
	}
	if v.SessionID != "" {
		// 双验补发的验证码只能与原注册凭据一起使用。
		return nil, invalidVerification()
	}
	p, err := s.verificationPolicy()
	if err != nil {
		return nil, err
	}
	if err := s.checkVerificationPolicy(p, v.Purpose, v.Method); err != nil {
		return nil, err
	}
	if v.Purpose == passwordResetPurpose {
		available, err := s.smsAvailable(passwordResetPurpose)
		if err != nil {
			return nil, err
		}
		if !available {
			return nil, kernel.Forbidden("短信找回密码当前不可用")
		}
	}
	if p.hash() != v.PolicyHash {
		return nil, kernel.BadAuthRequest("验证策略已更新，请重新获取验证码")
	}
	return s.verifyTicketCode(v, req)
}

func (s *Service) verifyTicketCode(v *model.AuthVerification, req VerificationConfirm) (*model.AuthVerification, error) {
	if err := s.repo.AttemptAuthVerification(v.ID, time.Now()); err != nil {
		if errors.Is(err, repository.ErrVerificationInvalid) {
			return nil, invalidVerification()
		}
		return nil, err
	}
	if v.Email != "" {
		hash, err := s.verificationHash(v.ID + ":email:" + v.Email + ":" + strings.TrimSpace(req.EmailCode))
		if err != nil {
			return nil, err
		}
		if !hmac.Equal([]byte(hash), []byte(v.EmailHash)) {
			return nil, invalidVerification()
		}
	}
	if v.Phone != "" {
		hash, err := s.verificationHash(v.ID + ":sms:" + v.Phone + ":" + strings.TrimSpace(req.SMSCode))
		if err != nil {
			return nil, err
		}
		if !hmac.Equal([]byte(hash), []byte(v.PhoneHash)) {
			return nil, invalidVerification()
		}
	}
	return v, nil
}

func remainingRegistrationMethod(p VerificationPolicy, verified string) string {
	if !p.SMSAndEmailRegistration {
		return ""
	}
	if verified == "email" {
		return "sms"
	}
	return "email"
}

// 首次核码后即消费登录票据。注册只接收新凭据，不要求再次提交原验证码，
// 即使用户在第 5 次尝试时才输入正确，也可以继续完成注册。
func (s *Service) beginVerifiedRegistration(v *model.AuthVerification) (*AuthSessionResult, error) {
	p, err := s.verificationPolicy()
	if err != nil {
		return nil, err
	}
	if v.PolicyHash != p.hash() {
		return nil, invalidVerification()
	}
	if err := s.checkLoginRegistration(p, v.Method, v.Email, v.Phone); err != nil {
		return nil, err
	}
	secret := RandomToken()
	proof := &model.AuthVerification{
		ID: kernel.NewID(), TokenHash: HashToken(secret), Purpose: verifiedRegistrationPurpose,
		Method: v.Method, Email: v.Email, Phone: v.Phone, PolicyHash: v.PolicyHash,
		Ready: true, CreatedAt: time.Now(), ExpiresAt: v.ExpiresAt,
	}
	if err := s.repo.ExchangeLoginVerification(v.ID, proof); err != nil {
		if errors.Is(err, repository.ErrVerificationInvalid) {
			return nil, invalidVerification()
		}
		return nil, err
	}
	return &AuthSessionResult{Registration: &PendingRegistration{
		RegistrationTicket: proof.ID + "." + secret, VerifiedMethod: proof.Method,
		RemainingMethod: remainingRegistrationMethod(p, proof.Method), Email: proof.Email, Phone: proof.Phone,
	}}, nil
}

func (s *Service) loadRegistrationTicket(p VerificationPolicy, ticket string) (*model.AuthVerification, error) {
	proof, err := s.loadVerificationTicket(verifiedRegistrationPurpose, ticket)
	if err != nil {
		return nil, err
	}
	if !proof.Ready || proof.UsedAt != nil || !proof.ExpiresAt.After(time.Now()) || proof.PolicyHash != p.hash() {
		return nil, invalidVerification()
	}
	if err := s.checkLoginRegistration(p, proof.Method, proof.Email, proof.Phone); err != nil {
		return nil, err
	}
	return proof, nil
}

func (s *Service) registrationVerification(req RegisterRequest) (*model.AuthVerification, error) {
	confirm := VerificationConfirm{Ticket: req.Ticket, EmailCode: req.EmailCode, SMSCode: req.SMSCode}
	if req.RegistrationTicket == "" {
		return s.verifyTicket("register", confirm)
	}
	p, err := s.verificationPolicy()
	if err != nil {
		return nil, err
	}
	proof, err := s.loadRegistrationTicket(p, req.RegistrationTicket)
	if err != nil {
		return nil, err
	}
	if !p.SMSAndEmailRegistration {
		if req.Ticket != "" {
			return nil, invalidVerification()
		}
		return proof, nil
	}
	supplement, err := s.loadVerificationTicket("register", req.Ticket)
	if err != nil {
		return nil, err
	}
	if supplement.SessionID != proof.ID || supplement.Method != remainingRegistrationMethod(p, proof.Method) || supplement.PolicyHash != proof.PolicyHash {
		return nil, invalidVerification()
	}
	if _, err := s.verifyTicketCode(supplement, confirm); err != nil {
		return nil, err
	}
	// 合并的联系方式只来自两张服务端票据，随后与注册表单逐项核对。
	supplement.Method = "sms_email"
	if proof.Method == "email" {
		supplement.Email = proof.Email
	} else {
		supplement.Phone = proof.Phone
	}
	return supplement, nil
}

func (s *Service) LoginVerification(req VerificationConfirm) (result *AuthSessionResult, err error) {
	event := NewLoginLog("verification", "login", req.LoginContext)
	defer func() {
		if err != nil {
			err = s.recordLoginFailure(event, err)
		}
	}()
	if err := s.VerifyCaptcha(req.Context, req.CaptchaProof, req.LoginContext.IP); err != nil {
		return nil, err
	}
	if err := s.requireAcceptedAgreement(req.AcceptedTerms); err != nil {
		return nil, err
	}
	if id, secret, ok := strings.Cut(req.Ticket, "."); ok && len(id) <= 36 && len(secret) == 64 {
		candidate, lookupErr := s.repo.AuthVerification(id)
		if lookupErr != nil && !errors.Is(lookupErr, gorm.ErrRecordNotFound) {
			return nil, lookupErr
		}
		if lookupErr == nil && candidate.Purpose == "login" && hmac.Equal([]byte(candidate.TokenHash), []byte(HashToken(secret))) {
			event.Method = candidate.Method
			event.Account = MaskLoginAccount(kernel.FirstNonEmpty(candidate.Email, candidate.Phone))
			if candidate.UserID != "" {
				user, lookupErr := s.repo.User(candidate.UserID)
				if lookupErr != nil {
					return nil, lookupErr
				}
				loginLogUser(event, user)
			}
		}
	}
	v, err := s.verifyTicket("login", req)
	if err != nil {
		return nil, err
	}
	if v.UserID == "" {
		return s.beginVerifiedRegistration(v)
	}
	user, err := s.repo.CompleteAuthVerification(v, false)
	if err != nil {
		if errors.Is(err, repository.ErrVerificationInvalid) {
			return nil, invalidVerification()
		}
		return nil, err
	}
	event.Method = v.Method
	return s.createAuthSession(user, event)
}
func (s *Service) BindVerification(actor *model.User, req VerificationConfirm) (*AuthUser, error) {
	if actor == nil {
		return nil, kernel.Unauthorized("请先登录")
	}
	v, err := s.verifyTicket("bind", req)
	if err != nil {
		return nil, err
	}
	if v.UserID != actor.ID {
		return nil, invalidVerification()
	}
	if err := s.contactAvailable(v.Email, v.Phone, actor.ID); err != nil {
		return nil, err
	}
	user, err := s.repo.CompleteAuthVerification(v, true)
	if err != nil {
		if errors.Is(err, repository.ErrVerificationInvalid) {
			return nil, invalidVerification()
		}
		return nil, err
	}
	result, err := s.PublicAuthUser(user)
	return &result, err
}

func verificationHeading(purpose string) string {
	switch purpose {
	case "login":
		return "登录"
	case "register":
		return "注册"
	case "bind":
		return "绑定邮箱"
	default:
		return "身份验证"
	}
}
