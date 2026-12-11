import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const source = (path: string) => readFileSync(resolve(root, path), "utf8");

test("frontend builds and image startup do not install or fetch external inspiration catalogs", () => {
    const dockerfile = source("Dockerfile");
    const vite = source("web/vite.config.ts");
    const entrypoint = source("docker/canvas-web-entrypoint.sh");

    expect(dockerfile).not.toMatch(/inspiration-installer|inspiration-content|canvas-inspiration|CANVAS_PACKAGED_INSPIRATIONS/);
    expect(vite).not.toContain("inspirationContent");
    expect(entrypoint).not.toMatch(/inspiration-content|canvas-inspiration-store|install-inspirations|rollback-inspirations/);
    for (const path of ["web/bootstrap/inspiration-content-v1.zip", "web/inspiration-content.lock.json", "web/scripts/import-inspirations.mjs", "docker/canvas-inspiration-update.sh"]) {
        expect(existsSync(resolve(root, path)), path).toBe(false);
    }

    expect(dockerfile).toContain("COPY --from=web-build /app/web/dist /opt/canvas-release");
    expect(entrypoint).toContain('mv -f "$stage/index.html" "$html_dir/index.html"');
    expect(entrypoint).toContain(".canvas-assets-previous");
    expect(entrypoint).toContain('find "$html_dir/assets" -type f');
    expect(entrypoint).not.toContain(".canvas-inspirations");
});

test("user inspiration details and read-only canvases remain SPA deep links", () => {
    const nginx = source("nginx.conf");
    for (const path of ["/inspirations", "/inspirations/"]) {
        const block = nginx.slice(nginx.indexOf(`location = ${path} {`)).split("}", 1)[0];
        expect(block).toContain("try_files /index.html =404;");
    }
    const route = nginx.match(/location ~ (\^\/inspirations\/\S+)\s*\{([^}]+)\}/);
    expect(route).not.toBeNull();
    expect(route![2]).toContain("try_files /index.html =404;");
    const pattern = new RegExp(route![1]);
    for (const path of ["/inspirations/user:abc", "/inspirations/user%3Aabc/canvas?revision=2", "/inspirations/user:abc/canvas/"]) {
        expect(pattern.test(decodeURIComponent(path.split("?", 1)[0])), path).toBe(true);
    }
    for (const path of ["/inspirations/manifest.json", "/inspirations/credits.txt", "/inspirations/user:abc/unknown"]) {
        expect(pattern.test(path), path).toBe(false);
    }
});

test("old media references stay readable while external catalog endpoints are retired", () => {
    const nginx = source("nginx.conf");
    const media = nginx.match(/location ~\* (\^\/\(\?:inspirations\|inspiration-thumbs\)\/\S+)\s*\{([^}]+)\}/);
    expect(media).not.toBeNull();
    expect(media![2]).toContain("try_files $uri /.canvas-inspirations/current$uri =404;");
    const pattern = new RegExp(media![1], "i");
    for (const path of ["/inspirations/manual.png", "/inspiration-thumbs/seedance/kept.webp", "/inspirations/legacy/clip.mp4"]) {
        expect(pattern.test(path), path).toBe(true);
    }
    for (const path of ["/inspirations/seedance.json", "/inspirations/credits.txt", "/inspiration-thumbs/index.html"]) {
        expect(pattern.test(path), path).toBe(false);
    }
    for (const path of ["/inspirations/", "/inspiration-thumbs/"]) {
        const block = nginx.slice(nginx.indexOf(`location ${path} {`)).split("}", 1)[0];
        expect(block).toContain("return 404;");
    }
});
