// 资源对应的对象存储配置解析：系统存储、用户自有存储与历史位置。

package app

import (
	"errors"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func (s *Service) activeOSSSetting() (ossSettingValue, error) {
	_, setting, err := s.readOSSSetting()
	if err != nil {
		return ossSettingValue{}, err
	}
	return validateActiveOSSSetting(setting, "管理员尚未启用 OSS", "平台 OSS 配置不完整，请联系管理员")
}

func (s *Service) activeResourceOSSSetting(userID string) (ossSettingValue, string, bool, error) {
	userSetting, value, err := s.readUserOSSSetting(userID)
	if err != nil {
		return ossSettingValue{}, "", false, err
	}
	_, systemValue, err := s.readOSSSetting()
	if err != nil {
		return ossSettingValue{}, "", false, err
	}
	userAllowed := value.Provider != s3Provider || systemValue.AllowUserS3
	if userSetting != nil && value.Enabled && userAllowed {
		value, err = validateActiveOSSSetting(value, "用户 OSS 尚未启用", "你的 OSS 配置不完整")
		return value, firstNonEmpty(value.StorageLocationID, userSetting.ID), true, err
	}
	if !systemValue.Enabled {
		return ossSettingValue{}, "", false, nil
	}
	systemValue, err = validateActiveOSSSetting(systemValue, "管理员尚未启用 OSS", "平台 OSS 配置不完整，请联系管理员")
	return systemValue, systemValue.StorageLocationID, true, err
}

func (s *Service) ossSettingForResource(userID string, resource *model.Resource) (ossSettingValue, error) {
	var (
		setting ossSettingValue
		err     error
		bound   = resource.StorageSettingID != ""
	)
	if bound {
		setting, err = s.boundResourceOSSSetting(userID, resource)
	} else {
		// 早期资源没有 StorageSettingID，但资源本身仍记录了 provider/endpoint/bucket。
		// 先从用户 OSS 历史版本中按存储位置反查，不能把当前七牛配置猜给历史阿里云对象。
		setting, err = s.userOSSSettingForResource(userID, resource)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			_, setting, err = s.readOSSSetting()
		}
	}
	if err != nil {
		return ossSettingValue{}, err
	}
	resourceProvider := strings.ToLower(strings.TrimSpace(resource.Provider))
	resourceMatchesSetting := resourceStorageMatches(setting, resource)
	if bound {
		// Bound locations are authoritative for historical rows whose endpoint
		// or bucket was never copied onto the resource record.
		resourceMatchesSetting = resourceBindingMatches(setting, resource)
	}
	setting, err = ossSettingForProvider(setting, firstNonEmpty(resource.Provider, setting.Provider))
	if err != nil {
		return ossSettingValue{}, err
	}
	setting.Endpoint = firstNonEmpty(resource.Endpoint, setting.Endpoint)
	setting.Bucket = firstNonEmpty(resource.Bucket, setting.Bucket)
	if setting.Provider == volcengineTOSProvider {
		// 资源不记录地域；平台换地域后旧资源仍按自身域名里的地域签名。
		if region, ok := tosRegionFromEndpoint(setting.Endpoint); ok {
			setting.Region = region
		}
	}
	// 绑定位置的 provider/endpoint/bucket 与资源记录矛盾时，不能继续拼接地址。
	// 未绑定位置的历史资源仍按原有回退规则处理。
	if !resourceMatchesSetting || (resourceProvider != "" && resourceProvider != setting.Provider) {
		if bound {
			return ossSettingValue{}, NewAppError(503, "资源绑定的存储位置与资源记录不一致，无法生成访问地址")
		}
		setting.CDNBaseURL = ""
	}
	if setting.AccessKeyID == "" || setting.AccessKeySecret == "" {
		return ossSettingValue{}, errors.New("对象存储访问密钥不可用")
	}
	return setting, nil
}

func (s *Service) boundResourceOSSSetting(userID string, resource *model.Resource) (ossSettingValue, error) {
	location, setting, err := s.storageLocationValue(resource.StorageSettingID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		// Older resources may reference a user setting version instead of a
		// StorageLocation row. That version still has to belong to the user.
		_, setting, err = s.readUserOSSSettingByID(userID, resource.StorageSettingID)
		if err != nil {
			return ossSettingValue{}, err
		}
		if !resourceBindingMatches(setting, resource) {
			return ossSettingValue{}, NewAppError(503, "资源绑定的存储位置与资源记录不一致，无法生成访问地址")
		}
		return s.overlayUserDelivery(userID, setting, resource)
	}
	if err != nil {
		return ossSettingValue{}, err
	}
	if err := validateStorageLocationOwner(location, userID); err != nil {
		return ossSettingValue{}, err
	}
	if !resourceBindingMatches(setting, resource) {
		return ossSettingValue{}, NewAppError(503, "资源绑定的存储位置与资源记录不一致，无法生成访问地址")
	}
	switch location.Scope {
	case "platform":
		// 平台资源只能沿用当前平台配置，绝不能读取个人配置。
		_, current, err := s.readOSSSetting()
		if err != nil {
			return ossSettingValue{}, err
		}
		if current.Enabled && storageSettingsMatch(current, setting) {
			setting.CDNBaseURL = current.CDNBaseURL
			setting.Delivery = current.Delivery
		}
	case "user":
		return s.overlayUserDelivery(userID, setting, resource)
	default:
		return ossSettingValue{}, NewAppError(503, "资源绑定的存储位置范围无效，无法生成访问地址")
	}
	return setting, nil
}

func (s *Service) overlayUserDelivery(userID string, setting ossSettingValue, resource *model.Resource) (ossSettingValue, error) {
	_, current, err := s.readUserOSSSetting(userID)
	if err != nil {
		return ossSettingValue{}, err
	}
	// 密钥固定在资源绑定的历史版本；只有当前配置与绑定位置完全一致时，才允许沿用当前 CDN。
	if current.Enabled && storageSettingsMatch(current, setting) {
		setting.CDNBaseURL = current.CDNBaseURL
		// CDN 的鉴权方式和回退策略属于分发配置，而不是资源创建时的
		// 凭据。存储位置未变时沿用当前策略，避免历史资源因管理员
		// 刚补齐 CDN 鉴权配置而继续回源。
		setting.Delivery = current.Delivery
	}
	return setting, nil
}

func validateStorageLocationOwner(location *model.StorageLocation, userID string) error {
	if location == nil {
		return NewAppError(503, "资源绑定的存储位置不存在，无法生成访问地址")
	}
	switch location.Scope {
	case "platform":
		if location.OwnerID != "" {
			return NewAppError(503, "资源绑定的存储位置归属无效，无法生成访问地址")
		}
	case "user":
		if location.OwnerID == "" || location.OwnerID != userID {
			return NewAppError(503, "资源绑定的存储位置归属无效，无法生成访问地址")
		}
	default:
		return NewAppError(503, "资源绑定的存储位置范围无效，无法生成访问地址")
	}
	return nil
}

func (s *Service) userOSSSettingForResource(userID string, resource *model.Resource) (ossSettingValue, error) {
	settings, err := s.repo.UserOSSSettingsForUser(userID)
	if err != nil {
		return ossSettingValue{}, err
	}
	for index := range settings {
		value, valueErr := s.userOSSSettingValue(&settings[index])
		if valueErr != nil {
			return ossSettingValue{}, valueErr
		}
		if resourceStorageMatches(value, resource) {
			return value, nil
		}
	}
	return ossSettingValue{}, gorm.ErrRecordNotFound
}

func resourceStorageMatches(setting ossSettingValue, resource *model.Resource) bool {
	if resource == nil {
		return false
	}
	setting = normalizeOSSSetting(setting)
	return setting.Provider == strings.ToLower(strings.TrimSpace(resource.Provider)) &&
		setting.Endpoint == strings.TrimRight(strings.TrimSpace(resource.Endpoint), "/") &&
		setting.Bucket == strings.TrimSpace(resource.Bucket)
}

// storageSettingsMatch compares the current delivery source with the address
// stored on the bound location. Historical resource rows may not carry
// endpoint/bucket, so comparing against the resource itself would either miss
// a valid CDN update or apply a new bucket to an old location.
func storageSettingsMatch(current, bound ossSettingValue) bool {
	return storageLocationDigest(current) == storageLocationDigest(bound)
}

// resourceBindingMatches treats empty resource fields as unknown, so old rows
// without endpoint/bucket are not rejected solely because the bound location
// still knows the full address.
func resourceBindingMatches(setting ossSettingValue, resource *model.Resource) bool {
	if resource == nil {
		return false
	}
	setting = normalizeOSSSetting(setting)
	if provider := strings.ToLower(strings.TrimSpace(resource.Provider)); provider != "" && provider != setting.Provider {
		return false
	}
	if endpoint := strings.TrimRight(strings.TrimSpace(resource.Endpoint), "/"); endpoint != "" && endpoint != setting.Endpoint {
		return false
	}
	if bucket := strings.TrimSpace(resource.Bucket); bucket != "" && bucket != setting.Bucket {
		return false
	}
	return true
}

func ossSettingForProvider(setting ossSettingValue, provider string) (ossSettingValue, error) {
	setting = normalizeOSSSetting(setting)
	provider = strings.ToLower(strings.TrimSpace(provider))
	if provider == "" || provider == setting.Provider {
		return setting, nil
	}
	credentials, ok := setting.ArchivedCredentials[provider]
	if !ok || credentials.AccessKeyID == "" || credentials.AccessKeySecret == "" {
		return ossSettingValue{}, errors.New("历史对象存储访问密钥不可用")
	}
	setting.Provider = provider
	setting.AccessKeyID = credentials.AccessKeyID
	setting.AccessKeySecret = credentials.AccessKeySecret
	return setting, nil
}

func validateActiveOSSSetting(setting ossSettingValue, disabledMessage string, incompleteMessage string) (ossSettingValue, error) {
	setting = normalizeOSSSetting(setting)
	if !setting.Enabled {
		return ossSettingValue{}, BadAuthRequest(disabledMessage)
	}
	if !supportedOSSProvider(setting.Provider) {
		return ossSettingValue{}, BadAuthRequest(unsupportedOSSProviderMessage)
	}
	if setting.Bucket == "" || setting.Endpoint == "" || setting.AccessKeyID == "" || setting.AccessKeySecret == "" {
		return ossSettingValue{}, BadAuthRequest(incompleteMessage)
	}
	return setting, nil
}
