import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { reportStartupLoadFailure } from "@/lib/chunk-recovery";
import { bootstrapAppearance } from "@/services/appearance-bootstrap";
import { isIsolatedPrevisRepro } from "@/lib/dev-repro";
import { currentLocale, i18nReady } from "@/i18n";
import { loadUILocale } from "@/i18n/ui-locale";

// The public film entry checks its availability independently of workspace bootstrap.
if (/^\/welcome\/?$/.test(window.location.pathname)) {
    void bootstrapAppearance().catch(() => undefined);
    void i18nReady.then(() => import("./welcome-application")).catch(reportStartupLoadFailure);
} else {
    // The backend-free DEV lab must not make requests before AppProviders isolates it.
    const appearanceReady = isIsolatedPrevisRepro(import.meta.env.DEV, window.location.pathname) ? Promise.resolve() : bootstrapAppearance();
    void Promise.all([i18nReady, loadUILocale(currentLocale())])
        .then(() => import("./application"))
        .catch(reportStartupLoadFailure);
    void appearanceReady.catch(() => undefined);
}
