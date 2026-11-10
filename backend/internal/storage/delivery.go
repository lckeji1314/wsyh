package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// DeliverySettings is independent from origin credentials. Public CDN access must be an explicit choice.
type DeliverySettings struct {
	CDNAuthMode       string `json:"cdnAuthMode"`
	RequireCDN        bool   `json:"requireCDN"`
	AllowPrivateProxy bool   `json:"allowPrivateProxy"`
	CDNIncludeBucket  bool   `json:"cdnIncludeBucket"`
}

// CDNObjectKey resolves the path sent to the CDN origin. Bucket-bound CDN
// domains only need the object key, while path-style origins often need the
// bucket as the first path segment. PathStyle controls origin-side S3
// addressing only, so the CDN switch must stay independent.
func CDNObjectKey(setting Settings, objectKey string) (string, error) {
	key := strings.TrimLeft(objectKey, "/")
	if !setting.Delivery.CDNIncludeBucket {
		return key, nil
	}
	bucket := strings.TrimSpace(setting.Bucket)
	if bucket == "" || strings.ContainsAny(bucket, "/?# ") {
		return "", errors.New("CDN 追加 Bucket 已开启，但 Bucket 配置无效")
	}
	if key == "" {
		return "", errors.New("对象存储对象路径为空")
	}
	return bucket + "/" + key, nil
}

func CDNEnabled(setting Settings) bool {
	if setting.CDNBaseURL == "" {
		return false
	}
	return setting.Delivery.CDNAuthMode == "public" || setting.Delivery.CDNAuthMode == "qiniu"
}

func SignCDNURL(setting Settings, objectKey string, expires time.Time) (string, error) {
	key, err := CDNObjectKey(setting, objectKey)
	if err != nil {
		return "", err
	}
	switch setting.Delivery.CDNAuthMode {
	case "public":
		return OssCDNObjectURL(setting.CDNBaseURL, key)
	case "qiniu":
		if setting.Provider == qiniuKodoProvider {
			return SignedQiniuObjectURL(setting, key, expires)
		}
	}
	return "", errors.New("CDN 用户访问鉴权方式未配置或不支持")
}

func PublicOrigin(setting Settings) bool {
	if setting.Provider == qiniuKodoProvider {
		return true
	} // The SDK signs the public Kodo S3 origin, not its upload endpoint.
	if setting.Provider == volcengineTOSProvider && volcengineTOSInternalEndpoint(setting.Endpoint) {
		return false // ivolces.com 只在火山引擎内网可达，浏览器拿到的预签名地址打不开。
	}
	return PublicHTTPSStorageEndpoint(setting.Endpoint)
}

func DeliveryRevision(setting Settings) string {
	// Only a digest leaves the server; changes to credentials/configuration invalidate descriptors.
	data, _ := json.Marshal(setting)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:8])
}
