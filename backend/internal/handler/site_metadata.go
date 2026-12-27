package handler

import (
	"bytes"
	"encoding/xml"
	"html/template"
	"net/http"
	"net/url"
	"strings"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

type sitemapDocument struct {
	XMLName xml.Name     `xml:"urlset"`
	XMLNS   string       `xml:"xmlns,attr"`
	URLs    []sitemapURL `xml:"url"`
}

type sitemapURL struct {
	Loc string `xml:"loc"`
}

// 公开灵感摘要独立于页面元数据，展示内容由模板按上下文转义。
var homeSummary = template.Must(template.New("summary").Parse(`
<main id="public-home">
    <h1>{{.Brand}}</h1>
    <p>{{.Description}}</p>
    <section>
        <h2>创作功能</h2>
        <p>在自由画布上串联灵感，将剧本逐集拆分成分镜，编排镜头并创作图片和视频。</p>
    </section>
    {{with .Cards}}<section>
        <h2>灵感大厅</h2>
        <ul>{{range .}}<li>
            {{if .Cover}}<img loading="lazy" src="{{.Cover}}" alt="{{.Title}}" width="120">{{end}}
            <strong>{{.Title}}</strong>{{with .Category}} · {{.}}{{end}}
        </li>{{end}}</ul>
    </section>{{end}}
</main>`))

// RegisterSiteMetadataRoutes exposes crawler metadata outside the JSON API envelope.
func RegisterSiteMetadataRoutes(r *gin.Engine, svc *service.Service) {
	for _, part := range []string{"head", "summary"} {
		r.GET("/_home/"+part, func(c *gin.Context) {
			c.Header("Cache-Control", "no-store")
			c.Header("X-Robots-Tag", "noindex")
			home, err := svc.PublicHome(c.Request.Context())
			if err != nil {
				c.Status(http.StatusNoContent)
				return
			}
			if part == "head" {
				meta := siteMetadata{
					siteName: home.Brand, title: home.Title,
					description: home.Description, keywords: home.Keywords,
					themeColor: home.ThemeColor, iconRevision: home.IconRevision,
				}
				// / 和 /create 共享首页规范地址，域名按请求生成，不写入公共缓存。
				c.Data(http.StatusOK, "text/html; charset=utf-8", []byte(meta.render(requestOrigin(c), "/")))
				return
			}
			var body bytes.Buffer
			if err := homeSummary.Execute(&body, home); err != nil {
				c.Status(http.StatusNoContent)
				return
			}
			c.Data(http.StatusOK, "text/html; charset=utf-8", body.Bytes())
		})
	}
	r.GET("/robots.txt", func(c *gin.Context) {
		origin := requestOrigin(c)
		c.Data(http.StatusOK, "text/plain; charset=utf-8", []byte(buildRobots(origin)))
	})
	r.GET("/sitemap.xml", func(c *gin.Context) {
		body, err := buildSitemap(requestOrigin(c))
		if err != nil {
			failInternal(c, http.StatusInternalServerError, err)
			return
		}
		c.Header("Cache-Control", "public, max-age=600")
		c.Data(http.StatusOK, "application/xml; charset=utf-8", body)
	})
}

func requestOrigin(c *gin.Context) string {
	scheme := strings.TrimSpace(strings.Split(c.GetHeader("X-Forwarded-Proto"), ",")[0])
	if scheme != "http" && scheme != "https" {
		if c.Request.TLS != nil {
			scheme = "https"
		} else {
			scheme = "http"
		}
	}
	host := strings.TrimSpace(c.Request.Host)
	host = strings.ReplaceAll(strings.ReplaceAll(host, "\r", ""), "\n", "")
	if host == "" {
		return ""
	}
	return (&url.URL{Scheme: scheme, Host: host}).String()
}

func buildRobots(origin string) string {
	var builder strings.Builder
	builder.WriteString("User-agent: *\nAllow: /\n")
	// /assets/ 是 Vite 入口与分包。仅允许首页游客初始化和公开列表的只读请求。
	builder.WriteString("Allow: /assets/\nAllow: /api/public/appearance$\nAllow: /api/auth/session$\nAllow: /api/inspirations?\n")
	for _, path := range []string{"/api/", "/admin", "/canvas", "/projects", "/teams", "/tasks", "/settings", "/plugins", "/skills", "/wallet", "/referral"} {
		builder.WriteString("Disallow: ")
		builder.WriteString(path)
		builder.WriteByte('\n')
	}
	if origin != "" {
		builder.WriteString("Sitemap: ")
		builder.WriteString(origin)
		builder.WriteString("/sitemap.xml\n")
	}
	return builder.String()
}

func buildSitemap(origin string) ([]byte, error) {
	document := sitemapDocument{XMLNS: "http://www.sitemaps.org/schemas/sitemap/0.9", URLs: []sitemapURL{{Loc: origin + "/"}}}
	body, err := xml.MarshalIndent(document, "", "  ")
	if err != nil {
		return nil, err
	}
	return append([]byte(xml.Header), body...), nil
}
