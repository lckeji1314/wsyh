package handler

import (
	"bytes"
	"fmt"
	"html"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

// 站点元数据由后端渲染：搜索引擎抓取首页时不执行前端 JS，静态构建产物里的
// 标题、描述、OG 和图标只能是构建时的内置值，后台「站点及外观」的配置不会生效。
// 首页 SSI 片段和其它页面的标记块共用一份渲染逻辑。
const (
	siteMetadataStart = "<!--site-metadata:start-->"
	siteMetadataEnd   = "<!--site-metadata:end-->"

	defaultSiteBrandName = "万世映画"
	defaultSiteIcon      = "/logo.webp"
)

// indexTemplate 缓存构建产物 index.html，并依据 mtime/size 变化重载：
// 前端重新发布后无需重启后端即可拿到新的静态资源引用。
type indexTemplate struct {
	path string

	mu       sync.RWMutex
	body     []byte
	modified time.Time
	size     int64
}

func (t *indexTemplate) load() ([]byte, error) {
	info, err := os.Stat(t.path)
	if err != nil {
		return nil, err
	}
	t.mu.RLock()
	if t.body != nil && info.ModTime().Equal(t.modified) && info.Size() == t.size {
		body := t.body
		t.mu.RUnlock()
		return body, nil
	}
	t.mu.RUnlock()

	body, err := os.ReadFile(t.path)
	if err != nil {
		return nil, err
	}
	t.mu.Lock()
	t.body, t.modified, t.size = body, info.ModTime(), info.Size()
	t.mu.Unlock()
	return body, nil
}

// RegisterSiteIndexRoutes 提供 SPA 深链入口和站点图标。Nginx 的 / 和 /create 单独使用 SSI。
func RegisterSiteIndexRoutes(r *gin.Engine, svc *service.Service) {
	path := strings.TrimSpace(os.Getenv("CANVAS_WEB_INDEX_PATH"))
	if path == "" {
		path = "/srv/web/index.html"
	}
	template := &indexTemplate{path: path}
	serve := func(c *gin.Context) { serveSiteIndex(c, svc, template) }
	methods := []string{http.MethodGet, http.MethodHead}
	r.Match(methods, "/", serve)
	r.Match(methods, "/index.html", serve)
	r.Match(methods, "/brand-icon", func(c *gin.Context) { serveBrandIcon(c, svc) })
}

func serveSiteIndex(c *gin.Context, svc *service.Service, template *indexTemplate) {
	body, err := template.load()
	if err != nil {
		// 后端看不到前端产物时交给新的逻辑：nginx 对 5xx 回落到静态 index.html。
		c.String(http.StatusServiceUnavailable, "站点页面暂不可用")
		return
	}
	appearance, appearanceErr := svc.Appearance()
	if appearanceErr != nil {
		log.Printf("site index appearance lookup failed: %v", appearanceErr)
		appearance = nil
	}
	block := renderSiteMetadata(requestOrigin(c), siteCanonicalPath(c), appearance)
	c.Header("Cache-Control", "no-cache, must-revalidate")
	c.Data(http.StatusOK, "text/html; charset=utf-8", replaceSiteMetadata(body, block))
}

// siteCanonicalPath 取浏览器实际请求的路径：SPA 深链经 try_files 回落到
// index.html 后仍按原路径给出 canonical，避免所有页面都声明成首页。
func siteCanonicalPath(c *gin.Context) string {
	path := strings.TrimSpace(c.GetHeader("X-Canvas-Original-Uri"))
	if path == "" {
		path = c.Request.URL.RequestURI()
	}
	if index := strings.IndexAny(path, "?#"); index >= 0 {
		path = path[:index]
	}
	if path == "" || path == "/create" || path == "/index.html" || !strings.HasPrefix(path, "/") {
		return "/"
	}
	if len(path) > 512 {
		return "/"
	}
	return path
}

func replaceSiteMetadata(body []byte, block string) []byte {
	start := bytes.Index(body, []byte(siteMetadataStart))
	end := bytes.Index(body, []byte(siteMetadataEnd))
	if start < 0 || end < 0 || end < start {
		log.Printf("site index metadata markers missing; serving built-in markup")
		return body
	}
	var out bytes.Buffer
	out.Write(body[:start+len(siteMetadataStart)])
	out.WriteString("\n")
	out.WriteString(block)
	out.WriteString("\n        ")
	out.Write(body[end:])
	return out.Bytes()
}

type siteMetadata struct {
	title        string
	description  string
	keywords     string
	siteName     string
	themeColor   string
	iconRevision string
}

func renderSiteMetadata(origin string, path string, appearance *service.PublicAppearanceSetting) string {
	var meta siteMetadata
	if appearance != nil {
		meta.title = strings.TrimSpace(appearance.SEOTitle)
		meta.description = strings.TrimSpace(appearance.SEODescription)
		meta.keywords = strings.TrimSpace(appearance.SEOKeywords)
		meta.siteName = strings.TrimSpace(appearance.BrandName)
		meta.themeColor = strings.TrimSpace(appearance.ActiveSkin.Tokens.Light.Canvas)
		if appearance.LogoConfigured {
			meta.iconRevision = strings.TrimSpace(appearance.Revision)
		}
	}
	return meta.render(origin, path)
}

func (meta siteMetadata) render(origin, path string) string {
	if meta.siteName == "" {
		meta.siteName = defaultSiteBrandName
	}
	if meta.title == "" {
		meta.title = meta.siteName
	}
	if meta.description == "" {
		meta.description = meta.siteName + "，面向 AI 影视与短剧创作的工作台。"
	}
	icon, imageURL := defaultSiteIcon, ""
	if meta.iconRevision != "" {
		// 独立公开路径让爬虫可以读取图标，无需放开 /api/ 下的素材。
		icon = "/brand-icon?v=" + meta.iconRevision
		imageURL = joinSiteOrigin(origin, icon)
	}

	var builder strings.Builder
	line := func(format string, args ...any) {
		builder.WriteString("        ")
		builder.WriteString(fmt.Sprintf(format, args...))
		builder.WriteString("\n")
	}
	line(`<meta name="description" content="%s" />`, html.EscapeString(meta.description))
	line(`<meta name="robots" content="index,follow" />`)
	if isSiteColor(meta.themeColor) {
		line(`<meta name="theme-color" content="%s" />`, meta.themeColor)
	}
	line(`<meta property="og:type" content="website" />`)
	line(`<meta property="og:title" content="%s" />`, html.EscapeString(meta.title))
	line(`<meta property="og:description" content="%s" />`, html.EscapeString(meta.description))
	line(`<meta property="og:site_name" content="%s" data-public-home />`, html.EscapeString(meta.siteName))
	if imageURL != "" {
		line(`<meta property="og:image" content="%s" />`, html.EscapeString(imageURL))
		line(`<meta name="twitter:image" content="%s" />`, html.EscapeString(imageURL))
	}
	line(`<meta name="twitter:card" content="%s" />`, twitterCard(imageURL))
	line(`<meta name="twitter:title" content="%s" />`, html.EscapeString(meta.title))
	line(`<meta name="twitter:description" content="%s" />`, html.EscapeString(meta.description))
	if meta.keywords != "" {
		line(`<meta name="keywords" content="%s" />`, html.EscapeString(meta.keywords))
	}
	line(`<link rel="canonical" href="%s" />`, html.EscapeString(joinSiteOrigin(origin, path)))
	line(`<link rel="sitemap" type="application/xml" href="/sitemap.xml" />`)
	line(`<link rel="icon" href="%s" />`, html.EscapeString(icon))
	line(`<link rel="apple-touch-icon" href="%s" />`, html.EscapeString(icon))
	line(`<title>%s</title>`, html.EscapeString(meta.title))
	return strings.TrimSuffix(builder.String(), "\n")
}

func twitterCard(imageURL string) string {
	if imageURL == "" {
		return "summary"
	}
	return "summary_large_image"
}

func joinSiteOrigin(origin string, path string) string {
	if origin == "" {
		return path
	}
	return origin + path
}

// isSiteColor 只放行 #rgb/#rrggbb(#aa) 形式，外观配置已校验，这里再兜一层。
func isSiteColor(value string) bool {
	if len(value) < 4 || value[0] != '#' {
		return false
	}
	if len(value) != 4 && len(value) != 7 && len(value) != 9 {
		return false
	}
	for _, char := range value[1:] {
		if !((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F')) {
			return false
		}
	}
	return true
}

func serveBrandIcon(c *gin.Context, svc *service.Service) {
	data, mimeType, revision, err := svc.AppearanceLogo(service.AppearanceAssetLogo)
	if err != nil {
		// 只配置了深色 Logo 时使用深色展示副本。
		data, mimeType, revision, err = svc.AppearanceLogo(service.AppearanceAssetDarkLogo)
	}
	if err != nil {
		c.Header("Cache-Control", "no-store")
		c.Status(http.StatusNotFound)
		return
	}
	writeAppearanceLogo(c, "brand-icon", data, mimeType, revision)
}
