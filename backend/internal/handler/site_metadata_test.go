package handler

import (
	"strings"
	"testing"
)

func TestBuildSitemap(t *testing.T) {
	body, err := buildSitemap("https://canvas.example")
	if err != nil {
		t.Fatal(err)
	}
	text := string(body)
	if !strings.HasPrefix(text, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>") {
		t.Fatalf("sitemap missing XML header: %q", text)
	}
	if strings.Count(text, "<loc>") != 1 {
		t.Fatalf("only the canonical home belongs in the sitemap: %s", text)
	}
	for _, want := range []string{"<loc>https://canvas.example/</loc>", "sitemaps.org/schemas/sitemap/0.9"} {
		if !strings.Contains(text, want) {
			t.Fatalf("sitemap missing %q: %s", want, text)
		}
	}
}

func TestBuildRobots(t *testing.T) {
	text := buildRobots("https://canvas.example")
	if strings.Contains(text, "Disallow: /assets") {
		t.Fatal("Vite bundles must be crawlable")
	}
	for _, want := range []string{"Allow: /", "Allow: /assets/", "Allow: /api/public/appearance$", "Allow: /api/auth/session$", "Allow: /api/inspirations?", "Disallow: /api/", "Disallow: /admin", "Sitemap: https://canvas.example/sitemap.xml"} {
		if !strings.Contains(text, "\n"+want+"\n") {
			t.Fatalf("robots missing %q: %s", want, text)
		}
	}
}
