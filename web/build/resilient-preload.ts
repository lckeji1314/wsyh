import type { Plugin } from "vite";

export function resilientPreload(): Plugin {
    return {
        name: "canvas-resilient-preload",
        apply: "build",
        enforce: "post",
        transform(code, id) {
            if (id !== "\0vite/preload-helper.js") return;
            const entry = "function preload(baseModule, deps, importerUrl) {";
            const seenCheck = /if\s*\(\s*([A-Za-z_$][\w$]*)\s+in\s+([A-Za-z_$][\w$]*)\s*\)\s*return\s*;?/;
            const cssLoad = /if\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*return\s+new Promise\(\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*=>\s*\{[\s\S]*?\}\);/;
            const cssError = /([A-Za-z_$][\w$]*)\.addEventListener\(\s*["']error["']\s*,\s*\(\)\s*=>\s*([A-Za-z_$][\w$]*)\(\s*(?:\/\*[\s\S]*?\*\/\s*)?(?:new\s+)?Error\(\s*`Unable to preload CSS for \$\{([A-Za-z_$][\w$]*)\}`\s*\)\s*\)\s*\)/;
            const seenMatch = code.match(seenCheck);
            const cssLoadMatch = code.match(cssLoad);
            const cssErrorMatch = code.match(cssError);
            const moduleLoad = "return baseModule().catch(handlePreloadError);";
            if (!code.includes(entry) || !seenMatch || !cssLoadMatch || !cssErrorMatch || !code.includes(moduleLoad)) {
                throw new Error("Vite preload helper changed; update the resource preload adapter");
            }
            const [, dependency, seen] = seenMatch;
            const [, isCss] = cssLoadMatch;
            const [, link] = cssErrorMatch;
            return {
                code:
                    'import { getModuleLoadPriority, importWithResourceRecovery, loadStylesheetWithRecovery } from "@/lib/module-preload";\n' +
                    code
                        .replace(entry, entry + "\nconst priority = getModuleLoadPriority();\n" + "const resourceUrls = (deps || []).map(dep => new URL(assetsURL(dep, importerUrl), importerUrl || import.meta.url).href);\n")
                        // When two imports need the same CSS, both wait for it. A failed link can be recreated on retry.
                        .replace(seenCheck, `if (${dependency} in ${seen}) return ${seen}[${dependency}] === true ? undefined : ${seen}[${dependency}];`)
                        .replace(cssLoad, `if (${isCss}) return ${seen}[${dependency}] = loadStylesheetWithRecovery(${link}, ${dependency}, priority, () => { delete ${seen}[${dependency}]; });`)
                        .replace(moduleLoad, "return importWithResourceRecovery(baseModule, resourceUrls, priority).catch(handlePreloadError);"),
                map: null,
            };
        },
    };
}
