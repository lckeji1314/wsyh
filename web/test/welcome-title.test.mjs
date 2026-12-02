import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("welcome entry loads configured appearance", async () => {
    let calls = 0;
    const imports = [];
    let resolveLanguage;
    let entryLoaded;
    let entryFailed;
    const i18nReady = new Promise((resolve) => (resolveLanguage = resolve));
    const loaded = new Promise((resolve, reject) => {
        entryLoaded = resolve;
        entryFailed = reject;
    });
    const appearanceReady = new Promise(() => {});
    const main = source("../src/main.tsx")
        .replace(/^import .*;\r?\n/gm, "")
        .replace(/import\.meta\.env\.DEV/g, "false")
        .replace(/import\(/g, "loadModule(");
    vm.runInNewContext(main, {
        window: { location: { pathname: "/welcome" } },
        reportStartupLoadFailure: entryFailed,
        isIsolatedPrevisRepro: () => false,
        i18nReady,
        loadUILocale: () => assert.fail("welcome entry must not load component locales"),
        bootstrapAppearance: () => {
            calls++;
            return appearanceReady;
        },
        loadModule: async (name) => {
            imports.push(name);
            entryLoaded();
        },
    });
    assert.equal(calls, 1, "welcome entry must bootstrap appearance");
    assert.deepEqual(imports, [], "welcome entry must wait for its text locale");
    resolveLanguage();
    await loaded;
    assert.equal(calls, 1, "welcome entry must not bootstrap appearance twice");
    assert.deepEqual(imports, ["./welcome-application"]);
});

test("welcome effects preserve configured SEO title", () => {
    const page = source("../src/pages/welcome/index.tsx");
    // Run the actual mount effects with inert motion/scroll listeners.
    const effects = [...page.matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n    \}, \[([^\]]*)\]\);/g)].filter((match) => match[2] === "");
    assert.ok(effects.length > 0);
    for (const title of ["Custom SEO Title", "Custom Site Name"]) {
        const document = { title };
        for (const [, body] of effects) {
            vm.runInNewContext(`(() => {${body}\n})()`, {
                document,
                window: { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} },
                storyRef: { current: null },
                restorePickerFocus: { current: false },
                setReduced() {},
                setLook() {},
                getWelcomeLook() {},
            });
        }
        assert.equal(document.title, title, "welcome must preserve appearance metadata title");
    }
});
