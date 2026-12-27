package storage

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestS3DirectUploadSignsOneObjectAndVerifiesBeforeCopy(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var calls []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if strings.HasSuffix(r.URL.Path, "/missing") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		switch r.Method {
		case http.MethodHead:
			w.Header().Set("ETag", `"original-etag"`)
			w.Header().Set("Content-Length", "7")
		case http.MethodGet:
			if r.Header.Get("Range") != "bytes=0-4095" || r.Header.Get("If-Match") != `"original-etag"` {
				t.Error("inspection must pin the ranged read to its HEAD object")
			}
			w.Header().Set("ETag", `"original-etag"`)
			w.WriteHeader(http.StatusPartialContent)
			_, _ = io.WriteString(w, "payload")
		case http.MethodPut:
			source, _ := url.PathUnescape(r.Header.Get("X-Amz-Copy-Source"))
			if source != "bucket/stage/file.bin" || r.Header.Get("X-Amz-Copy-Source-If-Match") != `"original-etag"` {
				t.Error("copy must require the inspected source checksum")
			}
			if r.Header.Get("X-Amz-Metadata-Directive") != "REPLACE" || r.Header.Get("Content-Type") != "text/plain" {
				t.Error("copy must publish the verified content type")
			}
			w.Header().Set("Content-Type", "application/xml")
			_, _ = io.WriteString(w, `<CopyObjectResult><ETag>"copied-etag"</ETag></CopyObjectResult>`)
		}
	}))
	defer server.Close()
	setting := Settings{Provider: s3Provider, Region: "cn-nb2", Endpoint: server.URL, Bucket: "bucket", AccessKeyID: "access-id", AccessKeySecret: "secret-value"}
	value, headers, err := SignedS3UploadURL(setting, "stage/file.bin", "application/octet-stream", 7, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Path != "/bucket/stage/file.bin" || parsed.Query().Get("X-Amz-Signature") == "" {
		t.Fatal("upload URL is not signed for the requested object")
	}
	if headers["Content-Type"] != "application/octet-stream" || strings.Contains(value, "secret-value") || len(calls) != 0 {
		t.Fatal("signing changed transport or leaked credentials")
	}
	other := setting
	other.Provider = volcengineTOSProvider
	if _, _, err := SignedS3UploadURL(other, "stage/file.bin", "text/plain", 7, time.Now().Add(time.Minute)); err == nil {
		t.Fatal("TOS was enabled without requesting that provider")
	}
	object, err := InspectS3Upload(context.Background(), setting, "stage/file.bin", 4096)
	if err != nil || object.Size != 7 || string(object.Prefix) != "payload" {
		t.Fatalf("inspection=%+v err=%v", object, err)
	}
	etag, err := CommitS3Upload(context.Background(), setting, "stage/file.bin", "final/file.bin", object.ETag, "text/plain")
	if err != nil || etag != "copied-etag" {
		t.Fatalf("copy=%s err=%v", etag, err)
	}
	if _, err := InspectS3Upload(context.Background(), setting, "missing", 4096); !errors.Is(err, ErrS3UploadMissing) {
		t.Fatalf("missing object: %v", err)
	}
	if strings.Join(calls, ",") != "HEAD /bucket/stage/file.bin,GET /bucket/stage/file.bin,PUT /bucket/final/file.bin,HEAD /bucket/missing" {
		t.Fatalf("calls=%v", calls)
	}
}

// 展示地址的签名时间由调用方对齐；同一时间窗内重复签发必须得到逐字节相同的 URL，
// 否则浏览器 HTTP 缓存（以完整 URL 为键）在每次刷新画布时都会失效并重新下载对象。
func TestDisplayURLIsDeterministicForAlignedSigningTime(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	signedAt := time.Now().UTC().Truncate(time.Hour)
	expiresAt := signedAt.Add(24 * time.Hour)
	cases := map[string]Settings{
		"s3":      {Provider: s3Provider, Region: "cn-nb1", Endpoint: server.URL, Bucket: "bucket", AccessKeyID: "access-id", AccessKeySecret: "secret-value"},
		"qiniu":   {Provider: qiniuKodoProvider, Endpoint: "https://up-z0.qiniup.com", Bucket: "bucket", AccessKeyID: "access-id", AccessKeySecret: "secret-value"},
		"tencent": {Provider: tencentCOSProvider, Endpoint: "https://cos.ap-guangzhou.myqcloud.com", Bucket: "bucket-1250000000", AccessKeyID: "access-id", AccessKeySecret: "secret-value"},
		"aliyun":  {Provider: aliyunOSSProvider, Endpoint: "https://oss-cn-test.aliyuncs.com", Bucket: "bucket", AccessKeyID: "access-id", AccessKeySecret: "secret-value"},
	}
	for name, setting := range cases {
		t.Run(name, func(t *testing.T) {
			first, err := SignedOriginObjectDisplayURL(setting, "users/u-1/image/a b.png", signedAt, expiresAt)
			if err != nil {
				t.Fatal(err)
			}
			time.Sleep(1100 * time.Millisecond) // 跨过秒级时间戳，证明结果不依赖 time.Now。
			second, err := SignedOriginObjectDisplayURL(setting, "users/u-1/image/a b.png", signedAt, expiresAt)
			if err != nil {
				t.Fatal(err)
			}
			if first != second {
				t.Fatalf("display URL is not stable:\n%s\n%s", first, second)
			}
			query := mustParseQuery(t, first)
			if got := query.Get("response-cache-control"); got != "private, max-age=86400, immutable" {
				t.Fatalf("response-cache-control = %q in %s", got, first)
			}
			if strings.Contains(first, "secret-value") {
				t.Fatal("signed URL leaked secret key")
			}
			switch name {
			case "s3", "qiniu":
				if query.Get("X-Amz-Date") != signedAt.Format("20060102T150405Z") || query.Get("X-Amz-Expires") != "86400" {
					t.Fatalf("SigV4 window = %s/%s", query.Get("X-Amz-Date"), query.Get("X-Amz-Expires"))
				}
			case "tencent":
				window := strings.Join([]string{itoa(signedAt.Unix()), itoa(expiresAt.Unix())}, ";")
				if query.Get("q-sign-time") != window || query.Get("q-key-time") != window {
					t.Fatalf("COS window = %s", first)
				}
			}
		})
	}
}

func TestOneShotURLsKeepCurrentTimeSigningWithoutCacheOverride(t *testing.T) {
	setting := Settings{Provider: qiniuKodoProvider, Endpoint: "https://up-z0.qiniup.com", Bucket: "bucket", AccessKeyID: "access-id", AccessKeySecret: "secret-value"}
	value, err := SignedOriginObjectDownloadURL(setting, "users/u-1/video/clip.mp4", time.Now().Add(time.Hour), "镜头.mp4")
	if err != nil {
		t.Fatal(err)
	}
	query := mustParseQuery(t, value)
	if query.Get("response-cache-control") != "" || !strings.HasPrefix(query.Get("response-content-disposition"), "attachment") {
		t.Fatalf("download URL = %s", value)
	}
	signedAt, err := time.Parse("20060102T150405Z", query.Get("X-Amz-Date"))
	if err != nil || time.Since(signedAt) > time.Minute {
		t.Fatalf("download URL must be signed at the current time, got %q", query.Get("X-Amz-Date"))
	}
}

func TestPublicCDNObjectDownloadURLForcesAttachmentOnlyOnDownloadURL(t *testing.T) {
	setting := Settings{CDNBaseURL: "https://media.example.com"}
	value, err := PublicCDNObjectDownloadURL(setting, "users/u-1/image/test image.png", "下载图片.png")
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(value)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Host != "media.example.com" || parsed.Path != "/users/u-1/image/test image.png" || !strings.HasPrefix(parsed.Query().Get("response-content-disposition"), "attachment") {
		t.Fatalf("download URL = %q", value)
	}
	inline, err := OssCDNObjectURL(setting.CDNBaseURL, "users/u-1/image/test image.png")
	if err != nil {
		t.Fatal(err)
	}
	if parsedInline, err := url.Parse(inline); err != nil || parsedInline.RawQuery != "" {
		t.Fatalf("inline CDN URL = %q, %v", inline, err)
	}
}

func TestCDNObjectKeyAddsBucketOnlyWhenEnabled(t *testing.T) {
	setting := Settings{Bucket: "wanshi-studio", Delivery: DeliverySettings{CDNIncludeBucket: true}}
	key, err := CDNObjectKey(setting, "/users/u-1/image/a.png")
	if err != nil {
		t.Fatal(err)
	}
	if key != "wanshi-studio/users/u-1/image/a.png" {
		t.Fatalf("CDN key = %q", key)
	}

	setting.Delivery.CDNIncludeBucket = false
	key, err = CDNObjectKey(setting, "/users/u-1/image/a.png")
	if err != nil {
		t.Fatal(err)
	}
	if key != "users/u-1/image/a.png" {
		t.Fatalf("CDN key without bucket = %q", key)
	}

	setting.Delivery.CDNIncludeBucket = true
	setting.Bucket = ""
	if _, err := CDNObjectKey(setting, "users/u-1/image/a.png"); err == nil {
		t.Fatal("expected empty bucket to fail")
	}
}

func mustParseQuery(t *testing.T, raw string) url.Values {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return parsed.Query()
}

func itoa(value int64) string {
	return strconv.FormatInt(value, 10)
}
