import type { HtmlTagDescriptor, Plugin } from "vite";

/** Group modules that load together, without traversing dynamic imports. */
export function startupChunks(): Plugin {
    let base: string;
    const entry = new Set<string>();
    const bootstrap = new Set<string>();
    const session = new Set<string>();
    const shell = new Set<string>();
    const standalone = new Set<string>();
    const outsideShell = new Set<string>();
    const editor = new Set<string>();
    const creation = new Set<string>();
    const editorHelpers = new Set<string>();
    return {
        name: "canvas-startup-chunks",
        apply: "build",
        configResolved(config) {
            base = config.base;
        },
        // Download only the static application graph. main.tsx still owns locale readiness,
        // stylesheet activation and recovery; no route or session module is executed here.
        transformIndexHtml(_html, { bundle, chunk }) {
            if (!bundle || !chunk) return;
            const application = chunk.dynamicImports.find((file) => bundle[file]?.type === "chunk" && bundle[file].name === "app-bootstrap");
            if (!application) return;
            const seen = new Set<string>();
            const tags: HtmlTagDescriptor[] = [];
            const visit = (file: string, preload: boolean) => {
                const part = bundle[file];
                if (part?.type !== "chunk" || seen.has(file)) return;
                seen.add(file);
                for (const dependency of part.imports) visit(dependency, preload);
                if (preload) tags.push({ tag: "link", injectTo: "head", attrs: { rel: "modulepreload", crossorigin: true, href: base + file, fetchpriority: "low" } });
                for (const css of part.viteMetadata?.importedCss ?? []) {
                    if (preload && !seen.has(css)) tags.push({ tag: "link", injectTo: "head", attrs: { rel: "preload", as: "style", crossorigin: true, href: base + css, fetchpriority: "low" } });
                    seen.add(css);
                }
            };
            visit(chunk.fileName, false);
            visit(application, true);
            return tags;
        },
        buildEnd(error) {
            if (error) return;
            const visit = (id: string, target: Set<string>) => {
                if (target.has(id)) return;
                target.add(id);
                for (const dependency of this.getModuleInfo(id)?.importedIds || []) visit(dependency, target);
            };
            for (const id of this.getModuleIds()) {
                if (id.includes("node_modules")) continue;
                const file = id.replaceAll("\\", "/").split("/src/")[1];
                if (!file) continue;
                if (file === "main.tsx") visit(id, entry);
                if (file === "application.tsx") visit(id, bootstrap);
                if (file === "lib/user-session.ts") visit(id, session);
                if (file === "layouts/user-layout.tsx") visit(id, shell);
                if (file === "pages/canvas/project.tsx") visit(id, editor);
                if (/^(?:pages\/(?:create|inspirations)\/index|components\/canvas\/canvas-cloud-agent-panel|components\/layout\/client-root-init)\.tsx$/.test(file)) visit(id, creation);
                // Keep the workspace shell out of public and standalone routes.
                if (/^pages\/(?:admin\/index|auth\/auth-scene|not-found\/index|ark-portrait-result|inspirations\/shared|projects\/studio\/studio-opening|canvas\/canvas-refresh-shell)\.tsx$/.test(file)) visit(id, standalone);
                if (/^pages\/(?:auth\/[^/]+|canvas\/shared)\.tsx$/.test(file)) visit(id, outsideShell);
            }
            // A helper that imports a page or another editor module can pull the entire editor
            // into the asset library or settings. Only merge leaves on top of the startup graph.
            for (const id of editor) {
                if (session.has(id) || shell.has(id) || creation.has(id) || !/[\\/]src[\\/](?:lib|services)[\\/].+\.ts$/.test(id)) continue;
                const info = this.getModuleInfo(id);
                if (info?.importedIds.every((dep) => entry.has(dep) || bootstrap.has(dep) || session.has(dep))) editorHelpers.add(id);
            }
        },
        outputOptions(options) {
            const splitting = typeof options.codeSplitting === "object" ? options.codeSplitting : {};
            const group = (name: string, priority: number, test: (id: string) => boolean) => ({ name, priority, test, minSize: 0, includeDependenciesRecursively: false });
            const appSource = (id: string) => !entry.has(id) && !bootstrap.has(id) && !standalone.has(id) && !id.includes("node_modules") && /[\\/]src[\\/].+\.(?:tsx?|css)$/.test(id);
            return {
                ...options,
                codeSplitting: {
                    ...splitting,
                    groups: [
                        ...(splitting.groups || []),
                        group("app-bootstrap", 5, (id) => bootstrap.has(id) && !entry.has(id)),
                        group("session-core", 4, (id) => session.has(id) && appSource(id) && !/[\\/]user-session\.ts$/.test(id)),
                        group("workspace-shell", 3, (id) => shell.has(id) && appSource(id) && !session.has(id) && !outsideShell.has(id) && !/[\\/]user-layout\.tsx$/.test(id)),
                        {
                            ...group("canvas-helpers", 2, (id) => editorHelpers.has(id) && appSource(id)),
                            minShareCount: 2,
                            maxModuleSize: 12 * 1024,
                            entriesAware: true,
                            entriesAwareMergeThreshold: 48 * 1024,
                        },
                    ],
                },
            };
        },
    };
}
