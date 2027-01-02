import { describe, expect, test } from "bun:test";

import { getAntThemeConfig, getWorkspaceAntThemeConfig } from "../src/lib/app-theme";
import { getIsolatedAdminAntTheme } from "../src/pages/admin/theme/admin-ant-theme";

describe("shared action colors and focus feedback", () => {
    for (const dark of [false, true]) {
        const mode = dark ? "dark" : "light";
        test(`product and admin share monochrome actions with independent CSS variables in ${mode} mode`, () => {
            const product = getAntThemeConfig(dark);
            const admin = getIsolatedAdminAntTheme(dark);
            expect(product.cssVar).toMatchObject({ key: `yingce-${mode}` });
            expect(admin.cssVar).toMatchObject({ key: `admin-console-${mode}` });
            for (const theme of [product, admin]) {
                expect(theme.components?.Button).toMatchObject({
                    colorPrimary: dark ? "#f5f5f5" : "#171717",
                    colorPrimaryHover: dark ? "#ffffff" : "#303030",
                    colorPrimaryActive: dark ? "#e5e5e5" : "#404040",
                    primaryColor: dark ? "#171717" : "#ffffff",
                });
                expect(theme.components?.Switch?.colorPrimary).toBe(dark ? "#22c55e" : "#16a34a");
            }
        });

        test(`product and admin controls keep shadow-free focus in ${mode} mode`, () => {
            for (const theme of [getAntThemeConfig(dark), getIsolatedAdminAntTheme(dark)]) {
                expect(theme.token?.controlOutlineWidth).toBe(0);
                expect(theme.components?.Input?.activeShadow).toBe("none");
                expect(theme.components?.InputNumber?.activeShadow).toBe("none");
                expect(theme.components?.DatePicker?.activeShadow).toBe("none");
                expect(theme.components?.Select?.activeOutlineColor).toBe("transparent");
            }
        });
    }

    test("workspace density overrides inherit action colors and shadow-free focus", () => {
        const theme = getWorkspaceAntThemeConfig();
        expect(theme.components?.Button?.colorPrimary).toBeUndefined();
        expect(theme.components?.Button?.primaryColor).toBeUndefined();
        expect(theme.components?.Input?.activeShadow).toBe("none");
    });
});
