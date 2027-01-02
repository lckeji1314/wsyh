/** Local-only, unminified build of the real frontend. The application and router are untouched.
 * Build with Bun using project dependencies. A native ESM import map reuses the installed Vite bundles.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const local = path.join(root, ".local/tmp/wsqa-browser");
const web = path.join(local, "web"),
    site = path.join(local, "site");
function rules(file) {
    if (!file.startsWith(local + path.sep)) throw Error("Output outside test directory");
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
        for (const name of ["AGENTS.md", "AGENTS.override.md"]) if (fs.existsSync(path.join(dir, name))) fs.readFileSync(path.join(dir, name), "utf8");
        if (dir === root) break;
    }
}
function save(dest, content) {
    const file = path.join(site, dest);
    rules(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}
const require = createRequire(path.join(root, "web/package.json"));
const deps = path.join(root, "web/node_modules/.vite/deps");
const meta = JSON.parse(fs.readFileSync(path.join(deps, "_metadata.json"), "utf8"));
const imports = {};
for (const [name, m] of Object.entries(meta.optimized)) {
    const url = "/qa-deps/" + m.file;
    if (!m.needsInterop) {
        imports[name] = url;
        continue;
    }
    const names = (name.startsWith("react") || name === "file-saver" || name === "papaparse" ? Object.keys(require(name)) : []).filter((k) => /^[a-zA-Z_$][\w$]*$/.test(k) && !["default", "__esModule"].includes(k));
    const shim = "import value from " + JSON.stringify(url) + ";export default value?.__esModule ? value.default : value;" + names.map((k) => "export const " + k + "=value." + k + ";").join("");
    imports[name] = "/qa-interops/" + m.file;
    save("qa-interops/" + m.file, shim);
}
const cssDeps = [
    "antd/dist/reset.css",
    "@excalidraw/excalidraw/index.css",
    "tldraw/tldraw.css",
    "streamdown/styles.css",
    "@vidstack/react/player/styles/base.css",
    "@vidstack/react/player/styles/default/theme.css",
    "@vidstack/react/player/styles/default/layouts/video.css",
];
const reset = [];
for (const [i, name] of cssDeps.entries()) {
    const p = name === "@excalidraw/excalidraw/index.css" ? path.join(root, "web/node_modules/@excalidraw/excalidraw/dist/prod/index.css") : require.resolve(name);
    const styleName = "wsqa-dep-" + i + ".css";
    save(styleName, fs.readFileSync(p));
    const alias = "wsqa-dep-" + i + ".js";
    save(alias, i === 0 ? "export {};" : 'const link=document.createElement("link");link.rel="stylesheet";link.href=' + JSON.stringify("/" + styleName) + ";document.head.append(link);");
    imports[name] = "/" + alias;
    if (i === 0) reset.push(styleName);
}
const globals = path.join(web, "src/styles/globals.css");
const compiler = await import("@tailwindcss/node");
const { Scanner } = await import("@tailwindcss/oxide");
console.log("compile original styles");
const built = await compiler.compile(fs.readFileSync(globals, "utf8"), { base: path.dirname(globals), onDependency() {} });
const scanner = new Scanner({ sources: [{ base: web, pattern: "src/**/*.{ts,tsx}", negated: false }, { base: web, pattern: "index.html", negated: false }, ...built.sources.filter((s) => s.pattern.includes("streamdown"))] });
const css = built.build(scanner.scan());
console.log("style bytes", css.length);
const resolvePath = (s) => s.replaceAll("\\", "/");
const appVersion = JSON.stringify(fs.readFileSync(path.join(root, "VERSION"), "utf8").trim());
const entry = path.join(web, "src/main.tsx");
const plugin = {
    name: "local-browser-imports",
    setup(build) {
        build.onResolve({ filter: /\?(no-inline|url)$/ }, ({ path: p }) => {
            if (p.includes("?worker")) return;
            const clean = p.split("?")[0];
            const asset = clean.startsWith("@/") ? path.resolve(web, "src", clean.slice(2)) : require.resolve(clean).replace("dist" + path.sep + "umd", "dist" + path.sep + "esm");
            return { path: asset, namespace: "qa-file-url" };
        });
        build.onLoad({ filter: /.*/, namespace: "qa-file-url" }, ({ path: p }) => {
            save(path.basename(p), fs.readFileSync(p));
            return { contents: "export default " + JSON.stringify("/" + path.basename(p)), loader: "js" };
        });
        build.onResolve({ filter: /^@\/.+/ }, async ({ path: p }) => {
            const base = path.resolve(web, "src", p.slice(2));
            for (const suffix of [".ts", ".tsx", ".js", ".jsx", ".json", "", "/index.ts", "/index.tsx", "/index.js"]) {
                const file = base + suffix;
                if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return { path: file };
            }
        });
        build.onResolve({ filter: /^@ffmpeg\/ffmpeg\/worker\?worker&url$/ }, () => ({ path: require.resolve("@ffmpeg/ffmpeg/worker"), namespace: "worker-url" }));
        build.onLoad({ filter: /.*/, namespace: "worker-url" }, ({ path: p }) => {
            save("worker.js", fs.readFileSync(p));
            return { contents: 'export default "/worker.js"', loader: "js" };
        });
        build.onResolve({ filter: /\.md\?raw$/ }, (a) => ({ path: path.resolve(a.resolveDir, a.path.split("?")[0]), namespace: "markdown" }));
        build.onLoad({ filter: /.*/, namespace: "markdown" }, ({ path: p }) => ({ contents: "export default " + JSON.stringify(fs.readFileSync(p, "utf8")), loader: "js" }));
        build.onLoad({ filter: /[\\/]styles[\\/]globals\.css$/ }, () => ({ contents: css, loader: "css" }));
        build.onLoad({ filter: /[\\/]components[\\/]model-logo\.tsx$/ }, (arg) => {
            const original = fs.readFileSync(arg.path, "utf8");
            const source = original.replace(/import\.meta\.glob\("([^"]+)", \{ import: "default" \}\)/g, (_, pattern) => {
                const list = [...new Bun.Glob(pattern).scanSync({ cwd: path.dirname(arg.path) })].map(resolvePath);
                return "({" + list.map((name) => JSON.stringify(name) + ":()=>import(" + JSON.stringify(name) + ").then(m=>m.default)").join(",") + "})";
            });
            return { contents: source, loader: "tsx" };
        });
    },
};
const result = await Bun.build({
    entrypoints: [entry],
    root: web,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: false,
    sourcemap: "none",
    tsconfig: path.join(web, "tsconfig.json"),
    external: Object.keys(imports),
    define: {
        "process.env.NODE_ENV": '"production"',
        "import.meta.env": JSON.stringify({ DEV: false, PROD: true, BASE_URL: "/", VITE_APP_VERSION: JSON.parse(appVersion), VITE_CANVAS_BACKEND_URL: "/api" }),
        __APP_VERSION__: appVersion,
        __APP_CHANGELOG__: JSON.stringify(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8")),
    },
    plugins: [plugin],
    naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]", asset: "[name]-[hash].[ext]" },
});
if (!result.success) throw new Error(result.logs.map((x) => x.message).join("\n"));
const styles = [...reset];
for (const file of result.outputs) {
    const name = path.basename(file.path);
    if (name.endsWith(".css")) styles.push(name);
    save(name, Buffer.from(await file.arrayBuffer()));
}
const original = fs.readFileSync(path.join(web, "index.html"), "utf8");
if (!original.includes('src="/src/main.tsx"')) throw Error("Missing normal entry");
save(
    "index.html",
    original.replace("</head>", '<script type="importmap">' + JSON.stringify({ imports }) + "</script>" + styles.map((f) => '<link rel="stylesheet" href="/' + f + '">').join("") + "</head>").replace('src="/src/main.tsx"', 'src="/main.js"'),
);
console.log("WSYH browser ready", result.outputs.length, styles.length);
